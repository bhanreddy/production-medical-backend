# Medical POS on Catalyst

The backend is linked to the `medipos` project (78544000000061006), India data center, organization 60091775419.

Production: https://medical-pos-backend-50047153591.catalystappsail.in/api

Development: https://medical-pos-backend-50047153591.development.catalystappsail.in/api

Run `npm run build:catalyst` to compile the source, install locked production dependencies, and prepare the Linux x86-64 SQLite binary for Node 24. The generated `.catalyst-build/` contains an ignored, mode-0600 AppSail configuration populated from `.env` (or `CATALYST_ENV_FILE`). Credentials are sent as AppSail environment variables; the CLI excludes this configuration from the code archive. Never commit the build directory.

Run `npm run deploy:catalyst` to upload to Catalyst Development. Promote the project in the Catalyst console to reach Production. Initial production deployment requires a configured Catalyst payment method. The application binds `X_ZOHO_CATALYST_LISTEN_PORT` and rejects requests until migrations finish.

**Production environment variables are separate.** The first promotion did not copy their values. Configure the required variables from the generated AppSail configuration in the Production environment as well, then verify the health endpoint. Never print or commit their values.

## Browser origins / CORS

Catalyst intercepts `OPTIONS` requests before AppSail and owns CORS headers on this host. Register each frontend hostname in Cloud Scale Authentication's Authorized Domains with `cors: true`, `iframe: false`, then promote the Authentication/CORS changes from Development to Production. The API requires bare hostnames and rejects wildcard entries such as `*.nexsyrus.com`. Adding the apex hostname does not authorize its subdomains. The confirmed frontend origins are `nexsyrus.com` and `nexmed.nexsyrus.com`.

Express skips its own CORS middleware when `X_ZOHO_CATALYST_LISTEN_PORT` is present, preventing duplicate `Access-Control-Allow-Origin` headers. Other hosts continue to use `ALLOWED_ORIGINS`. Verify both preflight and actual responses with an `Origin` header; an HTTP 200 alone does not prove CORS works.

## Durable state

Core cloud tables continue to use the existing Supabase PostgreSQL database. With `DURABLE_RUNTIME=postgres`, embedded workflows use a disposable in-memory SQLite working copy. Each API request acquires a PostgreSQL transaction lock, restores the last checkpoint, runs the existing workflow, and commits its changed checkpoint before releasing the HTTP response. Cloud SQL operations using the transaction wrapper and inventory projection updates join that commit. Rejected requests and failed commits discard the working copy. Private prescription originals are stored as PostgreSQL `bytea`, with existing organization authorization enforced by the document route. Migration 020 enables RLS and removes browser-role access to both storage tables.

This is a durability compatibility bridge, **not a native relational migration of the embedded engine**. Requests are serialized across replicas. Checkpoints have a 256 MiB uncompressed capacity limit, and transfer/restore cost grows with embedded data. Use load testing and migrate embedded workflows to native PostgreSQL tables before expanding to a large deployment. Supabase REST calls and external providers cannot participate in the PostgreSQL transaction. SSE connections are excluded from checkpoint locking and remain instance-local; AppSail request duration limits also apply.

Existing SQLite files or prescription directories from other machines/hosting providers are not imported by this deployment. Archive and explicitly migrate any such business records before redirecting existing users. Existing differences between cloud billing and embedded stock workflows described in `docs/RELEASE_VALIDATION.md` in the parent workspace still need workflow-specific validation.

Keep PostgreSQL backups/PITR enabled; they must include `app_runtime_checkpoints` and `app_prescription_documents`. `DURABLE_RUNTIME_KEY` names an independent embedded state; changing it starts another state rather than migrating the old one. Production uses `medical-pos`.

## Verification

Run the ordinary Jest suite with an isolated `LOCAL_DB_PATH` and a test database URL, never live mutation credentials. Run `TEST_DATABASE_URL=postgresql://...@127.0.0.1:PORT/medical_catalyst_qa npm run test:durability` against a disposable database. This checks restart persistence, concurrent replica increments, atomic rollback of SQL/checkpoints/files, and delayed HTTP success including an actual deferred-constraint commit failure.

After deployment, check `/api/health` for `status: ok` and `db.status: connected`, and confirm protected endpoints reject unauthenticated requests. A dedicated authenticated test account is needed to validate actual business workflows without touching customer records.

## Pre-Production Security & Unavailable Integrations Checklist

- **Rotate credentials & purge git history before public production launch:** Any Supabase, PostgreSQL, or JWT credentials ever committed in prior development history must be rotated and purged before customer traffic goes live.
- **SSE & Graceful Shutdown:** `SIGTERM`/`SIGINT` drains HTTP connections, closes active SSE client streams immediately (`closeAllClients()`), stops the background job worker, and closes PostgreSQL pools.
- **Unavailable External Clinical Providers:** `DefaultDrugKnowledgeProvider` returns `providerStatus: 'DISABLED_NO_KNOWLEDGE_PROVIDER'` until a licensed clinical DDI database is configured; prescription extraction OCR (`POST /api/prescriptions/:id/extract`) requires an external Anthropic API provider key. Neither should be represented as live without integration configuration.
