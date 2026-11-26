import "server-only";
import type { AuthorizedTransaction } from "../auth/types";
import { readFinancialSource } from "../reports/financial";
import type { CloudReader, CloudRow, CloudValue } from "./source";

export type EntityType = "product" | "invoice" | "day" | "month" | "expense" | "closing" | "shop";
export interface Entity {
  readonly type: EntityType;
  readonly id: string;
  readonly date: string | null;
  readonly search: string;
  readonly dto: Record<string, unknown>;
}

const SCALE = BigInt(1000000);
const text = (v: CloudValue | undefined): string => (v === null || v === undefined ? "" : String(v));
const money = (v: CloudValue | undefined): string => (typeof v === "bigint" ? v.toString() : "0");
const nullableMoney = (v: CloudValue | undefined): string | null => (typeof v === "bigint" ? v.toString() : null);
const quantity = (v: CloudValue | undefined): string => (typeof v === "bigint" ? (v / SCALE).toString() : "0");
const flag = (v: CloudValue | undefined): boolean => v === BigInt(1);
const lower = (s: string, max = 600): string => s.toLowerCase().slice(0, max);

// Every append-only ledger table the observer follows by rowid. rowid grows in commit order because the
// schema forbids UPDATE and DELETE on these tables (verified in the migrations), so "rowid above the mark" is complete.
export const WATCHED_TABLES = [
  "sales", "sale_lines", "sale_payments", "returns", "return_lines", "refund_payments", "return_dispositions",
  "invoice_revisions", "invoice_revision_lines", "invoice_cash_adjustments", "invoice_settlements",
  "financial_events", "expenses", "expense_revisions", "daily_closings", "closing_adjustments", "shop_settings_revisions",
] as const;
export type Watermarks = Record<string, string>;

export async function readWatermarks(r: CloudReader): Promise<Watermarks> {
  const marks: Watermarks = {};
  for (const table of WATCHED_TABLES) marks[table] = text((await r.get("SELECT coalesce(max(rowid),0) AS m FROM " + table))?.m);
  return marks;
}

/** A restored or replaced database has lower rowids than the stored marks: the old stream can no longer be trusted. */
export function watermarksWentBackwards(current: Watermarks, stored: Watermarks): boolean {
  return WATCHED_TABLES.some(t => BigInt(current[t] ?? "0") < BigInt(stored[t] ?? "0"));
}

export async function readProductVersions(r: CloudReader): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const row of await r.all("SELECT p.id AS id,p.version AS pv,coalesce(b.version,0) AS bv FROM products p LEFT JOIN stock_balances b ON b.product_id=p.id")) {
    out[text(row.id)] = text(row.pv) + ":" + text(row.bv);
  }
  return out;
}

export interface ChangeSet {
  readonly overflow: boolean;
  readonly products: string[];
  readonly invoices: string[];
  readonly expenses: string[];
  readonly closings: string[];
  readonly days: string[];
  readonly months: string[];
  readonly shop: boolean;
  readonly empty: boolean;
}
export const MAX_ENTITIES = 500;

