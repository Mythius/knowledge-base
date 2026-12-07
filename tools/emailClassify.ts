/**
 * Decides whether a candidate email is worth ingesting into the knowledge base, and if
 * so which org and topics it's tagged with. This is the privacy backstop for
 * src/ingestEmails.ts: an email is only ever persisted when it resolves to a known
 * partner org, or matches a configured topic and an LLM pass confirms it's genuinely
 * relevant to a partner org's work or to CG Charitable's own finances/operations.
 * Everything else — the bulk of 5 people's inboxes — is never written to disk. CG staff
 * personnel matters (pay, payroll, benefits, health insurance, immigration) are rejected
 * up front by tools/sensitiveContent.ts, and the LLM pass is told to reject them too.
 */

import { createHash } from "crypto";
import { AI, type AIProvider } from "./ai.ts";
import {
  buildOrgIndex,
  classifyCategories,
  matchOrg,
  normalizeWords,
  type Category,
  type DocProvenance,
  type OrgIndex,
  type OrgRef,
} from "./documentMetadata.ts";
import { sensitiveEmailReason, STAFF_PERSONNEL_GATE_RE } from "./sensitiveContent.ts";
import type { gmail_v1 } from "googleapis";
import type { ParsedMessage } from "./gmail.ts";

// ── Noise filter (metadata-only, cheap) ─────────────────────────────────────

function headerValue(headers: gmail_v1.Schema$MessagePartHeader[] | undefined, name: string): string {
  return headers?.find((h) => h.name?.toLowerCase() === name.toLowerCase())?.value ?? "";
}

const AUTOMATED_SENDER_RE = /no-?reply|do-?not-?reply|notifications?@|calendar-notification@google\.com|mailer-daemon/i;
const CALENDAR_SUBJECT_RE = /^(invitation|accepted|declined|updated invitation|canceled event|new event):/i;

// ── Zoom meeting summaries ──────────────────────────────────────────────────

const ZOOM_SUMMARY_SENDER_RE = /\bno-reply@zoom\.us\b/i;
const ZOOM_SUMMARY_SUBJECT_RE = /^\s*meeting summary for\s+\S/i;

/** Zoom's AI Companion recap ("Meeting summary for <Meeting> (<date>)"), sent to every attendee. */
export function isZoomSummary(from: string, subject: string): boolean {
  return ZOOM_SUMMARY_SENDER_RE.test(from) && ZOOM_SUMMARY_SUBJECT_RE.test(subject);
}

export function isZoomSummaryMetadata(metadata: gmail_v1.Schema$Message): boolean {
  const headers = metadata.payload?.headers;
  return isZoomSummary(headerValue(headers, "From"), headerValue(headers, "Subject"));
}

const ZOOM_DATED_TITLE_RE = /meeting summary for\s+(.+?)\s*\((\d{1,2}\/\d{1,2}\/\d{4})\)/i;

/**
 * Dedup key stored in emailMessageId for a Zoom summary. Each attendee's copy has its own
 * Message-ID and slightly different body (per-recipient links), and the subject has no
 * date, so the key is the dated title from the body — "Meeting summary for <name> (MM/DD/YYYY)".
 * Falls back to subject + the UTC day it was sent if the body lacks that line.
 */
export function zoomSummaryKey(msg: Pick<ParsedMessage, "subject" | "textBody" | "date">): string {
  const dated = msg.textBody.match(ZOOM_DATED_TITLE_RE);
  const basis = dated
    ? `${dated[1]} ${dated[2]}`
    : `${msg.subject.replace(/^\s*meeting summary for\s+/i, "")} sent ${new Date(msg.date).toISOString().slice(0, 10)}`;
  return `zoom-summary:${basis.trim().replace(/\s+/g, " ").toLowerCase()}`;
}

