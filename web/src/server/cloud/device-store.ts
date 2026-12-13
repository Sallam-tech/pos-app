import "server-only";
import { mkdirSync, readdirSync, rmSync } from "node:fs";
import path from "node:path";
import { storage } from "../backup/storage";

export interface DeviceRecord {
  readonly refreshToken: string;
  readonly shopName: string;
  readonly label: string;
  readonly projectHost: string;
  readonly connectedAtMs: number;
  readonly pendingClaim?: true;
}
const slotName = /^slot-[0-9]{8}$/;

/**
 * Keeps the shop computer's cloud session token sealed to this Windows user (DPAPI, the same protected store the
 * backup keys use). The protected store publishes each record once and never overwrites it, so every saved token
 * goes into a NEW numbered slot, and only the previous one is kept. A half-written slot is ignored on load.
 */
export function createDeviceStore(directory: string) {
  let tail: Promise<unknown> = Promise.resolve();
  const slots = () => { try { return readdirSync(directory).filter(n => slotName.test(n)).sort(); } catch { return []; } };
  const valid = (v: unknown): v is DeviceRecord => {
    const r = v as DeviceRecord;
    return !!r && typeof r.refreshToken === "string" && r.refreshToken.length > 0 && r.refreshToken.length < 4096
      && typeof r.shopName === "string" && r.shopName.length <= 200 && typeof r.label === "string" && r.label.length <= 80
      && typeof r.projectHost === "string" && Number.isSafeInteger(r.connectedAtMs)
      && (r.pendingClaim === undefined || r.pendingClaim === true);
  };
  const store = {
    async load(): Promise<DeviceRecord | undefined> {
      for (const name of slots().reverse()) {
        try {
          const encoded = await storage(path.join(directory, name), "unseal-record");
          if (typeof encoded !== "string") continue;
          const record: unknown = JSON.parse(Buffer.from(encoded, "base64").toString("utf8"));
          if (valid(record)) return record;
        } catch { /* a half-written slot: try the previous one */ }
      }
      return undefined;
    },
    save(record: DeviceRecord): Promise<void> {
      // Saves run one after another so two rotations can never claim the same slot number.
      const run = tail.then(() => write(record), () => write(record));
      tail = run.catch(() => undefined);
      return run;
    },
    async clear(): Promise<void> {
      await tail;
      for (const name of slots()) { try { rmSync(path.join(directory, name), { recursive: true, force: true }); } catch { /* retried on the next clear */ } }
    },
  };
  return store;
  async function write(record: DeviceRecord): Promise<void> {
      const existing = slots(), next = existing.length ? Number(existing[existing.length - 1].slice(5)) + 1 : 1;
      const slot = path.join(directory, "slot-" + String(next).padStart(8, "0"));
      mkdirSync(slot);
      await storage(slot, "initialize");
      const payload = Buffer.from(JSON.stringify(record), "utf8");
      try { await storage(slot, "seal-record", { value: payload.toString("base64") }); } finally { payload.fill(0); }
      // Keep only the new slot and the one before it; anything older (including leftovers a busy file kept) goes now.
      for (const old of slots().slice(0, -2)) { try { rmSync(path.join(directory, old), { recursive: true, force: true }); } catch { /* removed on a later save */ } }
  }
}
export type DeviceStore = ReturnType<typeof createDeviceStore>;
