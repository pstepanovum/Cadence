// FILE: src/lib/server/invites/http.ts
//
// App invites, as plain Request -> Response handlers (the route files under
// src/app/api only re-export them). The same contract as every app the
// owner's dashboard manages.
//
// For the owner's dashboard, `Authorization: Bearer <ADMIN_SECRET>`:
//
//   POST /api/admin/invites          {email, name?, language?, inviter?, dryRun?}
//        dryRun                      {subject, html, text, language}
//        201                         {ok, status: "invited"|"resent", invite, inviteUrl, subject, html, text, messageId?}
//        409 account_exists          the address already has a way to sign in {uid}; nothing sent
//        429 rate_limited            past fifty real sends an hour, with Retry-After
//        502 email_failed            the account and invite are kept {invite, inviteUrl}
//   GET  /api/admin/invites?status=pending|accepted|revoked|expired|all&limit=50   {invites}
//   POST /api/admin/invites/revoke   {id}  {ok, invite, accountDeleted}
//
// For the website's /welcome page, rate limited per address:
//
//   GET  /api/invites/lookup?token=  {email, name, language, inviter, app, expiresAt}
//                                    404 not_found, 410 expired, 410 used
//   POST /api/invites/accept         {token, password}  {ok, customToken}
//                                    {token, idToken}   {ok}; 409 email_mismatch
//
// Errors are {error, error_description, message}. A 410 also carries the
// invite's inviter and language, so the page can say whom to ask, in their
// language.
import { isAdminAuthorized } from "../admin-auth";
import { firebaseProjectId } from "../env";
import { BodyTooLargeError, clientIp, json, readJsonObject } from "../http";
import { LIMITS, hitRateLimit } from "../rate-limit";
import { EmailError, sendEmail } from "../email/brevo";
import { renderAppInvite } from "../email/templates/invites";
import { INVITE_APP, inviteUrl, parseInviteInput, parseListQuery, toInvite } from "./logic";
import { acceptWithGoogle, acceptWithPassword, blockingAccount, listInvites, lookupInvite, prepareInvite, recordInviteSent, revokeInvite, type InviteDeps } from "./store";

const ID_PATTERN = /^[A-Za-z0-9]{1,64}$/;

export interface InviteHttpOptions {
  deps?: InviteDeps;
  now?: number;
  /** Sends the email; Brevo by default. */
  send?: typeof sendEmail;
  /** Counts a rate-limited call; Firestore's counters by default. */
  limit?: typeof hitRateLimit;
}

function error(status: number, code: string, description: string, extra: Record<string, unknown> = {}, headers: Record<string, string> = {}): Response {
  return json({ error: code, error_description: description, message: description, ...extra }, status, headers);
}

async function readBody(request: Request): Promise<Record<string, unknown> | Response> {
  if (!(request.headers.get("content-type") ?? "").toLowerCase().startsWith("application/json")) {
    return error(415, "invalid_request", "Send the request as JSON.");
  }
  try {
    return (await readJsonObject(request, 16 * 1024)) ?? error(400, "invalid_request", "Send a JSON object.");
  } catch (caught) {
    if (caught instanceof BodyTooLargeError) return error(413, "invalid_request", caught.message);
    throw caught;
  }
}

const denied = (request: Request) => (isAdminAuthorized(request.headers.get("authorization")) ? null : error(401, "unauthorized", "Not allowed."));

// Admin ------------------------------------------------------------------------

export async function handleAdminInvitesPost(request: Request, options: InviteHttpOptions = {}): Promise<Response> {
  const refusal = denied(request);
  if (refusal) return refusal;
  const body = await readBody(request);
  if (body instanceof Response) return body;

  const input = parseInviteInput(body);
  if (typeof input === "string") return error(400, "invalid_request", input);

  if (input.dryRun) {
    const email = renderAppInvite({ email: input.email, name: input.name, inviter: input.inviter, language: input.language, url: inviteUrl("preview") });
    return json({ subject: email.subject, html: email.html, text: email.text, language: input.language });
  }

  const now = options.now ?? Date.now();
  const deps = { ...options.deps, now };
  const blocking = await blockingAccount(input.email, deps);
  if (blocking) return error(409, "account_exists", "That address already has a Cadence account. They can sign in with it.", { uid: blocking.uid });

  const limit = await (options.limit ?? hitRateLimit)(LIMITS.inviteEmailHour, "owner", { now });
  if (!limit.allowed) {
    return error(429, "rate_limited", "Fifty invites an hour have been sent. Try again later.", {}, { "Retry-After": String(limit.retryAfterSeconds) });
  }

  const prepared = await prepareInvite(input, deps);
  if (prepared.kind === "exists") return error(409, "account_exists", "That address already has a Cadence account. They can sign in with it.", { uid: prepared.uid });

  const url = inviteUrl(prepared.token);
  const email = renderAppInvite({ email: input.email, name: input.name, inviter: input.inviter, language: input.language, url });
  const rendered = { subject: email.subject, html: email.html, text: email.text };

  let messageId: string | null;
  try {
    ({ messageId } = await (options.send ?? sendEmail)({ to: input.name ? { email: input.email, name: input.name } : { email: input.email }, email, tags: ["app-invite"] }));
  } catch (caught) {
    if (!(caught instanceof EmailError)) throw caught;
    return error(502, "email_failed", "The account and invite are ready, but the email could not be sent. Send the link another way, or try again.", {
      invite: toInvite(prepared.id, prepared.stored, now),
      inviteUrl: url,
    });
  }

  const sent = await recordInviteSent(prepared.id, deps);
  const invite = toInvite(prepared.id, { ...prepared.stored, ...sent }, now);
  return json({ ok: true, status: prepared.status, invite, inviteUrl: url, ...rendered, ...(messageId ? { messageId } : {}) }, 201);
}

