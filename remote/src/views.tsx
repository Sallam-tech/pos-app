import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import { ApiError, type Api, type RecordType } from "./api";
import { freshness, num, pkr, storage, today, when, whenIso } from "./format";

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any -- records are rendered defensively
const message = (e: unknown) => e instanceof ApiError
  ? e.kind === "NETWORK" ? "No internet connection. Showing the last loaded data." : e.kind === "AUTH" ? "Your session ended. Sign in again."
    : e.kind === "FORBIDDEN" ? "This account is not allowed to view this shop." : "The cloud could not answer. Try again in a moment."
  : "Something went wrong.";

function useLoad<T>(load: () => Promise<T>, deps: unknown[]): { data: T | undefined; error: string; busy: boolean; reload: () => void } {
  const [data, setData] = useState<T>(), [error, setError] = useState(""), [busy, setBusy] = useState(true), [tick, setTick] = useState(0);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const run = useCallback(load, deps);
  useEffect(() => {
    let live = true; setBusy(true);
    run().then(v => { if (live) { setData(v); setError(""); } }).catch(e => { if (live) setError(message(e)); }).finally(() => { if (live) setBusy(false); });
    return () => { live = false; };
  }, [run, tick]);
  return { data, error, busy, reload: () => setTick(t => t + 1) };
}

export function Notice({ children, tone = "info" }: { children: ReactNode; tone?: "info" | "warn" | "error" }) {
  return <p role={tone === "error" ? "alert" : "status"} className={"notice " + tone}>{children}</p>;
}
function Stat({ label, value, tone }: { label: string; value: string; tone?: string }) {
  return <div className="stat"><span>{label}</span><strong className={tone}>{value}</strong></div>;
}
function Rows({ data }: { data: Json }) {
  return <dl className="rows">{Object.entries(data).filter(([, v]) => v === null || ["string", "number", "boolean"].includes(typeof v)).map(([k, v]) => (
    <div key={k}><dt>{k.replace(/([A-Z])/g, " $1").replace(/Paisa$/, "").toLowerCase()}</dt><dd>{/Paisa$/.test(k) ? pkr(v) : /AtMs$/.test(k) ? when(v) : String(v ?? "—")}</dd></div>
  ))}</dl>;
}

export function StatusBanner({ status }: { status: Json | undefined }) {
  if (!status) return null;
  const f = freshness(status.lastReceivedAt);
  return (
    <div className="banner">
      <strong>{status.shopName}</strong>
      <span>Shop data as of {whenIso(status.sourceAsOf)}</span>
      {f === "stale" && <Notice tone="warn">The shop computer has not sent data for a while. It may be off or without internet. You are seeing the last copy.</Notice>}
      {f === "never" && <Notice tone="warn">The shop has not sent any data yet. Connect the shop computer in Devices.</Notice>}
      {status.rebuilding && <Notice>The shop is sending a fresh full copy. You still see the previous complete copy.</Notice>}
      {(() => { const s = storage(status.storageBytes); return s && s.level !== "ok" && <Notice tone={s.level === "full" ? "error" : "warn"}>Cloud space is {s.percent}% used ({s.mb} MB of 500 MB on the free plan). Plan an upgrade or ask your developer to archive old records before it fills; the shop itself keeps working.</Notice>; })()}
    </div>
  );
}

