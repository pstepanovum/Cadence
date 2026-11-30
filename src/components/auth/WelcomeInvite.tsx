// FILE: src/components/auth/WelcomeInvite.tsx
//
// /welcome?invite=<token>, opened from the invite email the owner's dashboard
// sends (src/lib/server/invites/). The token is taken out of the address bar
// at once (kept in sessionStorage so a Google redirect can come back to it)
// and looked up: a working link shows who set the account up and the fixed
// address, then "Continue with Google" or a new password. Either way the
// browser ends up signed in with the usual session cookie and is sent to
// normal onboarding. An expired, used or unknown link says so and whom to ask.
//
// In the invite's language, with a switch; Arabic reads right to left. The
// words are in src/lib/invites/copy.ts.
"use client";

import { signInWithCustomToken, signOut, type User } from "firebase/auth";
import { useEffect, useId, useState, type FormEvent } from "react";
import { AUTH_INPUT_CLASS, AuthCard, AuthNotice, FieldLabel } from "@/components/auth/AuthCard";
import { isPasswordAcceptable } from "@/components/auth/password-rules";
import { ProviderButton } from "@/components/auth/ProviderButtons";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { getFirebaseAuth, startServerSession } from "@/lib/firebase/client";
import { clearPendingLink, completeRedirect, signInWithProvider } from "@/lib/firebase/providers";
import { INVITE_LANGUAGES, LANGUAGE_NAMES, directionOf, fill, inviteCopy, normalizeLanguage, type InviteLanguage } from "@/lib/invites/copy";

const TOKEN_KEY = "cadence.invite";

interface Invitation {
  token: string;
  email: string;
  inviter: string;
}

type Stage =
  | { name: "checking" }
  | { name: "ready"; invite: Invitation }
  | { name: "expired" | "used"; inviter: string }
  | { name: "invalid" }
  | { name: "done"; email: string };

function storage(): Storage | null {
  try {
    return typeof window === "undefined" ? null : window.sessionStorage;
  } catch {
    return null;
  }
}

async function readJson(response: Response): Promise<Record<string, unknown>> {
  const body = (await response.json().catch(() => null)) as unknown;
  return body && typeof body === "object" ? (body as Record<string, unknown>) : {};
}

const text = (value: unknown, fallback = ""): string => (typeof value === "string" && value ? value : fallback);

async function postAccept(body: Record<string, string>): Promise<{ ok: boolean; status: number; body: Record<string, unknown> }> {
  const response = await fetch("/api/invites/accept", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), cache: "no-store" });
  return { ok: response.ok, status: response.status, body: await readJson(response) };
}

