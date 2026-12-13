import { afterAll, beforeAll, expect, test } from "vitest";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { ready, seed, passwords } from "../helpers/admin-products-settings-ready";
import { wire, login } from "../helpers/inventory-http-fixture";
import { startLocalRuntime, type LocalRuntime, type LocalRuntimeConfiguration } from "../../src/server/hosting/runtime";

// The cloud routes over the real local HTTPS runtime: only a signed-in Admin reaches them, and connecting or
// disconnecting needs the Admin password again. This build has no cloud project file, so status says so.
let config: LocalRuntimeConfiguration, runtime: LocalRuntime, admin: string[], staff: string[];
beforeAll(async () => {
  await seed();
  const f = await ready();
  try {
    const directory = path.resolve(process.cwd(), "test-results/sqlite-b1b-part1/cloud-http-" + randomUUID());
    mkdirSync(directory, { recursive: true });
    config = { ...f.runtime, testCloudSync: { directory } } as LocalRuntimeConfiguration;
  } finally { await f.g.close(); }
  runtime = await startLocalRuntime(config);
  admin = await login(config);
  staff = await login(config, "SALESPERSON");
}, 180000);
afterAll(async () => { await runtime?.close(); });

test("logged-out callers and the Salesperson are refused on every cloud route", async () => {
  for (const [route, body] of [["/api/admin/cloud/status", undefined], ["/api/admin/cloud/connect", { code: "0123456789abcdef0123", password: passwords.ADMIN }], ["/api/admin/cloud/disconnect", { password: passwords.ADMIN }], ["/api/admin/cloud/sync-now", {}],
    ["/api/admin/cloud/owner-start", { email: "owner@example.test", ownerPassword: "secret", password: passwords.ADMIN }],
    ["/api/admin/cloud/owner-verify", {}], ["/api/admin/cloud/owner-connect", {}], ["/api/admin/cloud/owner-cancel", {}]] as const) {
    const anonymous = await wire(config, route, "ADMIN", [], body);
    expect(anonymous.status, route).toBeGreaterThanOrEqual(400);
    expect(anonymous.status, route).not.toBe(200);
    const salesperson = await wire(config, route, "SALESPERSON", staff, body);
    expect(salesperson.status, route).toBeGreaterThanOrEqual(400);
    expect(salesperson.body, route).not.toMatch(/state|shopName|refresh|token/i);
    // An Admin cookie presented on the Salesperson origin is not an Admin request either.
    expect((await wire(config, route, "SALESPERSON", admin, body)).status, route).toBeGreaterThanOrEqual(400);
  }
});

test("the Admin sees a safe status, and connect needs the right password and a real project", async () => {
  const status = await wire(config, "/api/admin/cloud/status", "ADMIN", admin);
  expect(status.status).toBe(200);
  expect(status.headers["cache-control"]).toContain("no-store");
  const value = JSON.parse(status.body);
  expect(value).toMatchObject({ state: "NOT_CONFIGURED", connected: false });
  expect(status.body).not.toMatch(/refresh|token|password|publishable/i);
  expect((await wire(config, "/api/admin/cloud/status", "ADMIN", admin, {})).status).toBe(405);
  expect((await wire(config, "/api/admin/cloud/connect", "ADMIN", admin)).status).toBe(405);
  const wrong = await wire(config, "/api/admin/cloud/connect", "ADMIN", admin, { code: "0123456789abcdef0123", password: "not the admin password" });
  expect(wrong.status).toBeGreaterThanOrEqual(400);
  expect((await wire(config, "/api/admin/cloud/connect", "ADMIN", admin, { code: "x", password: passwords.ADMIN, extra: 1 })).status).toBe(400);
  const unconfigured = await wire(config, "/api/admin/cloud/connect", "ADMIN", admin, { code: "0123456789abcdef0123", password: passwords.ADMIN });
  expect(unconfigured.status).toBe(503);
  const input = { email: "owner@example.test", ownerPassword: "cloud-password" };
  const invalid = await wire(config, "/api/admin/cloud/owner-start", "ADMIN", admin, { ...input, password: "not the admin password" });
  expect(invalid.status).not.toBe(200);
  const unconfiguredOwner = await wire(config, "/api/admin/cloud/owner-start", "ADMIN", admin, { ...input, password: passwords.ADMIN });
  expect(unconfiguredOwner.status).toBe(503);
  expect(unconfiguredOwner.body).not.toContain(input.ownerPassword);
  expect(JSON.parse((await wire(config, "/api/admin/cloud/sync-now", "ADMIN", admin, {})).body)).toMatchObject({ state: "NOT_CONFIGURED" });
});
