# Plan: Add Product fix, faster startup, scale-ready structure (desktop EXE first, web later)

## Context

The user reported four problems. The investigation confirmed three of them:

1. **Add Product locks after a save.** The form cannot be used again. The cause is confirmed in the code (see Phase A).
2. **Startup is slow and does too much.** Before the window opens, startup runs about 20 sequential PowerShell launches and `PRAGMA integrity_check` 3 to 7 times. It also builds and verifies a full encrypted backup on most launches. After startup, `integrity_check` runs every 30 seconds. The backup journal grows without limit. It is capped at 30,000 events, and at about 3 events per backup the app will refuse to start once it fills.
3. **Scalability after 1 to 2 years of data.** Indexes and keyset pagination mostly exist. The slow paths are elsewhere:
   - Full-history `sum(delta_q)` subqueries per product.
   - 24-table `count(*)` "stamps" per report request.
   - Whole-table ledger verification after writes.
   - `instr()` text search, which never uses an index.
   - N+1 receipt loading in sales history.
   - All of these are synchronous `better-sqlite3` calls on a single shared connection, so long scans block every client.
4. **The structure is not ready for a future web app.**
   - Every UI screen exists twice: a real `test-*.tsx` and a `*-preview`/`demo` mock.
   - There are 31 `tsconfig.*.json` and 36 `vitest.*.config.mts` files at `web/` root.
   - Folders are named after versions (`candidate-copy8.ts`, `restore41.ts`).
   - Windows-only pieces (DPAPI PowerShell, win32/Node24 guards) are embedded in the DB and auth layers.

**User decisions:**
- **Add Product:** auto-clear the marker after a server-confirmed save and reset the form.
- **Startup:** open the window first and run the backup in the background.
- **Delivery:** phased, with a stop for review after each phase, per AGENTS.md.

**Constraints:**
- Keep the fail-closed security design: payload check, ACL, single instance, ownership lease, one DPAPI identity check, writer admission, schema check, and certificate pinning.
- The frozen UI must not change visually.
- Historical financial invariants must stay intact.
- Update `docs/PROJECT_MEMORY.md` after each phase.

---

## Phase A: Add Product "stuck form" bug (small; first)

**Root cause:**
- `web/src/components/admin/test-product-form.tsx:39,46` disables the fieldset and the Save button while `!!saved` is true. Nothing ever clears `saved` or resets `values`.
- `web/src/lib/inventory/client.ts:112-113` leaves the recovery marker in the CONFIRMED state after a successful POST.
- `blocked` (line 47) treats any marker as blocking, and `submit` (line 93) silently returns while a marker exists.
- The marker is removed only by the easy-to-miss "Acknowledge Saved Operation" banner (`test-inventory-recovery.tsx`).

**Changes:**
- In `client.ts`, on the POST success path, call the existing `acknowledgeMarker(confirmed)` from `recovery-store.ts` after `confirmMarker`. Then publish `{marker: null, outcome: "COMMITTED", result}`.
  - This is safe because the server's committed POST body and headers have already been validated (lines 107-111), which is the same proof the banner relies on.
  - Failure, timeout and UNKNOWN paths stay unchanged: the PENDING marker still blocks new saves and still requires Resolve.
  - This applies to every inventory mutation that uses `useInventoryMutation`: create, receive, edit, reprice, adjust, status and archive.
- Update the comment in `recovery-store.ts:68-72` to say that confirmed POST success may acknowledge the marker automatically.
- In `test-product-form.tsx`:
  - On success, keep the "Saved X" message, reset `values` to empty and focus the Product Name input.
  - Remove `|| !!saved` from the disabled conditions.
  - Clear `saved` on the next edit.
- In `client.ts:93`, replace the silent `return` with `setError("Finish or resolve the previous save first.")` when the save is blocked.
- Check the other forms that use `useInventoryMutation`, in `web/src/components/admin/test-*.tsx` (receive, edit, stock correction), for the same `saved` lock pattern, and apply the same reset.