export function WelcomeInvite() {
  const id = useId();
  const [stage, setStage] = useState<Stage>({ name: "checking" });
  const [language, setLanguage] = useState<InviteLanguage>("en");
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [show, setShow] = useState(false);
  const [busy, setBusy] = useState<"google" | "password" | null>(null);
  const [error, setError] = useState<string | null>(null);

  const copy = inviteCopy(language);
  const dir = directionOf(language);

  /** An accept refusal, as the stage or a line to show. */
  function refused(result: { status: number; body: Record<string, unknown> }, invite: Invitation) {
    const code = text(result.body.error);
    const words = inviteCopy(language);
    if (code === "expired" || code === "used") {
      storage()?.removeItem(TOKEN_KEY);
      setStage({ name: code, inviter: text(result.body.inviter, invite.inviter) });
    } else if (code === "not_found") {
      storage()?.removeItem(TOKEN_KEY);
      setStage({ name: "invalid" });
    } else if (code === "weak_password") setError(words.weak);
    else if (code === "email_mismatch") setError(fill(words.googleMismatch, { email: invite.email }));
    else if (code === "rate_limited") setError(words.tooMany);
    else setError(words.failed);
  }

  async function finish(user: User, invite: Invitation) {
    await startServerSession(user);
    storage()?.removeItem(TOKEN_KEY);
    setStage({ name: "done", email: invite.email });
  }

  /** A Google sign-in that just finished: hand its ID token to the invite. */
  async function acceptGoogle(user: User, invite: Invitation) {
    const result = await postAccept({ token: invite.token, idToken: await user.getIdToken() });
    if (result.ok) {
      await finish(user, invite);
      return;
    }
    // Leave nobody signed in as the wrong Google account.
    await signOut(getFirebaseAuth()).catch(() => undefined);
    refused(result, invite);
  }

  // Take the token out of the address bar, look it up, and finish a Google
  // redirect that came back to this page.
  useEffect(() => {
    let active = true;
    const fromUrl = new URLSearchParams(window.location.search).get("invite");
    const token = fromUrl ?? storage()?.getItem(TOKEN_KEY) ?? null;
    if (fromUrl) {
      storage()?.setItem(TOKEN_KEY, fromUrl);
      window.history.replaceState(null, "", "/welcome");
    }
    void (async () => {
      if (!token) {
        if (active) setStage({ name: "invalid" });
        return;
      }
      let response: Response;
      try {
        response = await fetch(`/api/invites/lookup?token=${encodeURIComponent(token)}`, { cache: "no-store" });
      } catch {
        if (active) {
          setStage({ name: "invalid" });
          setError(inviteCopy("en").network);
        }
        return;
      }
      const body = await readJson(response);
      if (!active) return;
      setLanguage(normalizeLanguage(body.language));
      if (!response.ok) {
        const code = text(body.error);
        if (code === "expired" || code === "used") setStage({ name: code, inviter: text(body.inviter, "Pavel") });
        else if (code === "rate_limited") {
          setStage({ name: "invalid" });
          setError(inviteCopy(body.language).tooMany);
        } else setStage({ name: "invalid" });
        if (code !== "rate_limited") storage()?.removeItem(TOKEN_KEY);
        return;
      }
      const invite: Invitation = { token, email: text(body.email), inviter: text(body.inviter, "Pavel") };
      setStage({ name: "ready", invite });

      try {
        const outcome = await completeRedirect();
        if (!active || !outcome) return;
        if (outcome.status === "signed-in") {
          setBusy("google");
          await acceptGoogle(outcome.user, invite);
        } else if (outcome.status === "link-needed") {
          clearPendingLink();
          setError(inviteCopy(body.language).googleConflict);
        }
      } catch {
        if (active) setError(inviteCopy(body.language).failed);
      } finally {
        if (active) setBusy(null);
      }
    })();
    return () => {
      active = false;
    };
    // Runs once per page load.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  async function withGoogle(invite: Invitation) {
    if (busy) return;
    setError(null);
    setBusy("google");
    try {
      const outcome = await signInWithProvider("google.com", "signin");
      if (outcome.status === "redirecting") return;
      if (outcome.status === "signed-in") await acceptGoogle(outcome.user, invite);
      else if (outcome.status === "link-needed") {
        clearPendingLink();
        setError(copy.googleConflict);
      }
    } catch {
      setError(copy.failed);
    }
    setBusy(null);
  }

  async function withPassword(event: FormEvent<HTMLFormElement>, invite: Invitation) {
    event.preventDefault();
    if (busy) return;
    setError(null);
    if (!isPasswordAcceptable(password, invite.email)) {
      setError(copy.weak);
      return;
    }
    if (password !== confirm) {
      setError(copy.mismatch);
      return;
    }
    setBusy("password");
    try {
      const result = await postAccept({ token: invite.token, password });
      const customToken = text(result.body.customToken);
      if (!result.ok || !customToken) {
        refused(result, invite);
        return;
      }
      setPassword("");
      setConfirm("");
      const { user } = await signInWithCustomToken(getFirebaseAuth(), customToken);
      await finish(user, invite);
    } catch {
      setError(copy.network);
    } finally {
      setBusy(null);
    }
  }

  const languageSwitch = (
    <div className="flex items-center justify-end gap-2 text-sm text-iron-grey">
      <label htmlFor={`${id}-language`}>{copy.language}</label>
      <select
        id={`${id}-language`}
        value={language}
        onChange={(event) => setLanguage(normalizeLanguage(event.target.value))}
        className="cursor-pointer rounded-full bg-bright-snow px-3 py-1.5 text-sm text-carbon-black ring-1 ring-alabaster-grey"
      >
        {INVITE_LANGUAGES.map((code) => (
          <option key={code} value={code} lang={code}>
            {LANGUAGE_NAMES[code]}
          </option>
        ))}
      </select>
    </div>
  );

  let body;
  if (stage.name === "done") {
    body = (
      <AuthCard title={copy.doneTitle} description={fill(copy.doneBody, { email: stage.email })}>
        <div data-testid="welcome-done">
          <Button className="w-full rounded-full" href="/onboarding">
            {copy.start}
          </Button>
        </div>
      </AuthCard>
    );
  } else if (stage.name === "expired" || stage.name === "used" || stage.name === "invalid") {
    const title = stage.name === "expired" ? copy.expiredTitle : stage.name === "used" ? copy.usedTitle : copy.invalidTitle;
    const description = stage.name === "expired" ? fill(copy.expiredBody, { inviter: stage.inviter }) : stage.name === "used" ? fill(copy.usedBody, { inviter: stage.inviter }) : copy.invalidBody;
    body = (
      <AuthCard title={title} description={description}>
        <div className="space-y-4" data-testid={`welcome-${stage.name}`}>
          {error ? <AuthNotice tone="error">{error}</AuthNotice> : null}
          {stage.name === "used" ? (
            <Button className="w-full rounded-full" href="/login">
              {copy.signIn}
            </Button>
          ) : null}
        </div>
      </AuthCard>
    );
  } else {
    const invite = stage.name === "ready" ? stage.invite : null;
    body = (
      <AuthCard title={copy.title} description={invite ? fill(copy.intro, { inviter: invite.inviter }) : copy.checking}>
        <div className="space-y-5">
          <div>
            <p className="pb-2 text-sm font-medium text-hunter-green">{copy.emailLabel}</p>
            <p dir="ltr" className="rounded-full bg-bright-snow px-5 py-3 text-base text-carbon-black ring-1 ring-alabaster-grey" data-testid="welcome-email">
              {invite?.email ?? " "}
            </p>
          </div>

          <ProviderButton method="google.com" intent="signin" label={copy.google} disabled={!invite || busy !== null} onClick={() => invite && void withGoogle(invite)} />

          <div className="flex items-center gap-3 text-sm text-slate-grey" aria-hidden="true">
            <span className="h-px flex-1 bg-alabaster-grey" />
            {copy.or}
            <span className="h-px flex-1 bg-alabaster-grey" />
          </div>

          <form className="space-y-4" onSubmit={(event) => (invite ? void withPassword(event, invite) : event.preventDefault())} noValidate>
            <p className="text-base font-semibold text-hunter-green">{copy.passwordHeading}</p>
            <div>
              <FieldLabel htmlFor={`${id}-password`}>{copy.password}</FieldLabel>
              <div className="relative">
                <Input
                  id={`${id}-password`}
                  type={show ? "text" : "password"}
                  autoComplete="new-password"
                  value={password}
                  onChange={(event) => setPassword(event.target.value)}
                  required
                  aria-describedby={`${id}-rules`}
                  disabled={!invite}
                  className={`${AUTH_INPUT_CLASS} rounded-full bg-white ${dir === "rtl" ? "pl-20" : "pr-20"}`}
                />
                <button
                  type="button"
                  onClick={() => setShow((value) => !value)}
                  aria-pressed={show}
                  disabled={!invite}
                  className={`absolute inset-y-0 my-auto h-9 cursor-pointer rounded-full px-3 text-sm font-semibold text-hunter-green hover:bg-bright-snow disabled:cursor-default disabled:opacity-50 ${dir === "rtl" ? "left-2" : "right-2"}`}
                >
                  {show ? copy.hide : copy.show}
                </button>
              </div>
              <p id={`${id}-rules`} className="pt-2 text-sm leading-6 text-iron-grey">
                {copy.rules}
              </p>
            </div>
            <div>
              <FieldLabel htmlFor={`${id}-confirm`}>{copy.confirm}</FieldLabel>
              <Input
                id={`${id}-confirm`}
                type={show ? "text" : "password"}
                autoComplete="new-password"
                value={confirm}
                onChange={(event) => setConfirm(event.target.value)}
                required
                disabled={!invite}
                className={`${AUTH_INPUT_CLASS} rounded-full bg-white`}
              />
            </div>

            {stage.name === "checking" ? <AuthNotice tone="info">{copy.checking}</AuthNotice> : null}
            {error ? <AuthNotice tone="error">{error}</AuthNotice> : null}

            <Button className="w-full rounded-full" type="submit" disabled={!invite || busy !== null}>
              {busy === "password" ? copy.working : copy.submit}
            </Button>
          </form>
        </div>
      </AuthCard>
    );
  }

  return (
    <div lang={language} dir={dir} className="w-full max-w-[30rem] space-y-3">
      {languageSwitch}
      {body}
    </div>
  );
}
