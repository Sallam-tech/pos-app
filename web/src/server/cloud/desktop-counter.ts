import "server-only";
import { createHash, randomBytes, randomUUID, scryptSync, timingSafeEqual } from "node:crypto";
import { hostname } from "node:os";
import { ApiError, claim, createOwnerTransport, type Config } from "./owner-api";

type CounterIdentity = { id: string; label: string; secret: string };
export type CounterRegistration = CounterIdentity & { shopId: string; enrolled: boolean };
type SaleLine = { productId: string; quantity: string; unitPricePaisa: string; discountPercent: string };
type SaleIntent = { lines: SaleLine[]; customerName: string; customerPhone: string };
type PendingSale = { key: string; sale?: SaleIntent; total?: string; tender?: string };
export type CounterState = { registration?: CounterRegistration; cashierEnrollment?: CounterIdentity; pending?: PendingSale;
  offline?: OfflineState; drawer?: DrawerState; lastUploadedAtMs?: number };
export interface CounterStore { load(): CounterState; save(value: CounterState): void }
type CatalogItem = { id: string; name: string; code: string; unit: string; sizeLabel: string | null; sellingPricePaisa: string };
type Review = { shopName: string; totalPaisa: string; lines: { name: string; quantity: string; totalPaisa: string }[] };
type Receipt = Review & { number: string; businessDate: string; payment: { tenderedPaisa: string; changePaisa: string } };
type SaleStatus = ({ state: "UNKNOWN" | "CANCELLED"; requestKey: string | null }
  | { state: "PREPARED"; requestKey: string; preview: Review }
  | { state: "COMMITTED"; requestKey: string; receipt: Receipt }) & { offline?: boolean };
type OfflineLine = Pick<SaleLine, "productId" | "quantity">;
type OfflineGrant = {
  id: string; shopName: string; sellerId: string; serverMs: number; expiresMs: number;
  localMs: number; highWaterMs: number; sequence: number; sealed: boolean;
  items: (CatalogItem & { allowance: string })[];
};
type RefundInvoice = { id: string; number: string; businessDate: string; lines: RefundableLine[] };
type RefundableLine = { productId: string; name: string; code: string; remaining: string; unitPaisa: string };
type RefundQuote = { invoiceId: string; lines: { productId: string; name: string; quantity: string; refundPaisa: string }[]; totalPaisa: string };
type RefundReceipt = RefundQuote & { id: string; businessDate: string };
type RefundDraft = { key: string; lines: OfflineLine[]; quote: RefundQuote; receipt?: RefundReceipt };
type RefundCache = { invoices: RefundInvoice[]; next: string | null; fetchedAtMs: number; limited?: boolean };
type EventFields = { key: string; sequence: number; occurredMs: number; lines: OfflineLine[] };
type DrawerDetails = { description: string; amountPaisa: string } | { description: string; openingPaisa: string; countedPaisa: string };
type DrawerReceipt = { id: string; kind: "expense" | "close"; businessDate: string; details: DrawerDetails };
type DrawerState = { closedDate?: string; approvedDate?: string; last?: DrawerReceipt; enabled: boolean };
type OfflineEvent = EventFields & ({ kind?: "sale"; receipt: Receipt } | { kind: "refund"; receipt: RefundReceipt })
  | Omit<EventFields, "lines"> & { kind: "expense" | "close"; receipt: DrawerReceipt };
type OfflineSale = { key: string; lines: OfflineLine[]; preview: Review; receipt?: Receipt };
type OfflineAuth = { email: string; salt: string; hash: string; refreshToken: string };
type OfflineState = {
  grant: OfflineGrant; queue: OfflineEvent[]; auth?: OfflineAuth; sale?: OfflineSale; sealPending?: boolean;
  refund?: RefundDraft; refunds?: RefundCache;
};

export class DesktopCounterRejected extends Error {
  constructor(readonly code: "PASSWORD" | "COUNTER" | "SETUP" | "INPUT" | "CONFLICT" | "REVIEW" | "UNAVAILABLE" | "OFFLINE" | "REFUNDS" | "DRAWER" | "CLOSED") { super(code); }
}
const reject = (code: DesktopCounterRejected["code"] = "UNAVAILABLE"): never => { throw new DesktopCounterRejected(code); };
const id = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const money = /^(?:0|[1-9][0-9]{0,18})$/;
const maxCash = BigInt("9223372036854775807");
const queueLimit = 1000;
const queueBudget = 6 * 1024 * 1024;
const refundCacheBudget = 4 * 1024 * 1024;
const historyRefreshMs = 2 * 60 * 1000;
const businessDay = new Intl.DateTimeFormat("sv-SE", { timeZone: "Asia/Karachi", year: "numeric", month: "2-digit", day: "2-digit" });
const isNetwork = (error: unknown) => error instanceof ApiError && (error.kind === "NETWORK" || error.kind === "BUSY");

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return reject();
  return value as Record<string, unknown>;
}
const text = (value: unknown, max: number) => typeof value === "string" && value.length > 0 && value.length <= max ? value : reject();
const paisa = (value: unknown) => typeof value === "string" && money.test(value) ? value : reject();
const integer = (value: unknown) => typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : reject();
const uuid = (value: unknown) => typeof value === "string" && id.test(value) ? value : reject();