/** Which owner records could have changed since the stored marks. Over `limit` entities means "rebuild instead". */
export async function detectChanges(r: CloudReader, stored: Watermarks, current: Watermarks, sentProducts: Record<string, string>, nowProducts: Record<string, string>, limit = MAX_ENTITIES): Promise<ChangeSet> {
  const invoices = new Set<string>(), expenses = new Set<string>(), closings = new Set<string>(), days = new Set<string>();
  let overflow = false;
  const moved = (t: string) => BigInt(current[t]) > BigInt(stored[t] ?? "0");
  const take = async (sql: string, table: string, into: (row: CloudRow) => void) => {
    if (!moved(table)) return;
    const rows = await r.all(sql + " LIMIT " + (limit + 1), [BigInt(stored[table] ?? "0")]);
    if (rows.length > limit) overflow = true;
    for (const row of rows) into(row);
  };
  const addInvoice = (row: CloudRow) => invoices.add(text(row.invoice_id ?? row.id));
  const addDay = (row: CloudRow) => { if (row.d) days.add(text(row.d)); };
  await take("SELECT id,business_date AS d FROM sales WHERE rowid>?", "sales", row => { invoices.add(text(row.id)); addDay(row); });
  for (const t of ["sale_lines", "sale_payments", "returns", "return_lines", "refund_payments", "invoice_revisions", "invoice_revision_lines", "invoice_cash_adjustments", "invoice_settlements"]) {
    await take("SELECT DISTINCT invoice_id FROM " + t + " WHERE rowid>?", t, addInvoice);
  }
  await take("SELECT DISTINCT rl.invoice_id AS invoice_id FROM return_dispositions d JOIN return_lines rl ON rl.id=d.return_line_id WHERE d.rowid>?", "return_dispositions", addInvoice);
  await take("SELECT DISTINCT effective_date AS d FROM financial_events WHERE rowid>?", "financial_events", addDay);
  await take("SELECT id,business_date AS d FROM expenses WHERE rowid>?", "expenses", row => { expenses.add(text(row.id)); addDay(row); });
  await take("SELECT DISTINCT expense_id AS id,effective_date AS d FROM expense_revisions WHERE rowid>?", "expense_revisions", row => { expenses.add(text(row.id)); addDay(row); });
  await take("SELECT id,business_date AS d FROM daily_closings WHERE rowid>?", "daily_closings", row => { closings.add(text(row.id)); addDay(row); });
  await take("SELECT DISTINCT a.closing_id AS id,c.business_date AS d FROM closing_adjustments a JOIN daily_closings c ON c.id=a.closing_id WHERE a.rowid>?", "closing_adjustments", row => { closings.add(text(row.id)); addDay(row); });
  const products = Object.keys(nowProducts).filter(id => sentProducts[id] !== nowProducts[id]);
  if (products.length > limit) overflow = true;
  const months = new Set([...days].map(d => d.slice(0, 7)));
  const shop = products.length > 0 || moved("shop_settings_revisions");
  const total = products.length + invoices.size + expenses.size + closings.size + days.size + months.size + (shop ? 1 : 0);
  if (total > limit) overflow = true;
  return {
    overflow, products, invoices: [...invoices].sort(), expenses: [...expenses].sort(), closings: [...closings].sort(),
    days: [...days].sort(), months: [...months].sort(), shop, empty: total === 0,
  };
}

const placeholders = (n: number) => Array.from({ length: n }, () => "?").join(",");

export async function buildProducts(r: CloudReader, ids: readonly string[]): Promise<Entity[]> {
  const out: Entity[] = [];
  for (let i = 0; i < ids.length; i += 200) {
    const part = ids.slice(i, i + 200);
    const rows = await r.all(
      "SELECT p.id,p.code,p.name,p.category,p.size_label,p.unit,p.current_cost_m,p.selling_price_m,p.low_stock_q,p.selling_active,p.archived_at_ms,p.version AS pv,b.sellable_q,b.stock_value_m,b.version AS bv FROM products p LEFT JOIN stock_balances b ON b.product_id=p.id WHERE p.id IN (" + placeholders(part.length) + ") ORDER BY p.id",
      part);
    for (const row of rows) {
      const q = typeof row.sellable_q === "bigint" ? row.sellable_q : BigInt(0), threshold = row.low_stock_q as bigint;
      out.push({
        type: "product", id: text(row.id), date: null,
        search: lower([row.name, row.code, row.category, row.size_label].map(text).join(" ")),
        dto: {
          id: text(row.id), code: text(row.code), name: text(row.name), category: row.category === null ? null : text(row.category),
          sizeLabel: row.size_label === null ? null : text(row.size_label), unit: text(row.unit),
          buyingCostPaisa: money(row.current_cost_m), sellingPricePaisa: nullableMoney(row.selling_price_m),
          quantity: quantity(q), lowStockThreshold: quantity(threshold),
          stockStatus: q === BigInt(0) ? "OUT" : q <= threshold ? "LOW" : "OK",
          stockValuePaisa: money(row.stock_value_m), sellingActive: flag(row.selling_active),
          archived: row.archived_at_ms !== null, version: text(row.pv) + ":" + text(row.bv),
        },
      });
    }
  }
  return out;
}

