// FILE: src/lib/server/invites/store.ts
//
// App invites in Firestore (appInvites/{id}) and Firebase Authentication.
//
//   prepare   an address with no usable account gets a placeholder account
//             (email, display name, unverified, no password, no provider) and
//             one pending invite. A second invite to the same address reuses
//             that invite with a new token, which turns the old link off.
//   accept    one transaction checks the token's invite is pending and
//             unexpired and marks it accepted; then the password is set (or
//             the Google account confirmed) and the profile document made.
//   revoke    a pending invite turns revoked; its placeholder account is
//             deleted when it never got a sign-in method and never signed in.
//
// The profile document users/{uid} is made only at acceptance, in the shape
// ensureUserRecord gives a normal sign-up (onboarding not done), so a person
// who never accepts gets no lifecycle email and appears in no account list,
// and one who does lands in normal onboarding.
//
// Only the SHA-256 of a token is stored. Cadence keeps no app language on the
// profile, so the invite's language lives on the invite only.
import { FieldValue, type Firestore } from "firebase-admin/firestore";

import { auth as defaultAuth, db as defaultDb, isAlreadyExists } from "../firebase";
import {
  INVITE_APP,
  INVITE_COLLECTION,
  INVITE_TTL_MS,
  googlePlan,
  hasSignInMethod,
  hashInviteToken,
  isInvitePasswordAcceptable,
  isInviteTokenShape,
  newInviteToken,
  parseStoredInvite,
  selectInvites,
  signedInAt,
  toInvite,
  tokenState,
  type Invite,
  type InviteInput,
  type InviteUser,
  type ListQuery,
  type StoredInvite,
} from "./logic";

export interface InviteAuth {
  getUserByEmail(email: string): Promise<InviteUser | null>;
  getUser(uid: string): Promise<InviteUser | null>;
  /** A placeholder: no password, no provider, not verified. Returns its uid. */
  createUser(input: { email: string; displayName: string | null }): Promise<string>;
  setDisplayName(uid: string, displayName: string): Promise<void>;
  /** Sets the password and marks the address verified. */
  setPassword(uid: string, password: string): Promise<void>;
  markVerified(uid: string): Promise<void>;
  deleteUser(uid: string): Promise<void>;
  createCustomToken(uid: string): Promise<string>;
  /** A verified Firebase ID token's facts, or null when it does not verify. */
  verifyIdToken(idToken: string): Promise<{ uid: string; email: string | null; emailVerified: boolean } | null>;
}

export interface InviteDeps {
  db?: Firestore;
  auth?: InviteAuth;
  now?: number;
}

const notFound = (error: unknown) => /user-not-found/.test(String((error as { code?: unknown })?.code ?? ""));

function toInviteUser(user: import("firebase-admin/auth").UserRecord): InviteUser {
  return {
    uid: user.uid,
    email: user.email ?? null,
    disabled: user.disabled,
    providers: user.providerData.map((info) => info.providerId),
    lastSignInAt: signedInAt(user.metadata),
  };
}

/** Firebase Admin, as invites need it. */
export function firebaseInviteAuth(): InviteAuth {
  return {
    async getUserByEmail(email) {
      try {
        return toInviteUser(await defaultAuth().getUserByEmail(email));
      } catch (error) {
        if (notFound(error)) return null;
        throw error;
      }
    },
    async getUser(uid) {
      try {
        return toInviteUser(await defaultAuth().getUser(uid));
      } catch (error) {
        if (notFound(error)) return null;
        throw error;
      }
    },
    async createUser({ email, displayName }) {
      const user = await defaultAuth().createUser({ email, emailVerified: false, ...(displayName ? { displayName } : {}) });
      return user.uid;
    },
    async setDisplayName(uid, displayName) {
      await defaultAuth().updateUser(uid, { displayName });
    },
    async setPassword(uid, password) {
      await defaultAuth().updateUser(uid, { password, emailVerified: true });
    },
    async markVerified(uid) {
      await defaultAuth().updateUser(uid, { emailVerified: true });
    },
    async deleteUser(uid) {
      try {
        await defaultAuth().deleteUser(uid);
      } catch (error) {
        if (!notFound(error)) throw error;
      }
    },
    createCustomToken(uid) {
      return defaultAuth().createCustomToken(uid);
    },
    async verifyIdToken(idToken) {
      try {
        const decoded = await defaultAuth().verifyIdToken(idToken, true);
        return { uid: decoded.uid, email: decoded.email ?? null, emailVerified: decoded.email_verified === true };
      } catch {
        return null;
      }
    },
  };
}

