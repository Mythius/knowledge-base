/**
 * Email attachment ingest, called from src/ingestEmails.ts for relevant emails.
 *
 * Each supported attachment becomes its own KnowledgeDocument. The same file arriving on
 * many emails is stored once: it is matched by the SHA-256 of its bytes (before any
 * extraction cost) and then by a hash of its normalized text. Every email that carried it
 * is still recorded in KnowledgeDocumentSource. Different versions of a document have
 * different content and are kept as separate documents.
 *
 * EMBEDDING IS DELIBERATELY OFF HERE. We do not use the embedding / vector-search feature,
 * so attachment chunks are written (and are full-text searchable through the searchVector
 * trigger) but never queued for "embed-chunks". See CLAUDE.md.
 *
 * SCANNED PDFs (no extractable text) can't be OCR'd on the Linux box that runs this. Once
 * their email is known to be relevant they are saved to OCR_DIR as <fileHash>.pdf and get a
 * FAILED / NEEDS_OCR row carrying the email's org and metadata. Periodically copy OCR_DIR
 * to the Windows machine and run `bun src/ocrChromeBatch.ts`, which finds the file by hash
 * and fills the row in. See CLAUDE.md.
 */

import { createHash } from "crypto";
import { extname, join } from "path";
import { mkdir } from "node:fs/promises";
import { prisma } from "../tools/prisma.ts";
import { chunkText } from "../tools/VectorTable.ts";
import { extractText } from "../tools/textExtract.ts";
import { attachmentMetadata } from "../tools/documentMetadata.ts";
import { sensitiveFileReason, sensitiveTextReason } from "../tools/sensitiveContent.ts";
import { getAttachment, type AttachmentRef, type ParsedMessage } from "../tools/gmail.ts";

const MAX_ATTACHMENT_BYTES = parseInt(process.env.GMAIL_INGEST_ATTACHMENT_MAX_MB || "25", 10) * 1024 * 1024;

/** Where scanned PDFs wait for the Windows OCR batch. Must be on a persistent volume. */
export const OCR_DIR = process.env.GMAIL_INGEST_OCR_DIR || "./uploads/needs-ocr";

const ATTACHMENT_TYPES: Record<string, "PDF" | "DOCX" | "PPTX" | "MD" | "XLSX"> = {
  ".pdf": "PDF",
  ".docx": "DOCX",
  ".pptx": "PPTX",
  ".md": "MD",
  ".xlsx": "XLSX",
};

export interface AttachmentStats {
  attachmentsCreated: number;
  attachmentsDeduped: number;
  attachmentsExcluded: number;
  attachmentsFailed: number;
  attachmentsNeedOcr: number;
}

export function newAttachmentStats(): AttachmentStats {
  return { attachmentsCreated: 0, attachmentsDeduped: 0, attachmentsExcluded: 0, attachmentsFailed: 0, attachmentsNeedOcr: 0 };
}

/** What the email's classification gives each attachment document. */
export interface AttachmentContext {
  mailbox: string;
  msg: ParsedMessage;
  parentEmailId: string | null;
  orgGovId: string | null;
  orgName: string | null;
  categories: string[];
  docProvenance: string;
  documentDate: Date | null;
  sentAt: Date | null;
  threadFields: Record<string, unknown>;
}

/** An attachment that was downloaded, is new, and passed screening — ready to be stored. */
export interface PreparedAttachment {
  ref: AttachmentRef;
  fileType: "PDF" | "DOCX" | "PPTX" | "MD" | "XLSX";
  fileHash: string;
  text: string;
  /** Scanned PDF: no text to store yet, the bytes wait in OCR_DIR for the Windows OCR batch. */
  needsOcr?: boolean;
  buffer?: Buffer;
}

const sha256 = (data: Buffer | string) => createHash("sha256").update(data).digest("hex");
const normalizedTextHash = (text: string) => sha256(text.toLowerCase().replace(/\s+/g, " ").trim());
const storageUrlFor = (mailbox: string, gmailId: string, filename: string) =>
  `gmail://${mailbox}/${gmailId}/attachment/${encodeURIComponent(filename)}`;

