// FILE: tests/server/emulator/invites.test.ts
//
// App invites run through their real handlers against the Auth and Firestore
// emulators: the placeholder account and the hashed token, a second invite
// reusing the first, 409 for an address that already has a way in, lookup,
// accepting with a password and with Google, revoking (and deleting an
// untouched placeholder), expiry, a failed email, the send limit, and the
// list. Mail goes to a fake sender: nothing leaves the machine.
import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";

import { DAY, clearAuth, clearFirestore, signUp, skip } from "./helpers.ts";

import { auth, db } from "../../../src/lib/server/firebase.ts";
import { EmailError, type sendEmail } from "../../../src/lib/server/email/brevo.ts";
import { INVITE_COLLECTION, hashInviteToken } from "../../../src/lib/server/invites/logic.ts";
import {
  handleAdminInviteRevokePost,
  handleAdminInvitesGet,
  handleAdminInvitesPost,
  handleInviteAcceptPost,
  handleInviteLookupGet,
  type InviteHttpOptions,
} from "../../../src/lib/server/invites/http.ts";

const SECRET = "test-admin-secret-that-is-long-enough-0001";
process.env.ADMIN_SECRET = SECRET;
const ORIGIN = "http://127.0.0.1:3310";
const admin = { Authorization: `Bearer ${SECRET}` };

let ipCounter = 0;
function freshIp() {
  ipCounter += 1;
  return `10.1.${Math.floor(ipCounter / 250)}.${ipCounter % 250}`;
}

function post(path: string, body: unknown, headers: Record<string, string> = {}) {
  return new Request(`${ORIGIN}${path}`, { method: "POST", headers: { "Content-Type": "application/json", "x-forwarded-for": freshIp(), ...headers }, body: JSON.stringify(body) });
}
function get(path: string, headers: Record<string, string> = {}) {
  return new Request(`${ORIGIN}${path}`, { headers: { "x-forwarded-for": freshIp(), ...headers } });
}

/** A sender that records instead of sending. */
function fakeSender() {
  const sent: { to: string; subject: string; text: string }[] = [];
  const send = (async (message) => {
    sent.push({ to: message.to.email, subject: message.email.subject, text: message.email.text });
    return { messageId: `<fake-${sent.length}@test>`, dryRun: false };
  }) as typeof sendEmail;
  return { sent, send };
}

interface InviteAnswer {
  status?: string;
  error?: string;
  uid?: string;
  invite: { id: string; uid: string; status: string; sentCount: number; language: string };
  inviteUrl: string;
  messageId?: string;
}

async function invite(body: Record<string, unknown>, options: InviteHttpOptions = {}) {
  const response = await handleAdminInvitesPost(post("/api/admin/invites", body, admin), options);
  return { status: response.status, body: (await response.json()) as InviteAnswer, headers: response.headers };
}

const tokenOf = (inviteUrl: string) => new URL(inviteUrl).searchParams.get("invite") ?? "";

async function idTokenFor(uid: string): Promise<string> {
  const host = process.env.FIREBASE_AUTH_EMULATOR_HOST;
  const customToken = await auth().createCustomToken(uid);
  const response = await fetch(`http://${host}/identitytoolkit.googleapis.com/v1/accounts:signInWithCustomToken?key=fake-key`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ token: customToken, returnSecureToken: true }),
  });
  return ((await response.json()) as { idToken: string }).idToken;
}

