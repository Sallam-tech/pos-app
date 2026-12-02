# Cloud sync module: remote viewing first, then cloud backup

## Context

The Supabase project is linked, but the app only calls `GET /auth/v1/health` (`web/src/server/cloud/production-link.ts`). It has no tables, no users and no data, so the owner cannot see the shop from anywhere else. The design is already confirmed: P10 "hybrid" plus P11 backup in `docs/development/BACKEND_SQLITE_ARCHITECTURE_V1.md` §9, §11 and §13 (B12/B13). This plan implements that design in reviewable parts.

Owner decisions in this conversation (26 Nov 2026):

- **Order:** build both pieces, remote viewing first. Cloud backup is the next module, after review.
- **How changes are captured:** a **read-only sync observer**. This replaces the documented "outbox row inside every business transaction". Schema stays **41**, and no sale, return, stock, expense or closing code changes.
- **Viewer:** a separate **Windows app only** ("Shop POS Remote"), read-only, with no shop database and no selling.

Fixed rules that do not change:

- The local SQLite database stays the only source of truth.
- The shop works fully offline.
- The cloud never sells or changes stock.
- The Salesperson never sees any of this.
- No service-role key goes in any app or file.

**An honest limit:** the owner sees data up to the last moment the shop laptop had internet.

Deferred, each needing a separate approval later: the offline edit queue (product details and selling price), and the live online-mode tunnel.

## Why a read-only observer is safe here (verified in code)

- Every business ledger table in schema 41 has `BEFORE UPDATE` and `BEFORE DELETE` guards. That covers sales, sale_lines, payments, returns, refunds, dispositions, expenses and their revisions, invoice revisions, financial_events, stock_movements, product_events, daily_closings, cash tables and shop_settings_revisions.
- SQLite runs one write transaction at a time, and deleted rows are impossible, so `rowid` grows in commit order. "Rows with rowid greater than the last one sent" is therefore complete.
- Only `products` and `stock_balances` are updated in place. Both carry a `version`, so each cycle compares (id, version).
- The reports service already uses exactly this rowid/version source stamp (`stamp()` in `web/src/server/reports/service.ts`).
- The backup worker already opens its own read-only connection to the live file (`openProofDatabase` in `web/src/server/backup/snapshot.ts`). WAL mode lets that reader run without blocking sales.

## Prerequisites (owner, before Part 1 is tested)

1. **Reset the Supabase DB password**, because it was pasted in chat. The app never needs it.
2. **Create a second free Supabase project, "staging", for automated tests.** The production project is only touched at rollout.
3. **In both projects:**
   - Email signups: off.
   - Anonymous sign-ins: on. Devices use them; without a membership they can do nothing.
   - TOTP MFA: on.
   - Then create the owner user in the dashboard.
4. **Test credentials:** put the staging URL, publishable key and the test owner's email/password in git-ignored `web/.env.cloud-staging`. Never use a service-role key.

## Part 1: Cloud database, security and enrollment (Supabase)

- **New folder:** `supabase/migrations/2026112700000N_*.sql`, a Supabase CLI layout. The owner runs `supabase db push` themselves, so the DB password never reaches the agent.
- **Private schema `pos`.** It is not exposed through the API, has RLS on and allows no direct table access. It holds:
  - `shops`
  - `memberships`: OWNER or DEVICE; auth user; generation; active / revoked_at
  - `device_enrollments`: SHA-256 of a one-time code; expires in 15 min; single use
  - `sync_state`: visible generation, published_seq, last_received_at, catching_up, schema_version
  - `batches`: (shop, generation, seq) PK, hash, applied_at
  - `entities`: (shop, generation, type, id) PK, dto jsonb, version, last_seq, business_date, tombstone, plus indexes on (shop, generation, type, business_date)
- **Public RPCs.** All are `SECURITY DEFINER` with `set search_path=''`. EXECUTE is revoked from anon and public. Each one checks `auth.uid()` membership itself, and owner calls also require `aal2` (MFA):
  - `create_device_enrollment()` (owner): returns a one-time code.
  - `claim_device_enrollment(code,label)` (anonymous device user): binds the device to the shop and generation.
  - `publish_batch(generation,seq,hash,final,entities)` (device). It:
    - accepts only the next contiguous seq;
    - treats a replay with the same hash as a no-op returning the same ack, and rejects a changed hash or a gap with 409;
    - enforces a size limit (≤1 MB, ≤500 entities);
    - applies the whole batch atomically.
  - `start_generation()` / `switch_generation()` (device): a full rebuild goes into a new generation, and the owner sees it only once it is complete.
  - Owner read functions:
    - `owner_status()`
    - `owner_list(type, from_date, to_date, query, cursor)`, using keyset cursors with 50 per page
    - `owner_get(type,id)`
    - `owner_devices()`
    - `revoke_device(id)`
