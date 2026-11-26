/* eslint-disable @typescript-eslint/no-explicit-any -- the fake Supabase returns untyped JSON */
import { beforeAll, expect, test } from "vitest";
import { mkdirSync, readdirSync, readFileSync, lstatSync } from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { ready, seed } from "../helpers/admin-products-settings-ready";
import { productId } from "../helpers/invoices-fixture";
import { fakeCloud } from "../helpers/fake-cloud";
import { CloudError } from "../../src/server/cloud/client";
import { startCloudSync, CloudSyncRejected } from "../../src/server/cloud/worker";
beforeAll(seed);

const CODE = "0123456789abcdef0123";
const config = { url: "https://abcdefghijklmnopqrst.supabase.co", publishableKey: "sb_publishable_" + "x".repeat(30), projectHost: "abcdefghijklmnopqrst.supabase.co" };
// A fake Supabase over fetch: anonymous sign-up, rotating refresh tokens (each use retires the old one), the
// one-time connect code, and the batch rules of the reviewed SQL functions.
function fakeSupabase() {
  const cloud = fakeCloud();
  const live = new Set<string>(), history: string[] = [];
  let counter = 0, codeUsed = false, offline = false;
  const issue = () => { counter++; const refresh = "refresh-secret-" + counter; live.add(refresh); history.push(refresh); return { access_token: "access-" + counter, refresh_token: refresh, expires_in: 60 }; };
  const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
  const fetcher = (async (input: string, init: any) => {
    if (offline) throw new TypeError("fetch failed");
    const url = new URL(input), body = init.body ? JSON.parse(init.body) : {};
    if (url.pathname === "/auth/v1/signup") return reply(200, issue());
    if (url.pathname === "/auth/v1/token") {
      if (!live.delete(body.refresh_token)) return reply(400, { error: "invalid" });
      return reply(200, issue());
    }
    const name = url.pathname.replace("/rest/v1/rpc/", "");
    try {
      if (name === "pos_claim_device_enrollment") {
        if (body.p_code !== CODE || codeUsed) return reply(403, { message: "That code is not valid." });
        codeUsed = true; return reply(200, { ok: true, generation: cloud.deviceGeneration(), shopName: "Staging Shop" });
      }
      if (name === "pos_device_status") return reply(200, { ok: true, ...(await cloud.client.status()) });
      if (name === "pos_publish_batch") return reply(200, await cloud.client.publish(body.p_generation, body.p_seq, body.p_hash, body.p_final, body.p_payload));
      if (name === "pos_restart_generation") return reply(200, { ok: true, generation: await cloud.client.restartGeneration() });
      if (name === "pos_purge_old_generations") return reply(200, { ok: true, remaining: await cloud.client.purge() });
    } catch (error) { if (error instanceof CloudError) return reply(error.status, {}); throw error; }
    return reply(404, {});
  }) as unknown as typeof fetch;
  return { cloud, fetcher, history, setOffline: (v: boolean) => { offline = v; }, revokeAll: () => live.clear() };
}
const sealedFolder = () => { const d = path.resolve(process.cwd(), "test-results/sqlite-b1b-part1/cloud-" + randomUUID()); mkdirSync(d, { recursive: true }); return d; };
const filesUnder = (dir: string): string[] => readdirSync(dir).flatMap(n => { const f = path.join(dir, n); return lstatSync(f).isDirectory() ? filesUnder(f) : [f]; });

test("a wrong or reused connect code connects nothing and leaves nothing behind", async () => {
  const f = await ready();
  try {
    const directory = sealedFolder(), fake = fakeSupabase();
    const worker = await startCloudSync({ directory, database: f.config.database, config, fetcher: fake.fetcher, intervalMs: 3600000 });
    try {
      expect(worker.status().state).toBe("NOT_CONNECTED");
      await expect(worker.connect("not a code", "x")).rejects.toMatchObject({ code: "INVALID_CODE" });
      await expect(worker.connect("ffffffffffffffffffff", "x")).rejects.toBeInstanceOf(CloudSyncRejected);
      expect(worker.status()).toMatchObject({ state: "NOT_CONNECTED", connected: false });
      expect(readdirSync(directory).filter(n => n.startsWith("slot-"))).toEqual([]);
    } finally { await worker.stop(); }
  } finally { await f.g.close(); }
});

test("connect seals the token, publishes the shop, survives a restart, rotates tokens safely, and disconnect forgets", async () => {
  const f = await ready();
  try {
    await f.sale(productId);
    const directory = sealedFolder(), fake = fakeSupabase();
    let worker = await startCloudSync({ directory, database: f.config.database, config, fetcher: fake.fetcher, intervalMs: 3600000 });
    try {
      const connected = await worker.connect(CODE.replace(/(.{5})/g, "$1-"), "Front counter");
      expect(connected).toMatchObject({ connected: true, shopName: "Staging Shop", computerName: "Front counter" });
      // The first copy is sent in the background; wait for it.
      for (let i = 0; i < 100 && worker.status().state !== "CONNECTED"; i++) await new Promise(r => setTimeout(r, 100));
      expect(worker.status().state).toBe("CONNECTED");
      expect(fake.cloud.byType("invoice").length).toBeGreaterThan(0);
      // Nothing readable on disk contains a token or the connect code.
      const everything = filesUnder(directory).map(x => readFileSync(x).toString("latin1")).join("\n");
      expect(everything).not.toMatch(/refresh-secret|access-\d|0123456789abcdef0123/);
      expect(fake.history.length).toBeGreaterThan(2);                   // the token really did rotate
      expect(readdirSync(directory).filter(n => n.startsWith("slot-")).length).toBeLessThanOrEqual(2);
      await worker.stop();
      // Restart: the saved (newest) token still works, with no new code.
      worker = await startCloudSync({ directory, database: f.config.database, config, fetcher: fake.fetcher, intervalMs: 3600000 });
      expect(worker.status()).toMatchObject({ connected: true, shopName: "Staging Shop" });
      await worker.syncNow();
      for (let i = 0; i < 100 && worker.status().error; i++) await new Promise(r => setTimeout(r, 100));
      expect(worker.status().state).toBe("CONNECTED");
      // Internet outage: selling is unaffected and the status says so.
      const before = fake.cloud.byType("invoice").length;
      fake.setOffline(true);
      await f.sale(productId, "2");
      await worker.syncNow();
      for (let i = 0; i < 100 && worker.status().state !== "WAITING"; i++) await new Promise(r => setTimeout(r, 100));
      expect(worker.status().state).toBe("WAITING");
      fake.setOffline(false);
      await worker.syncNow();
      for (let i = 0; i < 100 && worker.status().state !== "CONNECTED"; i++) await new Promise(r => setTimeout(r, 100));
      expect(worker.status().state).toBe("CONNECTED");
      expect(fake.cloud.byType("invoice")).toHaveLength(before + 1);
      // Revoked or expired session: reconnect needed, not a crash.
      fake.revokeAll();
      await worker.syncNow();
      for (let i = 0; i < 100 && worker.status().state !== "RECONNECT_NEEDED"; i++) await new Promise(r => setTimeout(r, 100));
      expect(worker.status().state).toBe("RECONNECT_NEEDED");
      const gone = await worker.disconnect();
      expect(gone).toMatchObject({ state: "NOT_CONNECTED", connected: false });
      expect(readdirSync(directory).filter(n => n.startsWith("slot-") || n === "sync-state.json")).toEqual([]);
    } finally { await worker.stop(); }
  } finally { await f.g.close(); }
}, 180000);
