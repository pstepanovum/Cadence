// FILE: tests/server/invites.test.ts
//
// The pure parts of app invites: the dashboard's input and list query, tokens,
// the status an invite reads as, which accounts an invite must leave alone,
// Google acceptance, the copy in all ten languages, the email in each, and
// the admin route's refusals and dry run (none of which touch a database).
// tests/server/emulator/invites.test.ts covers the store and the routes
// against the emulators.
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { INVITE_COPY, INVITE_LANGUAGES, LANGUAGE_NAMES, directionOf, fill, normalizeLanguage } from "../../src/lib/invites/copy.ts";
import {
  DAY_MS,
  INVITE_APP,
  INVITE_TTL_MS,
  cleanEmail,
  googlePlan,
  hasSignInMethod,
  hashInviteToken,
  inviteStatus,
  inviteUrl,
  isInvitePasswordAcceptable,
  isInviteTokenShape,
  newInviteToken,
  parseInviteInput,
  parseListQuery,
  parseStoredInvite,
  selectInvites,
  signedInAt,
  toInvite,
  tokenState,
  type StoredInvite,
} from "../../src/lib/server/invites/logic.ts";
import { handleAdminInvitesPost } from "../../src/lib/server/invites/http.ts";
import { renderAppInvite } from "../../src/lib/server/email/templates/invites.ts";

const NOW = Date.UTC(2026, 10, 30, 12);
const SECRET = "s".repeat(40);

function stored(over: Partial<StoredInvite> = {}): StoredInvite {
  return {
    app: INVITE_APP,
    email: "dad@example.com",
    name: "Aleksandr",
    uid: "uid-1",
    language: "ru",
    inviter: "Pavel",
    tokenHash: "a".repeat(64),
    status: "pending",
    createdAt: NOW - DAY_MS,
    expiresAt: NOW - DAY_MS + INVITE_TTL_MS,
    sentAt: NOW - DAY_MS,
    sentCount: 1,
    acceptedAt: null,
    method: null,
    revokedAt: null,
    ...over,
  };
}

describe("invite input", () => {
  it("cleans a complete request", () => {
    const input = parseInviteInput({ email: "  Dad@Example.COM ", name: " Aleksandr\n", language: "ru", inviter: "Pasha", dryRun: true });
    assert.deepEqual(input, { email: "dad@example.com", name: "Aleksandr", language: "ru", inviter: "Pasha", dryRun: true });
  });

  it("defaults the language to English and the inviter to Pavel", () => {
    const input = parseInviteInput({ email: "a@b.co" });
    assert.ok(typeof input !== "string");
    assert.equal(input.language, "en");
    assert.equal(input.inviter, "Pavel");
    assert.equal(input.name, null);
    assert.equal(input.dryRun, false);
    assert.equal((parseInviteInput({ email: "a@b.co", language: "klingon" }) as { language: string }).language, "en");
  });

  it("matches a language without regard to case", () => {
    assert.equal(normalizeLanguage("pt-br"), "pt-BR");
    assert.equal(normalizeLanguage("ZH-HANS"), "zh-Hans");
    assert.equal(normalizeLanguage(undefined), "en");
  });

  it("takes one plain address only", () => {
    for (const email of ["", "dad", "dad@", "a@b", "a@b.co, c@d.co", "a b@c.co", "<a@b.co>", "a@@b.co", "a..b@c.co", 42, null]) {
      assert.equal(cleanEmail(email), null, String(email));
      assert.equal(typeof parseInviteInput({ email }), "string");
    }
  });

  it("names the field that is too long", () => {
    assert.match(parseInviteInput({ email: "a@b.co", name: "x".repeat(81) }) as string, /name/);
    assert.match(parseInviteInput({ email: "a@b.co", inviter: "x".repeat(41) }) as string, /inviter/);
    assert.match(parseInviteInput({ email: "a@b.co", dryRun: "yes" }) as string, /dryRun/);
    assert.ok(typeof parseInviteInput({ email: "a@b.co", name: "x".repeat(80), inviter: "y".repeat(40) }) !== "string");
  });

  it("parses the list query", () => {
    assert.deepEqual(parseListQuery(new URLSearchParams("")), { status: "all", limit: 50 });
    assert.deepEqual(parseListQuery(new URLSearchParams("status=expired&limit=200")), { status: "expired", limit: 200 });
    assert.equal(typeof parseListQuery(new URLSearchParams("status=sent")), "string");
    assert.equal(typeof parseListQuery(new URLSearchParams("limit=0")), "string");
    assert.equal(typeof parseListQuery(new URLSearchParams("limit=201")), "string");
    assert.equal(typeof parseListQuery(new URLSearchParams("limit=1.5")), "string");
  });
});

