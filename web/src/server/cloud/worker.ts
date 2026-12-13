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
import { createApi } from "./owner-api";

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
  constructor(readonly code: "NOT_CONFIGURED" | "INVALID_CODE" | "UNAVAILABLE" | "PUBLISHER_EXISTS") { super("Cloud sync unavailable."); this.name = "CloudSyncRejected"; }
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
  let connectionChange: Promise<unknown> = Promise.resolve();
  function changeConnection<T>(work: () => Promise<T>) {
    const run = connectionChange.then(work);
    connectionChange = run.catch(() => undefined);
    return run;
  }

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
      : s.lastError || (record.pendingClaim && s.lastSuccessMs === null) ? "WAITING"
        : s.phase === "REBUILD" || s.phase === null ? "BUILDING" : "CONNECTED";
    return {
      ...base, state,
      lastSyncedAtMs: s.lastSuccessMs === null ? null : String(s.lastSuccessMs),
      lastCheckedAtMs: s.lastCheckedMs === null ? null : String(s.lastCheckedMs),
      dataAsOf: s.lastAsOf, changesWaiting: s.waitingBatch,
      buildingStage: s.phase === "REBUILD" ? "Sending the first full copy" : null, error: s.lastError ?? null,
      lastFullCheckAtMs: s.lastCheckMs === null ? null : String(s.lastCheckMs),
    };
  }

  function connect(code: unknown, label: unknown, firstShopName?: string) {
    return changeConnection(async () => {
      if (stopping) throw new CloudSyncRejected("UNAVAILABLE");
      if (!config) throw new CloudSyncRejected("NOT_CONFIGURED");
      if (firstShopName !== undefined && record) throw new CloudSyncRejected("PUBLISHER_EXISTS");
      const clean = cleanConnectCode(code);
      const name = typeof label === "string" && label.trim() ? label.trim().slice(0, 60) : "Shop computer";
      await flight.catch(() => undefined);
      deactivate(); store.clear(); forgetHashes(); await devices.clear(); record = undefined;
      const enrolling = createCloudClient(config, options.fetcher);
      let latest = "";
      let claimed = false;
      const meta = { shopName: firstShopName ?? "", label: name, projectHost: config.projectHost, connectedAtMs: Date.now() };
      try {
        const result = await enrolling.enroll(clean, name, async token => {
          await devices.save({ ...meta, refreshToken: token, ...(firstShopName !== undefined ? { pendingClaim: true } as const : {}) });
          latest = token;
        }, firstShopName !== undefined);
        claimed = true;
        meta.shopName = result.shopName;
        await devices.save({ ...meta, refreshToken: latest });
      } catch (error) {
        const uncertain = error instanceof CloudError && (error.kind === "NETWORK" || error.kind === "BUSY");
        if (firstShopName !== undefined && latest && (claimed || uncertain)) {
          // The claim may already be committed. Keep its device session so the publisher can
          // check its status after reconnection instead of attempting another cloud claim.
          record = await devices.load();
          if (record) {
            try { await activate(record); flight = flight.then(pulse, pulse); } catch { /* setup status shows the paused connection */ }
          }
          throw new CloudSyncRejected("UNAVAILABLE");
        }
        await devices.clear();
        if (firstShopName !== undefined && error instanceof CloudError && error.kind === "CONFLICT") throw new CloudSyncRejected("PUBLISHER_EXISTS");
        if (firstShopName !== undefined && error instanceof CloudError && error.status === 404) throw new CloudSyncRejected("NOT_CONFIGURED");
        throw new CloudSyncRejected(error instanceof CloudError && error.kind === "NETWORK" ? "UNAVAILABLE" : "INVALID_CODE");
      } finally { enrolling.forget(); }
      try {
        record = await devices.load();
        if (!record) throw new CloudSyncRejected("UNAVAILABLE");
        await activate(record);
      } catch (error) {
        deactivate();
        if (firstShopName === undefined) { record = undefined; store.clear(); await devices.clear(); }
        throw error instanceof CloudSyncRejected ? error : new CloudSyncRejected("UNAVAILABLE");
      }
      flight = flight.then(pulse, pulse);
      return status();
    });
  }

  return Object.freeze({
    status,
    ownerClient() {
      if (!config || stopping) throw new CloudSyncRejected("NOT_CONFIGURED");
      return createApi(config, { async load() { return null; }, async save() { /* Only the device session is durable. */ } }, options.fetcher);
    },
    connect,
    disconnect(): Promise<CloudSyncStatus> { return changeConnection(async () => {
      await flight.catch(() => undefined);
      deactivate(); store.clear(); forgetHashes(); await devices.clear(); record = undefined;
      return status();
    }); },
    async syncNow(): Promise<CloudSyncStatus> {
      if (!publisher) return status();
      flight = flight.then(pulse, pulse);   // runs in the background; callers poll status() while it works
      return status();
    },
    async stop(): Promise<void> {
      stopping = true; clearInterval(timer);
      await connectionChange;
      await flight.catch(() => undefined);
      deactivate();
    },
  });
}
export type CloudSync = Awaited<ReturnType<typeof startCloudSync>>;