export function Overview({ api, status }: { api: Api; status?: Json }) {
  const d = today(), m = d.slice(0, 7);
  const { data, error, busy } = useLoad(async () => ({ day: await api.get("day", d), month: await api.get("month", m), shop: await api.get("shop", "shop") }), [api, d, m]);
  return (
    <section><h2>Overview</h2>
      {error && <Notice tone="error">{error}</Notice>}
      {busy && !data && <p>Loading…</p>}
      {data && <>
        <h3>Today ({d})</h3>
        {data.day ? <div className="stats">
          <Stat label="Sales" value={pkr(data.day.revenuePaisa)} /><Stat label="Gross profit" value={pkr(data.day.grossProfitPaisa)} />
          <Stat label="Expenses" value={pkr(data.day.expensesPaisa)} /><Stat label="Net profit" value={pkr(data.day.netProfitPaisa)} tone={String(data.day.netProfitPaisa).startsWith("-") ? "bad" : "good"} />
          <Stat label="Invoices" value={num(data.day.invoiceCount)} /><Stat label="Refunds" value={pkr(data.day.refundsPaisa)} />
        </div> : <p>No sales recorded today yet.</p>}
        <h3>This month ({m})</h3>
        {data.month ? <div className="stats">
          <Stat label="Sales" value={pkr(data.month.revenuePaisa)} /><Stat label="Gross profit" value={pkr(data.month.grossProfitPaisa)} />
          <Stat label="Expenses" value={pkr(data.month.expensesPaisa)} /><Stat label="Net profit" value={pkr(data.month.netProfitPaisa)} />
        </div> : <p>No data for this month yet.</p>}
        {data.shop?.inventory && <><h3>Stock</h3><div className="stats">
          <Stat label="Stock value" value={pkr(data.shop.inventory.stockValuePaisa)} /><Stat label="Products" value={num(data.shop.inventory.activeProducts)} />
          <Stat label="Low stock" value={num(data.shop.inventory.lowStock)} tone="warn" /><Stat label="Out of stock" value={num(data.shop.inventory.outOfStock)} tone="bad" />
        </div></>}
        {(() => { const s = storage(status?.storageBytes); return s && <><h3>Cloud</h3><div className="stats"><Stat label="Cloud space used" value={s.mb + " MB of 500 MB (" + s.percent + "%)"} tone={s.level === "ok" ? undefined : s.level === "warn" ? "warn" : "bad"} /></div></>; })()}
      </>}
    </section>
  );
}

interface Column { head: string; cell: (r: Json) => ReactNode }
function Browser({ api, type, title, columns, detail, dated = true, filter }: {
  api: Api; type: RecordType; title: string; columns: Column[]; detail: (r: Json) => ReactNode; dated?: boolean; filter?: (r: Json) => boolean;
}) {
  const [query, setQuery] = useState(""), [from, setFrom] = useState(""), [to, setTo] = useState("");
  const [applied, setApplied] = useState({ query: "", from: "", to: "" });
  const [rows, setRows] = useState<Json[]>([]), [next, setNext] = useState<{ date: string | null; id: string } | null>(null);
  const [error, setError] = useState(""), [busy, setBusy] = useState(false), [open, setOpen] = useState<Json | null>(null);
  const fetchPage = useCallback(async (after: typeof next, replace: boolean) => {
    setBusy(true);
    try {
      const r = await api.list(type, { ...applied, after, limit: 50 });
      setRows(old => (replace ? r.items : [...old, ...r.items])); setNext(r.next); setError("");
    } catch (e) { setError(message(e)); } finally { setBusy(false); }
  }, [api, type, applied]);
  useEffect(() => { setOpen(null); void fetchPage(null, true); }, [fetchPage]);
  const shown = useMemo(() => (filter ? rows.filter(filter) : rows), [rows, filter]);
  return (
    <section><h2>{title}</h2>
      <form className="filters" onSubmit={e => { e.preventDefault(); setApplied({ query: query.trim(), from, to }); }}>
        <label>Search<input value={query} maxLength={80} onChange={e => setQuery(e.target.value)} /></label>
        {dated && <><label>From<input type="date" value={from} onChange={e => setFrom(e.target.value)} /></label>
          <label>To<input type="date" value={to} onChange={e => setTo(e.target.value)} /></label></>}
        <button type="submit">Apply</button>
      </form>
      {error && <Notice tone="error">{error}</Notice>}
      <div className="split">
        <div className="tablewrap"><table><thead><tr>{columns.map(c => <th key={c.head}>{c.head}</th>)}</tr></thead>
          <tbody>{shown.map((r, i) => (
            <tr key={String(r.id ?? r.date ?? r.month ?? i)} tabIndex={0} aria-selected={open === r} onClick={() => setOpen(r)} onKeyDown={e => { if (e.key === "Enter") setOpen(r); }}>
              {columns.map(c => <td key={c.head}>{c.cell(r)}</td>)}
            </tr>))}
            {!shown.length && !busy && <tr><td colSpan={columns.length}>Nothing to show.</td></tr>}
          </tbody></table>
          {next && <button disabled={busy} onClick={() => void fetchPage(next, false)}>{busy ? "Loading…" : "Load more"}</button>}
        </div>
        {open && <aside className="detail" aria-label="Details"><button className="link" onClick={() => setOpen(null)}>Close</button>{detail(open)}</aside>}
      </div>
    </section>
  );
}