function catalogItem(input: unknown): CatalogItem {
  const row = record(input);
  return { id: uuid(row.id), name: text(row.name, 240), code: text(row.code, 40), unit: text(row.unit, 20),
    sizeLabel: row.sizeLabel === null ? null : text(row.sizeLabel, 80), sellingPricePaisa: paisa(row.sellingPricePaisa) };
}

function refundInvoice(input: unknown): RefundInvoice {
  const row = record(input);
  if (!Array.isArray(row.lines) || !row.lines.length || row.lines.length > 50) return reject();
  return { id: uuid(row.id), number: text(row.number, 80), businessDate: text(row.businessDate, 10),
    lines: row.lines.map(item => {
      const line = record(item);
      return { productId: uuid(line.productId), name: text(line.name, 240), code: text(line.code, 40),
        remaining: paisa(line.remaining), unitPaisa: paisa(line.unitPaisa) };
    }) };
}

function refundReceipt(input: unknown): RefundReceipt {
  const row = record(input);
  if (!Array.isArray(row.lines) || !row.lines.length || row.lines.length > 50) return reject();
  return { invoiceId: uuid(row.invoiceId), lines: row.lines.map(item => {
    const line = record(item);
    return { productId: uuid(line.productId), name: text(line.name, 240), quantity: paisa(line.quantity), refundPaisa: paisa(line.refundPaisa) };
  }), totalPaisa: paisa(row.totalPaisa), id: uuid(row.id), businessDate: text(row.businessDate, 10) };
}

function refundLines(input: unknown): OfflineLine[] {
  if (!Array.isArray(input) || !input.length || input.length > 50) return reject("INPUT");
  const seen = new Set<string>();
  return input.map(item => {
    const { productId, quantity } = record(item);
    if (typeof productId !== "string" || !id.test(productId) || seen.has(productId) ||
      typeof quantity !== "string" || !/^[1-9][0-9]{0,11}$/.test(quantity)) return reject("INPUT");
    seen.add(productId);
    return { productId, quantity };
  });
}

function withinRefundWindow(day: string, currentDay: string) {
  return day <= currentDay && Date.parse(currentDay) - Date.parse(day) <= 29 * 86400000;
}

function boundRefundCache(cache: RefundCache): RefundCache {
  let bytes = 0;
  const invoices = [];
  for (const invoice of cache.invoices) {
    bytes += Buffer.byteLength(JSON.stringify(invoice)) + 1;
    if (bytes > refundCacheBudget) return { ...cache, invoices, next: null, limited: true };
    invoices.push(invoice);
  }
  return { ...cache, invoices };
}

function offlineGrant(input: unknown, localMs: number): OfflineGrant | null {
  if (input === null) return null;
  const value = record(input);
  if (typeof value.sealed !== "boolean" || !Array.isArray(value.items) || value.items.length < 1 || value.items.length > 500) return reject();
  return { id: uuid(value.id), shopName: text(value.shopName, 160), sellerId: uuid(value.sellerId), serverMs: integer(value.serverMs),
    expiresMs: integer(value.expiresMs), localMs, highWaterMs: localMs, sequence: integer(value.sequence), sealed: value.sealed,
    items: value.items.map(item => ({ ...catalogItem(item), allowance: paisa(record(item).allowance) })) };
}

function review(input: unknown): Review {
  const value = record(input);
  if (!Array.isArray(value.lines) || value.lines.length < 1 || value.lines.length > 50) return reject();
  return { shopName: text(value.shopName, 160), totalPaisa: paisa(value.totalPaisa), lines: value.lines.map(line => {
    const row = record(line);
    return { name: text(row.name, 240), quantity: text(row.quantity, 12), totalPaisa: paisa(row.totalPaisa) };
  }) };
}

function outcome(input: unknown, expected?: string): SaleStatus {
  const value = record(input);
  const key = value.requestKey;
  if (expected && key !== expected || key !== null && (typeof key !== "string" || !id.test(key))) return reject();
  if (value.state === "UNKNOWN" || value.state === "CANCELLED") return { state: value.state, requestKey: key as string | null };
  if (typeof key !== "string") return reject();
  if (value.state === "PREPARED") return { state: value.state, requestKey: key, preview: review(value.preview) };
  if (value.state === "COMMITTED") {
    const receipt = record(value.receipt), payment = record(receipt.payment);
    return { state: value.state, requestKey: key, receipt: { ...review(receipt), number: text(receipt.number, 80),
      businessDate: text(receipt.businessDate, 10), payment: { tenderedPaisa: paisa(payment.tenderedPaisa), changePaisa: paisa(payment.changePaisa) } } };
  }
  return reject();
}

function basket(input: unknown): SaleIntent {
  if (!Array.isArray(input) || input.length < 1 || input.length > 50) return reject("INPUT");
  const seen = new Set<string>();
  const lines = input.map(item => {
    const value = record(item);
    const { productId, quantity, unitPricePaisa, discountPercent } = value;
    if (Object.keys(value).length !== 4 || typeof productId !== "string" || !id.test(productId) || seen.has(productId) ||
      typeof quantity !== "string" || !/^[1-9][0-9]{0,11}$/.test(quantity) ||
      typeof unitPricePaisa !== "string" || !/^[1-9][0-9]{0,11}00$/.test(unitPricePaisa) ||
      typeof discountPercent !== "string" || !/^(?:[0-9]|[1-9][0-9]|100)$/.test(discountPercent)) return reject("INPUT");
    seen.add(productId);
    return { productId, quantity, unitPricePaisa, discountPercent };
  });
  return { lines, customerName: "", customerPhone: "" };
}

