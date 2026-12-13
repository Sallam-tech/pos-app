// Shop and Remote use the same Supabase owner sign-in and MFA flow.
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

export function claim(token: string, name: string): unknown {
  try { return JSON.parse(atob(token.split(".")[1].replace(/-/g, "+").replace(/_/g, "/")))[name]; } catch { return undefined; }
}

function readSession(body: Json | null) {
  const token = body?.access_token, refreshToken = body?.refresh_token, ttl = Number(body?.expires_in);
  if (typeof token !== "string" || typeof refreshToken !== "string" || !Number.isFinite(ttl) || ttl <= 0) throw new ApiError("AUTH");
  return { token, refreshToken, expiresAtMs: Date.now() + ttl * 1000 };
}
const kindOf = (status: number): ApiErrorKind => status === 401 ? "AUTH" : status === 403 ? "FORBIDDEN" : status === 429 || status >= 500 ? "BUSY" : "BAD";

export function createOwnerTransport(config: Config, fetcher: typeof fetch = (...a) => fetch(...a), timeoutMs = 30000) {
  async function send(path: string, init: { method?: string; token?: string; body?: unknown } = {}) {
    let response: Response;
    try {
      response = await fetcher(config.url + path, {
        method: init.method ?? "POST",
        headers: { apikey: config.publishableKey, "Content-Type": "application/json", Authorization: "Bearer " + (init.token ?? config.publishableKey) },
        body: init.body === undefined ? undefined : JSON.stringify(init.body),
        signal: AbortSignal.timeout(timeoutMs),
        redirect: "error",
        cache: "no-store",
      });
    } catch { throw new ApiError("NETWORK"); }
    let body: Json | null = null;
    try { const t = await response.text(); body = t ? JSON.parse(t) : null; } catch { /* keep null */ }
    return { status: response.status, body };
  }
  async function password(email: string, password: string) {
    const response = await send("/auth/v1/token?grant_type=password", { body: { email, password } });
    if (response.status !== 200) throw new ApiError(response.status === 400 ? "AUTH" : kindOf(response.status), response.status, reasonOf(response.body), "SIGN_IN");
    return readSession(response.body);
  }
  async function refreshSession(refreshToken: string) {
    const response = await send("/auth/v1/token?grant_type=refresh_token", { body: { refresh_token: refreshToken } });
    if (response.status !== 200) throw new ApiError([400, 401, 403].includes(response.status) ? "AUTH" : kindOf(response.status), response.status);
    return readSession(response.body);
  }
  async function factors(token: string): Promise<Json[]> {
    const user = await send("/auth/v1/user", { method: "GET", token });
    if (user.status !== 200) throw new ApiError(kindOf(user.status), user.status, reasonOf(user.body), "USER");
    return Array.isArray(user.body?.factors) ? user.body.factors : [];
  }
  async function verifiedTotp(token: string): Promise<string | undefined> {
    return (await factors(token)).find(f => f?.factor_type === "totp" && f.status === "verified" && typeof f.id === "string")?.id;
  }
  async function verifyTotp(token: string, factorId: string, code: string) {
    const path = "/auth/v1/factors/" + encodeURIComponent(factorId);
    const c = await send(path + "/challenge", { token, body: {} });
    if (c.status !== 200 || typeof c.body?.id !== "string") throw new ApiError(kindOf(c.status), c.status, reasonOf(c.body), "CHALLENGE");
    const v = await send(path + "/verify", { token, body: { challenge_id: c.body.id, code } });
    if (v.status !== 200) throw new ApiError(v.status === 422 || v.status === 400 ? "BAD" : kindOf(v.status), v.status, reasonOf(v.body), "VERIFY");
    return readSession(v.body);
  }
  return { send, password, refreshSession, factors, verifiedTotp, verifyTotp };
}

export function createApi(config: Config, store: SessionStore, fetcher?: typeof fetch) {
  let access: { token: string; expiresAtMs: number } | undefined;
  let refreshToken: string | undefined;
  let pendingFactor: string | undefined;
  const transport = createOwnerTransport(config, fetcher);
  const { send } = transport;

  async function adopt({ token, refreshToken: next, expiresAtMs }: ReturnType<typeof readSession>) {
    await store.save({ refreshToken: next });       // saved BEFORE the new token is used
    refreshToken = next;
    access = { token, expiresAtMs };
  }
  async function refresh() {
    if (!refreshToken) throw new ApiError("AUTH");
    const session = await transport.refreshSession(refreshToken).catch(async (error: unknown) => {
      if (error instanceof ApiError && error.kind === "AUTH") { access = undefined; refreshToken = undefined; await store.save(null); }
      throw error;
    });
    await adopt(session);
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
      const { token, refreshToken: refresh, expiresAtMs } = await transport.password(email, password);
      access = { token, expiresAtMs };
      refreshToken = refresh;
      pendingFactor = await transport.verifiedTotp(token);
      return pendingFactor ? "VERIFY_CODE" : "ENROLL_CODE";
    },
    /** First use only: creates the authenticator-app secret to scan or type in. */
    async startEnrollment(appName = "Shop POS Remote"): Promise<Enrollment> {
      // An earlier attempt that was never confirmed leaves an unverified factor behind; remove it so the
      // owner is not stuck (Supabase refuses a repeated name and limits unverified factors).
      for (const f of await transport.factors(access!.token)) {
        if (f?.factor_type === "totp" && f.status !== "verified" && typeof f.id === "string") {
          await send("/auth/v1/factors/" + encodeURIComponent(f.id), { method: "DELETE", token: access!.token });
        }
      }
      const name = appName + " " + new Date().toISOString().slice(0, 19).replace("T", " ");
      const r = await send("/auth/v1/factors", { token: access!.token, body: { factor_type: "totp", friendly_name: name } });
      if (r.status !== 200 && r.status !== 201) throw new ApiError(kindOf(r.status), r.status, reasonOf(r.body), "ENROLL");
      pendingFactor = r.body!.id;
      return { factorId: r.body!.id, secret: r.body!.totp.secret, qrSvg: qrImageSource(r.body!.totp.qr_code) };
    },
    async verifyCode(code: string): Promise<void> {
      if (!pendingFactor || !/^[0-9]{6}$/.test(code)) throw new ApiError("BAD");
      const session = await transport.verifyTotp(access!.token, pendingFactor, code);
      if (claim(session.token, "aal") !== "aal2") throw new ApiError("AUTH");
      await adopt(session);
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
