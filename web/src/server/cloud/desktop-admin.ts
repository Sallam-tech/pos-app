import "server-only";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { ApiError, claim, createOwnerTransport, type Config } from "./owner-api";
import type { CounterStore } from "./desktop-counter";

export type AdminOverview = { shopName: string; ready: false } | {
  shopName: string; ready: true; businessDate: string; activeProducts: string; invoiceCount: string; salesPaisa: string;
  refundsPaisa?: string; netSalesPaisa?: string;
};

export class DesktopAdminRejected extends Error {
  constructor(readonly code: "PASSWORD" | "AUTHENTICATOR" | "CODE" | "OWNER" | "EXPIRED" | "UNAVAILABLE" | "COUNTER" | "ALLOCATION" | "OPERATIONS") { super(code); }
}

const whole = /^(?:0|[1-9][0-9]{0,39})$/;
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const fail = () => new DesktopAdminRejected("UNAVAILABLE");
const allocationError = () => new DesktopAdminRejected("ALLOCATION");

export function createDesktopAdmin(config: Config, fetcher?: typeof fetch, now = Date.now, counterStore?: CounterStore) {
  const transport = createOwnerTransport(config, fetcher);
  let challenge: { token: string; factorId: string; expiresAtMs: number } | undefined;
  let session: { token: string; shopName: string; expiresAtMs: number } | undefined;

  function expiry(token: string, providerExpiry: number, maximumMs: number) {
    const exp = claim(token, "exp");
    if (typeof exp !== "number" || !Number.isSafeInteger(exp) || typeof claim(token, "sub") !== "string" || claim(token, "is_anonymous") === true) throw fail();
    const result = Math.min(exp * 1000, providerExpiry, now() + maximumMs);
    if (result <= now()) throw new DesktopAdminRejected("EXPIRED");
    return result;
  }

  async function readOverview(active: NonNullable<typeof session>): Promise<AdminOverview> {
    const result = await transport.send("/rest/v1/rpc/pos_shared_admin_overview", { token: active.token, body: {} });
    if (result.status === 401 || result.status === 403) { session = undefined; throw new DesktopAdminRejected("OWNER"); }
    if (active.expiresAtMs <= now()) { session = undefined; throw new DesktopAdminRejected("EXPIRED"); }
    // Existing shops can sign in with their established owner account while the
    // shared data migration is pending. Never substitute the old viewer figures.
    if (result.status === 404 && result.body?.code === "PGRST202") return { shopName: active.shopName, ready: false };
    const row = result.body;
    if (result.status !== 200 || !row || typeof row.shopName !== "string" || !row.shopName || row.shopName.length > 160) throw fail();
    if (row.ready === false) return { shopName: row.shopName, ready: false };
    if (row.ready !== true || typeof row.businessDate !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(row.businessDate) ||
      typeof row.activeProducts !== "string" || !whole.test(row.activeProducts) || typeof row.invoiceCount !== "string" || !whole.test(row.invoiceCount) ||
      typeof row.salesPaisa !== "string" || !whole.test(row.salesPaisa)) throw fail();
    const summary = { shopName: row.shopName, ready: true as const, businessDate: row.businessDate,
      activeProducts: row.activeProducts, invoiceCount: row.invoiceCount, salesPaisa: row.salesPaisa };
    const { refundsPaisa, netSalesPaisa } = row;
    if (refundsPaisa === undefined && netSalesPaisa === undefined) return summary;
    if (typeof refundsPaisa !== "string" || !whole.test(refundsPaisa)
      || typeof netSalesPaisa !== "string" || !/^-?(?:0|[1-9][0-9]{0,39})$/.test(netSalesPaisa)) throw fail();
    return { ...summary, refundsPaisa, netSalesPaisa };
  }

  async function adminRpc(name: string, body = {}, code: "ALLOCATION" | "OPERATIONS" = "ALLOCATION") {
    if (!session || session.expiresAtMs <= now()) { session = undefined; throw new DesktopAdminRejected("EXPIRED"); }
    const active = session;
    const result = await transport.send("/rest/v1/rpc/pos_shared_" + name, { token: active.token, body });
    if (result.status === 401 || result.status === 403) { session = undefined; throw new DesktopAdminRejected("OWNER"); }
    if (active.expiresAtMs <= now()) { session = undefined; throw new DesktopAdminRejected("EXPIRED"); }
    if ([400, 404, 409].includes(result.status)) throw new DesktopAdminRejected(code);
    if (result.status !== 200) throw fail();
    return result.body;
  }
  const operationsRpc = (name: string, body = {}) => adminRpc(name, body, "OPERATIONS");
  function matches(value: unknown, rule: RegExp) {
    if (typeof value !== "string" || !rule.test(value)) throw new DesktopAdminRejected("OPERATIONS");
    return value;
  }
  const key = (value: unknown) => matches(value, uuid);
  const date = (value: unknown) => matches(value, /^\d{4}-\d{2}-\d{2}$/);
  const quantity = (value: unknown) => matches(value, /^(?:0|[1-9][0-9]{0,11})$/);
  function revision(value: unknown) {
    if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value >= 2147483647) throw new DesktopAdminRejected("OPERATIONS");
    return value;
  }
  function fields(value: unknown): Record<string, unknown> {
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new DesktopAdminRejected("OPERATIONS");
    return value as Record<string, unknown>;
  }

  return {
    async start(email: unknown, password: unknown) {
      challenge = undefined; session = undefined;
      if (typeof email !== "string" || email.length > 254 || !/^[^\s@]+@[^\s@]+$/.test(email) ||
        typeof password !== "string" || !password || password.length > 512) throw new DesktopAdminRejected("PASSWORD");
      const signed = await transport.password(email, password).catch((error: unknown) => {
        if (error instanceof ApiError && error.kind === "AUTH") throw new DesktopAdminRejected("PASSWORD");
        throw fail();
      });
      const factorId = await transport.verifiedTotp(signed.token);
      if (!factorId || !/^[A-Za-z0-9_-]{1,80}$/.test(factorId)) throw new DesktopAdminRejected("AUTHENTICATOR");
      challenge = { token: signed.token, factorId, expiresAtMs: expiry(signed.token, signed.expiresAtMs, 300000) };
    },
    async verify(code: unknown) {
      if (!challenge || challenge.expiresAtMs <= now()) throw new DesktopAdminRejected("EXPIRED");
      if (typeof code !== "string" || !/^\d{6}$/.test(code)) throw new DesktopAdminRejected("CODE");
      const pending = challenge;
      const verified = await transport.verifyTotp(pending.token, pending.factorId, code).catch((error: unknown) => {
        if (error instanceof ApiError && error.kind === "BAD" && error.step === "VERIFY") throw new DesktopAdminRejected("CODE");
        if (error instanceof ApiError && error.kind === "AUTH") throw new DesktopAdminRejected("EXPIRED");
        throw fail();
      });
      if (claim(verified.token, "aal") !== "aal2" || claim(verified.token, "sub") !== claim(pending.token, "sub")) throw new DesktopAdminRejected("OWNER");
      let owner = await transport.send("/rest/v1/rpc/pos_shared_setup_shop", { token: verified.token, body: {} });
      let shopName = owner.body?.name;
      if (owner.status === 404 && owner.body?.code === "PGRST202") {
        owner = await transport.send("/rest/v1/rpc/pos_owner_status", { token: verified.token, body: {} });
        shopName = owner.body?.shopName;
      }
      if (owner.status === 401 || owner.status === 403) throw new DesktopAdminRejected("OWNER");
      if (owner.status !== 200 || typeof shopName !== "string" || !shopName || shopName.length > 160) throw fail();
      const active = { token: verified.token, shopName, expiresAtMs: expiry(verified.token, verified.expiresAtMs, 3600000) };
      const overview = await readOverview(active);
      challenge = undefined;
      session = active;
      return { expiresAtMs: active.expiresAtMs, overview, counterSetupAllowed: !!counterStore };
    },
    async overview() {
      if (!session || session.expiresAtMs <= now()) { session = undefined; throw new DesktopAdminRejected("EXPIRED"); }
      const active = session;
      return { expiresAtMs: active.expiresAtMs, overview: await readOverview(active), counterSetupAllowed: !!counterStore };
    },
    async registerCounter(input: unknown) {
      if (!session || session.expiresAtMs <= now()) throw new DesktopAdminRejected("EXPIRED");
      if (!counterStore || typeof input !== "string" || !input.trim() || input.trim().length > 60 || /[\u0000-\u001f\u007f]/.test(input)) throw new DesktopAdminRejected("COUNTER");
      const active = session, label = input.trim();
      const shop = await transport.send("/rest/v1/rpc/pos_shared_setup_shop", { token: active.token, body: {} });
      if (shop.status === 401 || shop.status === 403) throw new DesktopAdminRejected("OWNER");
      if (shop.status !== 200 || shop.body?.ready !== true || typeof shop.body.id !== "string") throw new DesktopAdminRejected("COUNTER");
      const stored = counterStore.load(), previous = stored.registration;
      if (previous && previous.shopId !== shop.body.id) throw new DesktopAdminRejected("COUNTER");
      if (previous?.enrolled) return { counterName: previous.label };
      if (previous && previous.label !== label) throw new DesktopAdminRejected("COUNTER");
      const registration = previous ?? { id: randomUUID(), shopId: shop.body.id, label, secret: randomBytes(32).toString("hex"), enrolled: false };
      if (!previous) counterStore.save({ ...stored, registration });
      const result = await transport.send("/rest/v1/rpc/pos_shared_enroll_counter", { token: active.token, body: {
        p_counter: registration.id, p_label: registration.label,
        p_secret_hash: createHash("sha256").update(Buffer.from(registration.secret, "hex")).digest("hex"),
      } });
      if (result.status !== 200 || result.body?.id !== registration.id || result.body.label !== registration.label) throw new DesktopAdminRejected("COUNTER");
      counterStore.save({ ...counterStore.load(), registration: { ...registration, enrolled: true } });
      return { counterName: registration.label };
    },
    async offlineAllocations() {
      const items = await adminRpc("offline_allocations");
      if (!Array.isArray(items)) throw fail();
      return items.map(row => {
        if (!row || typeof row.counterId !== "string" || !uuid.test(row.counterId)
          || typeof row.label !== "string" || row.label.length > 60
          || row.grantId !== null && (typeof row.grantId !== "string" || !uuid.test(row.grantId))
          || typeof row.sealed !== "boolean" || row.expired !== null && typeof row.expired !== "boolean") throw fail();
        return { counterId: String(row.counterId), label: String(row.label), grantId: row.grantId === null ? null : String(row.grantId),
          sealed: row.sealed === true, expired: row.expired === true };
      });
    },
    async issueOfflineStock(counter: unknown, input: unknown) {
      if (typeof counter !== "string" || !uuid.test(counter) || typeof input !== "string" || input.length > 24000) throw allocationError();
      const lines = input.trim().split(/\r?\n/).map(line => {
        const match = /^(.{1,32}?),\s*([1-9][0-9]{0,11})$/.exec(line.trim());
        if (!match) throw allocationError();
        return { code: match[1].trim(), quantity: match[2] };
      });
      if (lines.length > 500 || lines.some(row => !row.code) || new Set(lines.map(row => row.code)).size !== lines.length) throw allocationError();
      const response = await adminRpc("issue_offline_stock", { p_counter: counter, p_lines: lines });
      if (typeof response?.id !== "string" || !uuid.test(response.id)) throw fail();
      return { id: response.id };
    },
    async releaseOfflineStock(counter: unknown, grant: unknown) {
      if (typeof counter !== "string" || !uuid.test(counter) || typeof grant !== "string" || !uuid.test(grant)) throw allocationError();
      if ((await adminRpc("release_offline_stock", { p_counter: counter, p_grant: grant }))?.released !== true) throw fail();
    },
    drawerReport(value: unknown) { return operationsRpc("admin_drawers", { p_date: date(value) }); },
    approveDrawer(id: unknown, note: unknown) {
      return operationsRpc("approve_drawer", { p_closing: key(id), p_note: matches(note, /^[^\x00-\x1f\x7f]{0,160}$/) });
    },
    recoveryCounters() { return operationsRpc("recovery_counters"); },
    retireCounter(id: unknown) { return operationsRpc("revoke_counter", { p_counter: key(id) }); },
    reportMissing(grant: unknown, note: unknown) {
      return operationsRpc("report_missing_counter", { p_grant: key(grant), p_note: matches(note, /^[^\x00-\x1f\x7f]{1,160}$/) });
    },
    inspectCheckout(id: unknown) { return operationsRpc("inspect_checkout", { p_request_key: key(id) }); },
    reconcileCheckout(id: unknown, details: unknown) {
      const row = fields(details);
      const action = matches(row.action, /^(CANCEL_NO_CASH|RECORD_CASH_RECEIVED)$/);
      return operationsRpc("reconcile_checkout", { p_request_key: key(id), p_action: action,
        p_reason: matches(row.reason, /^[^\x00-\x1f\x7f]{1,200}$/),
        p_tender: action === "RECORD_CASH_RECEIVED" ? matches(row.tender, /^[1-9][0-9]{0,14}00$/) : null,
        p_paid_on: action === "RECORD_CASH_RECEIVED" ? date(row.paidOn) : null });
    },
    reconcileMissing(grant: unknown, details: unknown) {
      const row = fields(details), lines = Object.entries(fields(row.lines));
      if (lines.length > 500) throw new DesktopAdminRejected("OPERATIONS");
      return operationsRpc("reconcile_missing_counter", { p_grant: key(grant), p_sequence: revision(row.sequence),
        p_cash_difference: matches(row.cash, /^(?:0|-?[1-9][0-9]{0,13})$/), p_note: matches(row.note, /^[^\x00-\x1f\x7f]{1,160}$/),
        p_lines: Object.fromEntries(lines.map(([id, count]) => [key(id), quantity(count)])) });
    },
    pendingInspections(query: unknown) {
      return operationsRpc("pending_inspections", { p_query: matches(query, /^[^\x00-\x1f\x7f]{0,120}$/) });
    },
    saveInspection(id: unknown, details: unknown) {
      const row = fields(details);
      if (!Array.isArray(row.lines) || !row.lines.length || row.lines.length > 50) throw new DesktopAdminRejected("OPERATIONS");
      const lines = row.lines.map(value => {
        const line = fields(value);
        return { productId: key(line.productId), restock: quantity(line.restock), writeOff: quantity(line.writeOff) };
      });
      return operationsRpc("save_inspection", { p_refund: key(id), p_revision: revision(row.revision),
        p_note: matches(row.note, /^[^\x00-\x1f\x7f]{1,160}$/), p_lines: lines });
    },
    signOut() { challenge = undefined; session = undefined; },
  };
}