export async function buildInvoice(r: CloudReader, id: string): Promise<Entity | undefined> {
  const sale = await r.get("SELECT id,invoice_number,recorded_at_ms,business_date,line_count,charged_m,cogs_m,profit_m FROM sales WHERE id=?", [id]);
  if (!sale) return undefined;
  const lines = await r.all("SELECT id,line_no,product_id,code,name,size_label,unit,quantity_q,unit_price_m,discount_percent,unit_payable_m,charged_m,cost_snapshot_m,cogs_m FROM sale_lines WHERE invoice_id=? ORDER BY line_no", [id]);
  const byLine = new Map(lines.map(l => [text(l.id), l]));
  const payment = await r.get("SELECT tendered_m,change_m,net_received_m,recorded_at_ms FROM sale_payments WHERE invoice_id=?", [id]);
  const returns = await r.all("SELECT id,total_m,cash_date,recorded_at_ms FROM returns WHERE invoice_id=? ORDER BY rowid", [id]);
  const returnLines = await r.all("SELECT return_id,sale_line_id,quantity_q,refund_m FROM return_lines WHERE invoice_id=? ORDER BY rowid", [id]);
  const dispositions = await r.all("SELECT rl.return_id AS return_id,d.decision AS decision,d.quantity_q AS quantity_q FROM return_dispositions d JOIN return_lines rl ON rl.id=d.return_line_id WHERE rl.invoice_id=? ORDER BY d.rowid", [id]);
  const revisions = await r.all("SELECT id,revision,charged_m,cogs_m,profit_m,reason,effective_date,recorded_at_ms FROM invoice_revisions WHERE invoice_id=? ORDER BY revision", [id]);
  const cashAdjustments = await r.all("SELECT amount_m,cash_date,recorded_at_ms FROM invoice_cash_adjustments WHERE invoice_id=? ORDER BY rowid", [id]);
  const latest = revisions[revisions.length - 1];
  const currentLines = latest
    ? await r.all("SELECT line_no,sale_line_id,quantity_q,unit_price_m,discount_percent,unit_payable_m,charged_m,cost_snapshot_m,cogs_m FROM invoice_revision_lines WHERE revision_id=? ORDER BY line_no", [text(latest.id)])
    : [];
  const mapLine = (l: CloudRow, original?: CloudRow) => ({
    lineNo: text(l.line_no), productId: original ? text(original.product_id) : undefined, code: original ? text(original.code) : undefined,
    name: original ? text(original.name) : undefined, sizeLabel: original && original.size_label !== null ? text(original.size_label) : null,
    quantity: quantity(l.quantity_q), unitPricePaisa: money(l.unit_price_m), discountPercent: text(l.discount_percent),
    unitPayablePaisa: money(l.unit_payable_m), chargedPaisa: money(l.charged_m), costSnapshotPaisa: money(l.cost_snapshot_m), cogsPaisa: money(l.cogs_m),
  });
  const original = lines.map(l => mapLine(l, l));
  return {
    type: "invoice", id, date: text(sale.business_date),
    search: lower(text(sale.invoice_number) + " " + lines.map(l => text(l.name) + " " + text(l.code)).join(" ")),
    dto: {
      id, invoiceNumber: text(sale.invoice_number), businessDate: text(sale.business_date), recordedAtMs: text(sale.recorded_at_ms),
      lineCount: text(sale.line_count), chargedPaisa: money(sale.charged_m), cogsPaisa: money(sale.cogs_m), profitPaisa: money(sale.profit_m),
      lines: original,
      payment: payment ? { tenderedPaisa: money(payment.tendered_m), changePaisa: money(payment.change_m), netReceivedPaisa: money(payment.net_received_m), recordedAtMs: text(payment.recorded_at_ms) } : null,
      returns: returns.map(x => ({
        id: text(x.id), totalRefundPaisa: money(x.total_m), cashDate: text(x.cash_date), recordedAtMs: text(x.recorded_at_ms),
        lines: returnLines.filter(l => text(l.return_id) === text(x.id)).map(l => ({ name: text(byLine.get(text(l.sale_line_id))?.name), quantity: quantity(l.quantity_q), refundPaisa: money(l.refund_m) })),
        dispositions: dispositions.filter(d => text(d.return_id) === text(x.id)).map(d => ({ decision: text(d.decision), quantity: quantity(d.quantity_q) })),
      })),
      corrections: revisions.map(v => ({ revision: text(v.revision), effectiveDate: text(v.effective_date), reason: text(v.reason), chargedPaisa: money(v.charged_m), cogsPaisa: money(v.cogs_m), profitPaisa: money(v.profit_m), recordedAtMs: text(v.recorded_at_ms) })),
      cashAdjustments: cashAdjustments.map(a => ({ amountPaisa: money(a.amount_m), cashDate: text(a.cash_date), recordedAtMs: text(a.recorded_at_ms) })),
      currentLines: latest ? currentLines.map(l => mapLine(l, byLine.get(text(l.sale_line_id)))) : null,
    },
  };
}