/** Supported types only — signature logos, calendar invites, etc. never get here. */
export function eligibleAttachments(msg: ParsedMessage): AttachmentRef[] {
  return msg.attachments.filter((a) => {
    const ext = extname(a.filename).toLowerCase();
    return ext in ATTACHMENT_TYPES && a.size <= MAX_ATTACHMENT_BYTES && !sensitiveFileReason(a.filename, a.filename);
  });
}

async function recordSource(documentId: string, mailbox: string, msg: ParsedMessage, filename: string, sentAt: Date | null): Promise<void> {
  const db = prisma as any;
  await db.knowledgeDocumentSource
    .create({ data: { documentId, mailbox, gmailId: msg.gmailId, filename, sentAt } })
    .catch((err: any) => {
      if (err?.code !== "P2002") throw err; // already recorded on a previous run
    });
}

/**
 * Download, hash and extract this message's attachments. Files already in the knowledge
 * base (by byte hash) are only recorded as an additional source and not returned. Files that
 * are sensitive or unreadable get a FAILED row so they are never re-downloaded. Never throws
 * for one bad attachment.
 */
export async function prepareAttachments(
  mailbox: string,
  msg: ParsedMessage,
  sentAt: Date | null,
  stats: AttachmentStats,
): Promise<PreparedAttachment[]> {
  const db = prisma as any;
  const prepared: PreparedAttachment[] = [];

  for (const ref of eligibleAttachments(msg)) {
    try {
      const buffer = await getAttachment(mailbox, msg.gmailId, ref.attachmentId);
      const fileHash = sha256(buffer);

      const dupe = await db.knowledgeDocument.findUnique({ where: { fileHash }, select: { id: true } });
      if (dupe) {
        await recordSource(dupe.id, mailbox, msg, ref.filename, sentAt);
        stats.attachmentsDeduped++;
        continue;
      }

      const fileType = ATTACHMENT_TYPES[extname(ref.filename).toLowerCase()];
      let text = "";
      let failure: string | null = null;
      let sensitive = false;
      try {
        text = await extractText(buffer, fileType);
        if (!text.trim()) {
          if (fileType === "PDF") {
            // Held back, not recorded yet: we don't know whether this email is relevant, and the
            // row (and the file on disk) should carry the email's org. See saveAttachments.
            prepared.push({ ref, fileType, fileHash, text: "", needsOcr: true, buffer });
            continue;
          }
          failure = "no extractable text (scanned/image-only or empty document?)";
        } else {
          const reason = sensitiveTextReason(ref.filename, text);
          if (reason) {
            failure = `excluded: sensitive content (${reason})`;
            sensitive = true;
          }
        }
      } catch (err) {
        failure = err instanceof Error ? err.message : String(err);
      }

      if (failure) {
        await db.knowledgeDocument
          .create({
            data: {
              filename: ref.filename,
              fileType,
              storageUrl: storageUrlFor(mailbox, msg.gmailId, ref.filename),
              status: "FAILED",
              errorMessage: failure,
              containsPii: sensitive,
              fileHash,
            },
          })
          .catch((err: any) => {
            if (err?.code !== "P2002") throw err;
          });
        if (sensitive) stats.attachmentsExcluded++;
        else stats.attachmentsFailed++;
        continue;
      }

      prepared.push({ ref, fileType, fileHash, text });
    } catch (err) {
      console.error(`[ingest-attachments] ${mailbox}/${msg.gmailId} "${ref.filename}": ${err instanceof Error ? err.message : err}`);
      stats.attachmentsFailed++;
    }
  }
  return prepared;
}

