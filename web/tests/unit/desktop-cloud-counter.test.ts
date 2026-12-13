// @vitest-environment node
import { expect, test } from "vitest";
import { createHash } from "node:crypto";
import { createDesktopCounter, type CounterState } from "@/server/cloud/desktop-counter";

const config = { url: "https://abcdefghijklmnopqrst.supabase.co", publishableKey: "fixture-key" };
const product = "09576c38-b01b-43b6-ac6e-805420793f11";
const counterId = "b5d2d3b8-7f56-4e09-8179-a37ad2a83927";
const lines = [{ productId: product, quantity: "1", unitPricePaisa: "5300", discountPercent: "0" }];

function fixture() {
  let local: CounterState = { registration: { id: counterId, shopId: product, label: "Front", secret: "b".repeat(64), enrolled: true } };
  const store = { load: () => structuredClone(local), save: (value: CounterState) => { local = structuredClone(value); } };
  let remote: "UNKNOWN" | "PREPARED" | "COMMITTED" | "CANCELLED" = "UNKNOWN";
  let key: string | null = null, committed = 0, failNextCommit: "before" | "after" | undefined, failNextPrepare = false;
  const preview = { shopName: "Fixture Shop", totalPaisa: "5300", lines: [{ name: "Item", quantity: "1", totalPaisa: "5300" }] };
  const fetcher: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const body = JSON.parse(String(init?.body));
    if (url.pathname === "/auth/v1/token") return Response.json({ access_token: "header.e30.signature", refresh_token: "local-refresh", expires_in: 3600 });
    expect(body.p_counter).toBe(counterId);
    expect(body.p_secret).toBe(local.registration!.secret);
    if (url.pathname.endsWith("pos_shared_catalog")) return Response.json({ items: [{
      id: product, code: "I-01", name: "Item", unit: "pcs", sizeLabel: null, sellingPricePaisa: "5300", buyingPricePaisa: "4000", stockQty: 7,
    }] });
    if (url.pathname.endsWith("pos_shared_prepare_checkout")) {
      expect(local.pending?.key).toBe(body.p_request_key);
      expect(body.p_sale.lines).toEqual(lines);
      remote = "PREPARED"; key = body.p_request_key;
      if (failNextPrepare) { failNextPrepare = false; throw Error("reply lost"); }
    }
    if (url.pathname.endsWith("pos_shared_commit_checkout")) {
      expect(body.p_request_key).toBe(key);
      expect(local.pending?.tender).toBe("6000");
      expect(body.p_tender).toBe("6000");
      if (failNextCommit === "before") { failNextCommit = undefined; throw Error("link lost"); }
      if (remote !== "COMMITTED") committed++;
      remote = "COMMITTED";
      if (failNextCommit === "after") { failNextCommit = undefined; throw Error("reply lost"); }
    }
    if (remote === "PREPARED") return Response.json({ state: remote, requestKey: key, preview });
    if (remote === "COMMITTED" && (body.p_request_key || url.pathname.endsWith("commit_checkout"))) return Response.json({ state: remote, requestKey: key,
      receipt: { ...preview, number: key, businessDate: "2026-12-11", payment: { tenderedPaisa: "6000", changePaisa: "700" } } });
    if (remote === "CANCELLED" && body.p_request_key) return Response.json({ state: remote, requestKey: key });
    return Response.json({ state: "UNKNOWN", requestKey: body.p_request_key ?? null });
  };
  return { store, connect: async () => {
    const service = createDesktopCounter(config, store, fetcher);
    await service.signIn("staff@example.test", "device-test-only"); return service;
  }, fail: (when: "before" | "after") => { failNextCommit = when; }, dropPrepare: () => { failNextPrepare = true; },
  cancel: () => { remote = "CANCELLED"; }, committed: () => committed };
}