export async function buildExpense(r: CloudReader, id: string): Promise<Entity | undefined> {
  const row = await r.get("SELECT e.id,e.business_date,v.revision,v.status,v.amount_m,v.effective_m,v.reason,v.recorded_at_ms FROM expenses e JOIN expense_revisions v ON v.expense_id=e.id AND v.revision=(SELECT max(x.revision) FROM expense_revisions x WHERE x.expense_id=e.id) WHERE e.id=?", [id]);
  if (!row) return undefined;
  return {
    type: "expense", id, date: text(row.business_date), search: lower("exp-" + id + " " + text(row.reason)),
    dto: { id, reference: "EXP-" + id, businessDate: text(row.business_date), reason: text(row.reason), status: text(row.status), revision: text(row.revision), amountPaisa: money(row.amount_m), effectivePaisa: money(row.effective_m), recordedAtMs: text(row.recorded_at_ms) },
  };
}

function parsed(value: CloudValue | undefined): unknown {
  try { return JSON.parse(text(value)); } catch { return null; }
}
export async function buildClosing(r: CloudReader, id: string): Promise<Entity | undefined> {
  const row = await r.get("SELECT id,business_date,status,snapshot_json,recorded_at_ms FROM daily_closings WHERE id=?", [id]);
  if (!row) return undefined;
  const adjustments = await r.all("SELECT source_kind,effect_json,recorded_at_ms FROM closing_adjustments WHERE closing_id=? ORDER BY rowid LIMIT 51", [id]);
  return {
    type: "closing", id, date: text(row.business_date), search: lower("closing " + text(row.business_date) + " " + text(row.status)),
    dto: {
      id, businessDate: text(row.business_date), status: text(row.status), recordedAtMs: text(row.recorded_at_ms), snapshot: parsed(row.snapshot_json),
      adjustments: adjustments.slice(0, 50).map(a => ({ kind: text(a.source_kind), effect: parsed(a.effect_json), recordedAtMs: text(a.recorded_at_ms) })),
      adjustmentsComplete: adjustments.length <= 50,
    },
  };
}

function financialDto(f: Awaited<ReturnType<typeof readFinancialSource>>) {
  return {
    revenuePaisa: f.revenuePaisa, refundsPaisa: f.refundsPaisa, cogsPaisa: f.cogsPaisa, grossProfitPaisa: f.grossProfitPaisa,
    expensesPaisa: f.expensesPaisa, netProfitPaisa: f.netProfitPaisa, cashMovementPaisa: f.recordedCashMovementPaisa,
    products: f.products, productsComplete: f.productComparisonComplete, activeProducts: f.activeProducts,
  };
}
const asTransaction = (r: CloudReader) => r as unknown as AuthorizedTransaction;
export async function buildDay(r: CloudReader, date: string): Promise<Entity> {
  const f = await readFinancialSource(asTransaction(r), 41, date, date);
  const invoices = await r.get("SELECT count(*) AS n FROM sales WHERE business_date=?", [date]);
  return { type: "day", id: date, date, search: date, dto: { date, invoiceCount: text(invoices?.n), ...financialDto(f) } };
}
export async function buildMonth(r: CloudReader, month: string): Promise<Entity> {
  const [y, m] = month.split("-").map(Number), last = new Date(Date.UTC(y, m, 0)).getUTCDate();
  const from = month + "-01", to = month + "-" + String(last).padStart(2, "0");
  const f = await readFinancialSource(asTransaction(r), 41, from, to);
  const invoices = await r.get("SELECT count(*) AS n FROM sales WHERE business_date BETWEEN ? AND ?", [from, to]);
  return { type: "month", id: month, date: from, search: month, dto: { month, from, to, invoiceCount: text(invoices?.n), ...financialDto(f) } };
}