/** Cheap pre-filter on message metadata — skip obvious automated/bulk mail before paying for a full body fetch. */
export function isNoiseMessage(metadata: gmail_v1.Schema$Message): boolean {
  const headers = metadata.payload?.headers;
  if (headerValue(headers, "List-Id") || headerValue(headers, "List-Unsubscribe")) return true;
  if (/\b(bulk|list)\b/i.test(headerValue(headers, "Precedence"))) return true;
  if (AUTOMATED_SENDER_RE.test(headerValue(headers, "From"))) return true;
  if (CALENDAR_SUBJECT_RE.test(headerValue(headers, "Subject"))) return true;
  return false;
}

// ── Participant / domain parsing ────────────────────────────────────────────

const EMAIL_RE = /[\w.+-]+@[\w-]+\.[\w.-]+/g;

function extractEmails(headerValue: string): string[] {
  return [...(headerValue.match(EMAIL_RE) ?? [])].map((e) => e.toLowerCase());
}

function domainOf(email: string): string {
  return email.slice(email.indexOf("@") + 1).toLowerCase();
}

// ── Fingerprint fallback (when Message-ID header is missing) ───────────────

/** Best-effort stable id when a message lacks an RFC822 Message-ID header (rare). */
export function fallbackFingerprint(msg: Pick<ParsedMessage, "from" | "date" | "subject" | "textBody">): string {
  const basis = `${msg.from}|${msg.date}|${msg.subject}|${msg.textBody.slice(0, 500)}`;
  return "sha256:" + createHash("sha256").update(basis).digest("hex");
}

// ── Classification ──────────────────────────────────────────────────────────

export interface ClassifyContext {
  orgIndex: OrgIndex;
  /** domain -> govId, from the hand-curated OrgEmailDomain table. */
  domainMap: Map<string, string>;
  /** govId -> current org name (fresh from getOrgs(), not the possibly-stale OrgEmailDomain.orgName). */
  orgNameByGovId: Map<string, string>;
  /** The org's own domain, e.g. "cgcharitable.org" — used to tell internal vs. external participants apart. */
  internalDomain: string;
}

export interface EmailClassification {
  ingest: boolean;
  orgGovId: string | null;
  orgName: string | null;
  categories: Category[];
  docProvenance: DocProvenance;
}

function createClassifierAI(): AI {
  const raw = (process.env.AI_CHAT_PROVIDER || "ollama").toLowerCase();
  const providerMap: Record<string, AIProvider> = { ollama: "Ollama", anthropic: "Anthropic", openai: "OpenAI" };
  const provider: AIProvider = providerMap[raw] ?? "Ollama";
  const defaultModel =
    provider === "Anthropic" ? "claude-sonnet-4-6"
    : provider === "OpenAI"  ? "gpt-4o"
    :                           "llama3.2";
  return new AI(provider, process.env.AI_CHAT_MODEL || defaultModel);
}

/**
 * Ambiguous case: a topic hit but no org resolved from participants/name-matching. Asks
 * the LLM to (a) confirm this is genuinely about a partner org's work, or about CG
 * Charitable's own finances/operations — not unrelated personal use of a topic word like
 * "my budget is tight" — and (b) attempt org attribution from the known org list when
 * it's (a) a partner org, leaving orgName null for CG's own internal content. Errs
 * toward excluding on any parse failure.
 */
async function llmConfirmAmbiguous(
  subject: string,
  body: string,
  orgs: OrgRef[],
): Promise<{ relevant: boolean; orgName: string | null }> {
  const orgNames = orgs.map((o) => o.name).join("; ");
  const ai = createClassifierAI();
  const prompt = `You triage internal emails for CG Charitable's knowledge base of itself and its partner organizations.
Known partner orgs: ${orgNames}

Email subject: ${subject}
Email body (may be truncated):
${body.slice(0, 3000)}

Is this email substantively about (a) one of the known partner orgs' work, finances, or programs, or (b) CG Charitable's own internal finances or operations — not just incidental use of a topic word (e.g. "my personal budget" doesn't count)?
CG Charitable's own staff personnel matters are NOT relevant and must be rejected: any CG employee's salary, compensation or raises, payroll, benefits or health insurance, hiring paperwork, visas or immigration, performance, or personal documents (SSN, passport, tax forms). Discussion of a partner org's staff salaries or headcount is still relevant under (a). Reply with ONLY a JSON object, no prose: {"relevant": true|false, "orgName": "<exact partner org name from the list if (a), or null if (b) or not relevant>"}`;

  try {
    const raw = await ai.respond([{ role: "user", content: prompt }]);
    const match = raw.match(/\{[\s\S]*\}/);
    if (!match) return { relevant: false, orgName: null };
    const parsed = JSON.parse(match[0]) as { relevant?: boolean; orgName?: string | null };
    return { relevant: !!parsed.relevant, orgName: parsed.orgName ?? null };
  } catch {
    return { relevant: false, orgName: null };
  }
}

