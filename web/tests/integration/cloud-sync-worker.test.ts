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
import { createOwnerSetup } from "../../src/server/cloud/owner-setup";
beforeAll(seed);

const CODE = "0123456789abcdef0123";
const config = { url: "https://abcdefghijklmnopqrst.supabase.co", publishableKey: "sb_publishable_" + "x".repeat(30), projectHost: "abcdefghijklmnopqrst.supabase.co" };
// A fake Supabase over fetch: anonymous sign-up, rotating refresh tokens (each use retires the old one), the
// one-time connect code, and the batch rules of the reviewed SQL functions.
function fakeSupabase() {
  const cloud = fakeCloud();
  const live = new Set<string>(), history: string[] = [];
  let counter = 0, codeUsed = false, offline = false, dropClaimReply = false;
  const ownerToken = (aal: string) => "jwt." + Buffer.from(JSON.stringify({ aal })).toString("base64url") + ".sig";
  const requests: string[] = [];
  const issue = () => { counter++; const refresh = "refresh-secret-" + counter; live.add(refresh); history.push(refresh); return { access_token: "access-" + counter, refresh_token: refresh, expires_in: 60 }; };
  const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
  const fetcher = (async (input: string, init: any) => {
    if (offline) throw new TypeError("fetch failed");
    const url = new URL(input), body = init.body ? JSON.parse(init.body) : {};
    requests.push(url.pathname);
    if (url.pathname === "/auth/v1/signup") return reply(200, issue());
    if (url.searchParams.get("grant_type") === "password") return reply(200, { ...issue(), access_token: ownerToken("aal1"), expires_in: 3600 });
    if (url.pathname === "/auth/v1/user") return reply(200, { factors: [{ id: "factor-1", factor_type: "totp", status: "verified" }] });
    if (url.pathname === "/auth/v1/factors/factor-1/challenge") return reply(200, { id: "challenge-1" });
    if (url.pathname === "/auth/v1/factors/factor-1/verify") return body.code !== "123456" ? reply(422, {}) : reply(200, { ...issue(), access_token: ownerToken("aal2"), expires_in: 3600 });
    if (url.pathname === "/auth/v1/token") {
      if (!live.delete(body.refresh_token)) return reply(400, { error: "invalid" });
      return reply(200, issue());
    }
    const name = url.pathname.replace("/rest/v1/rpc/", "");
    try {
      if (name === "pos_owner_status" || name === "pos_create_device_enrollment") {
        if (init.headers.Authorization !== "Bearer " + ownerToken("aal2")) return reply(403, {});
        return name === "pos_create_device_enrollment" ? reply(200, { code: CODE })
          : reply(200, { shopName: "Staging Shop", device: codeUsed ? { label: "Existing computer" } : null });
      }
      if (name === "pos_claim_device_enrollment" || name === "pos_claim_first_device_enrollment") {
        if (body.p_code !== CODE || codeUsed) return reply(403, { message: "That code is not valid." });
        codeUsed = true;
        if (dropClaimReply) throw new TypeError("response lost");
        return reply(200, { ok: true, generation: cloud.deviceGeneration(), shopName: "Staging Shop" });
      }
      if (name === "pos_device_status") return reply(200, { ok: true, ...(await cloud.client.status()) });
      if (name === "pos_publish_batch") return reply(200, await cloud.client.publish(body.p_generation, body.p_seq, body.p_hash, body.p_final, body.p_payload));
      if (name === "pos_restart_generation") return reply(200, { ok: true, generation: await cloud.client.restartGeneration() });
      if (name === "pos_purge_old_generations") return reply(200, { ok: true, remaining: await cloud.client.purge() });
    } catch (error) { if (error instanceof CloudError) return reply(error.status, {}); throw error; }
    return reply(404, {});
  }) as unknown as typeof fetch;
  return { cloud, fetcher, history, requests, dropClaimReply: () => { dropClaimReply = true; }, setOffline: (v: boolean) => { offline = v; }, revokeAll: () => live.clear() };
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
      await worker.stop(); // Inspect the settled store after any in-flight token rotation has drained.
      // Nothing readable on disk contains a token or the connect code.
      const everything = filesUnder(directory).map(x => readFileSync(x).toString("latin1")).join("\n");
      expect(everything).not.toMatch(/refresh-secret|access-\d|0123456789abcdef0123/);
      expect(fake.history.length).toBeGreaterThan(2);                   // the token really did rotate
      await expect.poll(() => readdirSync(directory).filter(n => /^slot-[0-9]{8}$/.test(n)).length,
        { timeout: 5000 }).toBeLessThanOrEqual(2);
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

test("the owner signs in, verifies MFA and connects in Shop POS using the first-publisher endpoint", async () => {
  const f = await ready();
  const fake = fakeSupabase(), directory = sealedFolder();
  const worker = await startCloudSync({ directory, database: f.config.database, config, fetcher: fake.fetcher, intervalMs: 3600000 });
  const other = await startCloudSync({ directory: sealedFolder(), database: f.config.database, config, fetcher: fake.fetcher, intervalMs: 3600000 });
  try {
    const setup = createOwnerSetup(worker);
    const start = await setup.begin("signed-in-admin", "owner@example.test", "cloud-password");
    expect(Object.keys(start)).toEqual(["setupId"]);
    await expect(setup.verify("other-admin-session", start.setupId, "123456")).rejects.toMatchObject({ code: "EXPIRED" });
    await expect(setup.finish("signed-in-admin", start.setupId, "Front", async () => {})).rejects.toMatchObject({ code: "EXPIRED" });
    await expect(setup.verify("signed-in-admin", start.setupId, "999999")).rejects.toMatchObject({ status: 422 });
    expect(await setup.verify("signed-in-admin", start.setupId, "123456")).toEqual({ shopName: "Staging Shop" });
    await expect(setup.finish("signed-in-admin", start.setupId, "Front", async () => { throw Error("signed out"); })).rejects.toThrow("signed out");
    expect(fake.requests).not.toContain("/auth/v1/signup");
    expect(await setup.finish("signed-in-admin", start.setupId, "Front", async () => {})).toMatchObject({ connected: true, shopName: "Staging Shop", computerName: "Front" });
    expect(fake.requests).toContain("/rest/v1/rpc/pos_claim_first_device_enrollment");
    expect(fake.requests).not.toContain("/rest/v1/rpc/pos_claim_device_enrollment");
    expect(filesUnder(directory).map(x => readFileSync(x).toString("latin1")).join("\n")).not.toMatch(/cloud-password|refresh-secret|0123456789abcdef0123/);

    const otherSetup = createOwnerSetup(other);
    const second = await otherSetup.begin("other-admin", "owner@example.test", "cloud-password");
    await expect(otherSetup.verify("other-admin", second.setupId, "123456")).rejects.toMatchObject({ code: "PUBLISHER_EXISTS" });
    expect(other.status().state).toBe("NOT_CONNECTED");
    expect(fake.requests.filter(request => request === "/auth/v1/signup")).toHaveLength(1);
    otherSetup.cancel("other-admin", second.setupId);
  } finally { await other.stop(); await worker.stop(); await f.g.close(); }
}, 180000);

test("the original device completes setup after a lost claim reply and a restart", async () => {
  const f = await ready();
  const fake = fakeSupabase(), directory = sealedFolder();
  let worker = await startCloudSync({ directory, database: f.config.database, config, fetcher: fake.fetcher, intervalMs: 3600000 });
  try {
    fake.dropClaimReply();
    await expect(worker.connect(CODE, "Front", "Staging Shop")).rejects.toMatchObject({ code: "UNAVAILABLE" });
    await worker.stop();
    worker = await startCloudSync({ directory, database: f.config.database, config, fetcher: fake.fetcher, intervalMs: 3600000 });
    for (let i = 0; i < 100 && worker.status().state !== "CONNECTED"; i++) await new Promise(r => setTimeout(r, 100));
    expect(worker.status()).toMatchObject({ state: "CONNECTED", connected: true, shopName: "Staging Shop" });
    expect(fake.requests.filter(request => request === "/auth/v1/signup")).toHaveLength(1);
  } finally { await worker.stop(); await f.g.close(); }
}, 180000);
