import "server-only";
import { createHash } from "node:crypto";
import type { ShopCloudConfig } from "./production-link";

export type CloudErrorKind = "NETWORK" | "AUTH" | "FORBIDDEN" | "CONFLICT" | "BAD" | "BUSY";
export class CloudError extends Error {
  constructor(readonly kind: CloudErrorKind, readonly status = 0) { super("Cloud request failed: " + kind); this.name = "CloudError"; }
}
export interface DeviceTokens { readonly refreshToken: string }
export interface DeviceStatus { generation: number; publishedSeq: number; complete: boolean }

/**
 * A small Supabase client for the shop computer. It only ever holds an anonymous-user session that the owner
 * enrolled with a one-time code; it has no service key. The rotated refresh token is saved BEFORE the new
 * access token is used, so a crash can never strand the computer with a token the server already retired.
 */
export function createCloudClient(config: ShopCloudConfig, fetcher: typeof fetch = fetch) {
  let access: { token: string; expiresAtMs: number } | undefined;
  let refreshToken: string | undefined;
  let persist: ((token: string) => Promise<void>) | undefined;

  async function send(pathname: string, init: { token?: string; body: unknown; timeoutMs?: number }) {
    let response: Response;
    try {
      response = await fetcher(config.url + pathname, {
        method: "POST",
        headers: { apikey: config.publishableKey, "Content-Type": "application/json", Authorization: "Bearer " + (init.token ?? config.publishableKey) },
        body: JSON.stringify(init.body),
        signal: AbortSignal.timeout(init.timeoutMs ?? 30000),
        redirect: "error",
        cache: "no-store",
      });
    } catch { throw new CloudError("NETWORK"); }
    let body: unknown = null;
    try { const t = await response.text(); body = t ? JSON.parse(t) : null; } catch { /* keep null */ }
    return { status: response.status, body: body as Record<string, unknown> | null };
  }
  const classify = (status: number): CloudError =>
    new CloudError(status === 401 ? "AUTH" : status === 403 ? "FORBIDDEN" : status === 409 ? "CONFLICT" : status === 429 || status >= 500 ? "BUSY" : "BAD", status);

  async function takeSession(body: Record<string, unknown> | null) {
    const token = body?.access_token, next = body?.refresh_token, ttl = Number(body?.expires_in);
    if (typeof token !== "string" || typeof next !== "string" || !Number.isFinite(ttl)) throw new CloudError("AUTH");
    if (persist) await persist(next);
    refreshToken = next;
    access = { token, expiresAtMs: Date.now() + ttl * 1000 };
  }
  async function refresh() {
    if (!refreshToken) throw new CloudError("AUTH");
    const r = await send("/auth/v1/token?grant_type=refresh_token", { body: { refresh_token: refreshToken } });
    if (r.status === 200) return takeSession(r.body);
    throw r.status === 400 || r.status === 401 || r.status === 403 ? new CloudError("AUTH", r.status) : classify(r.status);
  }
  // One refresh at a time: a refresh token is single-use, so two parallel refreshes would retire the session.
  let refreshing: Promise<void> | undefined;
  async function bearer() {
    if (!access || access.expiresAtMs - Date.now() < 60000) await (refreshing ??= refresh().finally(() => { refreshing = undefined; }));
    return access!.token;
  }
  async function rpc<T>(name: string, args: Record<string, unknown> = {}, timeoutMs?: number): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      const r = await send("/rest/v1/rpc/" + name, { token: await bearer(), body: args, timeoutMs });
      if (r.status === 200) return r.body as T;
      if (r.status === 401 && attempt === 0) { access = undefined; continue; }
      throw classify(r.status);
    }
  }
  return {
    /** Adopt a saved device session. `save` must durably store each new refresh token. */
    use(token: string, save: (token: string) => Promise<void>) { refreshToken = token; persist = save; access = undefined; },
    /** First connection: a fresh anonymous user, then the one-time code binds it to the shop. */
    async enroll(code: string, label: string, save: (token: string) => Promise<void>, firstPublisher = false) {
      persist = save;
      const signup = await send("/auth/v1/signup", { body: {} });
      if (signup.status !== 200) throw classify(signup.status);
      await takeSession(signup.body);
      const method = firstPublisher ? "pos_claim_first_device_enrollment" : "pos_claim_device_enrollment";
      const claimed = await rpc<{ generation: number; shopName: string }>(method, { p_code: code, p_label: label });
      if (!claimed || !Number.isSafeInteger(claimed.generation) || claimed.generation < 1 || typeof claimed.shopName !== "string" || !claimed.shopName) throw new CloudError("BUSY");
      return claimed;
    },
    async status(): Promise<DeviceStatus> {
      const s = await rpc<Record<string, unknown>>("pos_device_status");
      return { generation: Number(s.generation), publishedSeq: Number(s.publishedSeq), complete: s.complete === true };
    },
    async publish(generation: number, seq: number, hash: string, final: boolean, payload: string) {
      return rpc<{ ok: boolean; replay: boolean; publishedSeq: number; complete: boolean }>("pos_publish_batch",
        { p_generation: generation, p_seq: seq, p_hash: hash, p_final: final, p_payload: payload }, 180000);
    },
    async restartGeneration(): Promise<number> { return Number((await rpc<{ generation: number }>("pos_restart_generation")).generation); },
    async purge(): Promise<number> { return Number((await rpc<{ remaining: number }>("pos_purge_old_generations", { p_limit: 2000 })).remaining); },
    forget() { access = undefined; refreshToken = undefined; persist = undefined; },
  };
}
export type CloudClient = ReturnType<typeof createCloudClient>;
export const sha256Hex = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");
