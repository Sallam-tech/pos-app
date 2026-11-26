import "server-only";
import { CloudError, sha256Hex, type CloudClient, type CloudErrorKind } from "./client";
import {
  MAX_ENTITIES, STAGES, buildChanges, buildOne, detectChanges, listStage, readProductVersions, readWatermarks,
  watermarksWentBackwards, type Entity, type Stage,
} from "./projection";
import { freshProgress, type Pending, type Progress, type SyncState, type SyncStateStore } from "./sync-state";
import { CloudSourceUnavailable, type CloudSource } from "./source";
import type { HashStore } from "./hash-store";

export const CHECK_EVERY_MS = 24 * 60 * 60 * 1000;
const entityHash = (e: Entity) => sha256Hex(JSON.stringify(e));

// The cloud accepts 1 MB per batch; stay well below it so slow links and retries stay cheap.
export const TARGET_BATCH_BYTES = 600_000;
const HARD_BATCH_BYTES = 950_000;

export type CycleOutcome = "IDLE" | "PUBLISHED" | "REBUILDING" | "WAITING" | "PAUSED";
export interface CycleResult { outcome: CycleOutcome; batches: number; error?: CloudErrorKind | "SOURCE" | "THROTTLED" }
export interface PublisherStatus {
  generation: number | null; seq: number; phase: "REBUILD" | "LIVE" | null; waitingBatch: boolean;
  lastSuccessMs: number | null; lastAsOf: string | null; lastCheckedMs: number | null;
  lastError: CycleResult["error"] | null; rebuilds: number;
  lastCheckMs: number | null; checking: boolean; lastCheckRepaired: number;
}

/**
 * Publishes the shop's owner records to the cloud, read-only. It never writes to the shop database and holds no
 * shop write handle. All progress is saved BEFORE a batch is sent and adopted only after the cloud acknowledges
 * that exact batch, so a crash or lost reply can only cause a harmless identical resend.
 */