test.each(["before", "after"] as const)("cash is recorded once after a disconnect %s committing the original sale", async when => {
  const f = fixture(), first = await f.connect();
  expect(await first.catalog("Item")).toEqual([{ id: product, code: "I-01", name: "Item", unit: "pcs", sizeLabel: null, sellingPricePaisa: "5300" }]);
  expect((await first.prepare(lines)).state).toBe("PREPARED");
  const original = f.store.load().pending!.key;
  f.fail(when);
  await expect(first.collect("6000")).rejects.toThrow();
  expect(f.store.load().pending).toMatchObject({ key: original, tender: "6000" });
  const restarted = await f.connect();
  expect(await restarted.recover()).toMatchObject({ state: "COMMITTED", requestKey: original });
  expect(await restarted.recover()).toMatchObject({ state: "COMMITTED", requestKey: original });
  await expect(restarted.prepare(lines)).rejects.toMatchObject({ code: "REVIEW" });
  expect(f.committed()).toBe(1);
  await restarted.done();
  expect(f.store.load().pending).toBeUndefined();
});

test("a lost preparation reply restores the reserved sale before cash can be recorded", async () => {
  const f = fixture(), service = await f.connect();
  f.dropPrepare();
  await expect(service.prepare(lines)).rejects.toThrow();
  await expect(service.collect("6000")).rejects.toMatchObject({ code: "REVIEW" });
  expect(await (await f.connect()).recover()).toMatchObject({ state: "PREPARED", requestKey: f.store.load().pending?.key });
});

test("an Admin cancellation cannot erase a locally recorded cash confirmation", async () => {
  const f = fixture(), service = await f.connect();
  await service.prepare(lines);
  f.fail("before");
  await expect(service.collect("6000")).rejects.toThrow();
  f.cancel();
  await expect(service.recover()).rejects.toMatchObject({ code: "REVIEW" });
  await expect(service.done()).rejects.toMatchObject({ code: "REVIEW" });
  expect(f.store.load().pending?.tender).toBe("6000");
});

test("an open counter refreshes its cloud session without another password prompt", async () => {
  const f = fixture();
  let refreshes = 0;
  const fetcher: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    if (url.searchParams.get("grant_type") === "password") return Response.json({ access_token: "header.e30.first", refresh_token: "refresh-first", expires_in: 2 });
    if (url.searchParams.get("grant_type") === "refresh_token") {
      expect(JSON.parse(String(init?.body))).toEqual({ refresh_token: "refresh-first" });
      refreshes++;
      return Response.json({ access_token: "header.e30.second", refresh_token: "refresh-second", expires_in: 3600 });
    }
    expect(new Headers(init?.headers).get("authorization")).toBe("Bearer header.e30.second");
    return Response.json({ state: "UNKNOWN", requestKey: null });
  };
  const counter = createDesktopCounter(config, f.store, fetcher);
  expect(await counter.signIn("staff@example.test", "device-test-only")).toEqual({ counterName: "Front" });
  await counter.recover();
  expect(refreshes).toBe(1);
});

