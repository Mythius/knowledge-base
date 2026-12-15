/**
 * One-off (re-runnable) backfill of documentYear + category for email attachments
 * (KnowledgeDocument rows with parentEmailId set). The email ingest path never ran the
 * filename-based classification, so these have documentYear = null and only the parent
 * email's categories.
 *
 * Deliberately NOT backfillDocumentMetadata.ts: that one rewrites orgGovId/orgName and
 * would null them on gmail:// storageUrls. This writes only documentYear and category:
 *   - documentYear only where it is currently null
 *   - category is the union of what's there and the filename classification (never removes)
 *
 * Usage:
 *   bun scripts/backfillAttachmentMetadata.ts            # dry run
 *   bun scripts/backfillAttachmentMetadata.ts --apply
 */
import { sql } from "../tools/db.ts";
import { attachmentMetadata } from "../tools/documentMetadata.ts";

const APPLY = process.argv.includes("--apply");

const rows = await sql<{ id: string; filename: string; documentYear: number | null; category: string[] }[]>`
  SELECT id, filename, "documentYear", category FROM "KnowledgeDocument" WHERE "parentEmailId" IS NOT NULL
`;

const changes = rows
  .map((r) => {
    const meta = attachmentMetadata(r.filename, r.category ?? []);
    const year = r.documentYear ?? meta.documentYear;
    const addedCats = meta.category.filter((c) => !(r.category ?? []).includes(c));
    return { r, year, category: meta.category, yearSet: r.documentYear == null && year != null, addedCats };
  })
  .filter((c) => c.yearSet || c.addedCats.length);

const tally = (xs: string[]) => [...xs.reduce((m, x) => m.set(x, (m.get(x) ?? 0) + 1), new Map<string, number>())].sort((a, b) => b[1] - a[1]);
console.log(`[attachments] ${rows.length} attachment rows; ${changes.length} would change`);
console.log(`  documentYear newly set: ${changes.filter((c) => c.yearSet).length}`);
console.log("  categories added:", tally(changes.flatMap((c) => c.addedCats)));
console.log("  year distribution:", tally(changes.filter((c) => c.yearSet).map((c) => String(c.year))));
for (const c of changes.slice(0, 15)) console.log(`   ${c.r.filename} -> year ${c.year ?? c.r.documentYear}, +[${c.addedCats}]`);

if (!APPLY) {
  console.log("[attachments] dry run only — pass --apply to write.");
} else {
  for (const c of changes) {
    await sql`UPDATE "KnowledgeDocument" SET "documentYear" = ${c.year}, category = ${c.category} WHERE id = ${c.r.id}`;
  }
  console.log(`[attachments] updated ${changes.length} rows.`);
}
process.exit(0);
