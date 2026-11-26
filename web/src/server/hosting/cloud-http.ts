import "server-only";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { AuthorizationGateway } from "../auth/types";
import type { LocalRequestContext } from "./https";
import { inventoryRequestHeaders, inventorySessionRequest } from "./inventory-http";
import { readSalesBody } from "./sales-http";
import { object } from "../inventory/validation";
import { CloudSyncRejected, type CloudSync } from "../cloud/worker";

const paths = ["/api/admin/cloud/status", "/api/admin/cloud/connect", "/api/admin/cloud/disconnect", "/api/admin/cloud/sync-now"];
export const isCloudApiPath = (raw: string) => paths.includes(raw.split("?")[0]);

/** Admin-only routes. Salesperson sessions and unauthenticated callers are refused before any cloud code runs. */
export function createCloudDispatcher(g: AuthorizationGateway, cloud: CloudSync) {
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
      live(); await g.authorizeAdmin(request); live();
      if (p.endsWith("/status")) { send(200, cloud.status()); return; }
      const body = p.endsWith("/connect") ? object(await readSalesBody(req, 2048), ["code", "password"], ["label"])
        : p.endsWith("/disconnect") ? object(await readSalesBody(req, 2048), ["password"]) : object(await readSalesBody(req, 2048), []);
      if (!p.endsWith("/sync-now")) {
        // Connecting or disconnecting changes what leaves the shop, so it needs the Admin password again.
        const proof = await g.verifyAdminPassword(body.password);
        await g.withFreshAdminTransaction(request, proof, async () => { live(); });
        live();
      }
      const value = p.endsWith("/connect") ? await cloud.connect(body.code, body.label)
        : p.endsWith("/disconnect") ? await cloud.disconnect() : await cloud.syncNow();
      live(); send(200, value);
    } catch (e) {
      const code = (e as { code?: string })?.code;
      if (e instanceof CloudSyncRejected) { send(e.code === "INVALID_CODE" ? 400 : 503, { error: e.code === "INVALID_CODE" ? "That connect code is wrong, used or expired." : "Cloud sync unavailable." }); return; }
      send(code === "AUTHORIZATION_DENIED" ? 403 : code === "INVALID_INPUT" ? 400 : 503, { error: "Cloud sync unavailable." });
    }
  };
}
