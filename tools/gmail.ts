/**
 * Gmail read access for src/ingestEmails.ts via Google Workspace domain-wide delegation —
 * a single admin-authorized service account impersonates each of the org's mailboxes
 * (no per-user OAuth consent, no app passwords). Setup:
 *   1. Create a GCP service account, enable domain-wide delegation on it.
 *   2. In Workspace Admin Console -> Security -> API Controls -> Domain-wide Delegation,
 *      authorize its numeric OAuth Client ID (NOT its email) for scope
 *      https://www.googleapis.com/auth/gmail.readonly — nothing broader.
 *   3. Save the service account's JSON key to tools/googleapi/gmail-service-account.json
 *      (already gitignored, see .gitignore's `tools/googleapi/*.json`) or set
 *      GMAIL_INGEST_SERVICE_ACCOUNT_KEY to inline JSON.
 * Propagation of the Admin Console authorization can take up to ~24h; an
 * `unauthorized_client` error right after setup is expected, not a bug.
 */

import { readFileSync } from "fs";
import { join } from "path";
import { google, type gmail_v1 } from "googleapis";
import libmime from "libmime";
import { convert } from "html-to-text";

const SCOPES = ["https://www.googleapis.com/auth/gmail.readonly"];
const DEFAULT_KEY_PATH = join(process.cwd(), "tools/googleapi/gmail-service-account.json");

interface ServiceAccountKey {
  client_email: string;
  private_key: string;
}

let cachedKey: ServiceAccountKey | null = null;

function loadServiceAccountKey(): ServiceAccountKey {
  if (cachedKey) return cachedKey;
  const raw = process.env.GMAIL_INGEST_SERVICE_ACCOUNT_KEY;
  const json = raw?.trim().startsWith("{") ? raw : readFileSync(raw || DEFAULT_KEY_PATH, "utf-8");
  cachedKey = JSON.parse(json);
  return cachedKey!;
}

function gmailClientFor(mailbox: string): gmail_v1.Gmail {
  const key = loadServiceAccountKey();
  const auth = new google.auth.JWT({
    email: key.client_email,
    key: key.private_key,
    scopes: SCOPES,
    subject: mailbox,
  });
  return google.gmail({ version: "v1", auth });
}

export interface ParsedMessage {
  gmailId: string;
  messageId: string | null; // RFC822 Message-ID header
  inReplyTo: string | null; // RFC822 In-Reply-To header
  references: string | null; // RFC822 References header (space-separated Message-IDs, root first)
  from: string;
  to: string;
  cc: string;
  subject: string;
  date: string;
  textBody: string;
  hasAttachment: boolean;
  attachments: AttachmentRef[];
}

/** A named file part of a message; bytes are fetched on demand via getAttachment. */
export interface AttachmentRef {
  filename: string;
  mimeType: string;
  size: number;
  attachmentId: string;
}

/** Thrown when a stored historyId has aged out of Gmail's retention window. */
export class HistoryIdExpiredError extends Error {
  constructor(mailbox: string) {
    super(`historyId expired/invalid for ${mailbox} — needs a fresh bounded backfill`);
    this.name = "HistoryIdExpiredError";
  }
}

function decodeHeaderValue(value: string | null | undefined): string {
  if (!value) return "";
  try {
    return libmime.decodeWords(value);
  } catch {
    return value;
  }
}

function header(headers: gmail_v1.Schema$MessagePartHeader[] | undefined, name: string): string | null {
  const h = headers?.find((h) => h.name?.toLowerCase() === name.toLowerCase());
  return h?.value ?? null;
}

function decodeBody(data: string | null | undefined): string {
  if (!data) return "";
  return Buffer.from(data, "base64url").toString("utf-8");
}

/**
 * Walk the MIME tree Gmail already parsed and return the best-effort plain-text body
 * (prefers text/plain, falls back to a stripped text/html) plus whether any part looks
 * like a real attachment (has a filename — inline images without one are ignored).
 */
function extractBody(payload: gmail_v1.Schema$MessagePart | undefined): { text: string; hasAttachment: boolean; attachments: AttachmentRef[] } {
  let plain: string | null = null;
  let html: string | null = null;
  let hasAttachment = false;
  const attachments: AttachmentRef[] = [];

  function walk(part: gmail_v1.Schema$MessagePart | undefined): void {
    if (!part) return;
    if (part.filename) hasAttachment = true;
    if (part.filename && part.body?.attachmentId) {
      attachments.push({
        filename: decodeHeaderValue(part.filename),
        mimeType: part.mimeType ?? "",
        size: part.body.size ?? 0,
        attachmentId: part.body.attachmentId,
      });
    }
    if (part.mimeType === "text/plain" && plain === null) plain = decodeBody(part.body?.data);
    else if (part.mimeType === "text/html" && html === null) html = decodeBody(part.body?.data);
    for (const child of part.parts ?? []) walk(child);
  }
  walk(payload);

  if (plain !== null) return { text: plain, hasAttachment, attachments };
  if (html !== null) {
    return { text: convert(html, { wordwrap: false }), hasAttachment, attachments };
  }
  return { text: "", hasAttachment, attachments };
}

