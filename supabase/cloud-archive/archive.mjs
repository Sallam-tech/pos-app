import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, createWriteStream, readFileSync } from "node:fs";
import { mkdtemp, rmdir, unlink } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual, promisify } from "node:util";

const require = createRequire(new URL("../../web/package.json", import.meta.url));
const { Client } = require("pg");
const { Encrypter, Decrypter } = await import(pathToFileURL(require.resolve("age-encryption")).href);
const exec = promisify(execFile);
const schemas = ["pos", "pos_shared"];
const format = "shop-pos-pg-backup-v1";
const maxHeader = 4 * 1024 * 1024;
const idPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const shaPattern = /^[0-9a-f]{64}$/;

export function databaseConfig(connectionString, certificateFile) {
  const url = new URL(connectionString);
  if (!["postgres:", "postgresql:"].includes(url.protocol) || !url.hostname || !url.username || url.hash ||
      [...url.searchParams.keys()].some(key => key !== "sslmode")) throw Error("Invalid backup database connection.");
  const host = url.hostname.replace(/^\[|\]$/g, "");
  const loopback = ["localhost", "127.0.0.1", "::1"].includes(host);
  const plain = loopback && url.searchParams.get("sslmode") === "disable";
  if (url.searchParams.has("sslmode") && !plain && url.searchParams.get("sslmode") !== "verify-full") {
    throw Error("Backup database connections require verified TLS outside local restore tests.");
  }
  const database = decodeURIComponent(url.pathname.slice(1));
  if (!database || database.includes("/") || database.includes("\0")) throw Error("Choose a backup database explicitly.");
  const ssl = plain ? false : {
    rejectUnauthorized: true,
    ...(certificateFile ? { ca: readFileSync(certificateFile, "utf8") } : {}),
  };
  return {
    host, loopback, port: Number(url.port || 5432), database,
    user: decodeURIComponent(url.username), password: decodeURIComponent(url.password),
    ssl, certificateFile, connectionTimeoutMillis: 10000,
  };
}

async function withDatabase(config, work) {
  const client = new Client(config);
  try { await client.connect(); return await work(client); }
  finally { await client.end(); }
}

function tool(name, bin) {
  if (!bin) return name;
  return path.join(bin, name + (process.platform === "win32" ? ".exe" : ""));
}

function toolEnv(config) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^PG/i.test(name)));
  return {
    ...env, PGHOST: config.host, PGPORT: String(config.port), PGDATABASE: config.database,
    PGUSER: config.user, PGPASSWORD: config.password, PGCONNECT_TIMEOUT: "10",
    PGSSLMODE: config.ssl ? "verify-full" : "disable", PGSSLROOTCERT: config.ssl ? config.certificateFile || "system" : "",
  };
}

const ident = value => '"' + value.replaceAll('"', '""') + '"';
const tableName = (schema, table) => ident(schema) + "." + ident(table);

async function tables(client) {
  return (await client.query(`select schemaname as schema, tablename as name from pg_tables
    where schemaname = any($1) order by schemaname collate "C", tablename collate "C"`, [schemas])).rows;
}

async function foreignKeys(client) {
  return (await client.query(`select child_ns.nspname as schema, child.relname as name,
      parent_ns.nspname as target_schema, parent.relname as target_name,
      array_agg(ca.attname::text order by key.position) as columns,
      array_agg(pa.attname::text order by key.position) as target_columns
    from pg_constraint f join pg_class child on child.oid=f.conrelid
    join pg_namespace child_ns on child_ns.oid=child.relnamespace
    join pg_class parent on parent.oid=f.confrelid join pg_namespace parent_ns on parent_ns.oid=parent.relnamespace
    cross join lateral unnest(f.conkey, f.confkey) with ordinality as key(child_no,parent_no,position)
    join pg_attribute ca on ca.attrelid=child.oid and ca.attnum=key.child_no
    join pg_attribute pa on pa.attrelid=parent.oid and pa.attnum=key.parent_no
    where f.contype='f' and child_ns.nspname=any($1)
    group by f.oid,child_ns.nspname,child.relname,parent_ns.nspname,parent.relname`, [schemas])).rows;
}

