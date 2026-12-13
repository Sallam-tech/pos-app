# Cloud sync rollout runbook (Part 4)

## Shared Windows app handoff

The current build runs as Shop POS on Windows. Supabase provides sign-in, the shared database and the API. Sections A–G below record the November legacy publisher and Remote viewer rollout.

1. Pull the release commit from `master` and confirm the target Supabase project in the Dashboard. Review the project's backup and restore status before changing its schema.
2. Check the target's migration history and actual schema. For a CLI-managed project, review `supabase migration list --remote` and `supabase db push --dry-run --remote` before deploying the pending files from `supabase/migrations` in timestamp order. The November migration files are the prerequisites for the December shared-counter migrations. If the November SQL was applied in the Dashboard, verify it before reconciling the CLI migration history. The Dashboard SQL Editor does not update that history. [Supabase migration guide](https://supabase.com/docs/guides/deployment/database-migrations)
3. Verify the December migrations through `20261213000006_pos_shared_backup_queue.sql` on disposable staging records. Verify that the Windows Owner screen connects to the existing shop with its email and password. Choose **Cashier sign-in** on a fresh Windows profile and sign in with the assigned cashier account while online. Shop POS registers that device automatically. The Owner can then reserve stock for that counter to support new sales during an outage. Keep the cashier signed in when reconnecting so the app can upload the queued work in the background. Check drawer history, lost counters, returned-item inspection and the encrypted backup drill below. The shared sign-in flows require a client and database with these updates. The November Remote viewer and first-publisher setup use their existing authenticator flow.
4. Keep shared checkout disabled for the live shop until the encrypted SQLite restore rehearsal and reconciliation are complete and the Owner approves the cutover. The schema migrations create the shared tables and functions. Importing the shop records and enabling the shared shop are separate steps.
5. Test the same Windows installer on two separate networks. Verify owner sign-in, reconnect replay and an in-place update using disposable local data before using it at the shop.

## Automatic encrypted backups for the shared shop