const invoiceLines = (lines: Json[] | null | undefined) => lines && lines.length ? (
  <table><thead><tr><th>Item</th><th>Qty</th><th>Price</th><th>Disc.</th><th>Total</th><th>Cost</th></tr></thead>
    <tbody>{lines.map((l, i) => <tr key={i}><td>{l.name} {l.code ? "(" + l.code + ")" : ""}</td><td>{l.quantity}</td><td>{pkr(l.unitPricePaisa)}</td><td>{l.discountPercent}%</td><td>{pkr(l.chargedPaisa)}</td><td>{pkr(l.cogsPaisa)}</td></tr>)}</tbody></table>) : null;

export const Sales = ({ api }: { api: Api }) => <Browser api={api} type="invoice" title="Sales" columns={[
  { head: "Invoice", cell: r => r.invoiceNumber }, { head: "Date", cell: r => r.businessDate }, { head: "Total", cell: r => pkr(r.chargedPaisa) },
  { head: "Profit", cell: r => pkr(r.profitPaisa) }, { head: "Returns", cell: r => (r.returns?.length ? r.returns.length : "") }]}
  detail={r => <><h3>{r.invoiceNumber}</h3><p>{when(r.recordedAtMs)}</p>{invoiceLines(r.lines)}
    <Rows data={{ chargedPaisa: r.chargedPaisa, cogsPaisa: r.cogsPaisa, profitPaisa: r.profitPaisa }} />
    {r.payment && <><h4>Payment</h4><Rows data={r.payment} /></>}
    {r.returns?.length > 0 && <><h4>Returns and refunds</h4>{r.returns.map((x: Json) => <div key={x.id}><Rows data={x} />{x.lines?.map((l: Json, i: number) => <p key={i}>{l.name}: {l.quantity} returned, refund {pkr(l.refundPaisa)}</p>)}</div>)}</>}
    {r.corrections?.length > 0 && <><h4>Corrections</h4>{r.corrections.map((x: Json) => <Rows key={x.revision} data={x} />)}</>}
    {r.currentLines && <><h4>Lines after correction</h4>{invoiceLines(r.currentLines)}</>}</>} />;

export const Products = ({ api }: { api: Api }) => {
  const [status, setStatus] = useState("ALL");
  const filter = useCallback((r: Json) => status === "ALL" || r.stockStatus === status, [status]);
  return <>
    <label className="inline">Stock <select value={status} onChange={e => setStatus(e.target.value)}><option value="ALL">All</option><option value="OK">Available</option><option value="LOW">Low</option><option value="OUT">Out of stock</option></select></label>
    <Browser api={api} type="product" title="Products and stock" dated={false} filter={filter} columns={[
      { head: "Code", cell: r => r.code }, { head: "Name", cell: r => r.name }, { head: "Stock", cell: r => r.quantity },
      { head: "Status", cell: r => <span className={"tag " + r.stockStatus}>{r.stockStatus === "OK" ? "Available" : r.stockStatus === "LOW" ? "Low" : "Out"}</span> },
      { head: "Buying cost", cell: r => pkr(r.buyingCostPaisa) }, { head: "Selling price", cell: r => pkr(r.sellingPricePaisa) }, { head: "Stock value", cell: r => pkr(r.stockValuePaisa) }]}
      detail={r => <><h3>{r.name}</h3><Rows data={r} /></>} /></>;
};

const reportColumns = (key: "date" | "month"): Column[] => [
  { head: key === "date" ? "Day" : "Month", cell: r => r[key] }, { head: "Sales", cell: r => pkr(r.revenuePaisa) }, { head: "Refunds", cell: r => pkr(r.refundsPaisa) },
  { head: "Cost of goods", cell: r => pkr(r.cogsPaisa) }, { head: "Gross profit", cell: r => pkr(r.grossProfitPaisa) }, { head: "Expenses", cell: r => pkr(r.expensesPaisa) }, { head: "Net profit", cell: r => pkr(r.netProfitPaisa) }];