describe("app invites", { skip }, () => {
  beforeEach(async () => {
    await clearFirestore();
    await clearAuth();
  });

  it("makes a placeholder account and one pending invite, storing only the token's hash", async () => {
    const mail = fakeSender();
    const result = await invite({ email: " Dad@Example.com ", name: "Aleksandr", language: "ru" }, { send: mail.send });
    assert.equal(result.status, 201);
    assert.equal(result.body.status, "invited");
    assert.equal(result.body.invite.status, "pending");
    assert.equal(result.body.invite.sentCount, 1);
    assert.equal(result.body.messageId, "<fake-1@test>");
    assert.equal(mail.sent.length, 1);
    assert.equal(mail.sent[0].to, "dad@example.com");
    assert.match(mail.sent[0].subject, /Pavel/);

    const user = await auth().getUserByEmail("dad@example.com");
    assert.equal(user.emailVerified, false);
    assert.equal(user.displayName, "Aleksandr");
    assert.deepEqual(user.providerData, []);
    assert.equal(result.body.invite.uid, user.uid);

    const token = tokenOf(result.body.inviteUrl);
    const doc = (await db().collection(INVITE_COLLECTION).doc(result.body.invite.id).get()).data() ?? {};
    assert.equal(doc.tokenHash, hashInviteToken(token));
    assert.ok(!JSON.stringify(doc).includes(token), "the raw token is never stored");
    assert.equal(doc.app, "cadence");
    assert.equal(doc.expiresAt - doc.createdAt, 14 * DAY);
    // No profile until the person accepts: no lifecycle mail, no account row.
    assert.equal((await db().collection("users").doc(user.uid).get()).exists, false);
  });

  it("reuses the pending invite for a second send, and the old link stops working", async () => {
    const mail = fakeSender();
    const first = await invite({ email: "dad@example.com" }, { send: mail.send });
    const second = await invite({ email: "dad@example.com", language: "de" }, { send: mail.send });
    assert.equal(second.status, 201);
    assert.equal(second.body.status, "resent");
    assert.equal(second.body.invite.id, first.body.invite.id);
    assert.equal(second.body.invite.sentCount, 2);
    assert.equal(second.body.invite.language, "de");
    assert.equal((await handleInviteLookupGet(get(`/api/invites/lookup?token=${tokenOf(first.body.inviteUrl)}`))).status, 404);
    assert.equal((await handleInviteLookupGet(get(`/api/invites/lookup?token=${tokenOf(second.body.inviteUrl)}`))).status, 200);
    assert.equal((await auth().listUsers()).users.length, 1);
  });

  it("refuses an address that already has a way to sign in, and sends nothing", async () => {
    const { email, uid } = await signUp("taken@example.com");
    const mail = fakeSender();
    const result = await invite({ email }, { send: mail.send });
    assert.equal(result.status, 409);
    assert.equal(result.body.error, "account_exists");
    assert.equal(result.body.uid, uid);
    assert.equal(mail.sent.length, 0);
  });

  it("looks up an invite and accepts it with a password, once", async () => {
    const created = await invite({ email: "dad@example.com", name: "Aleksandr", language: "ar" }, { send: fakeSender().send });
    const token = tokenOf(created.body.inviteUrl);

    const lookup = await handleInviteLookupGet(get(`/api/invites/lookup?token=${token}`));
    assert.equal(lookup.status, 200);
    const info = (await lookup.json()) as Record<string, string>;
    assert.deepEqual({ ...info, expiresAt: "" }, { email: "dad@example.com", name: "Aleksandr", language: "ar", inviter: "Pavel", app: "cadence", expiresAt: "" });

    const weak = await handleInviteAcceptPost(post("/api/invites/accept", { token, password: "short" }));
    assert.equal(weak.status, 400);

    const accepted = await handleInviteAcceptPost(post("/api/invites/accept", { token, password: "sunny day 42" }));
    assert.equal(accepted.status, 200);
    const body = (await accepted.json()) as { ok: boolean; customToken: string };
    assert.ok(body.ok && body.customToken);

    const user = await auth().getUserByEmail("dad@example.com");
    assert.equal(user.emailVerified, true);
    assert.deepEqual(user.providerData.map((p) => p.providerId), ["password"]);
    const profile = (await db().collection("users").doc(user.uid).get()).data() ?? {};
    assert.equal(profile.displayName, "Aleksandr");
    assert.equal(profile.onboardingCompleted, false);

    const listed = (await (await handleAdminInvitesGet(get("/api/admin/invites?status=accepted", admin))).json()) as { invites: Record<string, unknown>[] };
    assert.equal(listed.invites.length, 1);
    assert.equal(listed.invites[0].method, "password");

    const again = await handleInviteAcceptPost(post("/api/invites/accept", { token, password: "sunny day 42" }));
    assert.equal(again.status, 410);
    const spent = (await again.json()) as Record<string, string>;
    assert.equal(spent.error, "used");
    assert.equal(spent.inviter, "Pavel");
    assert.equal(spent.language, "ar");
  });

  it("accepts with Google only for the invited, verified address", async () => {
    const created = await invite({ email: "dad@example.com" }, { send: fakeSender().send });
    const token = tokenOf(created.body.inviteUrl);
    const uid = created.body.invite.uid;

    const stranger = await signUp("someone@example.com");
    const wrong = await handleInviteAcceptPost(post("/api/invites/accept", { token, idToken: stranger.idToken }));
    assert.equal(wrong.status, 409);
    assert.equal(((await wrong.json()) as { error: string }).error, "email_mismatch");

    // Google proves the address; the emulator stands in with a verified token for the placeholder itself.
    await auth().updateUser(uid, { emailVerified: true });
    const accepted = await handleInviteAcceptPost(post("/api/invites/accept", { token, idToken: await idTokenFor(uid) }));
    assert.equal(accepted.status, 200);
    const stored = (await db().collection(INVITE_COLLECTION).doc(created.body.invite.id).get()).data() ?? {};
    assert.equal(stored.status, "accepted");
    assert.equal(stored.method, "google");
    assert.equal(stored.uid, uid);
    assert.equal((await db().collection("users").doc(uid).get()).exists, true);
  });

  it("revokes a pending invite and deletes its untouched placeholder", async () => {
    const created = await invite({ email: "dad@example.com" }, { send: fakeSender().send });
    const response = await handleAdminInviteRevokePost(post("/api/admin/invites/revoke", { id: created.body.invite.id }, admin));
    assert.equal(response.status, 200);
    const body = (await response.json()) as { ok: boolean; invite: { status: string }; accountDeleted: boolean };
    assert.equal(body.invite.status, "revoked");
    assert.equal(body.accountDeleted, true);
    await assert.rejects(auth().getUserByEmail("dad@example.com"));
    assert.equal((await handleInviteLookupGet(get(`/api/invites/lookup?token=${tokenOf(created.body.inviteUrl)}`))).status, 410);
    assert.equal((await handleAdminInviteRevokePost(post("/api/admin/invites/revoke", { id: "nope" }, admin))).status, 404);
  });

  it("keeps an accepted account when its invite is revoked", async () => {
    const created = await invite({ email: "dad@example.com" }, { send: fakeSender().send });
    await handleInviteAcceptPost(post("/api/invites/accept", { token: tokenOf(created.body.inviteUrl), password: "sunny day 42" }));
    const response = await handleAdminInviteRevokePost(post("/api/admin/invites/revoke", { id: created.body.invite.id }, admin));
    const body = (await response.json()) as { invite: { status: string }; accountDeleted: boolean };
    assert.equal(body.invite.status, "accepted");
    assert.equal(body.accountDeleted, false);
    assert.ok(await auth().getUserByEmail("dad@example.com"));
  });

  it("expires after 14 days", async () => {
    const created = await invite({ email: "dad@example.com" }, { send: fakeSender().send, now: Date.now() - 15 * DAY });
    const response = await handleInviteLookupGet(get(`/api/invites/lookup?token=${tokenOf(created.body.inviteUrl)}`));
    assert.equal(response.status, 410);
    assert.equal(((await response.json()) as { error: string }).error, "expired");
    const listed = (await (await handleAdminInvitesGet(get("/api/admin/invites?status=expired", admin))).json()) as { invites: unknown[] };
    assert.equal(listed.invites.length, 1);
  });

  it("keeps the account and invite when the email fails", async () => {
    const send = (async () => {
      throw new EmailError("unavailable", "Brevo is down", 503);
    }) as unknown as typeof sendEmail;
    const result = await invite({ email: "dad@example.com" }, { send });
    assert.equal(result.status, 502);
    assert.equal(result.body.error, "email_failed");
    assert.equal(result.body.invite.status, "pending");
    assert.equal(result.body.invite.sentCount, 0);
    assert.match(result.body.inviteUrl, /\/welcome\?invite=/);
    assert.ok(await auth().getUserByEmail("dad@example.com"));
  });

  it("stops at the send limit with Retry-After, creating nothing", async () => {
    const limit = async () => ({ allowed: false, count: 50, limit: 50, retryAfterSeconds: 1200 });
    const result = await invite({ email: "dad@example.com" }, { send: fakeSender().send, limit });
    assert.equal(result.status, 429);
    assert.equal(result.body.error, "rate_limited");
    assert.equal(result.headers.get("Retry-After"), "1200");
    assert.equal((await auth().listUsers()).users.length, 0);
  });
});