export function createDesktopCounter(config: Config, store: CounterStore, fetcher?: typeof fetch, now = Date.now) {
  const transport = createOwnerTransport(config, fetcher, 4500);
  let staff: Awaited<ReturnType<typeof transport.password>> | undefined;
  let auth: OfflineAuth | undefined, actor: string | undefined;
  let disconnected = false, needsReview = false;
  let wallHigh = 0, nextDrawerCheck = 0;
  const registration = () => {
    const stored = store.load().registration;
    if (!stored?.enrolled || !id.test(stored.id) || !/^[a-f0-9]{64}$/.test(stored.secret)) return reject("COUNTER");
    return stored;
  };

  async function enrollCashier(token: string) {
    const previous = store.load();
    if (previous.registration?.enrolled) return;
    if (previous.pending || previous.offline) return reject("REVIEW");
    let identity = previous.registration ?? previous.cashierEnrollment;
    if (!identity) {
      identity = { id: randomUUID(), secret: randomBytes(32).toString("hex"),
        label: hostname().replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, 60) || "Cashier counter" };
      // Persist the original identity before sending so a timeout can safely retry it.
      store.save({ ...previous, cashierEnrollment: identity });
    }
    if (!id.test(identity.id) || !/^[a-f0-9]{64}$/.test(identity.secret)) return reject("COUNTER");
    const result = await transport.send("/rest/v1/rpc/pos_shared_enroll_cashier", { token, body: {
      p_counter: identity.id, p_label: identity.label,
      p_secret_hash: createHash("sha256").update(Buffer.from(identity.secret, "hex")).digest("hex"),
    } });
    if ([401, 403].includes(result.status)) return reject("COUNTER");
    if (result.status === 409 || result.status === 404 && result.body?.code === "PGRST202") return reject("SETUP");
    if (result.status === 429 || result.status >= 500) throw new ApiError("BUSY", result.status);
    const shopId = result.body?.shopId;
    if (result.status !== 200 || result.body?.id !== identity.id || result.body.label !== identity.label ||
      typeof shopId !== "string" || !id.test(shopId)) return reject("SETUP");
    const current = store.load(), saved = current.registration ?? current.cashierEnrollment;
    if (saved?.id !== identity.id || saved.secret !== identity.secret ||
      current.registration && current.registration.shopId !== shopId) return reject("REVIEW");
    store.save({ ...current, cashierEnrollment: undefined, registration: { ...identity, shopId, enrolled: true } });
  }

  async function rpc(name: string, args: Record<string, unknown> = {}) {
    const counter = registration();
    const token = staff?.refreshToken ?? auth?.refreshToken;
    if (!token) return reject("PASSWORD");
    if (!staff || staff.expiresAtMs - now() < 30000) {
      staff = await transport.refreshSession(token).catch((error: unknown) => {
        if (error instanceof ApiError && error.kind === "AUTH") return invalidate("PASSWORD");
        throw error;
      });
      if (auth) {
        if (claim(staff.token, "sub") !== actor) return invalidate("COUNTER");
        auth = { ...auth, refreshToken: staff.refreshToken };
        const local = store.load().offline;
        if (local) saveOffline({ ...local, auth });
      }
    }
    const result = await transport.send("/rest/v1/rpc/pos_shared_" + name, { token: staff.token,
      body: { ...args, p_counter: counter.id, p_secret: counter.secret } });
    if (result.status === 401) return invalidate("PASSWORD");
    if (result.status === 403) return invalidate("COUNTER");
    if (result.status === 400) return reject("INPUT");
    if (result.status === 409) return reject("CONFLICT");
    if (result.status === 404 && result.body?.code === "PGRST202") {
      if (name === "offline_inventory") return { grant: null };
      if (name === "offline_refund_catalog") return null;
      if (name === "drawer_state") return null;
    }
    if (result.status === 429 || result.status >= 500) throw new ApiError("BUSY", result.status);
    if (result.status !== 200) return reject();
    return result.body;
  }

  function saveOffline(offline?: OfflineState, acknowledgedAt?: number) {
    const current = store.load();
    store.save({ ...current, offline, lastUploadedAtMs: acknowledgedAt ?? current.lastUploadedAtMs });
  }
  function invalidate(code: "PASSWORD" | "COUNTER"): never {
    const rejectedActor = actor ?? (staff && claim(staff.token, "sub"));
    staff = undefined; actor = undefined; auth = undefined;
    const local = store.load().offline;
    if (local?.auth && local.grant.sellerId === rejectedActor) saveOffline({ ...local, auth: undefined });
    return reject(code);
  }
  function offlineTime({ grant }: OfflineState, unavailable: "OFFLINE" | "REFUNDS" = "OFFLINE") {
    const wall = now();
    if (!actor || grant.sellerId !== actor || grant.sealed || wall < Math.max(grant.highWaterMs, wallHigh)) return reject(unavailable);
    wallHigh = wall;
    const estimate = grant.serverMs + (wall - grant.localMs);
    if (estimate >= grant.expiresMs) return reject(unavailable);
    return estimate;
  }
  function requireOpenDrawer(day: string, snapshot = store.load()) {
    if (snapshot.drawer?.closedDate === day) return reject("CLOSED");
  }
  function offlineCart(unavailable: "OFFLINE" | "REFUNDS" = "OFFLINE") {
    const { offline: local, pending } = store.load();
    if (needsReview || pending) return reject("REVIEW");
    if (!local || local.sealPending) return reject(unavailable);
    offlineTime(local, unavailable);
    return local;
  }
  function resumeOffline(local: OfflineState): SaleStatus {
    if (local.grant.sellerId !== actor) return reject("REVIEW");
    const sale = local.sale;
    if (sale?.receipt) return { state: "COMMITTED", requestKey: sale.key, receipt: sale.receipt, offline: local.queue.some(row => row.key === sale.key) };
    if (sale) return { state: "PREPARED", requestKey: sale.key, preview: sale.preview, offline: true };
    return { state: "UNKNOWN", requestKey: null, offline: disconnected };
  }
  function prepareOffline(sale: SaleIntent): SaleStatus {
    const local = offlineCart();
    requireOpenDrawer(businessDay.format(offlineTime(local)));
    if (local.sale || local.refund) return reject("REVIEW");
    // Leave room for a maximum-sized receipt and its protected file envelope before showing Collect payment.
    if (local.queue.length >= queueLimit || Buffer.byteLength(JSON.stringify(local.queue)) >= queueBudget) return reject("OFFLINE");
    let total = BigInt(0);
    const lines = sale.lines.map(line => {
      const item = local.grant.items.find(row => row.id === line.productId);
      if (!item || BigInt(item.allowance) < BigInt(line.quantity) || item.sellingPricePaisa !== line.unitPricePaisa
        || line.discountPercent !== "0") return reject("INPUT");
      const due = BigInt(item.sellingPricePaisa) * BigInt(line.quantity);
      total += due;
      return { name: item.name, quantity: line.quantity, totalPaisa: String(due) };
    });
    if (total > maxCash) return reject("INPUT");
    const draft = { key: randomUUID(), lines: sale.lines.map(({ productId, quantity }) => ({ productId, quantity })),
      preview: { shopName: local.grant.shopName, totalPaisa: String(total), lines } };
    const next = { ...local, sale: draft, grant: { ...local.grant, highWaterMs: wallHigh } };
    saveOffline(next);
    return resumeOffline(next);
  }

  async function refreshDrawer() {
    if (!actor || disconnected || now() < nextDrawerCheck) return;
    const before = store.load();
    if (before.offline?.queue.length) return;
    const raw = await rpc("drawer_state");
    nextDrawerCheck = now() + 30000;
    if (raw === null) return;
    const row = record(raw);
    if (typeof row.businessDate !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(row.businessDate) || typeof row.closed !== "boolean") return reject();
    const current = store.load();
    const closedDate = row.closed ? row.businessDate : current.drawer?.closedDate;
    const approvedDate = row.approved === true ? row.businessDate : current.drawer?.approvedDate;
    if (!current.drawer?.enabled || current.drawer.closedDate !== closedDate || current.drawer.approvedDate !== approvedDate) {
      store.save({ ...current, drawer: { ...current.drawer, enabled: true, closedDate, approvedDate } });
    }
  }

  function recordDrawer(kind: "expense" | "close", input: unknown) {
    const state = store.load(), local = state.offline;
    if (!state.drawer?.enabled || !local || local.sealPending) return reject("DRAWER");
    if (needsReview || state.pending || local.sale || local.refund) return reject("REVIEW");
    if (local.queue.length >= queueLimit || Buffer.byteLength(JSON.stringify(local.queue)) >= queueBudget) return reject("OFFLINE");
    const occurredMs = offlineTime(local);
    const day = businessDay.format(occurredMs);
    requireOpenDrawer(day, state);
    const row = record(input), description = typeof row.description === "string" ? row.description.trim() : null;
    if (description === null || description.length > 160 || /[\u0000-\u001f\u007f]/.test(description)) return reject("INPUT");
    let details: DrawerDetails;
    if (kind === "expense") {
      if (!description || typeof row.amountPaisa !== "string" || !/^[1-9][0-9]{0,13}$/.test(row.amountPaisa)) return reject("INPUT");
      details = { description, amountPaisa: row.amountPaisa };
    } else {
      const { openingPaisa, countedPaisa } = row, format = /^(?:0|[1-9][0-9]{0,13}00)$/;
      if (typeof openingPaisa !== "string" || typeof countedPaisa !== "string" || !format.test(openingPaisa) || !format.test(countedPaisa)) return reject("INPUT");
      details = { description, openingPaisa, countedPaisa };
    }
    const key = randomUUID(), receipt = { id: key, kind, businessDate: day, details };
    const event = { key, kind, sequence: local.grant.sequence + local.queue.length + 1, occurredMs, receipt };
    store.save({ ...state, drawer: { ...state.drawer, last: receipt, closedDate: kind === "close" ? day : state.drawer.closedDate },
      offline: { ...local, queue: [...local.queue, event], grant: { ...local.grant, highWaterMs: wallHigh } } });
    return receipt;
  }

  async function refreshRefunds() {
    const local = store.load().offline;
    if (!local || local.grant.sellerId !== actor || local.grant.sealed || local.sealPending || local.queue.length || local.refund) return;
    const previous = local.refunds;
    const start = !previous || now() - previous.fetchedAtMs >= historyRefreshMs;
    if (!start && !previous?.next) return;
    const value = await rpc("offline_refund_catalog", { p_grant: local.grant.id, p_after: start ? null : previous?.next });
    if (value === null) return; // The refund migration is optional until staged with the desktop build.
    const page = record(value);
    if (!Array.isArray(page.items) || page.items.length > 100) return reject();
    const items = page.items.map(refundInvoice);
    const next = page.next === null ? null : uuid(page.next);
    if (items.length === 0 && next === previous?.next && !start) return reject();
    const today = businessDay.format(local.grant.serverMs + Math.max(0, now() - local.grant.localMs));
    const invoices = new Map(previous?.invoices.filter(invoice => withinRefundWindow(invoice.businessDate, today)).map(invoice => [invoice.id, invoice]));
    for (const item of items) invoices.set(item.id, item);
    const sorted = [...invoices.values()].sort((a, b) => b.businessDate.localeCompare(a.businessDate));
    saveOffline({ ...local, auth, refunds: boundRefundCache({ invoices: sorted, next,
      fetchedAtMs: start ? now() : previous!.fetchedAtMs }) });
  }

  async function refreshRefundsWhenOnline() {
    if (disconnected) return;
    try { await refreshRefunds(); }
    catch (error) {
      // Cash checkout can continue with its separate stock allowance if the history page is temporarily unavailable.
      if (error instanceof DesktopCounterRejected && ["PASSWORD", "COUNTER"].includes(error.code)) throw error;
    }
  }

  function cachePaidInvoice(input: unknown) {
    const local = store.load().offline;
    if (!local?.refunds || local.grant.sellerId !== actor || local.queue.length) return;
    let invoice: RefundInvoice;
    try {
      const saved = record(input), receipt = record(saved.receipt);
      if (!Array.isArray(receipt.lines)) return;
      invoice = refundInvoice({ id: saved.requestKey, number: receipt.number, businessDate: receipt.businessDate,
        lines: receipt.lines.map(item => {
          const row = record(item);
          return { ...row, remaining: row.quantity, unitPaisa: row.unitPayablePaisa };
        }) });
    } catch { return; }
    // A recovered receipt may already have refunds. Keep its cached balance.
    if (local.refunds.invoices.some(row => row.id === invoice.id)) return;
    saveOffline({ ...local, refunds: boundRefundCache({ ...local.refunds, invoices: [invoice, ...local.refunds.invoices] }) });
  }

  async function updateOffline(maxUploads: number, refreshAllowance = true) {
    if (!actor) return; // Older deployments and test fixtures can only use online checkout.
    try {
      let local = store.load().offline;
      if (local && local.grant.sellerId !== actor) {
        if (local.queue.length || local.sale || local.refund || local.sealPending) return reject("REVIEW");
        local = undefined;
      }
      // Finish old cash activity before replacing cached inventory or opening an online sale.
      for (let count = 0; local?.queue.length && count < maxUploads; count++) {
        const [event, ...queue] = local.queue;
        const args = { p_grant: local.grant.id, p_request_key: event.key, p_sequence: event.sequence, p_occurred_ms: event.occurredMs };
        if (!("lines" in event)) {
          const saved = record(await rpc("upload_drawer_event", { ...args, p_kind: event.kind, p_details: event.receipt.details }));
          const details = record(saved.details);
          if (saved.id !== event.key || saved.kind !== event.kind || saved.businessDate !== event.receipt.businessDate ||
            Object.entries(event.receipt.details).some(([field, value]) => details[field] !== value)) return reject("REVIEW");
        } else if (event.kind === "refund") {
          const result = refundReceipt(await rpc("upload_offline_refund", { ...args, p_lines: event.lines, p_invoice: event.receipt.invoiceId }));
          if (JSON.stringify(result) !== JSON.stringify(event.receipt)) return reject("REVIEW");
        } else {
          const result = outcome(await rpc("upload_offline_sale", { ...args, p_lines: event.lines, p_tender: event.receipt.payment.tenderedPaisa }), event.key);
          if (result.state !== "COMMITTED" || JSON.stringify(result.receipt) !== JSON.stringify(event.receipt)) return reject("REVIEW");
        }
        local = { ...local, auth, queue, grant: { ...local.grant, sequence: event.sequence } };
        saveOffline(local, now());
      }
      if (!local?.queue.length && refreshAllowance) {
        if (local?.sealPending) {
          const response = record(await rpc("seal_offline_stock", { p_grant: local.grant.id, p_sequence: local.grant.sequence }));
          if (response.sealed !== true) return reject("REVIEW");
          local = { ...local, auth, sealPending: false, grant: { ...local.grant, sealed: true } };
          saveOffline(local);
        }
        const value = record(await rpc("offline_inventory"));
        const grant = offlineGrant(value.grant, now());
        if (grant && grant.sellerId !== actor) return reject("REVIEW");
        if ((local?.sale || local?.refund) && grant?.id !== local.grant.id) return reject("REVIEW");
        if (grant && grant.sequence !== (local?.grant.id === grant.id ? local.grant.sequence : 0)) return reject("REVIEW");
        if (grant) saveOffline({ grant, auth, queue: [], sale: local?.sale, refund: local?.refund,
          refunds: local?.grant.id === grant.id ? local.refunds : undefined });
        else if (local || store.load().offline) saveOffline();
        wallHigh = now();
      }
      disconnected = false; needsReview = false;
    } catch (error) {
      if (isNetwork(error)) { disconnected = true; return; }
      if (error instanceof DesktopCounterRejected && ["INPUT", "CONFLICT", "REVIEW"].includes(error.code)) needsReview = true;
      throw error;
    }
  }

  async function status(key?: string) {
    const value = await rpc("checkout_status", key ? { p_request_key: key } : {});
    const result = outcome(value, key);
    if (key && result.state === "COMMITTED" && store.load().pending?.key === key) cachePaidInvoice(value);
    return result;
  }
  function remember(pending?: PendingSale) { store.save({ ...store.load(), pending }); }
  function rememberPreview(result: SaleStatus, pending?: PendingSale) {
    if (result.state === "PREPARED" && pending?.total !== result.preview.totalPaisa) remember({ ...pending, key: result.requestKey, total: result.preview.totalPaisa });
    return result;
  }
  async function prepare(key: string, sale: SaleIntent) {
    return rememberPreview(outcome(await rpc("prepare_checkout", { p_request_key: key, p_sale: sale }), key), { key, sale });
  }
  async function commit(key: string, tender: string) {
    const value = await rpc("commit_checkout", { p_request_key: key, p_tender: tender });
    const result = outcome(value, key);
    if (result.state === "COMMITTED") cachePaidInvoice(value);
    return result;
  }

  async function recover(): Promise<SaleStatus> {
    const { pending, offline } = store.load();
    if (!pending && offline?.sale) return resumeOffline(offline);
    if (!pending && disconnected) return { state: "UNKNOWN", requestKey: null, offline: true };
    let result: SaleStatus;
    try { result = await status(pending?.key); }
    catch (error) {
      if (!pending && offline?.grant.sellerId === actor && isNetwork(error)) {
        disconnected = true;
        return { state: "UNKNOWN", requestKey: null, offline: true };
      }
      throw error;
    }
    if (!pending) return rememberPreview(result);
    if (result.state === "PREPARED" && pending.tender) return commit(pending.key, pending.tender);
    if (result.state === "UNKNOWN" && pending.sale && !pending.tender) {
      try { return await prepare(pending.key, pending.sale); }
      catch (error) {
        if (error instanceof DesktopCounterRejected && ["INPUT", "CONFLICT"].includes(error.code)) remember();
        throw error;
      }
    }
    if (result.state === "UNKNOWN" || result.state === "CANCELLED" && pending.tender ||
      result.state === "COMMITTED" && pending.tender && result.receipt.payment.tenderedPaisa !== pending.tender) return reject("REVIEW");
    return rememberPreview(result, pending);
  }

  function syncStatus(snapshot = store.load()) {
    const { pending, offline: local } = snapshot;
    const cashPending = !!(pending || local?.sale && !local.sale.receipt || local?.refund && !local.refund.receipt);
    return { disconnected, queued: local?.queue.length ?? 0, canSeal: !!local && !local.grant.sealed && !local.sale && !local.refund && !pending,
      sealPending: !!local?.sealPending, needsReview, cashPending, lastUploadedAtMs: snapshot.lastUploadedAtMs };
  }

  return {
    async cloudReachable() {
      try { return (await transport.send("/auth/v1/health", { method: "GET" })).status === 200; }
      catch { return false; }
    },
    async signIn(email: unknown, password: unknown) {
      staff = undefined; auth = undefined; actor = undefined; disconnected = false; needsReview = false; wallHigh = 0; nextDrawerCheck = 0;
      if (typeof email !== "string" || email.length > 254 || !/^[^\s@]+@[^\s@]+$/.test(email) ||
        typeof password !== "string" || !password || password.length > 512) return reject("PASSWORD");
      const username = email.toLowerCase();
      const alreadyEnrolled = !!store.load().registration?.enrolled;
      try {
        const signed = await transport.password(email, password);
        if (claim(signed.token, "is_anonymous") === true) return reject("PASSWORD");
        if (!alreadyEnrolled) await enrollCashier(signed.token);
        staff = signed;
        await status();
        const sub = claim(signed.token, "sub");
        if (typeof sub === "string" && id.test(sub)) {
          actor = sub;
          const salt = randomBytes(16).toString("hex");
          auth = { email: username, salt, hash: scryptSync(password, salt, 32).toString("hex"),
            refreshToken: staff?.refreshToken ?? signed.refreshToken };
          const local = store.load().offline;
          if (local?.grant.sellerId === actor) saveOffline({ ...local, auth });
          await updateOffline(0);
          await refreshRefundsWhenOnline();
          await refreshDrawer().catch(error => { if (error instanceof DesktopCounterRejected && ["COUNTER", "PASSWORD"].includes(error.code)) throw error; });
        }
      } catch (error) {
        if (error instanceof ApiError && error.kind === "AUTH") return reject("PASSWORD");
        if (!isNetwork(error)) { staff = undefined; auth = undefined; actor = undefined; throw error; }
        if (!alreadyEnrolled) { staff = undefined; return reject("SETUP"); }
        const local = store.load().offline;
        if (!local?.auth || local.auth.email !== username ||
          !timingSafeEqual(scryptSync(password, local.auth.salt, 32), Buffer.from(local.auth.hash, "hex"))) return reject("PASSWORD");
        staff = undefined; auth = local.auth; actor = local.grant.sellerId; disconnected = true;
      }
      return { counterName: registration().label };
    },
    async catalog(query: unknown): Promise<CatalogItem[]> {
      if (typeof query !== "string" || !query.trim() || query.length > 120) return reject("INPUT");
      if (!disconnected) {
        try {
          const result = record(await rpc("catalog", { p_query: query.trim() }));
          if (!Array.isArray(result.items)) return reject();
          return result.items.map(catalogItem);
        } catch (error) {
          if (!isNetwork(error)) throw error;
          disconnected = true;
        }
      }
      const term = query.trim().toLowerCase();
      return offlineCart().grant.items.filter(item => item.allowance !== "0" &&
        [item.name, item.code, item.sizeLabel].join(" ").toLowerCase().includes(term)).slice(0, 100).map(catalogItem);
    },
    async prepare(input: unknown) {
      const sale = basket(input);
      const local = store.load();
      if (local.pending || local.offline?.sale || local.offline?.refund || needsReview) return reject("REVIEW");
      if (disconnected) return prepareOffline(sale);
      requireOpenDrawer(businessDay.format(now()), local);
      let prior: SaleStatus;
      try { prior = await status(); } catch (error) {
        if (!isNetwork(error)) throw error;
        disconnected = true;
        return prepareOffline(sale);
      }
      if (prior.state === "PREPARED") return rememberPreview(prior);
      if (local.offline?.queue.length) return reject("OFFLINE");
      const key = randomUUID();
      remember({ key, sale });
      try { return await prepare(key, sale); }
      catch (error) {
        if (error instanceof DesktopCounterRejected && ["INPUT", "CONFLICT"].includes(error.code)) remember();
        throw error;
      }
    },
    async collect(tender: unknown) {
      const { pending, offline } = store.load();
      const total = pending?.total ?? offline?.sale?.preview.totalPaisa;
      if (!total || pending?.tender || offline?.sale?.receipt) return reject("REVIEW");
      if (typeof tender !== "string" || !money.test(tender) || BigInt(tender) < BigInt(total) ||
        BigInt(tender) > maxCash || BigInt(tender) % BigInt(100) !== BigInt(0)) return reject("INPUT");
      if (!pending && offline?.sale) {
        const { sale, grant, queue } = offline;
        const occurredMs = offlineTime(offline);
        requireOpenDrawer(businessDay.format(occurredMs));
        const receipt = { ...sale.preview, number: sale.key, businessDate: businessDay.format(occurredMs),
          payment: { tenderedPaisa: tender, changePaisa: String(BigInt(tender) - BigInt(total)) } };
        const event = { key: sale.key, sequence: grant.sequence + queue.length + 1, occurredMs, lines: sale.lines, receipt };
        const quantities = new Map(sale.lines.map(line => [line.productId, BigInt(line.quantity)]));
        const items = grant.items.map(item => ({ ...item, allowance: String(BigInt(item.allowance) - (quantities.get(item.id) ?? BigInt(0))) }));
        const invoice = { id: sale.key, number: receipt.number, businessDate: receipt.businessDate,
          lines: sale.lines.map(line => {
            const item = grant.items.find(product => product.id === line.productId)!;
            return { productId: item.id, name: item.name, code: item.code, remaining: line.quantity, unitPaisa: item.sellingPricePaisa };
          }) };
        const refunds = offline.refunds && boundRefundCache({ ...offline.refunds, invoices: [invoice, ...offline.refunds.invoices] });
        const next = { ...offline, refunds, sale: { ...sale, receipt }, queue: [...queue, event], grant: { ...grant, items, highWaterMs: wallHigh } };
        saveOffline(next);
        return resumeOffline(next);
      }
      if (!pending) return reject("REVIEW");
      // Preserve the cash confirmation before any network call. A lost response
      // can only resume this request key with its original tender.
      remember({ ...pending, tender });
      return commit(pending.key, tender);
    },
    recover,
    async done() {
      const { pending, offline } = store.load();
      if (offline?.sale) {
        if (offline.grant.sellerId !== actor || !offline.sale.receipt) return reject("REVIEW");
        saveOffline({ ...offline, sale: undefined });
        return;
      }
      if (!pending) return;
      const result = await status(pending.key);
      if (result.state !== "CANCELLED" && result.state !== "COMMITTED") return reject("REVIEW");
      if (pending.tender && (result.state !== "COMMITTED" || result.receipt.payment.tenderedPaisa !== pending.tender)) return reject("REVIEW");
      remember();
    },
    cancelOffline() {
      const local = store.load().offline;
      if (local?.grant.sellerId !== actor || !local?.sale || local.sale.receipt) return reject("REVIEW");
      saveOffline({ ...local, sale: undefined });
    },
    refundStatus() {
      const local = store.load().offline;
      if (!local?.refund || local.grant.sellerId !== actor) return null;
      return { ...local.refund, syncPending: local.queue.some(event => event.key === local.refund?.key) };
    },
    async findRefunds(input: unknown) {
      if (typeof input !== "string" || input.length > 120) return reject("INPUT");
      if (!store.load().offline?.refunds) await refreshRefundsWhenOnline();
      const local = offlineCart("REFUNDS");
      if (!local.refunds) return reject("REFUNDS");
      const today = businessDay.format(offlineTime(local));
      const term = input.trim().toLowerCase();
      const items = local.refunds.invoices.filter(invoice => invoice.lines.length && withinRefundWindow(invoice.businessDate, today) &&
        (invoice.number.toLowerCase().includes(term) || invoice.lines.some(row => (row.name + " " + row.code).toLowerCase().includes(term))));
      return { items: items.slice(0, 30), loading: !!local.refunds.next, limited: !!local.refunds.limited,
        moreMatches: items.length > 30, disconnected };
    },
    prepareRefund(invoiceId: unknown, input: unknown) {
      if (typeof invoiceId !== "string" || !id.test(invoiceId)) return reject("INPUT");
      const local = offlineCart("REFUNDS");
      if (local.sale || local.refund) return reject("REVIEW");
      requireOpenDrawer(businessDay.format(offlineTime(local)));
      if (local.queue.length >= queueLimit || Buffer.byteLength(JSON.stringify(local.queue)) >= queueBudget) return reject("OFFLINE");
      const lines = refundLines(input);
      const invoice = local.refunds?.invoices.find(row => row.id === invoiceId);
      if (!invoice || !withinRefundWindow(invoice.businessDate, businessDay.format(offlineTime(local)))) return reject("CONFLICT");
      let total = BigInt(0);
      const quoteLines = lines.map(line => {
        const original = invoice.lines.find(item => item.productId === line.productId);
        if (!original || BigInt(line.quantity) > BigInt(original.remaining)) return reject("INPUT");
        const amount = BigInt(line.quantity) * BigInt(original.unitPaisa);
        if (amount <= BigInt(0)) return reject("CONFLICT");
        total += amount;
        return { productId: line.productId, name: original.name, quantity: line.quantity, refundPaisa: String(amount) };
      });
      if (total > maxCash) return reject("INPUT");
      const refund = { key: randomUUID(), lines, quote: { invoiceId, lines: quoteLines, totalPaisa: String(total) } };
      saveOffline({ ...local, refund, grant: { ...local.grant, highWaterMs: wallHigh } });
      return refund;
    },
    collectRefund() {
      const local = offlineCart("REFUNDS");
      const draft = local.refund, cached = local.refunds;
      if (!draft || draft.receipt || !cached || local.sale) return reject("REVIEW");
      const occurredMs = offlineTime(local);
      const today = businessDay.format(occurredMs);
      requireOpenDrawer(today);
      const original = cached.invoices.find(invoice => invoice.id === draft.quote.invoiceId);
      if (!original || !withinRefundWindow(original.businessDate, today)) return reject("REVIEW");
      const quantities = new Map(draft.lines.map(line => [line.productId, BigInt(line.quantity)]));
      const updated = original.lines.map(line => {
        const remaining = BigInt(line.remaining) - (quantities.get(line.productId) ?? BigInt(0));
        if (remaining < BigInt(0)) return reject("REVIEW");
        return { ...line, remaining: String(remaining) };
      }).filter(line => line.remaining !== "0");
      const invoices = cached.invoices.map(row => row.id === original.id ? { ...row, lines: updated } : row).filter(row => row.lines.length);
      const receipt = { ...draft.quote, id: draft.key, businessDate: today };
      const event: OfflineEvent = { kind: "refund", key: draft.key, occurredMs, receipt,
        sequence: local.grant.sequence + local.queue.length + 1, lines: draft.lines };
      saveOffline({ ...local, refund: { ...draft, receipt }, queue: [...local.queue, event],
        refunds: { ...cached, invoices }, grant: { ...local.grant, highWaterMs: wallHigh } });
      return receipt;
    },
    finishRefund(cancel: boolean) {
      const local = store.load().offline;
      if (!local?.refund || local.grant.sellerId !== actor || cancel === !!local.refund.receipt) return reject("REVIEW");
      saveOffline({ ...local, refund: undefined });
    },
    drawerStatus() {
      if (!actor) return reject("PASSWORD");
      const { drawer, offline } = store.load();
      const day = businessDay.format(offline ? offline.grant.serverMs + Math.max(0, now() - offline.grant.localMs) : now());
      const closed = drawer?.closedDate === day;
      return { enabled: !!drawer?.enabled && !!offline && !offline.grant.sealed, closed, approved: closed && drawer?.approvedDate === day, last: drawer?.last,
        pending: !!drawer?.last && !!offline?.queue.some(event => event.key === drawer.last?.id) };
    },
    recordExpense(input: unknown) { return recordDrawer("expense", input); },
    closeDrawer(input: unknown) { return recordDrawer("close", input); },
    syncStatus,
    async sync(automatic = false) {
      if (!actor && !staff) return reject("PASSWORD");
      const before = syncStatus();
      // Leave the active cash handover and original checkout recovery on their own path.
      if (!before.cashPending && (!automatic || !needsReview)) {
        const refresh = !automatic || !before.queued;
        if (actor) await updateOffline(automatic ? 1 : 3, refresh);
        if (refresh) {
          await refreshRefundsWhenOnline();
          await refreshDrawer().catch(error => { if (error instanceof DesktopCounterRejected && ["COUNTER", "PASSWORD"].includes(error.code)) throw error; });
        }
      }
      return syncStatus();
    },
    async sealOffline() {
      const local = store.load().offline;
      if (!local || local.grant.sellerId !== actor || local.sale || local.refund || store.load().pending) return reject("REVIEW");
      if (!local.grant.sealed) saveOffline({ ...local, sealPending: true });
      await updateOffline(20);
      return { sealed: !store.load().offline?.sealPending };
    },
    signOut() { staff = undefined; auth = undefined; actor = undefined; },
  };
}
