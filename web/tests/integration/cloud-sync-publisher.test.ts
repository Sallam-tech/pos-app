import { beforeAll, expect, test } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { ready, seed, cashDay } from "../helpers/admin-products-settings-ready";
import { productId } from "../helpers/invoices-fixture";
import { createReportsService } from "../../src/server/reports/service";
import { openCloudSource } from "../../src/server/cloud/source";
import { createPublisher } from "../../src/server/cloud/publisher";
import { createSyncStateStore } from "../../src/server/cloud/sync-state";
import { CloudError, type CloudClient } from "../../src/server/cloud/client";
import { fakeCloud } from "../helpers/fake-cloud";
import { openHashStore } from "../../src/server/cloud/hash-store";
import { detectChanges, readProductVersions, readWatermarks } from "../../src/server/cloud/projection";
beforeAll(seed);

const rows = async (source: Awaited<ReturnType<typeof openCloudSource>>, table: string) => Number((await source.read(r => r.get("SELECT count(*) AS n FROM " + table)))!.n);
const directory = () => mkdtempSync(path.join(tmpdir(), "cloud-sync-"));

test("a full build becomes visible at its final batch and matches the local reports exactly", async () => {
  const f = await ready();
  try {
    await f.sale(productId); await f.sale(productId, "2"); await f.expense("1000");
    const source = await openCloudSource(f.config.database), cloud = fakeCloud();
    const publisher = createPublisher({ source, client: cloud.client, store: createSyncStateStore(directory()) });
    try {
      expect(cloud.visibleGeneration()).toBe(null);
      const first = await publisher.run();
      expect(first.outcome).toBe("PUBLISHED");
      expect(cloud.visibleGeneration()).toBe(cloud.deviceGeneration());
      expect(publisher.status().phase).toBe("LIVE");
      expect(cloud.byType("invoice")).toHaveLength(await rows(source, "sales"));
      expect(cloud.byType("expense")).toHaveLength(await rows(source, "expenses"));
      expect(cloud.byType("shop")).toHaveLength(1);
      expect(cloud.byType("product").length).toBeGreaterThan(0);
      const day = cashDay(), local = await createReportsService(f.g, 41).overview(f.admin, { from: day, to: day });
      const remote = cloud.seen()!.get("day/" + day).dto;
      expect(remote.revenuePaisa).toBe(local.revenuePaisa);
      expect(remote.cogsPaisa).toBe(local.cogsPaisa);
      expect(remote.grossProfitPaisa).toBe(local.grossProfitPaisa);
      expect(remote.expensesPaisa).toBe(local.expensesPaisa);
      expect(remote.netProfitPaisa).toBe(local.netProfitPaisa);
      expect(cloud.seen()!.get("month/" + day.slice(0, 7)).dto.revenuePaisa).toBe(local.revenuePaisa);
      expect(JSON.stringify([...cloud.seen()!.values()])).not.toMatch(/customerName|customerPhone|password/i);
    } finally { source.close(); }
  } finally { await f.g.close(); }
});

test("a small build is split across hidden batches and shown only after the last one", async () => {
  const f = await ready();
  try {
    await f.sale(productId); await f.sale(productId, "2");
    const source = await openCloudSource(f.config.database), cloud = fakeCloud();
    const publisher = createPublisher({ source, client: cloud.client, store: createSyncStateStore(directory()), maxBatchesPerCycle: 1 });
    try {
      let guard = 0;
      while (publisher.status().phase !== "LIVE" && guard++ < 50) {
        const before = cloud.visibleGeneration();
        await publisher.run();
        if (publisher.status().phase !== "LIVE") expect(cloud.visibleGeneration()).toBe(before);
      }
      expect(cloud.visibleGeneration()).toBe(cloud.deviceGeneration());
      expect(cloud.byType("invoice")).toHaveLength(await rows(source, "sales"));
    } finally { source.close(); }
  } finally { await f.g.close(); }
});

test("only what changed is sent, and a quiet shop sends nothing", async () => {
  const f = await ready();
  try {
    await f.sale(productId);
    const source = await openCloudSource(f.config.database), cloud = fakeCloud();
    const publisher = createPublisher({ source, client: cloud.client, store: createSyncStateStore(directory()) });
    try {
      await publisher.run();
      const afterBuild = cloud.batches();
      expect((await publisher.run()).outcome).toBe("IDLE");
      expect(cloud.batches()).toBe(afterBuild);
      await f.sale(productId, "3");
      expect((await publisher.run()).outcome).toBe("PUBLISHED");
      expect(cloud.batches()).toBe(afterBuild + 1);
      expect(cloud.byType("invoice")).toHaveLength(await rows(source, "sales"));
      const day = cashDay(), local = await createReportsService(f.g, 41).overview(f.admin, { from: day, to: day });
      expect(cloud.seen()!.get("day/" + day).dto.revenuePaisa).toBe(local.revenuePaisa);
      expect((await publisher.run()).outcome).toBe("IDLE");
    } finally { source.close(); }
  } finally { await f.g.close(); }
});

test("a lost acknowledgement is resent as the identical batch and changes nothing twice", async () => {
  const f = await ready();
  try {
    await f.sale(productId);
    const source = await openCloudSource(f.config.database), cloud = fakeCloud(), store = createSyncStateStore(directory());
    const publisher = createPublisher({ source, client: cloud.client, store });
    try {
      cloud.dropNextAck();
      const failed = await publisher.run();
      expect(failed.outcome).toBe("WAITING");
      expect(publisher.status().waitingBatch).toBe(true);
      const count = cloud.batches();
      // The shop restarts: a new publisher resumes from the saved batch and the cloud reports it as a replay.
      const again = createPublisher({ source, client: cloud.client, store });
      const resumed = await again.run();
      expect(["PUBLISHED", "IDLE"]).toContain(resumed.outcome);
      expect(cloud.batches()).toBe(count);
      expect(again.status().waitingBatch).toBe(false);
      expect(cloud.byType("invoice")).toHaveLength(await rows(source, "sales"));
      expect(cloud.visibleGeneration()).toBe(cloud.deviceGeneration());
    } finally { source.close(); }
  } finally { await f.g.close(); }
});