export async function handleAdminInvitesGet(request: Request, options: InviteHttpOptions = {}): Promise<Response> {
  const refusal = denied(request);
  if (refusal) return refusal;
  const query = parseListQuery(new URL(request.url).searchParams);
  if (typeof query === "string") return error(400, "invalid_request", query);
  return json({ invites: await listInvites(query, { ...options.deps, now: options.now ?? options.deps?.now }) });
}

export async function handleAdminInviteRevokePost(request: Request, options: InviteHttpOptions = {}): Promise<Response> {
  const refusal = denied(request);
  if (refusal) return refusal;
  const body = await readBody(request);
  if (body instanceof Response) return body;
  const id = typeof body.id === "string" ? body.id : "";
  if (!ID_PATTERN.test(id)) return error(400, "invalid_request", "id is required.");
  const outcome = await revokeInvite(id, { ...options.deps, now: options.now ?? options.deps?.now });
  if (outcome.result === "not_found") return error(404, "not_found", "No such invite.");
  return json({ ok: true, invite: outcome.invite, accountDeleted: outcome.accountDeleted });
}

// The welcome page --------------------------------------------------------------

const DEAD: Record<"expired" | "used", string> = {
  expired: "This invite link has expired. Ask the person who invited you for a new one.",
  used: "This invite link was already used. Ask the person who invited you for a new one.",
};

/** The cloud check and the per-address limit both public routes start with. */
async function guardPublic(request: Request, options: InviteHttpOptions): Promise<Response | null> {
  if (!firebaseProjectId()) return error(503, "cloud_unavailable", "Cadence Cloud isn't configured on this server.");
  const limit = await (options.limit ?? hitRateLimit)(LIMITS.inviteIpHour, `invite:${clientIp(request)}`, { now: options.now });
  if (!limit.allowed) return error(429, "rate_limited", "Too many tries. Try again in an hour.", {}, { "Retry-After": String(limit.retryAfterSeconds) });
  return null;
}

function dead(kind: "expired" | "used", stored?: { inviter: string; language: string }): Response {
  return error(410, kind, DEAD[kind], stored ? { inviter: stored.inviter, language: stored.language } : {});
}

export async function handleInviteLookupGet(request: Request, options: InviteHttpOptions = {}): Promise<Response> {
  const refusal = await guardPublic(request, options);
  if (refusal) return refusal;
  const found = await lookupInvite(new URL(request.url).searchParams.get("token"), { ...options.deps, now: options.now ?? options.deps?.now });
  if (!found.ok) return found.error === "not_found" ? error(404, "not_found", "This invite link doesn't work.") : dead(found.error, found.stored);
  const { stored } = found;
  return json({ email: stored.email, name: stored.name, language: stored.language, inviter: stored.inviter, app: INVITE_APP, expiresAt: new Date(stored.expiresAt).toISOString() });
}

export async function handleInviteAcceptPost(request: Request, options: InviteHttpOptions = {}): Promise<Response> {
  const refusal = await guardPublic(request, options);
  if (refusal) return refusal;
  const body = await readBody(request);
  if (body instanceof Response) return body;
  const deps = { ...options.deps, now: options.now ?? options.deps?.now };

  const hasPassword = body.password !== undefined;
  const hasIdToken = body.idToken !== undefined;
  if (hasPassword === hasIdToken) return error(400, "invalid_request", "Send the token with either a password or an idToken.");

  const result = hasPassword ? await acceptWithPassword(body.token, body.password, deps) : await acceptWithGoogle(body.token, body.idToken, deps);
  if (result.ok) return json(result.customToken ? { ok: true, customToken: result.customToken } : { ok: true });

  switch (result.error) {
    case "not_found":
      return error(404, "not_found", "This invite link doesn't work.");
    case "expired":
    case "used":
      return dead(result.error, result.stored);
    case "weak_password":
      return error(400, "weak_password", "Use 8 to 128 characters, with a letter and a number or symbol, and not your email address.");
    case "email_mismatch":
      return error(409, "email_mismatch", `Sign in with Google as ${result.stored?.email ?? "the invited address"}.`, result.stored ? { email: result.stored.email } : {});
    case "invalid_token":
      return error(401, "invalid_token", "Google didn't finish signing you in. Try again.");
  }
}
