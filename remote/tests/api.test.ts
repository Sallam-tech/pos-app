import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";
import { ApiError, createApi, qrImageSource, type StoredSession } from "../src/api";
import { freshness, pkr, storage, today } from "../src/format";

const config = { url: "https://abcdefghijklmnopqrst.supabase.co", publishableKey: "sb_publishable_" + "x".repeat(30) };
const jwt = (aal: string) => "h." + Buffer.from(JSON.stringify({ aal })).toString("base64url") + ".s";
const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
function memoryStore() {
  let saved: StoredSession | null = null; const writes: (StoredSession | null)[] = [];
  return { writes, load: async () => saved, save: async (v: StoredSession | null) => { saved = v; writes.push(v); } };
}
type Handler = (path: string, body: any, headers: Record<string, string>) => Response | Promise<Response>; // eslint-disable-line @typescript-eslint/no-explicit-any
const fetcher = (handler: Handler) => (async (input: string, init: RequestInit) => handler(new URL(input).pathname + new URL(input).search, init.body ? JSON.parse(init.body as string) : {}, init.headers as Record<string, string>)) as unknown as typeof fetch;

test("money is shown exactly from paisa strings, never through floating point", () => {
  expect(pkr("0")).toBe("Rs. 0.00");
  expect(pkr("5")).toBe("Rs. 0.05");
  expect(pkr("123456789012345678")).toBe("Rs. 1,234,567,890,123,456.78");
  expect(pkr("-250050")).toBe("-Rs. 2,500.50");
  expect(pkr(undefined)).toBe("—");
  expect(pkr("12.5")).toBe("—");
});
test("data older than ten minutes is flagged as stale", () => {
  const now = Date.parse("2026-11-26T12:00:00Z");
  expect(freshness("2026-11-26T11:55:00Z", now)).toBe("fresh");
  expect(freshness("2026-11-26T11:40:00Z", now)).toBe("stale");
  expect(freshness(null, now)).toBe("never");
  expect(today(new Date("2026-11-26T20:30:00Z"))).toBe("2026-11-27"); // Karachi is UTC+5
});

test("password, then a six-digit code, gives a two-step session; the refresh token is saved before it is used", async () => {
  const store = memoryStore(), calls: string[] = [];
  const api = createApi(config, store, fetcher((path, body, headers) => {
    calls.push(path);
    if (path.includes("grant_type=password")) return reply(200, { access_token: jwt("aal1"), refresh_token: "r1", expires_in: 3600 });
    if (path === "/auth/v1/user") return reply(200, { factors: [{ id: "f1", factor_type: "totp", status: "verified" }] });
    if (path.endsWith("/challenge")) return reply(200, { id: "c1" });
    if (path.endsWith("/verify")) { expect(body).toEqual({ challenge_id: "c1", code: "123456" }); return reply(200, { access_token: jwt("aal2"), refresh_token: "r2", expires_in: 3600 }); }
    if (path.startsWith("/rest/v1/rpc/pos_owner_status")) { expect(headers.Authorization).toContain(jwt("aal2")); return reply(200, { shopName: "Shop" }); }
    return reply(404, {});
  }));
  expect(await api.signIn("owner@example.com", "pw")).toBe("VERIFY_CODE");
  await expect(api.verifyCode("12ab")).rejects.toMatchObject({ kind: "BAD" });
  await api.verifyCode("123456");
  expect((await api.status()).shopName).toBe("Shop");
  expect(store.writes).toEqual([{ refreshToken: "r2" }]);
});

