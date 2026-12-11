# Pathmark — Claude Context

Multi-tenant AI coaching platform for non-profits. Beneficiaries receive coaching via WhatsApp, grounded in per-org knowledge documents through a RAG pipeline.

For full architecture detail see [architecture.md](architecture.md).

---

## Stack

- **Runtime / server:** Bun + Hono
- **Database:** PostgreSQL 16 (external at `db.cgcharitable.org`) + Prisma 7
- **Vector search:** pgvector on the same PostgreSQL instance — no separate vector DB
- **Queue:** BullMQ + Redis (Docker sidecar)
- **File storage:** Cloudflare R2 (or local disk in dev)
- **Embeddings:** Voyage AI `voyage-3` via Anthropic key, or local Ollama `rjmalagon/gte-qwen2-1.5b-instruct-embed-f16`
- **AI responses:** Anthropic Claude

## Directory Layout

```
tools/          # Generic, reusable utilities (no project-specific logic)
src/routes/     # Project-specific Hono route handlers
src/workers/    # Background job workers (BullMQ)
prisma/         # schema.prisma + raw SQL migrations
workers/        # (empty — superseded by src/workers/)
```

Routes are registered in [api.ts](api.ts) via `publicRoutes()` and `privateRoutes()`. All routes added to `privateRoutes` are automatically behind the auth middleware. Import route setup functions and call them there — see the knowledge routes at the bottom of `privateRoutes` as a pattern.

## Prisma Conventions

- **Never use `@map` or `@@map`** — tables use PascalCase model names, columns use camelCase field names (matches the rest of the schema)
- Schema changes: `bunx prisma db push` (no migrations)
- Client output: `tools/generated/prisma` — import from `tools/prisma.ts` which exports `prisma`
- New models with FKs to `Organization` must add back-relations to that model or store `orgId` as a plain `Int` without a Prisma relation (current approach for knowledge models)
- Raw SQL (pgvector, etc.) goes in `prisma/migrations/` and is applied manually with psql at `/opt/homebrew/Cellar/libpq/18.4/bin/psql`
- **Declare every index in schema.prisma**, even ones a raw-SQL migration creates (use `Unsupported(...)` fields + `@@index(..., type: Gin)` where needed). `entrypoint.sh` runs `prisma db push` on every container start, which drops indexes/columns that exist only in raw SQL — that's why the HNSW index from `add_vector_embedding` and the GIN index from `add_document_metadata` are missing in production. Triggers and functions are invisible to Prisma and survive db push.
- Because of that same startup `db push`, deploy schema changes **before** applying their raw-SQL migration: new columns added to the DB ahead of the code that declares them look like drift to the old container's db push, which then refuses (data loss) and exits under `set -e`.

## Auth Pattern

Sessions are stored in Redis. The middleware attaches the session to context — retrieve it with `c.get("session") as Session`. The `session.db` field is the User DB record; `session.db.role === "ADMIN"` for admins, `session.db.organizationId` for the user's org.

## Switchable Providers (env vars)

| Var | Options | Default |
|---|---|---|
| `EMBEDDING_PROVIDER` | `voyageai` / `ollama` | `voyageai` |
| `STORAGE_PROVIDER` | `s3` / `local` | `s3` |

For local dev: set both to `ollama` / `local`. Ollama runs on a Windows machine at `OLLAMA_BASE_URL=http://10.0.0.171:11434` with `rjmalagon/gte-qwen2-1.5b-instruct-embed-f16` already pulled. Local files go to `./uploads/knowledge/`.

## Embeddings are not used

**We do not use the embedding / vector-search feature.** Don't add embedding steps to new ingest paths. Email attachment ingest ([src/ingestAttachments.ts](src/ingestAttachments.ts)) hard-codes this: chunks are written (and are full-text searchable via `searchVector`) but never queued for `embed-chunks`. The older paths (files, emails, Google Docs) still queue it, and the `embed-chunks` worker and `EMBEDDING_PROVIDER` remain for now.

## Email attachments

Attachments (PDF/DOCX/PPTX/XLSX/MD, up to `GMAIL_INGEST_ATTACHMENT_MAX_MB`, default 25) of relevant emails become their own `KnowledgeDocument`. Dedup is by `fileHash` (SHA-256 of bytes, unique) then `textHash` (normalized text); every email that carried a file is kept in `KnowledgeDocumentSource`. Different versions of a document are kept as separate documents. "See attached" emails with thin bodies are classified on the email plus attachment text. `bun src/ingestEmails.ts --attachment-backfill [days]` catches up past mail. Deploy the schema change (`db push`) before running the backfill.

**Scanned PDFs (periodic OCR).** The Linux box can't OCR. A scanned attachment on a relevant email is saved to `GMAIL_INGEST_OCR_DIR` (default `./uploads/needs-ocr`, must be a persistent volume on the server) as `<fileHash>.pdf`, with a `FAILED`/`NEEDS_OCR` row that already carries the email's org and metadata. Every so often: copy that folder to this Windows machine's `GMAIL_INGEST_OCR_DIR` (e.g. `scp -r ec2:<dir>/. ./uploads/needs-ocr/`) and run `bun src/ocrChromeBatch.ts`. For attachment rows it finds the file by hash, screens the OCR text for sensitive content, skips duplicates by text hash, and never queues embedding. Rows whose file hasn't been copied yet stay `NEEDS_OCR`. Only PDFs are handled; scanned images (jpg/png) are not ingested.

## Running

```bash
bun run index.ts                        # API server
bun src/workers/documentProcessor.ts   # Document ingestion worker (separate process)
```

## Key Files

| File | Purpose |
|---|---|
| [api.ts](api.ts) | All route registrations |
| [tools/prisma.ts](tools/prisma.ts) | Prisma client init + CRUD helpers |
| [tools/auth.ts](tools/auth.ts) | Session types, auth middleware, OAuth |
| [tools/vectorSearch.ts](tools/vectorSearch.ts) | `embedText()` + `searchChunks()` |
| [src/routes/knowledge/upload.ts](src/routes/knowledge/upload.ts) | Document upload endpoint |
| [src/routes/knowledge/curate.ts](src/routes/knowledge/curate.ts) | Chunk curation endpoints |
| [src/workers/documentProcessor.ts](src/workers/documentProcessor.ts) | Extract → chunk → embed pipeline |
| [tools/sensitiveContent.ts](tools/sensitiveContent.ts) | Rules keeping CG staff personnel data (payroll, pay, health insurance, visas, travel docs) out of every ingest path; `scripts/purgeSensitiveDocuments.ts` applies them to stored data |
| [prisma/schema.prisma](prisma/schema.prisma) | Full DB schema |
| [example-env](example-env) | All supported env vars with comments |