function outageFixture() {
  const { store } = fixture();
  const seller = "400d82c2-2acf-4bbb-986b-d5db449d3a34";
  const other = "415c0d87-55dc-40bf-9732-fb8d64917211";
  const token = (sub: string) => "header." + Buffer.from(JSON.stringify({ sub })).toString("base64url") + ".signature";
  const grant = "53168792-26c6-47bc-846e-811b4e662561";
  const oldInvoice = "b7aa8250-eacb-47c1-ae91-53b523695fa2";
  const preview = { shopName: "Fixture Shop", totalPaisa: "5300", lines: [{ name: "Item", quantity: "1", totalPaisa: "5300" }] };
  const day = (ms: number) => new Intl.DateTimeFormat("sv-SE", { timeZone: "Asia/Karachi" }).format(ms);
  let clock = Date.now(), connected = true, sequence = 0, loseUpload = false, loseRefundUpload = false, losePrepare = false, sealed = false;
  const expires = clock + 72 * 3600000;
  const receipts = new Map<string, unknown>();
  const refunds = new Map<string, unknown>();
  const drawer = new Map<string, { id: string; kind: string; businessDate: string; details: unknown }>();
  let loseDrawerUpload = false;
  const uploads: string[] = [];
  const fetcher: typeof fetch = async (input, init) => {
    if (!connected) throw Error("Internet outage");
    const url = new URL(String(input)), data = JSON.parse(String(init?.body));
    if (url.pathname === "/auth/v1/token") {
      if (data.password && data.password !== "staff-test-only") return Response.json({}, { status: 400 });
      return Response.json({ access_token: token(data.email === "other@example.test" ? other : seller),
        refresh_token: "fixture-refresh", expires_in: 3600 });
    }
    if (new Headers(init?.headers).get("authorization") === "Bearer " + token(other)) return Response.json({}, { status: 403 });
    if (url.pathname.endsWith("drawer_state")) {
      return Response.json({ businessDate: day(clock), closed: [...drawer.values()].some(row => row.kind === "close" && row.businessDate === day(clock)) });
    }
    if (url.pathname.endsWith("upload_drawer_event")) {
      const key = data.p_request_key;
      uploads.push(key);
      if (!drawer.has(key)) {
        expect(data.p_grant).toBe(grant);
        expect(data.p_sequence).toBe(++sequence);
        expect(store.load().offline?.queue[0]).toMatchObject({ kind: data.p_kind, key });
        drawer.set(key, { id: key, kind: data.p_kind, businessDate: day(data.p_occurred_ms), details: data.p_details });
      }
      if (loseDrawerUpload) { loseDrawerUpload = false; throw Error("Drawer reply lost"); }
      return Response.json(drawer.get(key));
    }
    if (url.pathname.endsWith("offline_inventory")) {
      return Response.json({ grant: { id: grant, shopName: "Fixture Shop", sellerId: seller, sealed, sequence, serverMs: clock, expiresMs: expires,
        items: [{ id: product, name: "Item", code: "I-01", sizeLabel: "Large", unit: "PACK", sellingPricePaisa: "5300", allowance: String(2 - receipts.size) }] } });
    }
    if (url.pathname.endsWith("offline_refund_catalog")) {
      expect(data.p_grant).toBe(grant);
      return Response.json({ next: null, items: [
        { id: oldInvoice, number: "Legacy paid receipt", businessDate: day(clock - 86400000),
          lines: [{ productId: product, name: "Discounted item", code: "I-01", remaining: "2", unitPaisa: "3000" }] },
        { id: "131a4df7-7ce4-4def-97f9-4519cfe43f67", number: "Expired receipt", businessDate: day(clock - 31 * 86400000),
          lines: [{ productId: product, name: "Old item", code: "I-01", remaining: "2", unitPaisa: "3000" }] },
      ] });
    }
    if (url.pathname.endsWith("upload_offline_refund")) {
      const key = data.p_request_key;
      uploads.push(key);
      if (!refunds.has(key)) {
        expect(data.p_grant).toBe(grant);
        expect(data.p_sequence).toBe(++sequence);
        expect(store.load().offline?.queue[0]).toMatchObject({ kind: "refund", key });
        const fromOld = data.p_invoice === oldInvoice;
        if (!fromOld) expect(receipts.has(data.p_invoice)).toBe(true);
        const total = String((fromOld ? 3000 : 5300) * Number(data.p_lines[0].quantity));
        refunds.set(key, { id: key, invoiceId: data.p_invoice, businessDate: day(data.p_occurred_ms), totalPaisa: total,
          lines: [{ productId: product, name: fromOld ? "Discounted item" : "Item", quantity: data.p_lines[0].quantity, refundPaisa: total }] });
      }
      if (loseRefundUpload) { loseRefundUpload = false; throw Error("Refund reply lost"); }
      return Response.json(refunds.get(key));
    }
    if (url.pathname.endsWith("upload_offline_sale")) {
      const key = data.p_request_key;
      uploads.push(key);
      if (!receipts.has(key)) {
        expect(data.p_grant).toBe(grant);
        expect(data.p_sequence).toBe(++sequence);
        expect(data.p_lines).toEqual([{ productId: product, quantity: "1" }]);
        expect(store.load().offline?.queue[0].key).toBe(key);
        receipts.set(key, { state: "COMMITTED", requestKey: key, receipt: {
          ...preview, number: key, businessDate: day(data.p_occurred_ms),
          payment: { tenderedPaisa: data.p_tender, changePaisa: String(BigInt(data.p_tender) - BigInt(5300)) },
        } });
      }
      if (loseUpload) { loseUpload = false; throw Error("Reply lost"); }
      return Response.json(receipts.get(key));
    }
    if (url.pathname.endsWith("seal_offline_stock")) {
      expect(data.p_sequence).toBe(sequence);
      sealed = true;
      return Response.json({ sealed });
    }
    if (url.pathname.endsWith("prepare_checkout") && losePrepare) {
      connected = false;
      throw Error("Reply lost");
    }
    return Response.json({ state: "UNKNOWN", requestKey: data.p_request_key ?? null });
  };
  const service = () => createDesktopCounter(config, store, fetcher, () => clock);
  const signIn = (counter: ReturnType<typeof service>, password = "staff-test-only") => counter.signIn("staff@example.test", password);
  return { store, service, signIn, uploads, receipts, refunds, drawer, oldInvoice, setOnline: (value: boolean) => { connected = value; },
    loseUpload: () => { loseUpload = true; }, loseRefundUpload: () => { loseRefundUpload = true; }, losePrepare: () => { losePrepare = true; },
    loseDrawerUpload: () => { loseDrawerUpload = true; },
    advance: (ms: number) => { clock += ms; }, expire: () => { clock = expires + 1; } };
}