async function snapshotSummary(client, keys) {
  const users = new Set();
  for (const key of keys.filter(row => row.target_schema === "auth")) {
    if (key.target_name !== "users" || key.target_columns.join(",") !== "id") throw Error("Unsupported account reference.");
    const column = ident(key.columns[0]);
    const { rows } = await client.query(`select distinct ${column} as id from ${tableName(key.schema, key.name)}
      where ${column} is not null`);
    for (const { id } of rows) users.add(id);
  }
  const inventory = [];
  for (const { schema, name } of await tables(client)) {
    const { rows: [summary] } = await client.query(`select count(*)::text as rows,
      encode(sha256(convert_to(coalesce(string_agg(digest, '' order by digest collate "C"), ''), 'UTF8')), 'hex') as sha256
      from (select encode(sha256(convert_to(to_jsonb(backup_row)::text, 'UTF8')), 'hex') as digest
            from ${tableName(schema, name)} as backup_row) as hashes`);
    inventory.push({ schema, name, ...summary });
  }
  const { rows: [money] } = await client.query(`select
    (select coalesce(sum(total_paisa),0)::text from pos_shared.checkouts where committed_at is not null) as sales,
    (select coalesce(sum(received_paisa),0)::text from pos_shared.sale_payments) as payments,
    (select coalesce(sum(cogs_paisa),0)::text from pos_shared.checkouts where committed_at is not null) as cost,
    (select coalesce(sum(total_paisa),0)::text from pos_shared.refunds) as refunds,
    (select coalesce(sum(expense_paisa),0)::text from pos_shared.drawer_events where kind='expense') as expenses,
    (select coalesce(sum(expected_paisa),0)::text from pos_shared.drawer_events where kind='close') as expected,
    (select coalesce(sum(variance_paisa),0)::text from pos_shared.drawer_events where kind='close') as variance,
    (select coalesce(sum(sellable_quantity),0)::text from pos_shared.products) as sellable,
    (select coalesce(sum(held_quantity),0)::text from pos_shared.products) as held`);
  return { users: [...users].sort(), tables: inventory, money };
}

async function hashFile(filename) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(filename)) hash.update(chunk);
  return hash.digest("hex");
}

