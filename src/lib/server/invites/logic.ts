// FILE: src/lib/server/invites/logic.ts
//
// App invites (the owner creates an account for someone and Cadence emails
// them a link to /welcome): the rules that need no database. Input parsing,
// tokens, the invite's status and its public shape, whether an existing
// account blocks an invite, and what a Google acceptance may do.
//
// The contract is the same in every app the owner's dashboard manages; see
// src/lib/server/invites/http.ts for the routes.
import { createHash, randomBytes } from "node:crypto";

import { INVITE_LANGUAGES, isInviteLanguage, normalizeLanguage, type InviteLanguage } from "../../invites/copy";
import { isPasswordAcceptable } from "../../../components/auth/password-rules";

/** `app` on every appInvites document; the collection is shared in projects that hold several apps. */
export const INVITE_APP = "cadence";
export const INVITE_COLLECTION = "appInvites";
export const INVITE_ORIGIN = "https://cadence.pstepanov.dev";
export const DAY_MS = 86_400_000;
export const INVITE_TTL_MS = 14 * DAY_MS;

export const INVITE_LIMITS = {
  email: 254,
  name: 80,
  inviter: 40,
  defaultInviter: "Pavel",
  listDefault: 50,
  listMax: 200,
} as const;

export type StoredStatus = "pending" | "accepted" | "revoked";
export type InviteStatus = StoredStatus | "expired";
export type InviteMethod = "password" | "google";

/** appInvites/{id}, as stored. Times are epoch milliseconds. */
export interface StoredInvite {
  app: string;
  email: string;
  name: string | null;
  uid: string | null;
  language: InviteLanguage;
  inviter: string;
  tokenHash: string;
  status: StoredStatus;
  createdAt: number;
  expiresAt: number;
  sentAt: number | null;
  sentCount: number;
  acceptedAt: number | null;
  method: InviteMethod | null;
  revokedAt: number | null;
}

/** The invite as the dashboard sees it. */
export interface Invite {
  id: string;
  app: string;
  email: string;
  name: string | null;
  uid: string | null;
  language: string;
  inviter: string;
  status: InviteStatus;
  createdAt: string;
  expiresAt: string;
  sentAt: string | null;
  sentCount: number;
  acceptedAt: string | null;
  method: InviteMethod | null;
}

// Input ------------------------------------------------------------------------

const CONTROL_RANGES: [number, number][] = [[0x00, 0x1f], [0x7f, 0x9f], [0x200b, 0x200f], [0x2028, 0x202e], [0x2060, 0x206f], [0xfeff, 0xfeff]];
const CONTROL = new RegExp(`[${CONTROL_RANGES.map(([from, to]) => `${String.fromCharCode(from)}-${String.fromCharCode(to)}`).join("")}]`, "g");

/** Invisible and control characters out, whitespace collapsed. */
export function cleanLine(value: string): string {
  return value.replace(CONTROL, " ").replace(/\s+/g, " ").trim();
}

/** One plain address, trimmed and lowercased, or null. */
export function cleanEmail(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const email = value.trim().toLowerCase();
  if (!email || email.length > INVITE_LIMITS.email) return null;
  if (!/^[^\s@,;<>()"']+@[^\s@,;<>()"']+\.[^\s@,;<>()"']{2,}$/.test(email)) return null;
  if (email.includes("..")) return null;
  return email;
}

export interface InviteInput {
  email: string;
  name: string | null;
  language: InviteLanguage;
  inviter: string;
  dryRun: boolean;
}