test("offline invoices survive sign-in after restart and sync once after a lost reply", async () => {
  const f = outageFixture(), first = f.service();
  await f.signIn(first);
  expect(f.store.load().offline?.grant.items[0].allowance).toBe("2");
  expect(JSON.stringify(f.store.load())).not.toContain("staff-test-only");
  await expect(f.service().signIn("other@example.test", "staff-test-only")).rejects.toMatchObject({ code: "COUNTER" });
  expect(f.store.load().offline?.auth?.email).toBe("staff@example.test");
  f.setOnline(false);
  expect(await first.catalog("large")).toEqual([{ id: product, name: "Item", code: "I-01", unit: "PACK", sizeLabel: "Large", sellingPricePaisa: "5300" }]);
  const prepared = await first.prepare(lines);
  expect(prepared).toMatchObject({ state: "PREPARED", offline: true });
  const paid = await first.collect("6000");
  expect(paid).toMatchObject({ state: "COMMITTED", requestKey: prepared.requestKey, offline: true });
  first.signOut();

  const second = f.service();
  await expect(f.signIn(second, "incorrect")).rejects.toMatchObject({ code: "PASSWORD" });
  await f.signIn(second);
  expect(await second.recover()).toEqual(paid);
  await second.done();
  await expect(second.prepare([{ ...lines[0], quantity: "2" }])).rejects.toMatchObject({ code: "INPUT" });
  const next = await second.prepare(lines);
  expect(next.requestKey).not.toBe(prepared.requestKey);
  await second.collect("5300");
  await second.done();
  expect(f.store.load().offline?.queue.map(row => row.sequence)).toEqual([1, 2]);
  expect(await second.catalog("Item")).toEqual([]);

  f.setOnline(true);
  f.loseUpload();
  expect(await second.sync()).toMatchObject({ disconnected: true, queued: 2 });
  expect(await second.sync()).toMatchObject({ disconnected: false, queued: 0, canSeal: true });
  expect(f.uploads).toEqual([prepared.requestKey, prepared.requestKey, next.requestKey]);
  expect(f.receipts.size).toBe(2);
  expect(await second.sealOffline()).toEqual({ sealed: true });
  f.setOnline(false);
  await expect(second.prepare(lines)).rejects.toMatchObject({ code: "OFFLINE" });
});

test("a rolled-back clock or expired allocation blocks fresh offline sales", async () => {
  const f = outageFixture(), service = f.service();
  await f.signIn(service);
  f.setOnline(false);
  f.advance(2000);
  await service.prepare(lines);
  service.cancelOffline();
  f.advance(-1000);
  const restarted = f.service();
  await f.signIn(restarted);
  await expect(restarted.prepare(lines)).rejects.toMatchObject({ code: "OFFLINE" });
  f.expire();
  await expect(restarted.prepare(lines)).rejects.toMatchObject({ code: "OFFLINE" });
  expect(f.store.load().offline?.queue).toHaveLength(0);
});

