// Amounts arrive as exact paisa strings. They are never converted to floating point.
export function pkr(value: unknown): string {
  if (typeof value !== "string" || !/^-?[0-9]+$/.test(value)) return "—";
  const negative = value.startsWith("-"), digits = value.replace("-", "").padStart(3, "0");
  const whole = digits.slice(0, -2).replace(/^0+(?=\d)/, "").replace(/\B(?=(\d{3})+(?!\d))/g, ","), fraction = digits.slice(-2);
  return (negative ? "-" : "") + "Rs. " + whole + "." + fraction;
}
export const num = (value: unknown): string => (typeof value === "string" && /^-?[0-9]+$/.test(value) ? value : "—");

export const KARACHI = "Asia/Karachi";
export function when(ms: unknown): string {
  const n = Number(ms);
  return Number.isFinite(n) && n > 0 ? new Date(n).toLocaleString("en-PK", { timeZone: KARACHI }) : "—";
}
export function whenIso(iso: unknown): string {
  const t = typeof iso === "string" ? Date.parse(iso) : NaN;
  return Number.isFinite(t) ? new Date(t).toLocaleString("en-PK", { timeZone: KARACHI }) : "Not yet";
}
/** "fresh" up to 10 minutes after the shop last sent data, then "stale" (the shop computer may be off or offline). */
export function freshness(lastReceivedAt: unknown, nowMs = Date.now()): "fresh" | "stale" | "never" {
  const t = typeof lastReceivedAt === "string" ? Date.parse(lastReceivedAt) : NaN;
  if (!Number.isFinite(t)) return "never";
  return nowMs - t > 10 * 60 * 1000 ? "stale" : "fresh";
}
export const today = (now = new Date()): string => new Intl.DateTimeFormat("en-CA", { timeZone: KARACHI }).format(now);

/** Supabase Free allows 500 MB of database. Warn from 70 % so there is time to act; never silently drop data. */
export const FREE_DATABASE_BYTES = 500 * 1024 * 1024;
export function storage(bytes: unknown): { mb: string; percent: number; level: "ok" | "warn" | "full" } | null {
  const n = Number(bytes);
  if (!Number.isFinite(n) || n < 0) return null;
  const percent = Math.round((n / FREE_DATABASE_BYTES) * 100);
  return { mb: (n / (1024 * 1024)).toFixed(1), percent, level: percent >= 90 ? "full" : percent >= 70 ? "warn" : "ok" };
}
