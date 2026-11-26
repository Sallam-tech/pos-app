# Cloud sync rollout runbook (Part 4)

Date: 26 November 2026. Status: **installers built and verified; production Supabase NOT yet set up (checked 26 Nov: cloud functions missing, anonymous sign-ins off).** Every step marked OWNER needs the owner's own hands or explicit approval. No service-role key and no database password is ever needed by the apps or by Claude.

## A. Before production (already done on staging)
- Part 1 cloud tables and functions: verified on staging (`vitest run --config vitest.cloud.config.mts`, 9 tests).
- Part 2 shop publisher and Part 3 viewer: tested with a fake cloud and against staging.

## B. Production project set-up (OWNER, Supabase dashboard of the production project)
1. Reset the database password that was pasted into an earlier chat. The apps never use it.
2. Authentication: email sign-ups **off**, anonymous sign-ins **on**, TOTP MFA **on**.
3. Create the one owner user (email and a strong password) in Authentication, Users.
4. SQL editor: run `supabase/migrations/20261126000001_pos_cloud_tables.sql`, then `20261126000002_pos_cloud_functions.sql` (or `supabase db push`). Confirm both finish without errors.
5. Optional hardening, needs approval: `REVOKE EXECUTE ON FUNCTION public.rls_auto_enable() FROM anon, authenticated, public;` after confirming nothing of yours uses it.
6. Give Claude only: the project URL and the **publishable** key (never the service-role key or database password).

## C. Installers (built 26 Nov 2026, unsigned, point at production `wdmwoustjglgkjpmoslb`)
- Shop: `build/shop-1.0.0-cloud-20261126b/installers-cde59665-2ce6-4587-b14d-a1ec958f9f90/ShopPOS-1.0.0-win-x64-setup.exe`, SHA-256 `181462f34348f81e6eadb05f3eb1c38fb923f9721a768ddf86140fd7bef02659`. Release 1.0.0, same AppId and data folder as before (owner decision: rebuild as 1.0.0). Packaged smoke test PASS 8/8, including "cloud sync status is Admin-only and starts disconnected".
- Owner viewer: `build/remote-1.0.0-20261126/installers/ShopPOSRemote-1.0.0-win-x64-setup.exe`, SHA-256 `18bbe29d38c0924ea106305b455d6b17734cbd10bd0152b09fdf07313558682e`, Electron 45.4.1.
- Do NOT hand out `build/remote-staging-20261126` (staging project, older Electron).

### How they were built
- Viewer: `remote\build-remote.ps1 -ElectronDirectory D:\POS-build-tools\electron -NodeExecutable D:\POS-build-tools\node\node.exe -InnoCompiler D:\POS-build-tools\inno\ISCC.exe -CloudConfig <production cloud.json> -OutputDirectory build\remote-<date>`. `cloud.json` holds only `url` and `publishableKey`.
- Shop: a new Shop POS build that includes cloud sync. **Decision needed:** `desktop/build-shop.ps1` is locked to release `1.0.0` and data folder `ShopPOSData\1.0.0`. Either (a) rebuild as 1.0.0 and install over the existing 1.0.0 (app replaced, shop data kept, to be proved on a copy first), or (b) use the existing reviewed-update path (`build-reviewed-update.ps1`). Do not change release identity or data-folder rules without approval.
- Record SHA-256 of each installer. Both are unsigned (Windows SmartScreen warns once).

## D. Connect (OWNER, at the shop and at home)
1. Install Shop POS Remote, sign in, scan the authenticator QR, enter the 6-digit code, create the shop name.
2. Shop computer: Admin, Settings, Backup, Cloud sync. In Remote open Shop computers, press Create connect code (valid 15 minutes, works once). Enter it with the Admin password.
3. Wait for "Connected and up to date". The first copy of a large shop can take a while on slow internet; selling is not affected.

## E. Acceptance checks
- In Remote, today's Sales, Gross profit, Expenses and Net profit equal the shop's Reports page for the same day, to the paisa.
- Make one test sale at the shop: it appears in Remote within about a minute, with the stock count lower.
- Unplug the shop's internet for a few minutes, sell, reconnect: Remote shows "stale" while offline, then catches up and totals match.
- In Remote, disconnect the shop computer: the shop shows "Reconnect needed", selling continues, and a new code reconnects it.
- Check Supabase storage use is far below 500 MB (Remote does not show it yet; see Dashboard, Database).

## F. Rollback
- Disconnect in the shop's Cloud sync section, and revoke the computer in Remote. The shop database is never changed by sync, so nothing needs repairing.
- To remove the cloud copy, drop schema `pos` in the production SQL editor (OWNER decision; the shop is unaffected).

## G. Not yet built
- Daily full reconciliation of cloud against the shop database.
- Remote storage-size and quota warning.
- Encrypted cloud backup upload (Module 2).
- Offline edit queue and live tunnel (separate approval).