test("a second first-sign-in after an unfinished one clears the leftover factor and shows the QR picture", async () => {
  // Mirrors Supabase: a repeated friendly name is refused with 422, and qr_code is plain SVG text.
  const svg = '<?xml version="1.0" encoding="UTF-8"?>\n<svg xmlns="http://www.w3.org/2000/svg" width="200" height="200"><rect x="0" y="0" width="5" height="5" style="fill:#000000"/></svg>';
  const factors = new Map<string, { id: string; friendly_name: string; factor_type: string; status: string }>();
  let next = 0; const deleted: string[] = [];
  const api = createApi(config, memoryStore(), fetcher((path, body) => {
    if (path.includes("grant_type=password")) return reply(200, { access_token: jwt("aal1"), refresh_token: "r1", expires_in: 3600 });
    if (path === "/auth/v1/user") return reply(200, { factors: [...factors.values()] });
    if (path === "/auth/v1/factors") {
      if ([...factors.values()].some(f => f.friendly_name === body.friendly_name)) return reply(422, { error_code: "mfa_factor_name_conflict" });
      const id = "f" + ++next; factors.set(id, { id, friendly_name: body.friendly_name, factor_type: "totp", status: "unverified" });
      return reply(200, { id, totp: { secret: "SECRET" + next, qr_code: svg } });
    }
    const del = path.match(/^\/auth\/v1\/factors\/([^/]+)$/);
    if (del) { factors.delete(del[1]); deleted.push(del[1]); return reply(200, {}); }
    return reply(404, {});
  }));
  factors.set("old", { id: "old", friendly_name: "Shop POS Remote", factor_type: "totp", status: "unverified" }); // the earlier attempt
  expect(await api.signIn("owner@example.com", "pw")).toBe("ENROLL_CODE");
  const enrollment = await api.startEnrollment();
  expect(deleted).toEqual(["old"]);
  expect(enrollment.secret).toBe("SECRET1");
  expect(enrollment.qrSvg.startsWith("data:image/svg+xml;charset=utf-8,")).toBe(true);
  expect(decodeURIComponent(enrollment.qrSvg.slice(enrollment.qrSvg.indexOf(",") + 1))).toBe(svg);
  expect(enrollment.qrSvg).not.toContain("#");                  // a raw '#' would cut the picture short
  expect((await api.startEnrollment()).secret).toBe("SECRET2"); // trying again in the same window also works
  expect([...factors.keys()]).toEqual(["f2"]);
});

test("a refused step carries Supabase's own error code, but never its free text", async () => {
  const api = createApi(config, memoryStore(), fetcher(path => {
    if (path.includes("grant_type=password")) return reply(200, { access_token: jwt("aal1"), refresh_token: "r1", expires_in: 3600 });
    if (path === "/auth/v1/user") return reply(200, { factors: [] });
    if (path === "/auth/v1/factors") return reply(422, { error_code: "mfa_totp_enroll_not_enabled", msg: "<b>free text</b>" });
    return reply(404, {});
  }));
  expect(await api.signIn("owner@example.com", "pw")).toBe("ENROLL_CODE");
  await expect(api.startEnrollment()).rejects.toMatchObject({ step: "ENROLL", status: 422, reason: "mfa_totp_enroll_not_enabled" });
  const wrong = createApi(config, memoryStore(), fetcher(() => reply(400, { error_code: "invalid_credentials" })));
  await expect(wrong.signIn("a@b.c", "x")).rejects.toMatchObject({ kind: "AUTH", step: "SIGN_IN", reason: "invalid_credentials" });
  const odd = createApi(config, memoryStore(), fetcher(() => reply(400, { error_code: "has spaces <x>" })));
  await expect(odd.signIn("a@b.c", "x")).rejects.toMatchObject({ reason: "" });
});

test("QR codes in an older data-URL form are accepted; anything that is not an SVG is not shown", () => {
  expect(qrImageSource("data:img/svg+xml;utf-8,<svg xmlns='x'></svg>")).toBe("data:image/svg+xml;charset=utf-8," + encodeURIComponent("<svg xmlns='x'></svg>"));
  expect(qrImageSource("<svg><script>x</script></svg>").startsWith("data:image/svg+xml")).toBe(true); // shown only via <img>, where scripts never run
  expect(qrImageSource("https://example.com/qr.png")).toBe("");
  expect(qrImageSource(undefined)).toBe("");
});

test("a session that is only password-strength is not accepted as signed in", async () => {
  const store = memoryStore(); await store.save({ refreshToken: "old" });
  const weak = createApi(config, store, fetcher(() => reply(200, { access_token: jwt("aal1"), refresh_token: "new", expires_in: 3600 })));
  expect(await weak.restore()).toBe(false);
  const strong = createApi(config, store, fetcher(() => reply(200, { access_token: jwt("aal2"), refresh_token: "newer", expires_in: 3600 })));
  expect(await strong.restore()).toBe(true);
});