function resolve(deps: InviteDeps) {
  return { firestore: deps.db ?? defaultDb(), auth: deps.auth ?? firebaseInviteAuth(), now: deps.now ?? Date.now() };
}

// Prepare ----------------------------------------------------------------------

/** The account that already has a way in, which an invite must not touch; null when there is none. */
export async function blockingAccount(email: string, deps: InviteDeps = {}): Promise<InviteUser | null> {
  const { auth } = resolve(deps);
  const user = await auth.getUserByEmail(email);
  return user && hasSignInMethod(user) ? user : null;
}

export type Prepared =
  | { kind: "exists"; uid: string }
  | { kind: "ready"; id: string; stored: StoredInvite; token: string; status: "invited" | "resent" };

export async function prepareInvite(input: Omit<InviteInput, "dryRun">, deps: InviteDeps = {}): Promise<Prepared> {
  const { firestore, auth, now } = resolve(deps);

  let user = await auth.getUserByEmail(input.email);
  if (user && hasSignInMethod(user)) return { kind: "exists", uid: user.uid };
  if (!user) {
    try {
      await auth.createUser({ email: input.email, displayName: input.name });
    } catch (error) {
      // Two invites raced; the other one made it.
      if (!/email-already-exists/.test(String((error as { code?: unknown })?.code ?? ""))) throw error;
    }
    user = await auth.getUserByEmail(input.email);
    if (!user) throw new Error("The placeholder account could not be read back.");
    if (hasSignInMethod(user)) return { kind: "exists", uid: user.uid };
  } else if (input.name) {
    await auth.setDisplayName(user.uid, input.name);
  }
  const uid = user.uid;

  const token = newInviteToken();
  const tokenHash = hashInviteToken(token);
  const collection = firestore.collection(INVITE_COLLECTION);

  const outcome = await firestore.runTransaction(async (tx) => {
    const earlier = await tx.get(collection.where("app", "==", INVITE_APP).where("email", "==", input.email));
    const pending = earlier.docs
      .map((doc) => ({ ref: doc.ref, stored: parseStoredInvite(doc.data()) }))
      .filter((row): row is { ref: typeof row.ref; stored: StoredInvite } => row.stored?.status === "pending")
      .sort((a, b) => b.stored.createdAt - a.stored.createdAt);

    const fields = { uid, name: input.name, language: input.language, inviter: input.inviter, tokenHash, expiresAt: now + INVITE_TTL_MS };
    if (pending.length) {
      const [keep, ...rest] = pending;
      // One pending invite per address: older strays stop working.
      for (const row of rest) tx.update(row.ref, { status: "revoked", revokedAt: now });
      tx.update(keep.ref, fields);
      return { id: keep.ref.id, stored: { ...keep.stored, ...fields }, status: "resent" as const };
    }
    const ref = collection.doc();
    const stored: StoredInvite = {
      app: INVITE_APP,
      email: input.email,
      ...fields,
      status: "pending",
      createdAt: now,
      sentAt: null,
      sentCount: 0,
      acceptedAt: null,
      method: null,
      revokedAt: null,
    };
    tx.create(ref, stored);
    return { id: ref.id, stored, status: "invited" as const };
  });

  return { kind: "ready", token, ...outcome };
}