test("lost memory or a restored database starts a fresh hidden stream; the owner keeps the old copy meanwhile", async () => {
  const f = await ready();
  try {
    await f.sale(productId);
    const source = await openCloudSource(f.config.database), cloud = fakeCloud(), store = createSyncStateStore(directory());
    const publisher = createPublisher({ source, client: cloud.client, store, restartGapMs: 0 });
    try {
      await publisher.run();
      const before = cloud.visibleGeneration();
      // Restore: every saved mark is now ahead of the database.
      const state = store.load()!;
      store.save({ ...state, watermarks: Object.fromEntries(Object.entries(state.watermarks!).map(([k, v]) => [k, String(BigInt(v) + BigInt(1000))])) });
      const restored = createPublisher({ source, client: cloud.client, store, restartGapMs: 0 });
      await restored.run();
      expect(restored.status().rebuilds).toBe(1);
      expect(cloud.visibleGeneration()).toBeGreaterThan(before!);
      expect(cloud.byType("invoice")).toHaveLength(await rows(source, "sales"));
      // Memory lost entirely while the cloud already holds batches: also a fresh stream.
      store.clear();
      const lost = createPublisher({ source, client: cloud.client, store, restartGapMs: 0 });
      await lost.run();
      expect(lost.status().rebuilds).toBe(1);
      expect(cloud.visibleGeneration()).toBe(cloud.deviceGeneration());
    } finally { source.close(); }
  } finally { await f.g.close(); }
});

test("a network outage keeps progress, a refusal pauses, and too many changes ask for a rebuild", async () => {
  const f = await ready();
  try {
    await f.sale(productId);
    const source = await openCloudSource(f.config.database), cloud = fakeCloud();
    try {
      const down = { ...cloud.client, status: async () => { throw new CloudError("NETWORK"); } } as unknown as CloudClient;
      expect((await createPublisher({ source, client: down, store: createSyncStateStore(directory()) }).run()).outcome).toBe("WAITING");
      const revoked = { ...cloud.client, status: async () => { throw new CloudError("FORBIDDEN", 403); } } as unknown as CloudClient;
      expect(await createPublisher({ source, client: revoked, store: createSyncStateStore(directory()) }).run()).toMatchObject({ outcome: "PAUSED", error: "FORBIDDEN" });
      const changes = await source.read(async r => {
        const marks = await readWatermarks(r), products = await readProductVersions(r);
        return detectChanges(r, Object.fromEntries(Object.keys(marks).map(k => [k, "0"])), marks, {}, products, 1);
      });
      expect(changes.overflow).toBe(true);
    } finally { source.close(); }
  } finally { await f.g.close(); }
});

test("the observer connection cannot write to the shop database", async () => {
  const f = await ready();
  try {
    const source = await openCloudSource(f.config.database);
    try {
      await expect(source.read(async r => r.all("UPDATE products SET name='x'"))).rejects.toThrow();
      await expect(source.read(async r => r.all("DELETE FROM sales"))).rejects.toThrow();
    } finally { source.close(); }
  } finally { await f.g.close(); }
});

test("the daily full check finds and resends a change the live detector missed, and nothing when all is equal", async () => {
  const f = await ready();
  try {
    await f.sale(productId);
    const dir = directory(), source = await openCloudSource(f.config.database), cloud = fakeCloud(), store = createSyncStateStore(dir), hashes = openHashStore(dir);
    let clock = Date.now();
    const publisher = createPublisher({ source, client: cloud.client, store, hashes, now: () => clock });
    try {
      await publisher.run();
      expect(publisher.status().lastCheckMs).toBe(clock);           // a complete first copy counts as a check
      const sent = cloud.batches();
      clock += 25 * 60 * 60 * 1000;
      expect((await publisher.run()).outcome).toBe("IDLE");             // everything equal: the check sends nothing
      expect(cloud.batches()).toBe(sent);
      expect(publisher.status()).toMatchObject({ lastCheckMs: clock, lastCheckRepaired: 0, checking: false });
      // Simulate a missed change: a new sale whose rows the saved marks already claim to cover.
      await f.sale(productId, "2");
      const saved = store.load()!;
      const marks = await source.read(async r => ({ w: await readWatermarks(r), p: await readProductVersions(r) }));
      store.save({ ...saved, watermarks: marks.w, products: marks.p });
      const blind = createPublisher({ source, client: cloud.client, store, hashes, now: () => clock });
      expect((await blind.run()).outcome).toBe("IDLE");                  // the live detector cannot see it
      const before = cloud.byType("invoice").length;
      clock += 25 * 60 * 60 * 1000;
      await blind.run();
      expect(cloud.byType("invoice")).toHaveLength(before + 1);
      expect(blind.status().lastCheckRepaired).toBeGreaterThanOrEqual(1);
      const day = cashDay(), local = await createReportsService(f.g, 41).overview(f.admin, { from: day, to: day });
      expect(cloud.seen()!.get("day/" + day).dto.revenuePaisa).toBe(local.revenuePaisa);
    } finally { source.close(); hashes.close(); }
  } finally { await f.g.close(); }
});