- **Docs:** add a dated amendment to the architecture doc §11 recording the observer decision and the deferred queue and live mode. Add `docs/development/CLOUD_SYNC_DESIGN.md` with the DTO dictionary and RPC contracts.

## Part 2: Shop publisher (shop app → cloud)

New files in `web/src/server/cloud/`. They reuse `readShopCloudConfig()` from `production-link.ts`.

- **`client.ts`:** a small fetch-based Supabase client (anonymous sign-in, token refresh, RPC) with timeouts and no new npm dependency.
- **`enrollment.ts`:** connect and disconnect.
  - Connect needs the enrollment code plus a fresh local Admin password (the existing `verifyAdminPassword` and fresh-Admin transaction pattern from `backup/worker.ts configureBackups`).
  - The device refresh token is DPAPI-sealed with the existing `storage(dir,"seal-record"|"unseal-record")` in `web/src/server/backup/storage.ts`, inside a new protected `cloud-sync/` folder in the data root.
  - A rotated refresh token is saved before the new access token is used. If it is lost, the status shows "Reconnect needed".
- **`sync-state.ts`:** a separate, rebuildable `cloud-sync/sync.sqlite3`. It holds seq, per-table rowid watermarks, sent (id, version) pairs and per-entity hashes. It is never part of the shop database. If it is lost or a restore happens, the shop does a full rebuild into a new generation.
- **`snapshot-reader.ts`:** opens a read-only connection (the `openProofDatabase` pattern) and reads inside one read transaction. It:
  - checks schema 41 and fails closed on anything else;
  - reads new ledger rows and changed product/balance versions;
  - works out which invoices, products, days, months, expenses, closings and settings are affected.
- **`projection.ts`:** owner DTOs built from that same snapshot, reusing the existing read code: `readFinancialSource` (`reports/financial.ts`), inventory `list`/`load` (`inventory/reads.ts`, `inventory/model.ts`), and the returns/expense ledger readers.
  - If a helper needs the gateway's authorized transaction, add one narrow internal read-only snapshot method. It needs no session, and it checks `total_changes()` is unchanged, the same as the reports service does.
  - DTO types:
    - `product`: name, code, size, status, normal price, buying cost, stock, threshold, stock status
    - `invoice`: lines, discounts, paid amounts, cost snapshots, returns, refunds, corrections. **Customer name and phone are left out.**
    - `day` and `month`: revenue, COGS, gross and net profit, expenses, per-product totals
    - `expense`
    - `closing`
    - `shop`: settings safe fields plus inventory overall and stock value
  - Money stays as exact paisa strings, so the cloud figures are identical to the local reports.
- **`worker.ts`:**
  - Runs every 30 s, plus "Sync now".
  - Each cycle sends one batch, and more only during catch-up, marked `catching_up`.
  - Backoff after network errors runs from 1 min to 15 min. Auth, revoke or quota errors pause it with a clear status.
  - It never holds a write lock and never blocks a sale.
  - A full digest reconciliation runs at start-up and once a day.
  - It starts in `web/src/server/hosting/runtime.ts` next to `startTestBackupWorker`, only when the device is enrolled, and stops in `close()`.
- **`web/src/server/hosting/cloud-http.ts`:** Admin-only `GET /api/admin/cloud/status` and `POST .../connect | disconnect | sync-now`, with strict validation. It is wired into the runtime dispatch chain, and Salesperson routes cannot reach it.
- **UI:** add a "Cloud sync" section to the existing Backup card (`web/src/components/settings/test-backup-card.tsx`):
  - Shows: Not connected / Connected / Last synced X ago / N changes waiting / Reconnect needed / Cloud paused.
  - Buttons: Connect, Sync now, Disconnect.
  - This is backend wiring within the frozen UI, and it gets a screenshot review.

## Part 3: "Shop POS Remote" Windows viewer