export async function makeBackup(config, { recipient, archive, bin }) {
  const encrypter = new Encrypter();
  encrypter.addRecipient(recipient);
  return withDatabase(config, async client => {
    await client.query("begin isolation level repeatable read read only");
    try {
      await client.query("set local time zone 'UTC'");
      const { rows: [state] } = await client.query(`select pg_export_snapshot() as snapshot,
        to_char(transaction_timestamp(), 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as captured`);
      const capturedAt = state.captured;
      const summary = await snapshotSummary(client, await foreignKeys(client));
      const metadata = Buffer.from(JSON.stringify({ format, capturedAt, summary }));
      if (metadata.length > maxHeader) throw Error("Backup metadata exceeds the archive format.");
      const length = Buffer.alloc(4);
      length.writeUInt32BE(metadata.length);
      const pgDump = spawn(tool("pg_dump", bin), [
        "--no-password", "--format=custom", "--data-only", "--no-owner", "--no-privileges", "--enable-row-security",
        "--strict-names", "--schema=pos", "--schema=pos_shared", "--lock-wait-timeout=10000", "--snapshot=" + state.snapshot,
      ], { env: toolEnv(config), windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
      let diagnostic = "";
      pgDump.stderr.setEncoding("utf8");
      pgDump.stderr.on("data", chunk => { diagnostic = (diagnostic + chunk).slice(-4096); });
      const finished = new Promise(resolve => {
        pgDump.once("error", error => resolve(error));
        pgDump.once("close", code => resolve(code === 0 ? null : diagnostic.trim() || `Exit code ${code}`));
      });
      const input = Readable.from((async function* () {
        yield length;
        yield metadata;
        yield* pgDump.stdout;
        const failure = await finished;
        if (failure) throw Error("PostgreSQL backup export failed.", { cause: failure });
      })());
      let created = false;
      try {
        const encrypted = await encrypter.encrypt(Readable.toWeb(input));
        const output = createWriteStream(archive, { flags: "wx", mode: 0o600 });
        output.once("open", () => { created = true; });
        await pipeline(Readable.fromWeb(encrypted), output);
        return { capturedAt, sha256: await hashFile(archive) };
      } catch (error) {
        if (created) await unlink(archive).catch(() => {});
        throw error;
      } finally {
        pgDump.kill();
        await finished;
      }
    } finally {
      await client.query("rollback");
    }
  });
}

async function decryptDump(archive, dump, identity) {
  const decrypter = new Decrypter();
  decrypter.addIdentity(identity);
  const plaintext = Readable.fromWeb(await decrypter.decrypt(Readable.toWeb(createReadStream(archive))));
  let header = Buffer.alloc(0), length, metadata;
  async function* payload() {
    for await (const chunk of plaintext) {
      if (metadata) { yield chunk; continue; }
      header = Buffer.concat([header, chunk]);
      if (header.length < 4) continue;
      length ??= header.readUInt32BE();
      if (length < 1 || length > maxHeader) throw Error("Invalid backup header.");
      if (header.length < length + 4) continue;
      metadata = JSON.parse(header.subarray(4, length + 4).toString());
      if (metadata?.format !== format || !Array.isArray(metadata.summary?.users) ||
          !metadata.summary.users.every(user => typeof user === "string" && idPattern.test(user))) {
        throw Error("Unrecognised backup format.");
      }
      yield header.subarray(length + 4);
      header = null;
    }
    if (!metadata) throw Error("Backup archive is incomplete.");
  }
  await pipeline(Readable.from(payload()), createWriteStream(dump, { flags: "wx", mode: 0o600 }));
  return metadata;
}

async function verifyForeignKeys(client, keys) {
  for (const key of keys) {
    const source = tableName(key.schema, key.name), target = tableName(key.target_schema, key.target_name);
    const present = key.columns.map(column => "r." + ident(column) + " is not null").join(" and ");
    const linked = key.columns.map((column, index) => "r." + ident(column) + " = p." + ident(key.target_columns[index])).join(" and ");
    const { rows: [row] } = await client.query(`select exists(select 1 from ${source} r
      where ${present} and not exists (select 1 from ${target} p where ${linked})) as orphan`);
    if (row.orphan) throw Error("Restored backup contains a broken record reference.");
  }
}

export async function verifyRestore(config, { archive, sha256, identity, bin }) {
  if (!config.loopback || !/^pos_restore_[a-z0-9_]+$/.test(config.database)) {
    throw Error("Restore verification requires a fresh local pos_restore_ database.");
  }
  if (!shaPattern.test(sha256 ?? "") || await hashFile(archive) !== sha256) throw Error("Backup checksum does not match.");
  const directory = await mkdtemp(path.join(tmpdir(), "pos-restore-verify-"));
  const dump = path.join(directory, "snapshot.dump");
  try {
    const { summary, capturedAt } = await decryptDump(archive, dump, identity);
    return await withDatabase(config, async client => {
      const { rows: [{ locked }] } = await client.query("select pg_try_advisory_lock(hashtext('shop-pos-restore-verification')) as locked");
      if (!locked) throw Error("Restore verification is already running on this database.");
      await client.query("set time zone 'UTC'");
      const existing = await tables(client);
      if (!isDeepStrictEqual(existing, summary.tables.map(({ schema, name }) => ({ schema, name })))) {
        throw Error("Apply the archive's Shop POS migrations to the isolated database first.");
      }
      const destinations = [...existing, { schema: "auth", name: "users" }];
      for (const { schema, name } of destinations) {
        const { rows: [data] } = await client.query(`select exists(select 1 from ${tableName(schema, name)}) as present`);
        if (data.present) throw Error("The restore verification database must be empty.");
      }
      const keys = await foreignKeys(client);
      // Isolated references only. No passwords, tokens or Auth metadata were exported.
      await client.query("insert into auth.users (id) select unnest($1::uuid[])", [summary.users]);
      await exec(tool("pg_restore", bin), [
        "--no-password", "--data-only", "--no-owner", "--no-privileges",
        "--single-transaction", "--disable-triggers", "--dbname=" + config.database, dump,
      ], { env: toolEnv(config), windowsHide: true });
      await verifyForeignKeys(client, keys);
      const restored = await snapshotSummary(client, keys);
      if (!isDeepStrictEqual(restored, summary)) throw Error("Restored records or financial totals do not match the backup.");
      return { capturedAt, tablesVerified: restored.tables.length };
    });
  } finally {
    await unlink(dump).catch(error => { if (error.code !== "ENOENT") throw error; });
    await rmdir(directory);
  }
}

export const claimBackup = config => withDatabase(config, async client =>
  (await client.query("select pos_backup.claim() as request")).rows[0].request);

export const confirmBackup = (config, { id, capturedAt, artifactId, sha256 }) =>
  withDatabase(config, async client => {
    const { rows: [row] } = await client.query("select pos_backup.complete($1, $2, $3, $4) as saved", [id, capturedAt, artifactId, sha256]);
    if (!row.saved) throw Error("Backup upload confirmation no longer matches the leased request.");
  });