**Tests:**
- Update `web/tests/integration/inventory-recovery.test.ts`. About seven assertions (around lines 109-209) currently expect the marker to stay CONFIRMED after a normal save. Change them to expect `null`. Keep every UNKNOWN, crash and cancel assertion.
- Add a component test that saves, checks the form is reset and enabled, and saves a second product.

---

## Phase B: Startup speed (desktop)

All file references below are under `web/src/server` unless noted otherwise.

1. **Backup no longer blocks the window.** `backup/worker.ts:170`: stop awaiting the first `drain`/`pulse` before `ready`. The queue stays serialized, so recovery of interrupted jobs still runs before any new backup job.
2. **Integrity checks.**
   - Run `checkSource` (full `integrity_check`) once at boot, not 2 to 3 times. Pass the verified result from `prepareDesktopBackup` into the worker.
   - The 30-second `pulse` uses `PRAGMA quick_check`, or only lists due jobs.
   - The full `integrity_check` runs only when a backup is actually being built.
   - The gateway runs `quick_check` once, not twice (`db/connection.ts:121`, `auth/database.ts:134`).
3. **One lease, one admission.** Hold the ownership lease from `prepareDesktopBackup` (`desktop/backup-configuration.ts`) through `startLocalRuntime` (`hosting/runtime.ts:138-148`). Then `createProtectedRootWriterAdmission` runs once instead of twice.
4. **Fewer PowerShell processes.**
   - Today there are 7 DPAPI `open`, 3 `record-list` and 4 storage `check` spawns.
   - Route them through one long-lived helper session, modelled on the existing `desktop/operation-keys.ts` and `operation-keys-session.ps1`. The session reads fresh from disk on every call.
   - Within a single boot, cache the decrypted identity and the record-list result in memory. Do not cache them across boots.
   - Target: about 4 to 5 PowerShell launches on a warm boot.
5. **Run independent steps in parallel.**
   - Run `next(...).prepare()` concurrently with the operation-keys and backup setup in `hosting/runtime.ts:178-186`. Nothing is served until `listen()`.
   - In Electron (`desktop/main.cjs:16-23`), make `protectData` async instead of `spawnSync`. Run it alongside `installerGuard` and `verifyPayload`, and await all three before spawning the backend.
6. **Journal compaction.** `backup/worker.ts:90-98`: periodically fold verified journal events into a signed checkpoint file. Then startup reads the checkpoint plus the recent tail, and the 30,000-event cap can no longer stop the app from starting.
7. **Per-request overhead.**
   - `requireSchema` runs twice per data request (`auth/gateway.ts:217,227`), and each run re-hashes the protected-identity files (`bootstrap/writer-admission.ts:155`). Cache that hash per (file id, size, mtime), and invalidate the cache on any change.
   - Enable the HTTP cache for immutable `/_next/static` chunks in role windows (`desktop/main.cjs:90`). Keep `no-store` for API and HTML.

**Measure before and after.** Add timing logs, without secrets, around each startup step in `desktop/test-entry.ts`. Record cold and warm boot times in the phase report.

---

## Phase C: Data-access performance for 1 to 2 years of data

1. **Stock balances.**
   - Replace `(SELECT sum(delta_q) FROM stock_movements ...)` (`inventory/reads.ts:13-19`) with the latest balance row per product.
   - `stock_movements` already has a UNIQUE index on `(product_id, balance_version)`. Read the row with the maximum `balance_version`, using the existing index.
   - If no balance column exists, add a migration that keeps a running balance on each movement row, filled inside the same append transaction.
2. **Report stamps.** `reports/service.ts:21` runs 24 `count(*)`/`max(rowid)` queries per request. Replace them with one ledger-version counter that every write transaction bumps. The invariant stays the same: a report is invalidated when any ledger changes.
3. **Ledger verification.** `returns/ledgers.ts` and `expenses/ledgers.ts` / `invoices/ledgers.ts` scan whole tables after every write.
   - Make them incremental: verify only rows after the last verified rowid, using the existing checkpoint cache in `auth/database.ts:70-79`.
   - Run the full scan only at boot and in the background.