/**
 * Whether an email is about the compensation or job performance of CG Charitable's own
 * staff. Only asked when STAFF_PERSONNEL_GATE_RE matches, so most mail never pays for it.
 * Errs toward excluding (true) when the model's reply can't be read.
 */
export async function isStaffPersonnelEmail(subject: string, body: string): Promise<boolean> {
  if (!STAFF_PERSONNEL_GATE_RE.test(`${subject}\n${body}`)) return false;
  const ai = createClassifierAI();
  const prompt = `CG Charitable is a small grant-making foundation. Its staff use @cgcharitable.org addresses; its partner orgs are separate nonprofits it funds.

Email subject: ${subject}
Email body (may be truncated):
${body.slice(0, 3000)}

Is this email about the compensation (salary, raises, bonuses, benefits), job performance, role or reporting structure, hiring or termination of CG Charitable's OWN staff or board? Answer false if it is about a partner org's employees (e.g. collecting or checking a partner's salary or headcount data). Reply with ONLY a JSON object, no prose: {"staffPersonnel": true|false}`;

  try {
    const raw = await ai.respond([{ role: "user", content: prompt }]);
    const match = raw.match(/\{[\s\S]*\}/);
    if (!match) return true;
    return (JSON.parse(match[0]) as { staffPersonnel?: boolean }).staffPersonnel !== false;
  } catch {
    return true;
  }
}

export async function classifyEmail(
  email: Pick<ParsedMessage, "from" | "to" | "cc" | "subject" | "textBody">,
  ctx: ClassifyContext,
): Promise<EmailClassification> {
  const participants = [
    ...extractEmails(email.from),
    ...extractEmails(email.to),
    ...extractEmails(email.cc),
  ];
  const externalDomains = [...new Set(participants.map(domainOf).filter((d) => d !== ctx.internalDomain))];
  const allInternal = externalDomains.length === 0;
  const docProvenance: DocProvenance = allInternal ? "CG_INTERNAL" : "ORG_SUBMITTED";

  const partnerDomains = externalDomains.filter((d) => ctx.domainMap.has(d));
  if (
    sensitiveEmailReason(email, partnerDomains) ||
    (!partnerDomains.length && (await isStaffPersonnelEmail(email.subject, email.textBody)))
  ) {
    return { ingest: false, orgGovId: null, orgName: null, categories: [], docProvenance };
  }

  const haystack = `${email.subject}\n${email.textBody}`;
  const categories = classifyCategories(haystack);

  // (a) Domain-based org resolution — high confidence.
  for (const domain of externalDomains) {
    const govId = ctx.domainMap.get(domain);
    if (govId) {
      return {
        ingest: true,
        orgGovId: govId,
        orgName: ctx.orgNameByGovId.get(govId) ?? null,
        categories: [...new Set([...categories, "CORRESPONDENCE" as Category])],
        docProvenance,
      };
    }
  }

  // (b) Fuzzy name match against subject+body.
  const nameMatch = matchOrg(email.subject, ctx.orgIndex) ?? matchOrg(haystack, ctx.orgIndex);
  if (nameMatch) {
    return {
      ingest: true,
      orgGovId: nameMatch.govId,
      orgName: ctx.orgNameByGovId.get(nameMatch.govId) ?? nameMatch.name,
      categories: [...new Set([...categories, "CORRESPONDENCE" as Category])],
      docProvenance,
    };
  }

  // (c) No org resolved but a topic hit exists — bounded LLM fallback.
  if (categories.length > 0) {
    const orgs = ctx.orgIndex.orgs.map((o) => o.ref);
    const { relevant, orgName } = await llmConfirmAmbiguous(email.subject, email.textBody, orgs);
    if (relevant) {
      let resolved = orgName ? orgs.find((o) => o.name === orgName) : null;
      // The model picks from the partner list and will happily choose a lookalike (a
      // different Tanzanian girls' education NGO became "CORE Tanzania"). Only accept its
      // pick when the org is actually named in the email; otherwise leave the org unset
      // — a wrong govId is worse than a missing one (see matchOrg).
      if (resolved && !normalizeWords(haystack).includes(normalizeWords(resolved.name))) resolved = null;
      return {
        ingest: true,
        orgGovId: resolved?.govId ?? null,
        orgName: resolved ? (ctx.orgNameByGovId.get(resolved.govId) ?? resolved.name) : null,
        categories: [...new Set([...categories, "CORRESPONDENCE" as Category])],
        docProvenance,
      };
    }
  }

  // Neither org nor topic hit (or the LLM didn't confirm relevance) — never persisted.
  return { ingest: false, orgGovId: null, orgName: null, categories: [], docProvenance };
}

