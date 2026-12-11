import { tmpdir } from "node:os";
import { join } from "node:path";
import { unlink, writeFile } from "node:fs/promises";

/**
 * Extract plain text from a document buffer. MD is read as-is; PDF/DOCX/PPTX go through
 * officeparser, which only accepts a file path, so the buffer is spilled to a temp file.
 */
export async function extractText(buffer: Buffer, fileType: string): Promise<string> {
  if (fileType === "MD") {
    return buffer.toString("utf-8");
  }

  try {
    return await parseWithOfficeparser(buffer, fileType);
  } catch (err) {
    // officeparser unzips with fflate's async unzip, which inflates larger entries in a worker
    // thread; under Bun that worker fails with "undefined is not an object (evaluating
    // 'dat.length')" on some perfectly valid DOCX/XLSX/PPTX files. Re-packing the same files
    // uncompressed (stored) avoids inflating in the worker entirely, so retry once that way.
    const message = err instanceof Error ? err.message : String(err);
    if (!/dat\.length/.test(message) || fileType === "PDF") throw err;
    const { unzipSync, zipSync } = await import("fflate");
    const stored = Buffer.from(zipSync(unzipSync(new Uint8Array(buffer)), { level: 0 }));
    return parseWithOfficeparser(stored, fileType);
  }
}

async function parseWithOfficeparser(buffer: Buffer, fileType: string): Promise<string> {
  const tmpPath = join(tmpdir(), `${crypto.randomUUID()}.${fileType.toLowerCase()}`);
  await writeFile(tmpPath, buffer);
  try {
    const officeparser = await import("officeparser");
    const text = (await (await officeparser.default.parseOffice(tmpPath)).to("text")).value as string;
    // Postgres text columns reject embedded NUL bytes, which some malformed PDFs yield.
    return text.split("\0").join("");
  } finally {
    await unlink(tmpPath).catch(() => {});
  }
}
