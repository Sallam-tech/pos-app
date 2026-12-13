// @vitest-environment node
import { expect, test, vi } from "vitest";
import { createDesktopAdmin } from "@/server/cloud/desktop-admin";
import type { CounterState } from "@/server/cloud/desktop-counter";

const config = { url: "https://abcdefghijklmnopqrst.supabase.co", publishableKey: "fixture-key" };
const ownerId = "09576c38-b01b-43b6-ac6e-805420793f11";

function cloud({ owner = true, shared = true, factor = true } = {}) {
  const exp = Math.floor(Date.now() / 1000) + 3600;
  const token = (aal: string) => "header." + Buffer.from(JSON.stringify({ aal, sub: ownerId, exp })).toString("base64url") + ".signature";
  const session = (aal: string) => ({ access_token: token(aal), refresh_token: "fixture-refresh", expires_in: 3600 });
  const fetcher = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    expect(url.origin).toBe(config.url);
    expect(init?.redirect).toBe("error");
    const body = init?.body ? JSON.parse(String(init.body)) : {};
    if (url.pathname === "/auth/v1/token") return body.email === "owner@example.test" && body.password === "owner-password"
      ? Response.json(session("aal1")) : Response.json({}, { status: 400 });
    if (url.pathname === "/auth/v1/user") return Response.json({ factors: factor ? [{ id: "factor-1", status: "verified", factor_type: "totp" }] : [] });
    if (url.pathname.endsWith("/challenge")) return Response.json({ id: "challenge-1" });
    if (url.pathname.endsWith("/verify")) return body.code === "123456" ? Response.json(session("aal2")) : Response.json({}, { status: 422 });
    if (!owner || new Headers(init?.headers).get("authorization") !== "Bearer " + token("aal2")) return Response.json({}, { status: 403 });
    if (url.pathname.endsWith("/pos_shared_setup_shop")) return shared ? Response.json({ id: ownerId, name: "Fixture Shop", ready: true })
      : Response.json({ code: "PGRST202" }, { status: 404 });
    if (url.pathname.endsWith("/pos_owner_status")) return Response.json({ shopName: "Fixture Shop", device: { id: "existing-counter" }, projection: "unused figures" });
    expect(url.pathname).toBe("/rest/v1/rpc/pos_shared_admin_overview");
    return shared ? Response.json({ shopName: "Fixture Shop", ready: true, businessDate: "2026-12-08", activeProducts: "9", invoiceCount: "2", salesPaisa: "31505" })
      : Response.json({ code: "PGRST202" }, { status: 404 });
  });
  return fetcher;
}

test("the EXE reuses owner credentials, keeps tokens internal, and reads the shared dashboard after MFA", async () => {
  const fetcher = cloud();
  const admin = createDesktopAdmin(config, fetcher);
  await expect(admin.overview()).rejects.toMatchObject({ code: "EXPIRED" });
  await expect(admin.start("owner@example.test", "incorrect")).rejects.toMatchObject({ code: "PASSWORD" });
  await expect(admin.start("owner@example.test", "owner-password")).resolves.toBeUndefined();
  await expect(admin.verify("654321")).rejects.toMatchObject({ code: "CODE" });
  const result = await admin.verify("123456");
  expect(result.overview).toEqual({ shopName: "Fixture Shop", ready: true, businessDate: "2026-12-08", activeProducts: "9", invoiceCount: "2", salesPaisa: "31505" });
  expect(JSON.stringify(result)).not.toMatch(/owner-password|fixture-refresh|signature|projection|existing-counter/);
  expect(fetcher.mock.calls.some(([input]) => String(input).endsWith("/pos_owner_status"))).toBe(false);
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
  await admin.start("owner@example.test", "owner-password");
  await admin.verify("123456");
  await expect(admin.registerCounter("Front")).rejects.toThrow();
  expect(state.registration).toMatchObject({ enrolled: false, label: "Front" });
  await expect(admin.registerCounter("Other")).rejects.toMatchObject({ code: "COUNTER" });
  expect(await admin.registerCounter("Front")).toEqual({ counterName: "Front" });
  expect(state.registration?.enrolled).toBe(true);
});

test("an existing owner can sign in before migration without falling back to the Remote viewer's data", async () => {
  const admin = createDesktopAdmin(config, cloud({ shared: false }));
  await admin.start("owner@example.test", "owner-password");
  expect((await admin.verify("123456")).overview).toEqual({ shopName: "Fixture Shop", ready: false });
});

test("the desktop sign-in rejects missing verification, expired sessions and unrelated Supabase accounts", async () => {
  const noFactor = createDesktopAdmin(config, cloud({ factor: false }));
  await expect(noFactor.start("owner@example.test", "owner-password")).rejects.toMatchObject({ code: "AUTHENTICATOR" });
  const unrelated = createDesktopAdmin(config, cloud({ owner: false }));
  await unrelated.start("owner@example.test", "owner-password");
  await expect(unrelated.verify("123456")).rejects.toMatchObject({ code: "OWNER" });
  await expect(unrelated.overview()).rejects.toMatchObject({ code: "EXPIRED" });
  let now = Date.now();
  const admin = createDesktopAdmin(config, cloud(), () => now);
  await admin.start("owner@example.test", "owner-password");
  now += 300001;
  await expect(admin.verify("123456")).rejects.toMatchObject({ code: "EXPIRED" });
  await admin.start("owner@example.test", "owner-password");
  const result = await admin.verify("123456");
  now = result.expiresAtMs;
  await expect(admin.overview()).rejects.toMatchObject({ code: "EXPIRED" });
});