export { buildOrgIndex };

/**
 * Whether a meeting summary covers anything that must stay out of the knowledge base.
 * Asked for every summary (they're few), and errs toward excluding when the model's reply
 * can't be read — a meeting is often a mix of routine and sensitive items.
 */
async function isSensitiveMeeting(subject: string, body: string): Promise<boolean> {
  const ai = createClassifierAI();
  const prompt = `CG Charitable is a small grant-making foundation. This is an automatic summary of one of its meetings.

Subject: ${subject}
Summary (may be truncated):
${body.slice(0, 6000)}

Does this meeting discuss any sensitive topic: the compensation, benefits, job performance, hiring, termination or reporting structure of CG Charitable's own staff or board; anyone's health, medical, family or other personal matters; immigration or visas; legal disputes; or passwords/account credentials? Routine discussion of partner orgs, grants, finances, travel logistics or projects is NOT sensitive. Reply with ONLY a JSON object, no prose: {"sensitive": true|false}`;

  try {
    const raw = await ai.respond([{ role: "user", content: prompt }]);
    const match = raw.match(/\{[\s\S]*\}/);
    if (!match) return true;
    return (JSON.parse(match[0]) as { sensitive?: boolean }).sensitive !== false;
  } catch {
    return true;
  }
}

/**
 * Classifies a Zoom meeting summary. Kept unless it trips the staff-personnel rules or the
 * sensitive-meeting check. Always CG_INTERNAL MEETING_NOTES; tagged with an org only when
 * the meeting title names one — a team meeting's body mentions many orgs in passing.
 */
export async function classifyMeetingSummary(
  email: Pick<ParsedMessage, "from" | "to" | "cc" | "subject" | "textBody">,
  ctx: ClassifyContext,
): Promise<EmailClassification> {
  const docProvenance: DocProvenance = "CG_INTERNAL";
  if (sensitiveEmailReason(email) || (await isSensitiveMeeting(email.subject, email.textBody))) {
    return { ingest: false, orgGovId: null, orgName: null, categories: [], docProvenance };
  }
  const title = email.subject.replace(/^\s*meeting summary for\s+/i, "");
  const org = matchOrg(title, ctx.orgIndex);
  // Not classifyCategories: a long recap touches most topic keywords in passing.
  return {
    ingest: true,
    orgGovId: org?.govId ?? null,
    orgName: org ? (ctx.orgNameByGovId.get(org.govId) ?? org.name) : null,
    categories: ["MEETING_NOTES"],
    docProvenance,
  };
}