describe("invite tokens", () => {
  it("are 32 random bytes in base64url, stored as a SHA-256", () => {
    const a = newInviteToken();
    const b = newInviteToken();
    assert.notEqual(a, b);
    assert.ok(isInviteTokenShape(a));
    assert.match(hashInviteToken(a), /^[0-9a-f]{64}$/);
    assert.notEqual(hashInviteToken(a), a);
    assert.ok(!isInviteTokenShape("short"));
    assert.ok(!isInviteTokenShape(`${a}=`));
  });

  it("link to /welcome on the website", () => {
    assert.equal(inviteUrl("abc"), "https://cadence.pstepanov.dev/welcome?invite=abc");
  });
});

describe("invite status", () => {
  it("reads a pending invite past its expiry as expired", () => {
    assert.equal(inviteStatus(stored(), NOW), "pending");
    assert.equal(inviteStatus(stored({ expiresAt: NOW }), NOW), "expired");
    assert.equal(inviteStatus(stored({ status: "accepted", expiresAt: NOW - 1 }), NOW), "accepted");
    assert.equal(inviteStatus(stored({ status: "revoked" }), NOW), "revoked");
  });

  it("gives the dashboard ISO times and the computed status", () => {
    const invite = toInvite("inv1", stored({ expiresAt: NOW - 1 }), NOW);
    assert.equal(invite.status, "expired");
    assert.equal(invite.createdAt, new Date(NOW - DAY_MS).toISOString());
    assert.equal(invite.acceptedAt, null);
    assert.equal(invite.app, "cadence");
    assert.ok(!("tokenHash" in invite), "the hash never leaves the server");
  });

  it("lists newest first, by status, up to the limit", () => {
    const rows = [
      { id: "a", stored: stored({ createdAt: NOW - 3 * DAY_MS, expiresAt: NOW - DAY_MS }) },
      { id: "b", stored: stored({ createdAt: NOW - 1 * DAY_MS }) },
      { id: "c", stored: stored({ createdAt: NOW - 2 * DAY_MS, status: "accepted" }) },
    ];
    assert.deepEqual(selectInvites(rows, { status: "all", limit: 50 }, NOW).map((i) => i.id), ["b", "c", "a"]);
    assert.deepEqual(selectInvites(rows, { status: "expired", limit: 50 }, NOW).map((i) => i.id), ["a"]);
    assert.deepEqual(selectInvites(rows, { status: "pending", limit: 50 }, NOW).map((i) => i.id), ["b"]);
    assert.deepEqual(selectInvites(rows, { status: "all", limit: 1 }, NOW).map((i) => i.id), ["b"]);
  });

  it("refuses a token for another app, a spent one and an expired one", () => {
    assert.deepEqual(tokenState(stored(), NOW), { ok: true });
    assert.deepEqual(tokenState(null, NOW), { ok: false, error: "not_found" });
    assert.deepEqual(tokenState(stored({ app: "heft" }), NOW), { ok: false, error: "not_found" });
    assert.deepEqual(tokenState(stored({ status: "accepted" }), NOW), { ok: false, error: "used" });
    assert.deepEqual(tokenState(stored({ status: "revoked" }), NOW), { ok: false, error: "used" });
    assert.deepEqual(tokenState(stored({ expiresAt: NOW }), NOW), { ok: false, error: "expired" });
  });

  it("reads stored documents defensively", () => {
    assert.equal(parseStoredInvite(undefined), null);
    assert.equal(parseStoredInvite({ email: "a@b.co" }), null);
    const parsed = parseStoredInvite({ ...stored(), language: "xx", method: "magic", sentCount: -3 });
    assert.equal(parsed?.language, "en");
    assert.equal(parsed?.method, null);
    assert.equal(parsed?.sentCount, 0);
  });
});