export async function buildShop(r: CloudReader): Promise<Entity> {
  const settings = await r.get("SELECT revision,shop_name,address,phone,footer,receipt_layout,currency,timezone,recorded_at_ms FROM shop_settings_revisions ORDER BY revision DESC LIMIT 1");
  const stock = await r.get("SELECT count(*) AS products,sum(CASE WHEN p.archived_at_ms IS NULL THEN 1 ELSE 0 END) AS active,coalesce(sum(b.stock_value_m),0) AS value,sum(CASE WHEN coalesce(b.sellable_q,0)=0 THEN 1 ELSE 0 END) AS out,sum(CASE WHEN b.sellable_q>0 AND b.sellable_q<=p.low_stock_q THEN 1 ELSE 0 END) AS low FROM products p LEFT JOIN stock_balances b ON b.product_id=p.id");
  return {
    type: "shop", id: "shop", date: null, search: "shop",
    dto: {
      settings: settings ? { revision: text(settings.revision), shopName: text(settings.shop_name), address: text(settings.address), phone: text(settings.phone), footer: text(settings.footer), receiptLayout: text(settings.receipt_layout), currency: text(settings.currency), timezone: text(settings.timezone) } : null,
      inventory: { products: text(stock?.products), activeProducts: text(stock?.active), stockValuePaisa: money(stock?.value), outOfStock: text(stock?.out), lowStock: text(stock?.low) },
    },
  };
}

export type Stage = "shop" | "products" | "invoices" | "expenses" | "closings" | "days" | "months";
export const STAGES: readonly Stage[] = ["shop", "products", "invoices", "expenses", "closings", "days", "months"];
const DAYS = "SELECT effective_date AS d FROM financial_events UNION SELECT business_date FROM sales UNION SELECT business_date FROM daily_closings UNION SELECT business_date FROM expenses";

/** The next keys of one stage after `after`, in a stable order, for full (re)builds. */
export async function listStage(r: CloudReader, stage: Stage, after: string | null, limit: number): Promise<string[]> {
  const a = after ?? "";
  const keys = (rows: CloudRow[]) => rows.map(x => text(x.k));
  switch (stage) {
    case "shop": return after === null ? ["shop"] : [];
    case "products": return keys(await r.all("SELECT id AS k FROM products WHERE id>? ORDER BY id LIMIT ?", [a, BigInt(limit)]));
    case "invoices": return keys(await r.all("SELECT id AS k FROM sales WHERE id>? ORDER BY id LIMIT ?", [a, BigInt(limit)]));
    case "expenses": return keys(await r.all("SELECT id AS k FROM expenses WHERE id>? ORDER BY id LIMIT ?", [a, BigInt(limit)]));
    case "closings": return keys(await r.all("SELECT id AS k FROM daily_closings WHERE id>? ORDER BY id LIMIT ?", [a, BigInt(limit)]));
    case "days": return keys(await r.all("SELECT d AS k FROM (" + DAYS + ") WHERE d>? ORDER BY d LIMIT ?", [a, BigInt(limit)]));
    case "months": return keys(await r.all("SELECT DISTINCT substr(d,1,7) AS k FROM (" + DAYS + ") WHERE substr(d,1,7)>? ORDER BY k LIMIT ?", [a, BigInt(limit)]));
  }
}

export async function buildOne(r: CloudReader, stage: Stage, key: string): Promise<Entity | undefined> {
  switch (stage) {
    case "shop": return buildShop(r);
    case "products": return (await buildProducts(r, [key]))[0];
    case "invoices": return buildInvoice(r, key);
    case "expenses": return buildExpense(r, key);
    case "closings": return buildClosing(r, key);
    case "days": return buildDay(r, key);
    case "months": return buildMonth(r, key);
  }
}

/** Build the entities of a detected change set (all of it, or none: the caller already checked the size). */
export async function buildChanges(r: CloudReader, changes: ChangeSet): Promise<Entity[]> {
  const out: Entity[] = [];
  if (changes.shop) out.push(await buildShop(r));
  out.push(...await buildProducts(r, changes.products));
  for (const id of changes.invoices) { const e = await buildInvoice(r, id); if (e) out.push(e); }
  for (const id of changes.expenses) { const e = await buildExpense(r, id); if (e) out.push(e); }
  for (const id of changes.closings) { const e = await buildClosing(r, id); if (e) out.push(e); }
  for (const d of changes.days) out.push(await buildDay(r, d));
  for (const m of changes.months) out.push(await buildMonth(r, m));
  return out;
}