const reportDetail = (r: Json) => <><h3>{r.date ?? r.month}</h3><Rows data={{ invoiceCount: r.invoiceCount, revenuePaisa: r.revenuePaisa, refundsPaisa: r.refundsPaisa, cogsPaisa: r.cogsPaisa, grossProfitPaisa: r.grossProfitPaisa, expensesPaisa: r.expensesPaisa, netProfitPaisa: r.netProfitPaisa }} />
  {r.products?.length > 0 && <><h4>Products</h4><table><thead><tr><th>Item</th><th>Qty</th><th>Sales</th><th>Profit</th></tr></thead><tbody>{r.products.map((p: Json) => <tr key={p.id}><td>{p.name}</td><td>{p.quantity}</td><td>{pkr(p.revenuePaisa)}</td><td>{pkr(p.grossProfitPaisa)}</td></tr>)}</tbody></table>
    {!r.productsComplete && <Notice>Only the top 50 products are shown.</Notice>}</>}</>;
export function Reports({ api }: { api: Api }) {
  const [kind, setKind] = useState<"day" | "month">("day");
  return <><label className="inline">Report <select value={kind} onChange={e => setKind(e.target.value as "day" | "month")}><option value="day">Daily</option><option value="month">Monthly</option></select></label>
    <Browser key={kind} api={api} type={kind} title="Reports" columns={reportColumns(kind === "day" ? "date" : "month")} detail={reportDetail} /></>;
}
export const Expenses = ({ api }: { api: Api }) => <Browser api={api} type="expense" title="Expenses" columns={[
  { head: "Date", cell: r => r.businessDate }, { head: "Reference", cell: r => r.reference }, { head: "Reason", cell: r => r.reason }, { head: "Status", cell: r => r.status }, { head: "Amount", cell: r => pkr(r.effectivePaisa) }]}
  detail={r => <><h3>{r.reference}</h3><Rows data={r} /></>} />;
export const Closings = ({ api }: { api: Api }) => <Browser api={api} type="closing" title="Daily closings" columns={[
  { head: "Date", cell: r => r.businessDate }, { head: "Status", cell: r => r.status }, { head: "Recorded", cell: r => when(r.recordedAtMs) }]}
  detail={r => <><h3>Closing {r.businessDate}</h3><Rows data={r} />{r.snapshot && typeof r.snapshot === "object" && <><h4>Saved totals</h4><Rows data={r.snapshot as Json} /></>}</>} />;

export function Devices({ api }: { api: Api }) {
  const { data, error, reload } = useLoad(() => api.devices(), [api]);
  const [code, setCode] = useState<{ value: string; at: number } | null>(null), [err, setErr] = useState(""), [confirm, setConfirm] = useState<string | null>(null);
  async function create() { try { const r = await api.createConnectCode(); setCode({ value: String(r.code), at: Date.now() }); setErr(""); } catch (e) { setErr(message(e)); } }
  async function revoke(id: string) { try { await api.revoke(id); setConfirm(null); reload(); } catch (e) { setErr(message(e)); } }
  const grouped = code ? code.value.replace(/[^0-9a-f]/gi, "").replace(/(.{5})(?=.)/g, "$1-") : "";
  return (
    <section><h2>Shop computers</h2>
      {(error || err) && <Notice tone="error">{error || err}</Notice>}
      <p>A new connect code is valid for 15 minutes and works once. Enter it on the shop computer under Admin, Settings, Backup, Cloud sync. Connecting a new computer disconnects the old one.</p>
      <button onClick={() => void create()}>Create connect code</button>
      {code && <p className="code" aria-live="polite">{grouped}</p>}
      <table><thead><tr><th>Name</th><th>Status</th><th>Last seen</th><th /></tr></thead>
        <tbody>{(data ?? []).map(d => (
          <tr key={d.id}><td>{d.label}</td><td>{d.active ? "Connected" : "Disconnected"}</td><td>{whenIso(d.lastSeenAt)}</td>
            <td>{d.active && (confirm === d.id
              ? <><button className="danger" onClick={() => void revoke(d.id)}>Yes, disconnect it</button> <button onClick={() => setConfirm(null)}>Cancel</button></>
              : <button onClick={() => setConfirm(d.id)}>Disconnect</button>)}</td></tr>))}
          {data && !data.length && <tr><td colSpan={4}>No shop computer has connected yet.</td></tr>}</tbody></table>
    </section>
  );
}