test("an uncertain online reservation cannot be replaced through an offline allocation", async () => {
  const f = outageFixture(), service = f.service();
  await f.signIn(service);
  f.losePrepare();
  await expect(service.prepare(lines)).rejects.toMatchObject({ kind: "NETWORK" });
  const original = f.store.load().pending?.key;
  expect(original).toBeTruthy();
  await expect(service.prepare(lines)).rejects.toMatchObject({ code: "REVIEW" });
  await expect(service.recover()).rejects.toMatchObject({ kind: "NETWORK" });
  expect(f.store.load().pending?.key).toBe(original);
  expect(f.store.load().offline?.queue).toHaveLength(0);
});

test("paid cached invoices and unsynced local invoices can be refunded once through the same ordered outbox", async () => {
  const f = outageFixture(), first = f.service();
  const returned = [{ productId: product, quantity: "1" }];
  await f.signIn(first);
  f.setOnline(false);
  expect((await first.findRefunds("discounted")).items).toMatchObject([{ id: f.oldInvoice }]);
  expect((await first.findRefunds("expired")).items).toEqual([]);
  expect(() => first.prepareRefund(f.oldInvoice, [{ ...returned[0], quantity: "3" }])).toThrow("INPUT");
  const draft = first.prepareRefund(f.oldInvoice, returned);
  expect(draft.quote.totalPaisa).toBe("3000");
  first.signOut();
  const restarted = f.service();
  await f.signIn(restarted);
  expect(restarted.refundStatus()).toEqual({ ...draft, syncPending: false });
  expect(f.store.load().offline?.queue).toHaveLength(0);
  const firstRefund = restarted.collectRefund();
  expect(() => restarted.collectRefund()).toThrow("REVIEW");
  restarted.finishRefund(false);
  expect((await restarted.findRefunds("discounted")).items[0].lines[0].remaining).toBe("1");

  const prepared = await restarted.prepare(lines);
  await restarted.collect("5300");
  await restarted.done();
  const localInvoice = (await restarted.findRefunds(prepared.requestKey)).items[0];
  expect(localInvoice.number).toBe(prepared.requestKey);
  restarted.prepareRefund(localInvoice.id, returned);
  const localRefund = restarted.collectRefund();
  expect(localRefund.totalPaisa).toBe("5300");
  expect((await restarted.findRefunds(localInvoice.id)).items).toEqual([]);
  restarted.finishRefund(false);

  f.setOnline(true);
  f.loseRefundUpload();
  expect(await restarted.sync()).toMatchObject({ disconnected: true, queued: 3 });
  expect(await restarted.sync()).toMatchObject({ disconnected: false, queued: 0 });
  expect(f.uploads).toEqual([firstRefund.id, firstRefund.id, prepared.requestKey, localRefund.id]);
  expect(f.receipts.size).toBe(1);
  expect(f.refunds.size).toBe(2);
});

test("an offline expense and drawer close survive restart and prevent same-day cash activity", async () => {
  const f = outageFixture(), cashier = f.service();
  await f.signIn(cashier);
  expect(cashier.drawerStatus()).toMatchObject({ enabled: true, closed: false });
  f.setOnline(false);
  const expense = cashier.recordExpense({ description: "Delivery", amountPaisa: "1245" });
  const count = { description: "Cash counted", openingPaisa: "10000", countedPaisa: "8800" };
  const closing = cashier.closeDrawer(count);
  expect(cashier.drawerStatus()).toMatchObject({ closed: true, pending: true, last: closing });
  expect(() => cashier.closeDrawer(count)).toThrow("CLOSED");
  expect(() => cashier.prepareRefund(f.oldInvoice, [{ productId: product, quantity: "1" }])).toThrow("CLOSED");
  cashier.signOut();
  const restarted = f.service();
  await f.signIn(restarted);
  expect(restarted.drawerStatus()).toMatchObject({ closed: true, pending: true, last: closing });
  await expect(restarted.prepare(lines)).rejects.toMatchObject({ code: "CLOSED" });
  f.setOnline(true);
  f.loseDrawerUpload();
  expect(await restarted.sync()).toMatchObject({ disconnected: true, queued: 2 });
  expect(await restarted.sync()).toMatchObject({ disconnected: false, queued: 0 });
  expect(f.uploads).toEqual([expense.id, expense.id, closing.id]);
  expect(f.drawer.size).toBe(2);
  expect(restarted.drawerStatus()).toMatchObject({ closed: true, pending: false });
  f.advance(24 * 3600000);
  expect(restarted.drawerStatus()).toMatchObject({ closed: false });
});