/** POST /api/admin/invites's body, or a sentence saying what is wrong. */
export function parseInviteInput(body: Record<string, unknown>): InviteInput | string {
  const email = cleanEmail(body.email);
  if (!email) return "email is one plain address.";

  let name: string | null = null;
  if (body.name !== undefined && body.name !== null) {
    if (typeof body.name !== "string") return "name is text.";
    const cleaned = cleanLine(body.name);
    if (cleaned.length > INVITE_LIMITS.name) return `name is at most ${INVITE_LIMITS.name} characters.`;
    name = cleaned || null;
  }

  let inviter: string = INVITE_LIMITS.defaultInviter;
  if (body.inviter !== undefined && body.inviter !== null) {
    if (typeof body.inviter !== "string") return "inviter is text.";
    const cleaned = cleanLine(body.inviter);
    if (cleaned.length > INVITE_LIMITS.inviter) return `inviter is at most ${INVITE_LIMITS.inviter} characters.`;
    inviter = cleaned || INVITE_LIMITS.defaultInviter;
  }

  if (body.dryRun !== undefined && typeof body.dryRun !== "boolean") return "dryRun is true or false.";

  return { email, name, language: normalizeLanguage(body.language), inviter, dryRun: body.dryRun === true };
}

export interface ListQuery {
  status: InviteStatus | "all";
  limit: number;
}

const STATUSES = ["pending", "accepted", "revoked", "expired", "all"] as const;

/** GET /api/admin/invites's query string, or a sentence saying what is wrong. */
export function parseListQuery(params: URLSearchParams): ListQuery | string {
  const status = params.get("status") || "all";
  if (!(STATUSES as readonly string[]).includes(status)) return 'status is "pending", "accepted", "revoked", "expired" or "all".';
  const rawLimit = params.get("limit");
  let limit: number = INVITE_LIMITS.listDefault;
  if (rawLimit !== null && rawLimit !== "") {
    if (!/^\d{1,3}$/.test(rawLimit) || Number(rawLimit) < 1 || Number(rawLimit) > INVITE_LIMITS.listMax) {
      return `limit is a whole number from 1 to ${INVITE_LIMITS.listMax}.`;
    }
    limit = Number(rawLimit);
  }
  return { status: status as ListQuery["status"], limit };
}

// Tokens -----------------------------------------------------------------------

/** 32 random bytes, base64url: 43 characters. Only its SHA-256 is stored. */
export function newInviteToken(): string {
  return randomBytes(32).toString("base64url");
}

export function isInviteTokenShape(token: unknown): token is string {
  return typeof token === "string" && /^[A-Za-z0-9_-]{43}$/.test(token);
}

export function hashInviteToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

export function inviteUrl(token: string, origin = INVITE_ORIGIN): string {
  return `${origin}/welcome?invite=${encodeURIComponent(token)}`;
}

// Stored invites ---------------------------------------------------------------

const num = (value: unknown): number | null => (typeof value === "number" && Number.isFinite(value) ? value : null);
const str = (value: unknown): string | null => (typeof value === "string" && value ? value : null);

/** A stored document read defensively; null when it is not an invite at all. */
export function parseStoredInvite(data: Record<string, unknown> | undefined): StoredInvite | null {
  if (!data) return null;
  const email = str(data.email);
  const tokenHash = str(data.tokenHash);
  const createdAt = num(data.createdAt);
  const expiresAt = num(data.expiresAt);
  const status = data.status;
  if (!email || !tokenHash || createdAt === null || expiresAt === null) return null;
  if (status !== "pending" && status !== "accepted" && status !== "revoked") return null;
  return {
    app: str(data.app) ?? "",
    email,
    name: str(data.name),
    uid: str(data.uid),
    language: isInviteLanguage(data.language) ? data.language : "en",
    inviter: str(data.inviter) ?? INVITE_LIMITS.defaultInviter,
    tokenHash,
    status,
    createdAt,
    expiresAt,
    sentAt: num(data.sentAt),
    sentCount: Math.max(0, Math.round(num(data.sentCount) ?? 0)),
    acceptedAt: num(data.acceptedAt),
    method: data.method === "password" || data.method === "google" ? data.method : null,
    revokedAt: num(data.revokedAt),
  };
}

/** Expired is never stored: a pending invite past expiresAt reads expired. */
export function inviteStatus(invite: Pick<StoredInvite, "status" | "expiresAt">, now: number): InviteStatus {
  if (invite.status === "pending" && invite.expiresAt <= now) return "expired";
  return invite.status;
}

const iso = (ms: number | null): string | null => (ms === null ? null : new Date(ms).toISOString());