export async function recordInviteSent(id: string, deps: InviteDeps = {}): Promise<{ sentAt: number; sentCount: number }> {
  const { firestore, now } = resolve(deps);
  const ref = firestore.collection(INVITE_COLLECTION).doc(id);
  return firestore.runTransaction(async (tx) => {
    const stored = parseStoredInvite((await tx.get(ref)).data());
    const sentCount = (stored?.sentCount ?? 0) + 1;
    tx.update(ref, { sentAt: now, sentCount });
    return { sentAt: now, sentCount };
  });
}

// List and revoke --------------------------------------------------------------

export async function listInvites(query: ListQuery, deps: InviteDeps = {}): Promise<Invite[]> {
  const { firestore, now } = resolve(deps);
  // Equality on app only, sorted here: invites are few (fifty an hour at most),
  // and this needs no composite index.
  const snapshot = await firestore.collection(INVITE_COLLECTION).where("app", "==", INVITE_APP).limit(5000).get();
  const rows = snapshot.docs.flatMap((doc) => {
    const stored = parseStoredInvite(doc.data());
    return stored ? [{ id: doc.id, stored }] : [];
  });
  return selectInvites(rows, query, now);
}

async function deletePlaceholder(firestore: Firestore, auth: InviteAuth, uid: string): Promise<boolean> {
  const user = await auth.getUser(uid);
  if (user && hasSignInMethod(user)) return false;
  if (user) await auth.deleteUser(uid);
  // Defensive: a profile is only made at acceptance, but none may outlive the account.
  await firestore.collection("users").doc(uid).delete().catch(() => undefined);
  return Boolean(user);
}

export async function revokeInvite(id: string, deps: InviteDeps = {}): Promise<{ result: "not_found" } | { result: "ok"; invite: Invite; accountDeleted: boolean }> {
  const { firestore, auth, now } = resolve(deps);
  const ref = firestore.collection(INVITE_COLLECTION).doc(id);
  const revoked = await firestore.runTransaction(async (tx) => {
    const stored = parseStoredInvite((await tx.get(ref)).data());
    if (!stored || stored.app !== INVITE_APP) return null;
    if (stored.status !== "pending") return { stored, changed: false };
    const next: StoredInvite = { ...stored, status: "revoked", revokedAt: now };
    tx.update(ref, { status: "revoked", revokedAt: now });
    return { stored: next, changed: true };
  });
  if (!revoked) return { result: "not_found" };
  const accountDeleted = revoked.changed && revoked.stored.uid ? await deletePlaceholder(firestore, auth, revoked.stored.uid) : false;
  return { result: "ok", invite: toInvite(id, revoked.stored, now), accountDeleted };
}

// The welcome page --------------------------------------------------------------

async function findByToken(firestore: Firestore, token: string): Promise<{ id: string; stored: StoredInvite } | null> {
  const snapshot = await firestore.collection(INVITE_COLLECTION).where("tokenHash", "==", hashInviteToken(token)).limit(5).get();
  for (const doc of snapshot.docs) {
    const stored = parseStoredInvite(doc.data());
    if (stored && stored.app === INVITE_APP) return { id: doc.id, stored };
  }
  return null;
}

export type Lookup =
  | { ok: true; id: string; stored: StoredInvite }
  | { ok: false; error: "not_found" }
  | { ok: false; error: "expired" | "used"; stored: StoredInvite };

export async function lookupInvite(token: unknown, deps: InviteDeps = {}): Promise<Lookup> {
  if (!isInviteTokenShape(token)) return { ok: false, error: "not_found" };
  const { firestore, now } = resolve(deps);
  const found = await findByToken(firestore, token);
  const state = tokenState(found?.stored ?? null, now);
  if (!found) return { ok: false, error: "not_found" };
  if (!state.ok) return state.error === "not_found" ? { ok: false, error: "not_found" } : { ok: false, error: state.error, stored: found.stored };
  return { ok: true, ...found };
}