test("a revoked saved session is forgotten, not retried", async () => {
  const store = memoryStore(); await store.save({ refreshToken: "dead" });
  const api = createApi(config, store, fetcher(() => reply(400, { error: "invalid_grant" })));
  expect(await api.restore()).toBe(false);
  expect(await store.load()).toBe(null);
});

test("an outage, a refusal and a rate limit are told apart; paging passes the cursor back unchanged", async () => {
  const store = memoryStore(); await store.save({ refreshToken: "r" });
  let mode = "ok"; let seen: any = null; // eslint-disable-line @typescript-eslint/no-explicit-any
  const api = createApi(config, store, fetcher((path, body) => {
    if (path.includes("refresh_token")) return reply(200, { access_token: jwt("aal2"), refresh_token: "r", expires_in: 3600 });
    if (mode === "403") return reply(403, {}); if (mode === "429") return reply(429, {});
    seen = body; return reply(200, { generation: 3, items: [{ id: "a" }], next: { date: "2026-11-02", id: "a" } });
  }));
  await api.restore();
  const page = await api.list("invoice", { query: "tea", from: "2026-11-01", after: { date: "2026-11-03", id: "z" } });
  expect(page.next).toEqual({ date: "2026-11-02", id: "a" });
  expect(seen).toMatchObject({ p_type: "invoice", p_query: "tea", p_from: "2026-11-01", p_after_date: "2026-11-03", p_after_id: "z", p_limit: 50 });
  mode = "403"; await expect(api.status()).rejects.toMatchObject({ kind: "FORBIDDEN" });
  mode = "429"; await expect(api.status()).rejects.toMatchObject({ kind: "BUSY" });
  const offline = createApi(config, store, (async () => { throw new TypeError("fetch failed"); }) as unknown as typeof fetch);
  await expect(offline.signIn("a@b.c", "x")).rejects.toBeInstanceOf(ApiError);
  await expect(offline.signIn("a@b.c", "x")).rejects.toMatchObject({ kind: "NETWORK" });
});

test("the viewer can only call the reviewed owner functions", () => {
  const source = readFileSync(fileURLToPath(new URL("../../web/src/server/cloud/owner-api.ts", import.meta.url)), "utf8");
  const names = [...source.matchAll(/rpc<[^>]*>\("([a-z_]+)"/g)].map(m => m[1]).sort();
  expect(names).toEqual(["pos_bootstrap_owner", "pos_create_device_enrollment", "pos_owner_devices", "pos_owner_get", "pos_owner_list", "pos_owner_status", "pos_revoke_device"]);
  expect(source).not.toMatch(/pos_publish_batch|service_role|pos_claim_device/);
});

test("cloud space warns from 70 % of the free plan and is urgent from 90 %", () => {
  const mb = 1024 * 1024;
  expect(storage(100 * mb)).toEqual({ mb: "100.0", percent: 20, level: "ok" });
  expect(storage(360 * mb)?.level).toBe("warn");
  expect(storage(460 * mb)?.level).toBe("full");
  expect(storage(undefined)).toBe(null);
});

test("screens loading at the same time share one token refresh", async () => {
  const store = memoryStore(); await store.save({ refreshToken: "r0" });
  let n = 0;
  const live = new Set(["r0"]);
  const api = createApi(config, store, fetcher(async (path, body) => {
    if (path.includes("refresh_token")) {
      await new Promise(r => setTimeout(r, 20));
      if (!live.delete(body.refresh_token)) return reply(400, {});
      n++; live.add("r" + n); return reply(200, { access_token: jwt("aal2"), refresh_token: "r" + n, expires_in: 30 });
    }
    return reply(200, { generation: 1, items: [], next: null });
  }));
  expect(await api.restore()).toBe(true);                       // first refresh; the short token is due again at once
  await Promise.all([api.status(), api.list("invoice"), api.list("product"), api.devices()]);
  expect(n).toBe(2);                                             // four screens, one shared refresh
});