export function toInvite(id: string, stored: StoredInvite, now: number): Invite {
  return {
    id,
    app: stored.app,
    email: stored.email,
    name: stored.name,
    uid: stored.uid,
    language: stored.language,
    inviter: stored.inviter,
    status: inviteStatus(stored, now),
    createdAt: new Date(stored.createdAt).toISOString(),
    expiresAt: new Date(stored.expiresAt).toISOString(),
    sentAt: iso(stored.sentAt),
    sentCount: stored.sentCount,
    acceptedAt: iso(stored.acceptedAt),
    method: stored.method,
  };
}

/** Newest first, filtered by status, cut to the limit. */
export function selectInvites(rows: { id: string; stored: StoredInvite }[], query: ListQuery, now: number): Invite[] {
  return rows
    .map(({ id, stored }) => toInvite(id, stored, now))
    .filter((invite) => query.status === "all" || invite.status === query.status)
    .sort((a, b) => (a.createdAt === b.createdAt ? (a.id < b.id ? 1 : -1) : a.createdAt < b.createdAt ? 1 : -1))
    .slice(0, query.limit);
}

/** What the welcome page may do with an invite found by its token. */
export type TokenState = { ok: true } | { ok: false; error: "not_found" | "expired" | "used" };

export function tokenState(stored: StoredInvite | null, now: number): TokenState {
  if (!stored || stored.app !== INVITE_APP) return { ok: false, error: "not_found" };
  const status = inviteStatus(stored, now);
  if (status === "expired") return { ok: false, error: "expired" };
  if (status !== "pending") return { ok: false, error: "used" };
  return { ok: true };
}

// Accounts ---------------------------------------------------------------------

/** The account facts an invite needs, from Firebase Authentication. */
export interface InviteUser {
  uid: string;
  email: string | null;
  disabled: boolean;
  /** Firebase provider ids: "password", "google.com", "apple.com". */
  providers: string[];
  /** When it last signed in, in ms; null when it never has. */
  lastSignInAt: number | null;
}

const time = (value: string | null | undefined): number | null => {
  const parsed = value ? Date.parse(value) : NaN;
  return Number.isFinite(parsed) ? parsed : null;
};

/**
 * When the account really signed in. An account the Admin SDK creates can
 * carry a lastSignInTime equal to its creation time without ever having
 * signed in (the emulator does this), so that one does not count; a token
 * refresh or a sign-in after creation does.
 */
export function signedInAt(metadata: { creationTime?: string | null; lastSignInTime?: string | null; lastRefreshTime?: string | null }): number | null {
  const refreshed = time(metadata.lastRefreshTime);
  if (refreshed !== null) return refreshed;
  const created = time(metadata.creationTime);
  const signedIn = time(metadata.lastSignInTime);
  if (signedIn === null) return null;
  return created !== null && signedIn - created < 2000 ? null : signedIn;
}

/**
 * An account someone can already use: a password, Google, Apple or any other
 * provider, or one that has ever signed in. Such an account is never taken
 * over by an invite (409 account_exists) and never deleted by a revoke.
 */
export function hasSignInMethod(user: Pick<InviteUser, "providers" | "lastSignInAt">): boolean {
  return user.providers.length > 0 || user.lastSignInAt !== null;
}

/** The new password, by the same rules as Cadence's sign-up (8 to 128 characters, a letter, a number or symbol, not the address). */
export function isInvitePasswordAcceptable(password: unknown, email: string): password is string {
  return typeof password === "string" && isPasswordAcceptable(password, email);
}

/**
 * Google acceptance: the ID token's address must be the invite's and verified.
 * When Firebase signed into the placeholder itself the uid matches; otherwise
 * the person ended up on another account and the untouched placeholder goes.
 */
export function googlePlan(
  invite: { email: string; uid: string | null },
  token: { uid: string; email: string | null; emailVerified: boolean },
): { ok: false; error: "email_mismatch" } | { ok: true; samePlaceholder: boolean } {
  if (!token.email || !token.emailVerified || token.email.trim().toLowerCase() !== invite.email.toLowerCase()) return { ok: false, error: "email_mismatch" };
  return { ok: true, samePlaceholder: invite.uid === token.uid };
}

export { INVITE_LANGUAGES };