function parseMessage(msg: gmail_v1.Schema$Message): ParsedMessage {
  const headers = msg.payload?.headers;
  const { text, hasAttachment, attachments } = extractBody(msg.payload);
  return {
    gmailId: msg.id!,
    messageId: header(headers, "Message-ID"),
    inReplyTo: header(headers, "In-Reply-To"),
    references: header(headers, "References"),
    from: decodeHeaderValue(header(headers, "From")),
    to: decodeHeaderValue(header(headers, "To")),
    cc: decodeHeaderValue(header(headers, "Cc")),
    subject: decodeHeaderValue(header(headers, "Subject")) || "(no subject)",
    date: header(headers, "Date") || "",
    textBody: text,
    hasAttachment,
    attachments,
  };
}

/** Cheap headers-only fetch for the noise-filter pass before paying for a full body fetch. */
export async function getMessageMetadata(mailbox: string, gmailId: string): Promise<gmail_v1.Schema$Message> {
  const gmail = gmailClientFor(mailbox);
  const res = await gmail.users.messages.get({
    userId: "me",
    id: gmailId,
    format: "metadata",
    metadataHeaders: [
      "From", "To", "Cc", "Subject", "Date", "Message-ID", "In-Reply-To", "References",
      "List-Id", "List-Unsubscribe", "Precedence",
    ],
  });
  return res.data;
}

/**
 * Ids of the mailbox's labels named in `names` (case-insensitive). A nested label matches
 * on any level, so "payroll" also catches "HR/Payroll".
 */
export async function findLabelIds(mailbox: string, names: string[]): Promise<Set<string>> {
  const wanted = new Set(names.map((n) => n.trim().toLowerCase()).filter(Boolean));
  if (!wanted.size) return new Set();
  const gmail = gmailClientFor(mailbox);
  const res = await gmail.users.labels.list({ userId: "me" });
  const ids = (res.data.labels ?? [])
    .filter((l) => l.id && l.name && l.name.split("/").some((part) => wanted.has(part.trim().toLowerCase())))
    .map((l) => l.id!);
  return new Set(ids);
}

/** Message ids carrying any of `labelIds` (one list call per label). */
export async function* listMessageIdsWithLabels(mailbox: string, labelIds: Iterable<string>): AsyncGenerator<string> {
  const gmail = gmailClientFor(mailbox);
  for (const labelId of labelIds) {
    let pageToken: string | undefined;
    do {
      const res = await gmail.users.messages.list({ userId: "me", labelIds: [labelId], includeSpamTrash: true, pageToken });
      for (const m of res.data.messages ?? []) if (m.id) yield m.id;
      pageToken = res.data.nextPageToken ?? undefined;
    } while (pageToken);
  }
}

export async function getMessageFull(mailbox: string, gmailId: string): Promise<ParsedMessage> {
  const gmail = gmailClientFor(mailbox);
  const res = await gmail.users.messages.get({ userId: "me", id: gmailId, format: "full" });
  return parseMessage(res.data);
}

/** Raw bytes of one attachment (needs only the gmail.readonly scope already in use). */
export async function getAttachment(mailbox: string, gmailId: string, attachmentId: string): Promise<Buffer> {
  const gmail = gmailClientFor(mailbox);
  const res = await gmail.users.messages.attachments.get({ userId: "me", messageId: gmailId, id: attachmentId });
  return Buffer.from(res.data.data ?? "", "base64url");
}

/**
 * Bounded full backfill — used on first run per mailbox, or after a historyId expires.
 * `search` is an extra Gmail search expression (e.g. `from:no-reply@zoom.us`) to narrow it.
 */
export async function* listAllMessageIds(mailbox: string, after?: Date, search?: string): AsyncGenerator<string> {
  const gmail = gmailClientFor(mailbox);
  const q = [after ? `after:${Math.floor(after.getTime() / 1000)}` : "", search ?? ""].filter(Boolean).join(" ") || undefined;
  let pageToken: string | undefined;
  do {
    const res = await gmail.users.messages.list({ userId: "me", q, pageToken, maxResults: 500 });
    for (const m of res.data.messages ?? []) if (m.id) yield m.id;
    pageToken = res.data.nextPageToken ?? undefined;
  } while (pageToken);
}

/** Incremental sync — only messages added since startHistoryId. Throws HistoryIdExpiredError on a stale cursor. */
export async function* listNewMessageIds(mailbox: string, startHistoryId: string): AsyncGenerator<string> {
  const gmail = gmailClientFor(mailbox);
  let pageToken: string | undefined;
  do {
    let res;
    try {
      res = await gmail.users.history.list({
        userId: "me",
        startHistoryId,
        historyTypes: ["messageAdded"],
        pageToken,
        maxResults: 500,
      });
    } catch (err: any) {
      if (err?.response?.status === 404) throw new HistoryIdExpiredError(mailbox);
      throw err;
    }
    for (const h of res.data.history ?? []) {
      for (const added of h.messagesAdded ?? []) {
        if (added.message?.id) yield added.message.id;
      }
    }
    pageToken = res.data.nextPageToken ?? undefined;
  } while (pageToken);
}

/** Current historyId for a mailbox — used to seed EmailSyncState after a full backfill. */
export async function getCurrentHistoryId(mailbox: string): Promise<string> {
  const gmail = gmailClientFor(mailbox);
  const res = await gmail.users.getProfile({ userId: "me" });
  return res.data.historyId!;
}
