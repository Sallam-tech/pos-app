import "server-only";
import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeSync } from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import type { Stage, Watermarks } from "./projection";
import { STAGES } from "./projection";

export interface Cursor { stage: Stage; after: string | null }
export interface Progress {
  generation: number;
  seq: number;
  phase: "REBUILD" | "LIVE";
  cursor: Cursor;
  watermarks: Watermarks | null;       // set when the first read of a rebuild happens
  products: Record<string, string>;    // product id -> "productVersion:balanceVersion" last published
  lastSuccessMs: number | null;
  lastAsOf: string | null;
  check?: Cursor | null;               // the daily full check in progress, if any
  lastCheckMs?: number | null;         // when the cloud copy was last proven equal to the shop
  lastCheckRepaired?: number;          // records resent by the check now running or last finished
}
export interface Pending {
  seq: number;
  hash: string;
  payload: string;
  final: boolean;
  after: Progress;                     // the progress to adopt once the cloud has acknowledged this exact batch
}
export interface SyncState extends Progress { format: "SHOP_CLOUD_SYNC_STATE_V1"; pending: Pending | null }

export const freshProgress = (generation: number): Progress => ({
  generation, seq: 0, phase: "REBUILD", cursor: { stage: "shop", after: null }, watermarks: null, products: {}, lastSuccessMs: null, lastAsOf: null,
  check: null, lastCheckMs: null, lastCheckRepaired: 0,
});

const validProgress = (p: unknown): p is Progress => {
  const v = p as Progress;
  return !!v && Number.isSafeInteger(v.generation) && Number.isSafeInteger(v.seq) && v.seq >= 0 && (v.phase === "REBUILD" || v.phase === "LIVE")
    && !!v.cursor && STAGES.includes(v.cursor.stage) && (v.cursor.after === null || typeof v.cursor.after === "string")
    && (v.watermarks === null || (typeof v.watermarks === "object" && Object.values(v.watermarks).every(x => /^[0-9]{1,19}$/.test(x))))
    && !!v.products && typeof v.products === "object"
    && (v.check === undefined || v.check === null || (STAGES.includes(v.check.stage) && (v.check.after === null || typeof v.check.after === "string")))
    && (v.lastCheckMs === undefined || v.lastCheckMs === null || Number.isSafeInteger(v.lastCheckMs));
};

/**
 * The sync memory is a rebuildable cache of "what the cloud already has". It holds no secrets and is not part of
 * the shop database. If it is missing or damaged the shop simply publishes a fresh stream and the owner keeps
 * seeing the previous complete copy until the new one is whole.
 */
export function createSyncStateStore(directory: string) {
  const file = path.join(directory, "sync-state.json");
  return {
    load(): SyncState | null {
      try {
        const v = JSON.parse(readFileSync(file, "utf8")) as SyncState;
        if (v.format !== "SHOP_CLOUD_SYNC_STATE_V1" || !validProgress(v)) return null;
        if (v.pending && (!validProgress(v.pending.after) || !Number.isSafeInteger(v.pending.seq) || !/^[0-9a-f]{64}$/.test(v.pending.hash) || typeof v.pending.payload !== "string")) return null;
        return v;
      } catch { return null; }
    },
    save(state: SyncState) {
      mkdirSync(directory, { recursive: true });
      const temporary = path.join(directory, randomUUID() + ".pending");
      const fd = openSync(temporary, "wx");
      try { writeSync(fd, JSON.stringify(state)); fsyncSync(fd); } finally { closeSync(fd); }
      renameSync(temporary, file); // atomic replace on the same volume
    },
    clear() { try { unlinkSync(file); } catch { /* nothing to clear */ } },
  };
}
export type SyncStateStore = ReturnType<typeof createSyncStateStore>;