The GitHub workflow runs independently of the installed Windows app. A drawer closing queues a backup when Supabase receives it. The worker checks at minute 3 and 33 of each hour and queues the nightly backup after 02:15 Pakistan time. It takes one consistent PostgreSQL snapshot for the queued events and records success after upload. An interrupted upload can retry after its lease expires. GitHub may delay scheduled runs. The Owner screen shows the last confirmed snapshot time and the number of requests waiting. [GitHub workflow troubleshooting](https://docs.github.com/en/actions/how-tos/troubleshoot-workflows)

Archives contain the `pos` and `pos_shared` application records and use the Owner's public age recipient for encryption. The private GitHub repository retains the encrypted artifacts for 30 days by default. A counter's offline records enter these archives after that counter syncs. Supabase PITR covers a separate two-minute worst-case recovery target for cloud-confirmed data and requires its own plan and activation. The application archive drill uses temporary identity references. Use the provider's recovery process when recovering Supabase Auth accounts. [Supabase backups and PITR](https://supabase.com/docs/guides/platform/backups)

### Stage the scheduled backup

1. On the private repository, create the `shop-pos-cloud-backups` Actions environment and limit deployments to the default branch. Check Actions usage and artifact retention for the repository.
2. In the staging database, create a dedicated login with a generated password and grant it membership in `pos_backup_reader`. Save its `verify-full` direct or session-mode database URL as the environment secret `POS_BACKUP_DB_URL`. Use session mode for an IPv4 runner without a direct IPv4 endpoint. Download the database CA certificate from Supabase Database Settings and put its PEM contents in the `POS_BACKUP_CA_PEM` Actions variable. Keep the password in the secret store. [Supabase connection types](https://supabase.com/docs/guides/database/connecting-to-postgres), [Supabase SSL verification](https://supabase.com/docs/guides/platform/ssl-enforcement)
3. Generate an age recovery identity with `age-keygen` on a trusted recovery machine. Keep protected copies of its private identity outside GitHub and Supabase. Set the public `age1…` recipient in the `POS_BACKUP_RECIPIENT` Actions variable.
4. Set the repository variable `POS_CLOUD_BACKUPS_ENABLED=true` when the target and configuration are approved. For acceptance, sync a test drawer closing, run the workflow, and check that the Owner screen updates only after a successful artifact upload. Download `backup.age` and record the file SHA-256 from the successful run summary.

### Verify an isolated restore

Use a fresh local PostgreSQL database named `pos_restore_*`, a local database administrator, and the same Shop POS migrations used for the archive. Prepare the local Auth role and `auth.users` table required by those migrations, as in `supabase/tests/shared-checkout.test.mjs`, or use a fresh local Supabase database with a matching schema. Install the locked web dependencies and use `pg_restore` from the same PostgreSQL client major version as the writer. Provide the loopback URL in `POS_BACKUP_RESTORE_DB_URL`, the private identity file path in `POS_BACKUP_IDENTITY_FILE`, and the client binary directory in `POS_BACKUP_PG_BIN` if needed.

```powershell
node supabase/cloud-archive/run.mjs verify PATH_TO_BACKUP.age SHA256_FROM_RUN_SUMMARY
```

The verifier checks the archive checksum before restoring and compares every archived table's row count and digest, foreign-key relationships, financial totals and stock totals. Keep the isolated database and any downloaded archive under the recovery operator's control. Record the drill outcome with the archive ID, snapshot time and migration version.

## November legacy rollout record

Date: 26 November 2026. Status: **installers built and verified; production Supabase NOT yet set up (checked 26 Nov: cloud functions missing, anonymous sign-ins off).** Every step marked OWNER needs the owner's own hands or explicit approval. No service-role key and no database password is ever needed by the apps or by Claude.

## A. Before production (already done on staging)
- Part 1 cloud tables and functions: verified on staging (`vitest run --config vitest.cloud.config.mts`, 9 tests).
- Part 2 shop publisher and Part 3 viewer: tested with a fake cloud and against staging.

## B. Production project set-up (OWNER, Supabase dashboard of the production project)
1. Reset the database password that was pasted into an earlier chat. The apps never use it.
2. Authentication: anonymous sign-ins **on**, TOTP MFA **on**. Keep "Allow new users to sign up" **on**: Supabase also applies that switch to anonymous sign-ins, so turning it off stops every shop computer from connecting (staging works with it on). Protection comes from step 3a: only the first owner can claim the shop, and every function checks owner + MFA or a code-bound shop computer.
3. Create the one owner user (email and a strong password) in Authentication, Users.
3a. Right after step 4, sign in to Shop POS Remote as that owner and create the shop name. The first owner to do this claims the project's one shop.
4. SQL editor: run `supabase/migrations/20261126000001_pos_cloud_tables.sql`, then `20261126000002_pos_cloud_functions.sql` (or `supabase db push`). Confirm both finish without errors.
5. Optional hardening, needs approval: `REVOKE EXECUTE ON FUNCTION public.rls_auto_enable() FROM anon, authenticated, public;` after confirming nothing of yours uses it.
6. Give Claude only: the project URL and the **publishable** key (never the service-role key or database password).

## C. Installers (built 26 Nov 2026, unsigned, point at production `wdmwoustjglgkjpmoslb`)
- Shop, 26 Nov build (DELETED 27 Nov, superseded; refused to install over existing data, shows TEST wording): SHA-256 `181462f34348f81e6eadb05f3eb1c38fb923f9721a768ddf86140fd7bef02659`. Its packaged smoke test passed 8/8, including "cloud sync status is Admin-only and starts disconnected". Release stays 1.0.0 with the same AppId and data folder (owner decision).
- Shop (UPDATE-CAPABLE, supersedes the line above for new installs and updates): `build/shop-1.0.0-20261127/installers-96982828-7264-40f8-93c2-d877a628cccf/ShopPOS-1.0.0-win-x64-setup.exe`, SHA-256 `f0e965ee341856b060108842bdc05f649283a7d8f38c3646713cc5590e2f4bb9`. Client wording (no TEST). To update a shop computer: close Shop POS, run this setup. The old program is moved to `ShopPOS\1.0.0-previous`; `ShopPOSData\1.0.0` (data, passwords, keys, cloud connection) is never touched. Also installs over an uninstalled copy whose data was kept.
- Owner viewer: `build/remote-1.0.0-20261127b/installers/ShopPOSRemote-1.0.0-win-x64-setup.exe`, SHA-256 `87c4d9f76dc57188b83c3a2050ec6bb7f4b13e434586a64d81157609f34e0643`, Electron 45.4.1, same production config. Error messages now name the failed step, HTTP status and Supabase error code. Replaces the 26 Nov build (`18bbe29d...`), which showed no QR picture and could not restart an unfinished first sign-in.
- Do NOT hand out `build/remote-staging-20261126` (staging project, older Electron).

### How they were built
- Next: `node node_modules/next/dist/bin/next build` in `web` (build `N7iPKUWkV7FCphI9ouTyj`).
- Shop: `desktop\build-shop.ps1 -VerifiedNextApp web -ElectronDirectory D:\POS-build-tools\electron-45.4.1 -NodeExecutable D:\POS-build-tools\node\node.exe -NodeLicense D:\POS-build-tools\node\LICENSE.txt -InnoCompiler D:\POS-build-tools\inno-7.1.1\ISCC.exe -OutputDirectory build\shop-<name>\bundle`. Current versions compile into a new artifact directory. Use absolute input and output paths.
- Viewer: `remote\build-remote.ps1` with the same pinned Electron 45.4.1, Node and Inno, and `-CloudConfig` = a JSON file with only `url` and `publishableKey`.
- Both are unsigned (Windows SmartScreen warns once: More info, Run anyway).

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
- The shared database depends on schema `pos` for shop identity and owner access. Keep this schema and its history when rolling back the legacy viewer.

## G. Not yet built
- Daily full reconciliation of cloud against the shop database.
- Remote storage-size and quota warning.
- Encrypted backups for the legacy Remote publisher.
- Offline edit queue and live tunnel (separate approval).