export function createPublisher(options: {
  source: CloudSource; client: CloudClient; store: SyncStateStore;
  now?: () => number; restartGapMs?: number; maxBatchesPerCycle?: number;
  hashes?: HashStore; checkEveryMs?: number;
}) {
  const { source, client, store } = options;
  const now = options.now ?? Date.now;
  const gap = options.restartGapMs ?? 60_000, maxBatches = options.maxBatchesPerCycle ?? 20;
  const hashes = options.hashes, checkEvery = options.checkEveryMs ?? CHECK_EVERY_MS;
  let state: SyncState | null = store.load();
  let lastRestartMs = 0, lastCheckedMs: number | null = null, lastError: PublisherStatus["lastError"] = null, rebuilds = 0;
  let running: Promise<CycleResult> | undefined;
  const persist = (next: SyncState) => { state = next; store.save(next); };
  const fresh = (generation: number): SyncState => { hashes?.keepOnly(generation); return { format: "SHOP_CLOUD_SYNC_STATE_V1", ...freshProgress(generation), pending: null }; };

  async function restart(): Promise<void> {
    if (now() - lastRestartMs < gap) throw new CloudError("BUSY");
    const generation = await client.restartGeneration();
    lastRestartMs = now(); rebuilds++;
    persist(fresh(generation));
  }
  async function align(): Promise<void> {
    const status = await client.status();
    if (!state || state.generation !== status.generation) {
      persist(fresh(status.generation));
      if (status.publishedSeq !== 0) await restart();      // our memory was lost but the cloud already has batches
      return;
    }
    const resend = state.pending !== null && status.publishedSeq === state.pending.seq;
    if (status.publishedSeq !== state.seq && !resend) await restart();   // memory and cloud disagree: never guess
  }

  async function sendPending(): Promise<void> {
    const s = state!, p = s.pending!;
    try {
      await client.publish(s.generation, p.seq, p.hash, p.final, p.payload);
    } catch (error) {
      if (error instanceof CloudError && (error.kind === "CONFLICT" || error.kind === "BAD")) { await restart(); return; }
      throw error;
    }
    if (hashes) {
      const sent = (JSON.parse(p.payload) as { entities: Entity[] }).entities;
      hashes.record(s.generation, sent.map(e => ({ type: e.type, id: e.id, hash: entityHash(e) })));
    }
    persist({ ...p.after, format: "SHOP_CLOUD_SYNC_STATE_V1", pending: null, lastSuccessMs: now() });
    if (p.final) void purgeOld();
  }
  async function purgeOld() { try { for (let i = 0; i < 20 && (await client.purge()) > 0; i++); } catch { /* best effort; the next rebuild retries */ } }

  const advance = (stage: Stage): Stage | undefined => STAGES[STAGES.indexOf(stage) + 1];
  const makePending = (entities: Entity[], progress: Progress, seq: number, final: boolean, asOf: string, after: Partial<Progress>): Pending => {
    const payload = JSON.stringify({ asOf, schema: 41, entities });
    return { seq, hash: sha256Hex(payload), payload, final, after: { ...progress, ...after, seq, lastAsOf: asOf } };
  };

  async function rebuildBatch(): Promise<boolean> {
    const s = state!;
    const built = await source.read(async r => {
      const watermarks = s.watermarks ?? await readWatermarks(r);
      const products = s.watermarks ? s.products : await readProductVersions(r);
      let after = s.cursor.after;
      let cursorStage: Stage | undefined = s.cursor.stage;
      const entities: Entity[] = [];
      let bytes = 0, full = false;
      while (cursorStage && !full) {
        const keys = await listStage(r, cursorStage, after, 50);
        if (!keys.length) { cursorStage = advance(cursorStage); after = null; continue; }
        for (const key of keys) {
          const entity = await buildOne(r, cursorStage, key);
          if (!entity) { after = key; continue; }
          const size = Buffer.byteLength(JSON.stringify(entity));
          if (entities.length && (entities.length >= MAX_ENTITIES || bytes + size > TARGET_BATCH_BYTES)) { full = true; break; }
          entities.push(entity); bytes += size; after = key;
          if (size > HARD_BATCH_BYTES) throw new CloudError("BAD");
        }
      }
      return { entities, watermarks, products, cursor: cursorStage ? { stage: cursorStage, after } : null };
    });
    const final = built.cursor === null;
    const pending = makePending(built.entities, s, s.seq + 1, final, new Date(now()).toISOString(), {
      phase: final ? "LIVE" : "REBUILD", cursor: built.cursor ?? { stage: "shop", after: null }, watermarks: built.watermarks, products: built.products,
      ...(final ? { lastCheckMs: now(), check: null } : {}),   // a complete build is itself a full check
    });
    persist({ ...s, pending });
    await sendPending();
    return true;
  }

  async function liveBatch(): Promise<boolean> {
    const s = state!;
    const result = await source.read(async r => {
      const current = await readWatermarks(r);
      if (!s.watermarks || watermarksWentBackwards(current, s.watermarks)) return "RESTART" as const;
      const nowProducts = await readProductVersions(r);
      const changes = await detectChanges(r, s.watermarks, current, s.products, nowProducts);
      if (changes.empty) return "IDLE" as const;
      if (changes.overflow) return "RESTART" as const;
      const entities = await buildChanges(r, changes);
      return { entities, current, nowProducts };
    });
    if (result === "IDLE") return false;
    if (result === "RESTART") { await restart(); return true; }
    const pending = makePending(result.entities, s, s.seq + 1, false, new Date(now()).toISOString(), { watermarks: result.current, products: result.nowProducts });
    if (Buffer.byteLength(pending.payload) > HARD_BATCH_BYTES) { await restart(); return true; }
    persist({ ...s, pending });
    await sendPending();
    return true;
  }

  // The daily full check: rebuild every owner record locally, compare it with what the cloud acknowledged, and
  // resend only the ones that differ. It repairs anything a missed change or a lost cache could leave behind.
  const checkDue = (s: SyncState) => !!hashes && s.phase === "LIVE" && (!!s.check || now() - (s.lastCheckMs ?? 0) >= checkEvery);
  async function checkBatch(): Promise<boolean> {
    const s = state!;
    const start = s.check ?? { stage: "shop" as Stage, after: null };
    const scanned = await source.read(async r => {
      let stage: Stage | undefined = start.stage, after = start.after, looked = 0, bytes = 0, full = false;
      const entities: Entity[] = [];
      while (stage && !full && looked < 400) {
        const keys = await listStage(r, stage, after, 100);
        if (!keys.length) { stage = advance(stage); after = null; continue; }
        for (const key of keys) {
          const entity = await buildOne(r, stage, key);
          if (entity && hashes!.get(s.generation, entity.type, entity.id) !== entityHash(entity)) {
            const size = Buffer.byteLength(JSON.stringify(entity));
            if (entities.length && (entities.length >= MAX_ENTITIES || bytes + size > TARGET_BATCH_BYTES)) { full = true; break; }
            entities.push(entity); bytes += size;
          }
          after = key; looked++;
          if (looked >= 400) break;
        }
      }
      return { entities, next: stage ? { stage, after } : null };
    });
    const repaired = (s.check ? s.lastCheckRepaired ?? 0 : 0) + scanned.entities.length;
    const progress = { check: scanned.next, lastCheckRepaired: repaired, ...(scanned.next ? {} : { lastCheckMs: now() }) };
    if (!scanned.entities.length) { persist({ ...s, ...progress }); return true; }
    const pending = makePending(scanned.entities, s, s.seq + 1, false, new Date(now()).toISOString(), progress);
    persist({ ...s, pending });
    await sendPending();
    return true;
  }

  async function cycle(): Promise<CycleResult> {
    let batches = 0;
    try {
      await align();
      while (batches < maxBatches) {
        const s = state!;
        const before = s.generation + ":" + s.seq;
        let worked = s.pending ? (await sendPending(), true) : s.phase === "REBUILD" ? await rebuildBatch() : await liveBatch();
        if (!worked && checkDue(state!)) worked = await checkBatch();
        lastCheckedMs = now(); lastError = null;
        if (!worked) break;
        if (state!.generation + ":" + state!.seq !== before) batches++;
      }
      const s = state!;
      return { outcome: s.phase === "REBUILD" ? "REBUILDING" : batches ? "PUBLISHED" : "IDLE", batches };
    } catch (error) {
      lastCheckedMs = now();
      if (error instanceof CloudSourceUnavailable) { lastError = "SOURCE"; return { outcome: "PAUSED", batches, error: "SOURCE" }; }
      if (error instanceof CloudError) {
        lastError = error.kind;
        return { outcome: error.kind === "AUTH" || error.kind === "FORBIDDEN" ? "PAUSED" : "WAITING", batches, error: error.kind };
      }
      lastError = "BAD";
      return { outcome: "PAUSED", batches, error: "BAD" };
    }
  }

  return {
    /** One full pass; calls made while a pass runs share that pass. */
    run(): Promise<CycleResult> { return running ??= cycle().finally(() => { running = undefined; }); },
    status(): PublisherStatus {
      return {
        generation: state?.generation ?? null, seq: state?.seq ?? 0, phase: state?.phase ?? null, waitingBatch: !!state?.pending,
        lastSuccessMs: state?.lastSuccessMs ?? null, lastAsOf: state?.lastAsOf ?? null, lastCheckedMs, lastError, rebuilds,
        lastCheckMs: state?.lastCheckMs ?? null, checking: !!state?.check, lastCheckRepaired: state?.lastCheckRepaired ?? 0,
      };
    },
    /** Forget local progress (used on Disconnect); the next connection publishes a fresh stream. */
    reset() { store.clear(); state = null; },
  };
}
export type Publisher = ReturnType<typeof createPublisher>;