4. **Search.** Replace `instr(lower(...))` with an FTS5 table for products and invoices (`sales/service.ts:141,146`, `inventory/reads.ts:22`, `reports/service.ts:42`). Fill the tables with triggers. Prefix-index the invoice number.
5. **N+1 queries.**
   - Sales history (`sales/service.ts:147`): batch-load the lines, payments and movements for the 50 visible invoices in one query each.
   - Do the same for the POS catalog `load()` loop.
6. **Connection tuning.**
   - Apply the existing test-only `cache_size` and `mmap_size` pragmas (`auth/database.ts:137-141`) in production too.
   - Keep a persistent prepared-statement cache across transactions.
   - `connection.ts:148,187` currently calls `prepare` on every query.
7. **Load test.** Add a seeded volume fixture, extending `tests/helpers/reports-volume.ts` and `invoices-volume.ts`, with about 200k sale lines and 2 years of dates. Record p95 timings for POS search, sale commit, sales history page, reports and low stock. Target under 200 ms each.

---

## Phase D: Structure cleanup and a web-ready backend

1. **Target layout in `web/src`:**
   - `server/core/`: portable business services (sales, inventory, returns, expenses, cash, reports, invoices) and their SQL. These depend only on gateway and transaction interfaces.
   - `server/platform/desktop/`: DPAPI, PowerShell helpers, TLS, the Windows bootstrap, the backup storage adapter, and the win32/Node24 runtime guards.
   - `server/platform/web/`: a stub with interfaces only, for later work: key store, backup target, and session/origin policy.
   - `server/db/`: connection, migrations and schema.
   - `server/http/`: today's `hosting/*-http.ts` route handlers, mapped to core services.
   - Move the platform guards out of `db/connection.ts:101` into `platform/desktop/runtime-guard.ts`, which the desktop entry calls.
2. **Rename files named after versions** to purpose names, for example:
   - `candidate-copy8.ts` → `candidate-copy.ts`
   - `restore41.ts` → `restore.ts`
   - `imported-root41.ts` → `imported-root.ts`
   - `schema41.ts` → `schema.ts`

   Pure renames with imports updated; no logic changes.
3. **Retire the demo/preview twins.** Make pages render only the real `test-*` component. Delete `*-render.ts` flags, `components/demo/*`, `lib/admin/mock-*` and `lib/demo/*` only after confirming that no frozen-UI behaviour depends on them. Remove tests that only cover mock previews.
   - This needs owner approval at the end of Phase D: project memory treats these previews as approved.
4. **Collapse configs.** Replace the 31 tsconfigs and 36 vitest configs with:
   - `tsconfig.json` and `tsconfig.server.json`
   - `vitest.config.mts`, using Vitest `projects`: unit for jsdom, integration for node with `server-only` aliased, plus a perf project.

   Keep npm scripts such as `test:sales` that point to the matching project.
5. **Web-later path (documented only, not built):**
   - The same `core` services run behind `server/platform/web`.
   - Supabase or Postgres becomes a new DB adapter, possible because Kysely is already the query layer.
   - Normal HTTPS origins and cookie sessions are used.
   - Write this up in `docs/development/WEB_DEPLOYMENT_PATH.md`.

---

## Verification (each phase)

- Run `npm run typecheck` and `npm run lint`.
- Run unit tests with `npm test`, plus the affected integration configs, for example `npx vitest run --config vitest.inventory-recovery.config.mts`.
  - Integration tests need Node 24.22.3 because of the runtime guards. Use the bundled or patched Node for those runs.
- **Phase A:** in the desktop TEST app, add product 1, check that the form resets and is editable, then add product 2 immediately. Kill the app mid-save and check that the PENDING marker still blocks saves and that Resolve works.
- **Phase B:** compare cold and warm boot timings before and after, and count PowerShell processes, using the timing logs and Task Manager. Check that a backup still completes after the window opens and that restore still works.
- **Phase C:** run the volume fixture and compare p95 timings before and after. All financial reconciliation tests must pass unchanged.
- **Phase D:** confirm import and file moves only with a full test pass, a `next build`, and a desktop build smoke test (`desktop/backend-smoke.mjs`).
- After each phase, update `docs/PROJECT_MEMORY.md` and stop for the owner's review before starting the next phase.