/** Park a scanned PDF for the Windows OCR batch: file in OCR_DIR, FAILED/NEEDS_OCR row with the email's metadata. */
async function saveForOcr(att: PreparedAttachment, ctx: AttachmentContext, stats: AttachmentStats): Promise<void> {
  const db = prisma as any;
  let created;
  try {
    created = await db.knowledgeDocument.create({
      data: {
        filename: att.ref.filename,
        fileType: att.fileType,
        storageUrl: storageUrlFor(ctx.mailbox, ctx.msg.gmailId, att.ref.filename),
        status: "FAILED",
        errorMessage: "no extractable text (scanned/image-only or empty document?)",
        processingIssue: "NEEDS_OCR",
        orgGovId: ctx.orgGovId,
        orgName: ctx.orgName,
        documentDate: ctx.documentDate,
        ...attachmentMetadata(att.ref.filename, ctx.categories),
        language: "en",
        docProvenance: ctx.docProvenance,
        fileHash: att.fileHash,
        parentEmailId: ctx.parentEmailId,
        ...ctx.threadFields,
      },
    });
  } catch (err: any) {
    if (err?.code === "P2002") {
      const winner = await db.knowledgeDocument.findUnique({ where: { fileHash: att.fileHash }, select: { id: true } });
      if (winner) await recordSource(winner.id, ctx.mailbox, ctx.msg, att.ref.filename, ctx.sentAt);
      stats.attachmentsDeduped++;
      return;
    }
    throw err;
  }
  await mkdir(OCR_DIR, { recursive: true });
  await Bun.write(join(OCR_DIR, `${att.fileHash}.pdf`), att.buffer!);
  await recordSource(created.id, ctx.mailbox, ctx.msg, att.ref.filename, ctx.sentAt);
  console.log(`[ingest-attachments] ${ctx.mailbox}: "${att.ref.filename}" is scanned — saved to ${OCR_DIR} for OCR`);
  stats.attachmentsNeedOcr++;
}

/** Store prepared attachments as documents (no embedding — see file header). */
export async function saveAttachments(
  prepared: PreparedAttachment[],
  ctx: AttachmentContext,
  stats: AttachmentStats,
): Promise<void> {
  const db = prisma as any;

  for (const att of prepared) {
    try {
      if (att.needsOcr) {
        await saveForOcr(att, ctx, stats);
        continue;
      }
      const textHash = normalizedTextHash(att.text);
      const sameText = await db.knowledgeDocument.findFirst({ where: { textHash }, select: { id: true } });
      if (sameText) {
        await recordSource(sameText.id, ctx.mailbox, ctx.msg, att.ref.filename, ctx.sentAt);
        stats.attachmentsDeduped++;
        continue;
      }

      let created;
      try {
        created = await db.knowledgeDocument.create({
          data: {
            filename: att.ref.filename,
            fileType: att.fileType,
            storageUrl: storageUrlFor(ctx.mailbox, ctx.msg.gmailId, att.ref.filename),
            rawText: att.text,
            status: "CHUNKING",
            orgGovId: ctx.orgGovId,
            orgName: ctx.orgName,
            documentDate: ctx.documentDate,
            ...attachmentMetadata(att.ref.filename, ctx.categories),
            language: "en",
            docProvenance: ctx.docProvenance,
            fileHash: att.fileHash,
            textHash,
            parentEmailId: ctx.parentEmailId,
            ...ctx.threadFields,
          },
        });
      } catch (err: any) {
        if (err?.code === "P2002") {
          // Another concurrent ingest stored these exact bytes first.
          const winner = await db.knowledgeDocument.findUnique({ where: { fileHash: att.fileHash }, select: { id: true } });
          if (winner) await recordSource(winner.id, ctx.mailbox, ctx.msg, att.ref.filename, ctx.sentAt);
          stats.attachmentsDeduped++;
          continue;
        }
        throw err;
      }

      const chunks = chunkText(att.text);
      await db.knowledgeChunk.createMany({
        data: chunks.map((content: string, index: number) => ({ documentId: created.id, chunkIndex: index, content })),
      });
      await db.knowledgeDocument.update({ where: { id: created.id }, data: { status: "READY" } });
      await recordSource(created.id, ctx.mailbox, ctx.msg, att.ref.filename, ctx.sentAt);

      console.log(`[ingest-attachments] ${ctx.mailbox}: created "${att.ref.filename}" (${ctx.orgName ?? "no org"})`);
      stats.attachmentsCreated++;
    } catch (err) {
      console.error(`[ingest-attachments] ${ctx.mailbox}/${ctx.msg.gmailId} "${att.ref.filename}": ${err instanceof Error ? err.message : err}`);
      stats.attachmentsFailed++;
    }
  }
}