describe("invite accounts", () => {
  it("leaves alone any account with a way in", () => {
    assert.equal(hasSignInMethod({ providers: [], lastSignInAt: null }), false);
    assert.equal(hasSignInMethod({ providers: ["password"], lastSignInAt: null }), true);
    assert.equal(hasSignInMethod({ providers: ["google.com"], lastSignInAt: null }), true);
    assert.equal(hasSignInMethod({ providers: ["apple.com"], lastSignInAt: null }), true);
    assert.equal(hasSignInMethod({ providers: [], lastSignInAt: NOW }), true);
  });

  it("counts a sign-in only after the account was made", () => {
    const created = "Mon, 30 Nov 2026 12:00:00 GMT";
    assert.equal(signedInAt({ creationTime: created, lastSignInTime: created, lastRefreshTime: null }), null);
    assert.equal(signedInAt({ creationTime: created, lastSignInTime: null }), null);
    assert.equal(signedInAt({ creationTime: created, lastSignInTime: "Mon, 30 Nov 2026 13:00:00 GMT" }), Date.parse("Mon, 30 Nov 2026 13:00:00 GMT"));
    assert.equal(signedInAt({ creationTime: created, lastSignInTime: created, lastRefreshTime: "2026-11-30T12:00:01.000Z" }), Date.parse("2026-11-30T12:00:01.000Z"));
  });

  it("holds the new password to the sign-up rules", () => {
    assert.ok(isInvitePasswordAcceptable("sunny day 42", "dad@example.com"));
    assert.ok(!isInvitePasswordAcceptable("short1", "dad@example.com"));
    assert.ok(!isInvitePasswordAcceptable("dad12345", "dad@example.com"));
    assert.ok(!isInvitePasswordAcceptable(`a1${"x".repeat(127)}`, "dad@example.com"));
    assert.ok(!isInvitePasswordAcceptable(undefined, "dad@example.com"));
  });

  it("takes Google only for the invited, verified address", () => {
    const invite = { email: "dad@example.com", uid: "placeholder" };
    assert.deepEqual(googlePlan(invite, { uid: "placeholder", email: "Dad@Example.com", emailVerified: true }), { ok: true, samePlaceholder: true });
    assert.deepEqual(googlePlan(invite, { uid: "other", email: "dad@example.com", emailVerified: true }), { ok: true, samePlaceholder: false });
    assert.deepEqual(googlePlan(invite, { uid: "placeholder", email: "mum@example.com", emailVerified: true }), { ok: false, error: "email_mismatch" });
    assert.deepEqual(googlePlan(invite, { uid: "placeholder", email: "dad@example.com", emailVerified: false }), { ok: false, error: "email_mismatch" });
    assert.deepEqual(googlePlan(invite, { uid: "placeholder", email: null, emailVerified: true }), { ok: false, error: "email_mismatch" });
  });
});