/** users/{uid} as a normal first sign-in makes it (ensureUserRecord), with the invite's name. */
async function ensureProfile(firestore: Firestore, uid: string, email: string, name: string | null): Promise<void> {
  try {
    await firestore.collection("users").doc(uid).create({
      email,
      displayName: name,
      practiceFocus: null,
      practiceCadence: null,
      onboardingCompleted: false,
      createdAt: FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp(),
    });
  } catch (error) {
    if (!isAlreadyExists(error)) throw error;
  }
}

export type AcceptFailure = "not_found" | "expired" | "used" | "weak_password" | "email_mismatch" | "invalid_token";
export type AcceptResult = { ok: true; uid: string; customToken?: string } | { ok: false; error: AcceptFailure; stored?: StoredInvite };

/** Marks the invite accepted if it is still pending, unexpired and on the same token. */
async function claim(firestore: Firestore, id: string, tokenHash: string, now: number, fields: { method: "password" | "google"; uid: string }): Promise<"ok" | "expired" | "used" | "not_found"> {
  const ref = firestore.collection(INVITE_COLLECTION).doc(id);
  return firestore.runTransaction(async (tx) => {
    const stored = parseStoredInvite((await tx.get(ref)).data());
    if (!stored || stored.tokenHash !== tokenHash) return "used";
    const state = tokenState(stored, now);
    if (!state.ok) return state.error;
    tx.update(ref, { status: "accepted", acceptedAt: now, method: fields.method, uid: fields.uid });
    return "ok";
  });
}

export async function acceptWithPassword(token: unknown, password: unknown, deps: InviteDeps = {}): Promise<AcceptResult> {
  const found = await lookupInvite(token, deps);
  if (!found.ok) return found.error === "not_found" ? { ok: false, error: "not_found" } : { ok: false, error: found.error, stored: found.stored };
  const { firestore, auth, now } = resolve(deps);
  const { id, stored } = found;

  const uid = stored.uid;
  const user = uid ? await auth.getUser(uid) : null;
  if (!uid || !user || user.disabled) return { ok: false, error: "not_found" };
  // Someone already finished this account another way; the link is spent.
  if (hasSignInMethod(user)) return { ok: false, error: "used", stored };
  if (!isInvitePasswordAcceptable(password, stored.email)) return { ok: false, error: "weak_password" };

  const claimed = await claim(firestore, id, stored.tokenHash, now, { method: "password", uid });
  if (claimed !== "ok") return { ok: false, error: claimed, stored };

  try {
    await auth.setPassword(uid, password);
  } catch (error) {
    // The password did not take, so the link may be tried again.
    await firestore.collection(INVITE_COLLECTION).doc(id).update({ status: "pending", acceptedAt: null, method: null }).catch(() => undefined);
    throw error;
  }
  await ensureProfile(firestore, uid, stored.email, stored.name);
  return { ok: true, uid, customToken: await auth.createCustomToken(uid) };
}

export async function acceptWithGoogle(token: unknown, idToken: unknown, deps: InviteDeps = {}): Promise<AcceptResult> {
  const found = await lookupInvite(token, deps);
  if (!found.ok) return found.error === "not_found" ? { ok: false, error: "not_found" } : { ok: false, error: found.error, stored: found.stored };
  const { firestore, auth, now } = resolve(deps);
  const { id, stored } = found;

  if (typeof idToken !== "string" || idToken.length > 8192) return { ok: false, error: "invalid_token" };
  const decoded = await auth.verifyIdToken(idToken);
  if (!decoded) return { ok: false, error: "invalid_token" };
  const plan = googlePlan(stored, decoded);
  if (!plan.ok) return { ok: false, error: "email_mismatch", stored };

  const claimed = await claim(firestore, id, stored.tokenHash, now, { method: "google", uid: decoded.uid });
  if (claimed !== "ok") return { ok: false, error: claimed, stored };

  if (plan.samePlaceholder) await auth.markVerified(decoded.uid);
  else if (stored.uid) await deletePlaceholder(firestore, auth, stored.uid);
  await ensureProfile(firestore, decoded.uid, stored.email, stored.name);
  return { ok: true, uid: decoded.uid };
}
