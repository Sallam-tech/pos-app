import "server-only";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { AuthorizationGateway } from "../auth/types";
import type { LocalRequestContext } from "./https";
import { inventoryRequestHeaders, inventorySessionRequest } from "./inventory-http";
import { readSalesBody } from "./sales-http";
import { object } from "../inventory/validation";
import { CloudSyncRejected, type CloudSync } from "../cloud/worker";
import { ApiError } from "../cloud/owner-api";
import { createOwnerSetup, OwnerSetupRejected } from "../cloud/owner-setup";

const prefix = "/api/admin/cloud/";
const paths = ["status", "connect", "disconnect", "sync-now", "owner-start", "owner-verify", "owner-connect", "owner-cancel"].map(p => prefix + p);
export const isCloudApiPath = (raw: string) => paths.includes(raw.split("?")[0]);

/** Admin-only routes. Salesperson sessions and unauthenticated callers are refused before any cloud code runs. */
export function createCloudDispatcher(g: AuthorizationGateway, cloud: CloudSync) {
  const ownerSetup = createOwnerSetup(cloud);
  return async (req: IncomingMessage, res: ServerResponse, c: LocalRequestContext) => {
    const send = (status: number, value: unknown) => {
      if (res.destroyed || res.headersSent) return;
      res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store, private", "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer", Connection: "close" });
      res.end(JSON.stringify(value));
    };
    if (!req.url || req.url.length > 100 || req.url.includes("?") || req.url.includes("#") || !isCloudApiPath(req.url)) { send(404, { error: "Cloud sync unavailable." }); return; }
    const p = req.url, post = !p.endsWith("/status");
    if (req.method !== (post ? "POST" : "GET")) { res.setHeader("Allow", post ? "POST" : "GET"); send(405, { error: "Cloud sync unavailable." }); return; }
    const bad = inventoryRequestHeaders(req, c, post, false, "ADMIN", 2048);
    if (bad) { send(bad, { error: "Cloud sync unavailable." }); return; }
    const request = inventorySessionRequest(req, c), live = () => { if (!c.isLive() || req.aborted || res.destroyed) throw Error(); };
    try {
      live(); const admin = await g.authorizeAdmin(request); live();
      if (p.endsWith("/status")) { send(200, cloud.status()); return; }
      const input = await readSalesBody(req, 2048);
      async function requirePassword(password: unknown) {
        // Connecting or disconnecting changes what leaves the shop, so it needs the Admin password again.
        const proof = await g.verifyAdminPassword(password);
        await g.withFreshAdminTransaction(request, proof, async () => { live(); });
        live();
      }
      if (p === prefix + "owner-start") {
        const body = object(input, ["email", "ownerPassword", "password"]);
        await requirePassword(body.password);
        const value = await ownerSetup.begin(admin.sessionId, body.email, body.ownerPassword);
        live(); send(200, value); return;
      }
      if (p === prefix + "owner-verify") {
        const body = object(input, ["setupId", "code"]);
        const value = await ownerSetup.verify(admin.sessionId, body.setupId, body.code);
        live(); send(200, value); return;
      }
      if (p === prefix + "owner-connect") {
        const body = object(input, ["setupId"], ["label"]);
        const value = await ownerSetup.finish(admin.sessionId, body.setupId, body.label, async () => { live(); await g.authorizeAdmin(request); live(); });
        live(); send(200, value); return;
      }
      if (p === prefix + "owner-cancel") {
        const body = object(input, ["setupId"]);
        ownerSetup.cancel(admin.sessionId, body.setupId);
        live(); send(200, { ok: true }); return;
      }
      const body = p.endsWith("/connect") ? object(input, ["code", "password"], ["label"])
        : p.endsWith("/disconnect") ? object(input, ["password"]) : object(input, []);
      if (!p.endsWith("/sync-now")) await requirePassword(body.password);
      const value = p.endsWith("/connect") ? await cloud.connect(body.code, body.label)
        : p.endsWith("/disconnect") ? await cloud.disconnect() : await cloud.syncNow();
      live(); send(200, value);
    } catch (e) {
      const code = (e as { code?: string })?.code;
      if (code === "PUBLISHER_EXISTS") { send(409, { error: "This shop already has a cloud setup. This screen connects its first publishing computer." }); return; }
      if (e instanceof OwnerSetupRejected) { send(409, { error: e.code === "EXPIRED" ? "This setup session expired. Start cloud setup again." : "Cloud setup is already in progress." }); return; }
      if (e instanceof ApiError) {
        if (e.kind === "AUTH") { send(401, { error: "The cloud sign-in was not accepted. Check your details or start setup again." }); return; }
        if (e.kind === "FORBIDDEN") { send(403, { error: "Sign in with the cloud owner account for this shop." }); return; }
        if (e.kind === "BAD" && p === prefix + "owner-verify") { send(400, { error: "Enter the current six-digit code from your authenticator app." }); return; }
        send(503, { error: "Cloud sign-in is unavailable. Try again when the connection is ready." }); return;
      }
      if (e instanceof CloudSyncRejected) {
        const message = e.code === "INVALID_CODE" ? "That connect code is wrong, used or expired."
          : e.code === "NOT_CONFIGURED" && p === prefix + "owner-connect" ? "In-app cloud setup is not available on this shop’s cloud service yet." : "Cloud sync unavailable.";
        send(e.code === "INVALID_CODE" ? 400 : 503, { error: message }); return;
      }
      send(code === "AUTHORIZATION_DENIED" ? 403 : code === "INVALID_INPUT" ? 400 : 503, { error: "Cloud sync unavailable." });
    }
  };
}
