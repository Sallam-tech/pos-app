import "server-only";
import { mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";

interface Statement { get(...v: unknown[]): Record<string, unknown> | undefined; run(...v: unknown[]): unknown }
interface Native { prepare(sql: string): Statement; exec(sql: string): void; transaction<T extends (...a: never[]) => unknown>(fn: T): T; close(): void }
const Driver = createRequire(import.meta.url)("better-sqlite3") as new (filename: string) => Native;

/**
 * What the cloud is believed to hold: one SHA-256 per owner record, recorded only after the cloud acknowledged
 * the batch that carried it. It is a cache in the cloud-sync folder, never the shop database; losing it only means
 * the daily check resends records that were already correct.
 */
export function openHashStore(directory: string) {
  mkdirSync(directory, { recursive: true });
  const db = new Driver(path.join(directory, "sent-hashes.sqlite3"));
  db.exec("PRAGMA journal_mode=WAL; CREATE TABLE IF NOT EXISTS sent (generation INTEGER NOT NULL, type TEXT NOT NULL, id TEXT NOT NULL, hash TEXT NOT NULL, PRIMARY KEY (generation,type,id)) WITHOUT ROWID");
  const get = db.prepare("SELECT hash FROM sent WHERE generation=? AND type=? AND id=?");
  const put = db.prepare("INSERT INTO sent (generation,type,id,hash) VALUES (?,?,?,?) ON CONFLICT(generation,type,id) DO UPDATE SET hash=excluded.hash");
  const drop = db.prepare("DELETE FROM sent WHERE generation<>?");
  const putMany = db.transaction((generation: number, rows: { type: string; id: string; hash: string }[]) => { for (const r of rows) put.run(generation, r.type, r.id, r.hash); });
  return {
    get: (generation: number, type: string, id: string): string | undefined => get.get(generation, type, id)?.hash as string | undefined,
    record(generation: number, rows: { type: string; id: string; hash: string }[]) { putMany(generation, rows); },
    /** Keep only one generation's memory (called when a new stream starts or the old one is purged). */
    keepOnly(generation: number) { drop.run(generation); },
    clear() { db.exec("DELETE FROM sent"); },
    close() { db.close(); },
  };
}
export type HashStore = ReturnType<typeof openHashStore>;
