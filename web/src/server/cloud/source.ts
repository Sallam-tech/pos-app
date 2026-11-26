import "server-only";
import { createRequire } from "node:module";
import type { DatabaseOptions } from "../db/location";
import { resolveDatabaseLocation } from "../db/location";
import { validateReviewedSchema } from "../db/validate-schema";

export type CloudValue = string | bigint | Uint8Array | null;
export type CloudRow = Readonly<Record<string, CloudValue>>;
// Same shape as the reviewed report readers, so existing read code can run on it unchanged.
export interface CloudReader {
  get(sql: string, values?: readonly unknown[]): Promise<CloudRow | undefined>;
  all(sql: string, values?: readonly unknown[]): Promise<CloudRow[]>;
}
export interface CloudSource {
  /** One consistent read snapshot. Never blocks the shop's writers (WAL), never writes. */
  read<T>(work: (reader: CloudReader) => Promise<T>): Promise<T>;
  close(): void;
}

interface Statement {
  get(...values: unknown[]): CloudRow | undefined;
  all(...values: unknown[]): CloudRow[];
}
interface NativeDatabase {
  prepare(sql: string): Statement;
  exec(sql: string): void;
  pragma(sql: string, options?: { simple: boolean }): unknown;
  defaultSafeIntegers(enabled: boolean): void;
  close(): void;
}
const Driver = createRequire(import.meta.url)("better-sqlite3") as new (
  filename: string, options: { readonly: boolean; fileMustExist: boolean; timeout: number },
) => NativeDatabase;

export class CloudSourceUnavailable extends Error {
  constructor() { super("The shop database cannot be read for cloud sync."); this.name = "CloudSourceUnavailable"; }
}

/**
 * The sync observer's own read-only connection to the shop database (the backup worker uses the same approach).
 * It refuses any database that is not exactly the reviewed schema 41.
 */
export async function openCloudSource(database: DatabaseOptions): Promise<CloudSource> {
  let db: NativeDatabase;
  try {
    const filename = resolveDatabaseLocation({ ...database, create: false }).filename;
    db = new Driver(filename, { readonly: true, fileMustExist: true, timeout: 5000 });
    db.defaultSafeIntegers(true);
    db.pragma("query_only = ON");
  } catch { throw new CloudSourceUnavailable(); }
  let closed = false;
  let tail: Promise<unknown> = Promise.resolve();
  const reader: CloudReader = {
    get: async (sql, values = []) => db.prepare(sql).get(...values),
    all: async (sql, values = []) => db.prepare(sql).all(...values),
  };
  const source: CloudSource = {
    read<T>(work: (r: CloudReader) => Promise<T>): Promise<T> {
      const run = async () => {
        if (closed) throw new CloudSourceUnavailable();
        db.exec("BEGIN");
        try { return await work(reader); } finally { try { db.exec("COMMIT"); } catch { /* connection already closed */ } }
      };
      const result = tail.then(run, run);
      tail = result.catch(() => undefined);
      return result;
    },
    close() { closed = true; void tail.finally(() => { try { db.close(); } catch { /* already closed */ } }); },
  };
  try {
    const ok = await source.read(async r => (await validateReviewedSchema(r as never, 41)).ok);
    if (!ok) throw new CloudSourceUnavailable();
  } catch (error) { source.close(); throw error instanceof CloudSourceUnavailable ? error : new CloudSourceUnavailable(); }
  return source;
}
