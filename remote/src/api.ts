// Read-only owner client. It talks only to the shop's Supabase project and only calls the reviewed owner functions.
export interface Config { url: string; publishableKey: string }
export interface StoredSession { refreshToken: string }
export interface SessionStore { load(): Promise<StoredSession | null>; save(value: StoredSession | null): Promise<void> }
export type ApiErrorKind = "NETWORK" | "AUTH" | "FORBIDDEN" | "BAD" | "BUSY";
export class ApiError extends Error {
  /** reason: Supabase's own short error code (for example "mfa_totp_enroll_not_enabled"), shown to the owner. */
  constructor(readonly kind: ApiErrorKind, readonly status = 0, readonly reason = "", readonly step = "") { super("Request failed: " + kind); this.name = "ApiError"; }
}
/** Only Supabase's machine-readable error code is kept; free text from the server is never shown. */
function reasonOf(body: unknown): string {
  const b = body as Record<string, unknown> | null;
  const code = b?.error_code ?? b?.code ?? b?.error;
  return typeof code === "string" && /^[a-z0-9_]{1,60}$/i.test(code) ? code : "";
}
export type SignInStep = "VERIFY_CODE" | "ENROLL_CODE";
export interface Enrollment { factorId: string; secret: string; qrSvg: string }

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any -- replies are validated where used
export const RECORD_TYPES = ["product", "invoice", "day", "month", "expense", "closing", "shop"] as const;
export type RecordType = (typeof RECORD_TYPES)[number];
export interface ListOptions { from?: string; to?: string; query?: string; after?: { date: string | null; id: string } | null; limit?: number }
export interface ListResult { generation: number | null; items: Json[]; next: { date: string | null; id: string } | null }

/**
 * Supabase returns the TOTP QR code as plain SVG text (older versions: a data URL). Turn either into a
 * data URL an <img> can show; anything else gives "" so only the typed secret is offered.
 */
export function qrImageSource(raw: unknown): string {
  if (typeof raw !== "string") return "";
  const text = raw.trim();
  const svg = /^data:(?:image|img)\/svg\+xml[^,]*,/i.test(text) ? text.slice(text.indexOf(",") + 1) : text;
  if (!/^(?:<\?xml[^>]*\?>\s*)?<svg[\s>]/i.test(svg)) return "";
  return "data:image/svg+xml;charset=utf-8," + encodeURIComponent(svg);
}

function claim(token: string, name: string): unknown {
  try { return JSON.parse(atob(token.split(".")[1].replace(/-/g, "+").replace(/_/g, "/")))[name]; } catch { return undefined; }
}

