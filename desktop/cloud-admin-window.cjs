"use strict";
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { BrowserWindow, ipcMain } = require("electron");

const page = path.join(__dirname, "cloud-admin.html");
const pageUrl = pathToFileURL(page).href;
const errors = new Set(["PASSWORD", "AUTHENTICATOR", "CODE", "OWNER", "EXPIRED", "UNAVAILABLE", "COUNTER", "ALLOCATION", "OPERATIONS"]);
const operations = new Map([
  ["drawerReport", ["date"]], ["approveDrawer", ["id", "note"]],
  ["recoveryCounters", []], ["retireCounter", ["id"]], ["reportMissing", ["id", "note"]], ["inspectCheckout", ["id"]],
  ["reconcileCheckout", ["id", "details"]], ["reconcileMissing", ["id", "details"]],
  ["pendingInspections", ["query"]], ["saveInspection", ["id", "details"]],
]);

function createCloudAdminWindow({ payload, preferences, harden, icon, getCounterStore }) {
  let current;

  async function loadSession() {
    const [link, admin] = await Promise.all(["production-link.js", "desktop-admin.js"].map(file =>
      import(pathToFileURL(path.join(payload, "server/cloud", file)).href)));
    const config = link.readShopCloudConfig();
    if (!config) throw Error("Cloud settings unavailable.");
    return admin.createDesktopAdmin(config, undefined, undefined, getCounterStore?.());
  }

  ipcMain.handle("shop-pos:cloud-admin", async (event, input) => {
    const active = current;
    if (!active || event.sender !== active.window.webContents || event.senderFrame !== event.sender.mainFrame ||
      event.senderFrame?.url !== pageUrl || event.sender.getURL() !== pageUrl || active.busy ||
      !input || typeof input !== "object" || Array.isArray(input)) return { ok: false, code: "UNAVAILABLE" };
    const fields = Object.keys(input).sort().join(",");
    active.busy = true;
    try {
      if (input.action === "sign-out" && fields === "action") {
        active.service?.signOut();
        return { ok: true };
      }
      active.service ??= await loadSession();
      if (current !== active) return { ok: false, code: "UNAVAILABLE" };
      let result;
      if (input.action === "sign-in" && fields === "action,email,password") result = await active.service.start(input.email, input.password);
      else if (input.action === "verify" && fields === "action,code") result = await active.service.verify(input.code);
      else if (input.action === "refresh" && fields === "action") result = await active.service.overview();
      else if (input.action === "register-counter" && fields === "action,label") result = await active.service.registerCounter(input.label);
      else if (input.action === "offline-allocations" && fields === "action") result = await active.service.offlineAllocations();
      else if (input.action === "issue-offline-stock" && fields === "action,counter,lines") result = await active.service.issueOfflineStock(input.counter, input.lines);
      else if (input.action === "release-offline-stock" && fields === "action,counter,grant") result = await active.service.releaseOfflineStock(input.counter, input.grant);
      else {
        const args = operations.get(input.action);
        if (!args || ["action", ...args].sort().join(",") !== fields) return { ok: false, code: "UNAVAILABLE" };
        result = await active.service[input.action](...args.map(field => input[field]));
      }
      return current === active ? { ok: true, result } : { ok: false, code: "UNAVAILABLE" };
    } catch (error) {
      return { ok: false, code: errors.has(error?.code) ? error.code : "UNAVAILABLE" };
    } finally {
      active.busy = false;
      if (current !== active) active.service?.signOut();
    }
  });

  function focus() {
    if (!current || current.window.isDestroyed()) return false;
    current.window.show();
    current.window.focus();
    return true;
  }

  return {
    open() {
      if (focus()) return;
      const window = new BrowserWindow({ width: 710, height: 640, minWidth: 450, minHeight: 480, icon, title: "Shop POS Owner Sign-In",
        webPreferences: preferences("cloud-admin-" + Date.now(), path.join(__dirname, "cloud-admin-preload.cjs")) });
      const active = { window, busy: false, service: undefined };
      current = active;
      harden(window, url => url === pageUrl);
      window.on("closed", () => { active.service?.signOut(); if (current === active) current = undefined; });
      window.loadFile(page).catch(() => { if (!window.isDestroyed()) window.destroy(); });
    },
    close() { if (current && !current.window.isDestroyed()) current.window.destroy(); },
    focus,
  };
}

module.exports = { createCloudAdminWindow };
