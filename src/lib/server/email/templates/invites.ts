// FILE: src/lib/server/email/templates/invites.ts
//
// An app invite, sent by hand from the owner's dashboard to one person
// (POST /api/admin/invites, src/lib/server/invites/http.ts) in the language
// the owner picked: who set the account up, what Cadence is, one button to
// /welcome, and that the link works once for 14 days. Cadence is on neither
// the App Store nor Google Play yet, so neither is mentioned.
//
// Transactional: a one-to-one message, so the normal footer and no
// unsubscribe link. The words are in src/lib/invites/copy.ts.
import { directionOf, fill, inviteCopy, normalizeLanguage } from "../../../invites/copy";
import { SITE_LABEL, button, cleanText, compose, escapeHtml, firstName, linkFallback, paragraph, safeUrl, type RenderedEmail } from "../layout";

export interface AppInviteProps {
  /** The address the account was made for. */
  email: string;
  /** Only for the greeting. */
  name?: string | null;
  /** Who set it up, "Pavel" by default. */
  inviter?: string;
  /** One of the ten invite languages; English otherwise. */
  language?: string;
  /** https://cadence.pstepanov.dev/welcome?invite=<token> */
  url: string;
}

export function renderAppInvite(props: AppInviteProps): RenderedEmail {
  const language = normalizeLanguage(props.language);
  const copy = inviteCopy(language);
  const dir = directionOf(language);
  const inviter = cleanText(props.inviter, 40) || "Pavel";
  const email = cleanText(props.email, 254);
  const name = firstName(props.name);
  const url = safeUrl(props.url);
  const values = { inviter, email, name, site: SITE_LABEL };

  const greeting = name ? fill(copy.hi, values) : copy.hiNoName;
  const lead = fill(copy.lead, values);
  const how = copy.how;
  const expiry = fill(copy.expiry, values);
  const web = fill(copy.web, values);
  const title = fill(copy.subject, values);

  return compose({
    subject: title,
    preheader: copy.preheader,
    kicker: "",
    title,
    lang: language,
    dir,
    body: [
      paragraph(escapeHtml(greeting), { spaceAfter: 12 }),
      paragraph(escapeHtml(lead), { spaceAfter: 16 }),
      paragraph(escapeHtml(how), { spaceAfter: 20 }),
      button(copy.button, url, { spaceAfter: 20, rtl: dir === "rtl" }),
      paragraph(escapeHtml(expiry), { muted: true, spaceAfter: 12 }),
      paragraph(escapeHtml(web), { muted: true, spaceAfter: 20 }),
      linkFallback(url, copy.fallback),
    ],
    text: [greeting, lead, how, `${copy.button}: ${url}`, expiry, web],
    footer: { category: "transactional", reason: fill(copy.footer, values) },
  });
}