export function createApi(config: Config, store: SessionStore, fetcher: typeof fetch = (...a) => fetch(...a)) {
  let access: { token: string; expiresAtMs: number } | undefined;
  let refreshToken: string | undefined;
  let pendingFactor: string | undefined;

  async function send(path: string, init: { method?: string; token?: string; body?: unknown } = {}) {
    let response: Response;
    try {
      response = await fetcher(config.url + path, {
        method: init.method ?? "POST",
        headers: { apikey: config.publishableKey, "Content-Type": "application/json", Authorization: "Bearer " + (init.token ?? config.publishableKey) },
        body: init.body === undefined ? undefined : JSON.stringify(init.body),
        signal: AbortSignal.timeout(30000),
      });
    } catch { throw new ApiError("NETWORK"); }
    let body: Json | null = null;
    try { const t = await response.text(); body = t ? JSON.parse(t) : null; } catch { /* keep null */ }
    return { status: response.status, body };
  }
  const kindOf = (status: number): ApiErrorKind => status === 401 ? "AUTH" : status === 403 ? "FORBIDDEN" : status === 429 || status >= 500 ? "BUSY" : "BAD";

  async function adopt(body: Json | null) {
    const token = body?.access_token, next = body?.refresh_token, ttl = Number(body?.expires_in);
    if (typeof token !== "string" || typeof next !== "string" || !Number.isFinite(ttl)) throw new ApiError("AUTH");
    await store.save({ refreshToken: next });       // saved BEFORE the new token is used
    refreshToken = next;
    access = { token, expiresAtMs: Date.now() + ttl * 1000 };
  }
  async function refresh() {
    if (!refreshToken) throw new ApiError("AUTH");
    const r = await send("/auth/v1/token?grant_type=refresh_token", { body: { refresh_token: refreshToken } });
    if (r.status === 200) return adopt(r.body);
    if (r.status === 400 || r.status === 401 || r.status === 403) { access = undefined; refreshToken = undefined; await store.save(null); throw new ApiError("AUTH", r.status); }
    throw new ApiError(kindOf(r.status), r.status);
  }
  // Refresh tokens are single-use: parallel screens share one refresh instead of retiring each other's session.
  let refreshing: Promise<void> | undefined;
  async function bearer() {
    if (!access || access.expiresAtMs - Date.now() < 60000) await (refreshing ??= refresh().finally(() => { refreshing = undefined; }));
    return access!.token;
  }
  const strong = () => !!access && claim(access.token, "aal") === "aal2";
  async function rpc<T>(name: string, args: Json = {}): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      const r = await send("/rest/v1/rpc/" + name, { token: await bearer(), body: args });
      if (r.status === 200) return r.body as T;
      if (r.status === 401 && attempt === 0) { access = undefined; continue; }
      throw new ApiError(kindOf(r.status), r.status, reasonOf(r.body), name.replace(/^pos_/, "").toUpperCase());
    }
  }
  async function challengeAndVerify(factorId: string, code: string) {
    const c = await send("/auth/v1/factors/" + factorId + "/challenge", { token: access!.token, body: {} });
    if (c.status !== 200 || typeof c.body?.id !== "string") throw new ApiError(kindOf(c.status), c.status, reasonOf(c.body), "CHALLENGE");
    const v = await send("/auth/v1/factors/" + factorId + "/verify", { token: access!.token, body: { challenge_id: c.body.id, code } });
    if (v.status !== 200) throw new ApiError(v.status === 422 || v.status === 400 ? "BAD" : kindOf(v.status), v.status, reasonOf(v.body), "VERIFY");
    await adopt(v.body);
  }

  return {
    /** Reopen a saved session. True only when it is still a two-step (aal2) session. */
    async restore(): Promise<boolean> {
      const saved = await store.load();
      if (!saved) return false;
      refreshToken = saved.refreshToken;
      try { await refresh(); } catch (e) { if (e instanceof ApiError && e.kind === "AUTH") return false; throw e; }
      return strong();
    },
    /** Step 1: email and password. The next step is always a six-digit code. */
    async signIn(email: string, password: string): Promise<SignInStep> {
      const r = await send("/auth/v1/token?grant_type=password", { body: { email, password } });
      if (r.status !== 200) throw new ApiError(r.status === 400 ? "AUTH" : kindOf(r.status), r.status, reasonOf(r.body), "SIGN_IN");
      access = { token: r.body!.access_token, expiresAtMs: Date.now() + Number(r.body!.expires_in) * 1000 };
      refreshToken = r.body!.refresh_token;
      const user = await send("/auth/v1/user", { method: "GET", token: access.token });
      const factor = ((user.body?.factors ?? []) as Json[]).find(f => f.factor_type === "totp" && f.status === "verified");
      if (factor) { pendingFactor = factor.id; return "VERIFY_CODE"; }
      return "ENROLL_CODE";
    },
    /** First use only: creates the authenticator-app secret to scan or type in. */
    async startEnrollment(): Promise<Enrollment> {
      // An earlier attempt that was never confirmed leaves an unverified factor behind; remove it so the
      // owner is not stuck (Supabase refuses a repeated name and limits unverified factors).
      const user = await send("/auth/v1/user", { method: "GET", token: access!.token });
      for (const f of (user.body?.factors ?? []) as Json[]) {
        if (f.factor_type === "totp" && f.status !== "verified" && typeof f.id === "string") {
          await send("/auth/v1/factors/" + encodeURIComponent(f.id), { method: "DELETE", token: access!.token });
        }
      }
      const name = "Shop POS Remote " + new Date().toISOString().slice(0, 19).replace("T", " ");
      const r = await send("/auth/v1/factors", { token: access!.token, body: { factor_type: "totp", friendly_name: name } });
      if (r.status !== 200 && r.status !== 201) throw new ApiError(kindOf(r.status), r.status, reasonOf(r.body), "ENROLL");
      pendingFactor = r.body!.id;
      return { factorId: r.body!.id, secret: r.body!.totp.secret, qrSvg: qrImageSource(r.body!.totp.qr_code) };
    },
    async verifyCode(code: string): Promise<void> {
      if (!pendingFactor || !/^[0-9]{6}$/.test(code)) throw new ApiError("BAD");
      await challengeAndVerify(pendingFactor, code);
      if (!strong()) throw new ApiError("AUTH");
    },
    async signOut() { access = undefined; refreshToken = undefined; pendingFactor = undefined; await store.save(null); },

    status: () => rpc<Json>("pos_owner_status"),
    bootstrap: (shopName: string) => rpc<Json>("pos_bootstrap_owner", { p_shop_name: shopName }),
    list: (type: RecordType, o: ListOptions = {}) => rpc<ListResult>("pos_owner_list", {
      p_type: type, p_from: o.from || null, p_to: o.to || null, p_query: o.query ?? "",
      p_after_date: o.after?.date ?? null, p_after_id: o.after?.id ?? null, p_limit: o.limit ?? 50,
    }),
    get: (type: RecordType, id: string) => rpc<Json | null>("pos_owner_get", { p_type: type, p_id: id }),
    devices: () => rpc<Json[]>("pos_owner_devices"),
    revoke: (id: string) => rpc<Json>("pos_revoke_device", { p_membership_id: id }),
    createConnectCode: () => rpc<Json>("pos_create_device_enrollment"),
  };
}
export type Api = ReturnType<typeof createApi>;
