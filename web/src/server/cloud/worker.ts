import "server-only";
import { mkdirSync } from "node:fs";
import type { DatabaseOptions } from "../db/location";
import { CloudError, createCloudClient, type CloudClient } from "./client";
import { createDeviceStore, type DeviceRecord } from "./device-store";
import { createPublisher, type Publisher } from "./publisher";
import { readShopCloudConfig, type ShopCloudConfig } from "./production-link";
import { openCloudSource, type CloudSource } from "./source";
import { createSyncStateStore } from "./sync-state";
import { openHashStore, type HashStore } from "./hash-store";

export type CloudSyncState = "NOT_CONFIGURED" | "NOT_CONNECTED" | "BUILDING" | "CONNECTED" | "WAITING" | "RECONNECT_NEEDED" | "PAUSED";
export interface CloudSyncStatus {
  readonly state: CloudSyncState;
  readonly configured: boolean;
  readonly connected: boolean;
  readonly shopName: string | null;
  readonly computerName: string | null;
  readonly lastSyncedAtMs: string | null;   // when the shop last gave the cloud new data
  readonly lastCheckedAtMs: string | null;
  readonly dataAsOf: string | null;         // the shop time the owner's copy reflects
  readonly changesWaiting: boolean;
  readonly buildingStage: string | null;
  readonly error: string | null;
  readonly lastFullCheckAtMs: string | null;  // when the whole cloud copy was last proven equal to the shop
}
export class CloudSyncRejected extends Error {
  constructor(readonly code: "NOT_CONFIGURED" | "INVALID_CODE" | "UNAVAILABLE") { super("Cloud sync unavailable."); this.name = "CloudSyncRejected"; }
}
const CODE = /^[0-9a-f]{20}$/;
export const cleanConnectCode = (value: unknown): string => {
  const code = typeof value === "string" ? value.replace(/[\s-]/g, "").toLowerCase() : "";
  if (!CODE.test(code)) throw new CloudSyncRejected("INVALID_CODE");
  return code;
};

/**
 * Owns the shop's cloud connection. It never holds a gateway, session, password or business-write handle: Admin
 * authority is checked by the HTTP layer before connect/disconnect, and the publisher only reads the shop database.
 */