test("a fresh cashier sign-in retries the original automatically generated Windows counter after a lost reply", async () => {
  let local: CounterState = {}, firstRequest: Record<string, unknown> | undefined, registrations = 0;
  const store = { load: () => structuredClone(local), save: (value: CounterState) => { local = structuredClone(value); } };
  const actor = "400d82c2-2acf-4bbb-986b-d5db449d3a34";
  const token = "header." + Buffer.from(JSON.stringify({ sub: actor, amr: [{ method: "password" }] })).toString("base64url") + ".signature";
  const fetcher: typeof fetch = async (input, init) => {
    const endpoint = new URL(String(input)).pathname, body = JSON.parse(String(init?.body));
    if (endpoint === "/auth/v1/token") return Response.json({ access_token: token, refresh_token: "cashier-refresh", expires_in: 3600 });
    expect(new Headers(init?.headers).get("authorization")).toBe("Bearer " + token);
    if (endpoint.endsWith("enroll_cashier")) {
      expect(body.p_counter).toBe(local.cashierEnrollment?.id);
      expect(body.p_secret).toBeUndefined();
      expect(body.p_secret_hash).toBe(createHash("sha256").update(Buffer.from(local.cashierEnrollment!.secret, "hex")).digest("hex"));
      registrations++;
      if (!firstRequest) { firstRequest = body; throw Error("Reply lost"); }
      expect(body).toEqual(firstRequest);
      return Response.json({ id: body.p_counter, shopId: product, label: body.p_label });
    }
    expect(body.p_counter).toBe(local.registration?.id);
    expect(body.p_secret).toBe(local.registration?.secret);
    if (endpoint.endsWith("offline_inventory")) return Response.json({ grant: null });
    if (endpoint.endsWith("drawer_state")) return Response.json({ code: "PGRST202" }, { status: 404 });
    expect(endpoint.endsWith("checkout_status")).toBe(true);
    return Response.json({ state: "UNKNOWN", requestKey: null });
  };
  const login = () => createDesktopCounter(config, store, fetcher).signIn("staff@example.test", "fixture-password");
  await expect(login()).rejects.toMatchObject({ code: "SETUP" });
  const pending = local.cashierEnrollment;
  expect(pending).toBeDefined();
  expect(local.registration).toBeUndefined();
  expect(await login()).toEqual({ counterName: pending?.label });
  expect(local.registration).toEqual({ ...pending, shopId: product, enrolled: true });
  expect(local.cashierEnrollment).toBeUndefined();
  expect(await login()).toEqual({ counterName: pending?.label });
  expect(registrations).toBe(2);
  expect(JSON.stringify(local)).not.toMatch(/fixture-password|cashier-refresh/);
});

test("automatic sync waits for the current cash handover and acknowledges queued sales one at a time", async () => {
  const f = outageFixture(), cashier = f.service();
  await f.signIn(cashier);
  f.setOnline(false);
  const first = await cashier.prepare(lines);
  await cashier.collect("5300");
  await cashier.done();
  const second = await cashier.prepare(lines);

  f.setOnline(true);
  expect(await cashier.sync(true)).toMatchObject({ queued: 1, cashPending: true });
  expect(f.uploads).toEqual([]);
  await cashier.collect("5300");
  await cashier.done();
  expect(await cashier.sync(true)).toMatchObject({ queued: 1, cashPending: false, lastUploadedAtMs: expect.any(Number) });
  expect(f.uploads).toEqual([first.requestKey]);
  expect(await cashier.sync(true)).toMatchObject({ queued: 0, cashPending: false });
  expect(f.uploads).toEqual([first.requestKey, second.requestKey]);
});