- **New folder `remote/`:** a Vite + React app using pinned versions matching `web/` and the shared `web/src/styles/tokens.css` and money helpers. Data comes only from the owner RPCs, through the same fetch client.
- **Screens, all read-only:**
  - Sign-in, with TOTP setup on first use
  - Status banner: last shop sync time, catching up, "data as of …"
  - Dashboard: today or a chosen day
  - Sales: invoice list and invoice detail
  - Products & Stock: search, Available/Low/Out filters, stock value
  - Reports: day and month
  - Expenses
  - Daily Closings
  - Devices: create a connect code, revoke a shop computer
- **Electron shell (`remote/electron/main.cjs`):**
  - `sandbox`, `contextIsolation`, no `nodeIntegration`
  - CSP `connect-src` limited to the project URL; navigation and new windows blocked
  - Session kept with `safeStorage` through one minimal IPC
- **Packaging:** `remote/build-remote.ps1` and `remote/installer-remote.iss`. Per-user, with its own AppId, and the same pinned Electron 45.4.1, Node and Inno tools.

## Part 4: Rollout (each step needs explicit owner approval)

1. The owner runs `supabase db push` on production.
2. Build the Shop POS 1.0.x and Shop POS Remote installers.
3. Owner: install Remote, sign in, set up MFA, create a code. Shop: Admin → Settings → Cloud sync → Connect.
4. Check that the cloud totals match the local reports for that day.

## Module 2 (after Module 1 review): encrypted cloud backup (B12)

- **Upload:** after the backup worker verifies an archive (already age-encrypted and signed), upload it unchanged to a private bucket at `shop-backups/{shop}/{generation}/{archiveId}`. It uses the device identity.
- **Storage policies:** the device may only INSERT to its own prefix (no update, delete or listing of others). The owner may read.
- **Verification and status:** each upload is verified by downloading it again and comparing the hash. The "Last cloud copy" status is shown separately from the sync status.
- **Retention:** within quota, only under owner-approved retention.
- **Restore:** a cloud copy is downloaded into the existing guided restore flow.
- **Files:** `web/src/server/cloud/backup-upload.ts` and a new storage migration.

## Capacity and cost (Supabase Free)

- **Limits:** 500 MB database, 1 GB storage, 5 GB egress. The project pauses after a week without activity; the shop's sync keeps it active while the shop runs.
- **Measuring:** in Part 2, measure projection size using the existing 50k-sales TEST data and report the projected years of history.
- **Warning:** the app warns at 70% of the quota and never silently drops data. Upgrading to Pro is the owner's decision if needed.

## Verification

- **Unit tests** (vitest, from Git Bash with pinned Node 24):
  - change-set detection, including mutable product/balance versions
  - DTO builders against seeded TEST databases (existing `createSalesService` / returns / expenses fixtures)
  - batching and seq numbering
  - token-rotation save order
  - backoff and pause states
- **Staging integration** (`web/tests/integration/cloud-*.test.ts`, skipped without `.env.cloud-staging`):
  - The same batch sent twice has one effect.
  - A gap or a changed hash is rejected.
  - Each of these is denied: an anonymous user without membership, a revoked device, the owner without MFA, another shop's data, and an oversized batch.
  - An enrollment code works once and only before it expires.
- **Reconciliation:** run sale → return → correction → expense → closing on a TEST database. The cloud `day`/`month`/`invoice` DTOs must equal the local reports exactly, in paisa.
- **Outage:**
  - Block the Supabase host: sales continue and the status shows changes waiting.
  - Unblock it: it catches up and the totals match.
  - Kill the worker after the RPC succeeded but before the local ack: the resend gives the same result.
  - Simulate a restore: a new generation appears, and the old pointer is not used.
- **Load:** a sync cycle on the 50k-sales TEST database has bounded time, and sale-commit latency is unchanged while sync reads.
- **Viewer:** component tests per screen, plus a manual run of the packaged app against staging (sign-in, MFA, all screens, revoke).
- **Security checks:**
  - No service-role key or DB password in the repo, payload or installers (grep).
  - The CSP and navigation blocks work.
  - Salesperson HTTP access to `/api/admin/cloud/*` is denied.
- **Desktop:** the existing desktop suite and `npm run typecheck` / scoped ESLint pass. `PROJECT_MEMORY.md` is updated after each part.

## Stop points

Stop for owner review after each of Part 1, Part 2, Part 3 and Module 2. No production Supabase change, installer distribution, commit or push without explicit approval.