describe("invite copy", () => {
  const placeholders = (text: string) => [...text.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();

  it("has all ten languages, each named in itself", () => {
    assert.deepEqual([...INVITE_LANGUAGES], ["en", "es", "fr", "de", "pt-BR", "ru", "ja", "zh-Hans", "ar", "ht"]);
    for (const language of INVITE_LANGUAGES) assert.ok(LANGUAGE_NAMES[language]);
    assert.equal(directionOf("ar"), "rtl");
    assert.equal(directionOf("ru"), "ltr");
  });

  for (const language of INVITE_LANGUAGES) {
    it(`${language} says everything English says, with the same placeholders`, () => {
      for (const [key, english] of Object.entries(INVITE_COPY.en)) {
        const text = INVITE_COPY[language][key as keyof typeof INVITE_COPY.en];
        assert.ok(typeof text === "string" && text.trim().length > 0, `${language}.${key}`);
        assert.deepEqual(placeholders(text), placeholders(english), `${language}.${key}`);
        assert.doesNotMatch(text, /\b[A-Z]{4,}\b/, `${language}.${key} shouts`);
      }
    });
  }

  it("fills placeholders and drops missing ones", () => {
    assert.equal(fill("{inviter} and {name}", { inviter: "Pavel" }), "Pavel and ");
  });
});

describe("invite email", () => {
  const url = "https://cadence.pstepanov.dev/welcome?invite=preview";

  for (const language of INVITE_LANGUAGES) {
    it(`renders in ${language}`, () => {
      const email = renderAppInvite({ email: "dad@example.com", name: "Aleksandr Petrov", inviter: "Pavel", language, url });
      assert.ok(email.subject.includes("Pavel"));
      assert.ok(email.subject.length <= 90);
      assert.match(email.html, new RegExp(`<html lang="${language}" dir="${directionOf(language)}"`));
      assert.ok(email.html.includes(url) && email.text.includes(url));
      assert.ok(email.text.includes("dad@example.com"));
      assert.ok(email.text.includes("Aleksandr") && !email.text.includes("Petrov"), "first name only");
      assert.equal(email.category, "transactional");
      assert.doesNotMatch(email.html, /unsubscribe/i);
      assert.doesNotMatch(email.html + email.text, /App Store|Google Play/, "Cadence is in neither store yet");
    });
  }

  it("points the button's arrow along the reading direction", () => {
    assert.match(renderAppInvite({ email: "a@b.co", language: "ar", url }).html, /&larr;/);
    assert.match(renderAppInvite({ email: "a@b.co", language: "en", url }).html, /&rarr;/);
  });

  it("escapes what the owner typed", () => {
    const email = renderAppInvite({ email: "a@b.co", name: "<b>x</b>", inviter: "<script>", url });
    assert.doesNotMatch(email.html, /<script>|<b>x/);
  });
});

describe("admin invite route, before any database", () => {
  const post = (body: unknown, authorization = `Bearer ${SECRET}`) =>
    new Request("https://cadence.pstepanov.dev/api/admin/invites", { method: "POST", headers: { authorization, "content-type": "application/json" }, body: JSON.stringify(body) });

  it("refuses without the owner's secret", async () => {
    process.env.ADMIN_SECRET = SECRET;
    const response = await handleAdminInvitesPost(post({ email: "a@b.co", dryRun: true }, "Bearer wrong"));
    assert.equal(response.status, 401);
  });

  it("says what is wrong with the body", async () => {
    process.env.ADMIN_SECRET = SECRET;
    const response = await handleAdminInvitesPost(post({ email: "not an address" }));
    assert.equal(response.status, 400);
    const body = (await response.json()) as { error: string; error_description: string };
    assert.equal(body.error, "invalid_request");
    assert.match(body.error_description, /email/);
  });

  it("renders a dry run and creates nothing", async () => {
    process.env.ADMIN_SECRET = SECRET;
    const response = await handleAdminInvitesPost(post({ email: "Dad@Example.com", name: "Aleksandr", language: "ar", dryRun: true }));
    assert.equal(response.status, 200);
    const body = (await response.json()) as Record<string, string>;
    assert.deepEqual(Object.keys(body).sort(), ["html", "language", "subject", "text"]);
    assert.equal(body.language, "ar");
    assert.match(body.html, /dir="rtl"/);
    assert.ok(body.text.includes("dad@example.com"));
  });
});