export async function startCloudSync(options: {
  directory: string; database: DatabaseOptions; ownership?: { assertHeld(): void };
  config?: ShopCloudConfig; fetcher?: typeof fetch; intervalMs?: number;
}) {
  mkdirSync(options.directory, { recursive: true });
  const devices = createDeviceStore(options.directory), store = createSyncStateStore(options.directory);
  const config = options.config ?? readShopCloudConfig();
  let record: DeviceRecord | undefined = config ? await devices.load() : undefined;
  let hashes: HashStore | undefined;
  let client: CloudClient | undefined, source: CloudSource | undefined, publisher: Publisher | undefined;
  let stopping = false, unavailable = false;
  let flight: Promise<unknown> = Promise.resolve();

  async function activate(rec: DeviceRecord): Promise<void> {
    if (!config) throw new CloudSyncRejected("NOT_CONFIGURED");
    const next = createCloudClient(config, options.fetcher);
    next.use(rec.refreshToken, async token => { record = { ...(record ?? rec), refreshToken: token }; await devices.save(record); });
    try { source = await openCloudSource(options.database); } catch { unavailable = true; throw new CloudSyncRejected("UNAVAILABLE"); }
    unavailable = false;
    client = next;
    hashes = openHashStore(options.directory);
    publisher = createPublisher({ source, client: next, store, hashes });
  }
  function deactivate() {
    try { hashes?.close(); } catch { /* already closed */ } hashes = undefined;
    client?.forget(); client = undefined; publisher = undefined;
    try { source?.close(); } catch { /* already closed */ } source = undefined;
  }
  function forgetHashes() { try { const h = openHashStore(options.directory); h.clear(); h.close(); } catch { /* rebuilt on next connect */ } }
  if (record) { try { await activate(record); } catch { /* shown as "paused"; the shop itself is unaffected */ } }

  function pulse(): Promise<unknown> {
    if (stopping || !publisher) return Promise.resolve();
    try { options.ownership?.assertHeld(); } catch { return Promise.resolve(); }
    return publisher.run();
  }
  const timer = setInterval(() => { flight = flight.then(pulse, pulse); }, options.intervalMs ?? 30000);
  timer.unref();
  if (publisher) flight = pulse();

  function status(): CloudSyncStatus {
    const base = { configured: !!config, connected: !!record, shopName: record?.shopName || null, computerName: record?.label ?? null };
    const idle = { lastSyncedAtMs: null, lastCheckedAtMs: null, dataAsOf: null, changesWaiting: false, buildingStage: null, error: null, lastFullCheckAtMs: null };
    if (!config) return { ...base, ...idle, state: "NOT_CONFIGURED" };
    if (!record) return { ...base, ...idle, state: "NOT_CONNECTED" };
    if (!publisher) return { ...base, ...idle, state: unavailable ? "PAUSED" : "RECONNECT_NEEDED", error: unavailable ? "SOURCE" : null };
    const s = publisher.status();
    const authLost = s.lastError === "AUTH" || s.lastError === "FORBIDDEN";
    const state: CloudSyncState = authLost ? "RECONNECT_NEEDED" : s.lastError === "SOURCE" || s.lastError === "BAD" ? "PAUSED"
      : s.lastError ? "WAITING" : s.phase === "REBUILD" || s.phase === null ? "BUILDING" : "CONNECTED";
    return {
      ...base, state,
      lastSyncedAtMs: s.lastSuccessMs === null ? null : String(s.lastSuccessMs),
      lastCheckedAtMs: s.lastCheckedMs === null ? null : String(s.lastCheckedMs),
      dataAsOf: s.lastAsOf, changesWaiting: s.waitingBatch,
      buildingStage: s.phase === "REBUILD" ? "Sending the first full copy" : null, error: s.lastError ?? null,
      lastFullCheckAtMs: s.lastCheckMs === null ? null : String(s.lastCheckMs),
    };
  }

  return Object.freeze({
    status,
    /** Binds this computer to the owner's shop with a one-time code. Replaces any earlier connection. */
    async connect(code: unknown, label: unknown): Promise<CloudSyncStatus> {
      if (stopping) throw new CloudSyncRejected("UNAVAILABLE");
      if (!config) throw new CloudSyncRejected("NOT_CONFIGURED");
      const clean = cleanConnectCode(code);
      const name = typeof label === "string" && label.trim() ? label.trim().slice(0, 60) : "Shop computer";
      await flight.catch(() => undefined);
      deactivate(); store.clear(); forgetHashes(); await devices.clear(); record = undefined;
      const enrolling = createCloudClient(config, options.fetcher);
      let latest = "";
      const meta = { shopName: "", label: name, projectHost: config.projectHost, connectedAtMs: Date.now() };
      try {
        const result = await enrolling.enroll(clean, name, async token => { latest = token; await devices.save({ ...meta, refreshToken: token }); });
        meta.shopName = result.shopName;
        await devices.save({ ...meta, refreshToken: latest });
        record = await devices.load();
        enrolling.forget();
        if (!record) throw new CloudSyncRejected("UNAVAILABLE");
        await activate(record);
      } catch (error) {
        enrolling.forget(); deactivate(); record = undefined; store.clear(); await devices.clear();
        if (error instanceof CloudSyncRejected) throw error;
        // A wrong, used or expired code, a refused session and a network failure all look the same to the caller.
        throw new CloudSyncRejected(error instanceof CloudError && error.kind === "NETWORK" ? "UNAVAILABLE" : "INVALID_CODE");
      }
      flight = flight.then(pulse, pulse);
      return status();
    },
    async disconnect(): Promise<CloudSyncStatus> {
      await flight.catch(() => undefined);
      deactivate(); store.clear(); forgetHashes(); await devices.clear(); record = undefined;
      return status();
    },
    async syncNow(): Promise<CloudSyncStatus> {
      if (!publisher) return status();
      flight = flight.then(pulse, pulse);   // runs in the background; callers poll status() while it works
      return status();
    },
    async stop(): Promise<void> {
      stopping = true; clearInterval(timer);
      await flight.catch(() => undefined);
      deactivate();
    },
  });
}
export type CloudSync = Awaited<ReturnType<typeof startCloudSync>>;
