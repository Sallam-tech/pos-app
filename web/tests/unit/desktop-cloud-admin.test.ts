// @vitest-environment node
import { expect, test, vi } from "vitest";
import { createDesktopAdmin } from "@/server/cloud/desktop-admin";
import type { CounterState } from "@/server/cloud/desktop-counter";

const config = { url: "https://abcdefghijklmnopqrst.supabase.co", publishableKey: "fixture-key" };
const ownerId = "09576c38-b01b-43b6-ac6e-805420793f11";

function cloud({ owner = true, ready = true, migrated = true, connectDelay = () => {}, backup }: {
  owner?: boolean; ready?: boolean; migrated?: boolean; connectDelay?: () => void; backup?: unknown;
} = {}) {
  const exp = Math.floor(Date.now() / 1000) + 3600;
  const token = "header." + Buffer.from(JSON.stringify({ aal: "aal1", amr: [{ method: "password" }], sub: ownerId, exp })).toString("base64url") + ".signature";
  const session = { access_token: token, refresh_token: "fixture-refresh", expires_in: 3600 };
  const fetcher = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    expect(url.origin).toBe(config.url);
    expect(init?.redirect).toBe("error");
    const body = init?.body ? JSON.parse(String(init.body)) : {};
    if (url.pathname === "/auth/v1/token") return body.email === "owner@example.test" && body.password === "owner-password"
      ? Response.json(session) : Response.json({}, { status: 400 });
    if (!owner || new Headers(init?.headers).get("authorization") !== "Bearer " + token) return Response.json({}, { status: 403 });
    if (url.pathname.endsWith("/pos_shared_owner_connection")) {
      expect(body).toEqual({});
      connectDelay();
      return migrated ? Response.json({ id: ownerId, name: "Fixture Shop", ready })
        : Response.json({ code: "PGRST202" }, { status: 404 });
    }
    if (url.pathname.endsWith("/pos_shared_setup_shop")) return Response.json({ id: ownerId, name: "Fixture Shop", ready });
    expect(url.pathname).toBe("/rest/v1/rpc/pos_shared_admin_overview");
    return Response.json(ready
      ? { shopName: "Fixture Shop", ready: true, businessDate: "2026-12-08", activeProducts: "9", invoiceCount: "2", salesPaisa: "31505", backup }
      : { shopName: "Fixture Shop", ready: false });
  });
  return fetcher;
}

test("the EXE connects to the member's shop with their password and keeps tokens internal", async () => {
  const fetcher = cloud();
  const admin = createDesktopAdmin(config, fetcher);
  await expect(admin.overview()).rejects.toMatchObject({ code: "EXPIRED" });
  await expect(admin.signIn("owner@example.test", "incorrect")).rejects.toMatchObject({ code: "PASSWORD" });
  const result = await admin.signIn("owner@example.test", "owner-password");
  expect(result.overview).toEqual({ shopName: "Fixture Shop", ready: true, businessDate: "2026-12-08", activeProducts: "9", invoiceCount: "2", salesPaisa: "31505" });
  expect(JSON.stringify(result)).not.toMatch(/owner-password|fixture-refresh|signature|projection|existing-counter/);
  expect(fetcher.mock.calls.map(([input]) => new URL(String(input)).pathname)).toEqual([
    "/auth/v1/token", "/auth/v1/token", "/rest/v1/rpc/pos_shared_owner_connection", "/rest/v1/rpc/pos_shared_admin_overview",
  ]);
  expect(await admin.overview()).toEqual(result);
  admin.signOut();
  await expect(admin.overview()).rejects.toMatchObject({ code: "EXPIRED" });
});

test("counter enrollment retries the same Windows identity after a lost reply", async () => {
  let state: CounterState = {}, firstBody = "";
  const baseline = cloud();
  const fetcher: typeof fetch = async (input, init) => {
    if (!String(input).endsWith("/pos_shared_enroll_counter")) return baseline(input, init);
    const body = String(init?.body);
    const parsed = JSON.parse(body);
    expect(body).not.toContain(state.registration!.secret);
    expect(parsed.p_secret_hash).toMatch(/^[a-f0-9]{64}$/);
    if (!firstBody) { firstBody = body; throw Error("reply lost"); }
    expect(body).toBe(firstBody);
    return Response.json({ id: parsed.p_counter, label: parsed.p_label });
  };
  const admin = createDesktopAdmin(config, fetcher, Date.now, { load: () => state, save: value => { state = value; } });
  await admin.signIn("owner@example.test", "owner-password");
  await expect(admin.registerCounter("Front")).rejects.toThrow();
  expect(state.registration).toMatchObject({ enrolled: false, label: "Front" });
  await expect(admin.registerCounter("Other")).rejects.toMatchObject({ code: "COUNTER" });
  expect(await admin.registerCounter("Front")).toEqual({ counterName: "Front" });
  expect(state.registration?.enrolled).toBe(true);
});

test("the owner sees the linked shop before shared checkout is enabled", async () => {
  const admin = createDesktopAdmin(config, cloud({ ready: false }));
  expect((await admin.signIn("owner@example.test", "owner-password")).overview).toEqual({ shopName: "Fixture Shop", ready: false });
});

test("the Owner sees the confirmed cloud backup time and pending count", async () => {
  const backup = { lastSnapshotAt: "2026-12-13T04:30:00Z", pending: "2" };
  const admin = createDesktopAdmin(config, cloud({ backup: { ...backup, artifactId: "private" } }));
  expect((await admin.signIn("owner@example.test", "owner-password")).overview).toMatchObject({ backup });
  expect(JSON.stringify(await admin.overview())).not.toContain("artifactId");
  const initial = createDesktopAdmin(config, cloud({ backup: { lastSnapshotAt: null, pending: "0" } }));
  expect((await initial.signIn("owner@example.test", "owner-password")).overview).toMatchObject({ backup: { lastSnapshotAt: null, pending: "0" } });
});

test("the desktop distinguishes a missing cloud migration from a denied Owner role", async () => {
  const beforeMigration = createDesktopAdmin(config, cloud({ migrated: false }));
  await expect(beforeMigration.signIn("owner@example.test", "owner-password")).rejects.toMatchObject({ code: "SETUP" });
  await expect(beforeMigration.overview()).rejects.toMatchObject({ code: "EXPIRED" });
  const unrelated = createDesktopAdmin(config, cloud({ owner: false }));
  await expect(unrelated.signIn("owner@example.test", "owner-password")).rejects.toMatchObject({ code: "OWNER" });
  await expect(unrelated.overview()).rejects.toMatchObject({ code: "EXPIRED" });
});

test("the desktop discards a sign-in that expires during the shop lookup", async () => {
  let now = Date.now();
  const expired = createDesktopAdmin(config, cloud({ connectDelay: () => { now += 3600000; } }), () => now);
  await expect(expired.signIn("owner@example.test", "owner-password")).rejects.toMatchObject({ code: "EXPIRED" });
  now = Date.now();
  const admin = createDesktopAdmin(config, cloud(), () => now);
  const result = await admin.signIn("owner@example.test", "owner-password");
  now = result.expiresAtMs;
  await expect(admin.overview()).rejects.toMatchObject({ code: "EXPIRED" });
});
