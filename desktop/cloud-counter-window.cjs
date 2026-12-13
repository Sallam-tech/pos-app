"use strict";
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { BrowserWindow, ipcMain } = require("electron");
const actions = new Map([
  ["signIn", "action,email,password"], ["catalog", "action,query"], ["prepare", "action,lines"],
  ["collect", "action,tender"], ["recover", "action"], ["done", "action"], ["signOut", "action"],
  ["sync", "action"], ["sealOffline", "action"], ["cancelOffline", "action"],
  ["refundStatus", "action"], ["findRefunds", "action,query"], ["prepareRefund", "action,invoice,lines"],
  ["collectRefund", "action"], ["finishRefund", "action"], ["cancelRefund", "action"],
  ["drawerStatus", "action"], ["recordExpense", "action,details"], ["closeDrawer", "action,details"],
]);
const errors = new Set(["PASSWORD", "COUNTER", "INPUT", "CONFLICT", "REVIEW", "UNAVAILABLE", "OFFLINE", "REFUNDS", "DRAWER", "CLOSED"]);
const page = path.join(__dirname, "cloud-counter.html"), pageUrl = pathToFileURL(page).href;

function createCloudCounterWindow({ payload, preferences, harden, icon, getStore }) {
  let current;
  ipcMain.handle("shop-pos:shared-counter", async (event, input) => {
    const active = current;
    if (!active || event.sender !== active.window.webContents || event.senderFrame !== event.sender.mainFrame ||
      event.senderFrame?.url !== pageUrl || event.sender.getURL() !== pageUrl ||
      !input || typeof input !== "object" || Array.isArray(input) || actions.get(input.action) !== Object.keys(input).sort().join(",")) return { ok: false, code: "UNAVAILABLE" };
    if (input.action !== "sync" && active.background) await active.background;
    if (current !== active || active.busy) return { ok: false, code: "UNAVAILABLE" };
    active.busy = true;
    let finishBackground;
    if (input.action === "sync") active.background = new Promise(resolve => { finishBackground = resolve; });
    try {
      if (!active.service) {
        const [link, counter] = await Promise.all(["production-link.js", "desktop-counter.js"].map(file =>
          import(pathToFileURL(path.join(payload, "server/cloud", file)).href)));
        const config = link.readShopCloudConfig(), store = getStore();
        if (!config || !store) return { ok: false, code: "COUNTER" };
        active.service = counter.createDesktopCounter(config, store);
      }
      if (current !== active) return { ok: false, code: "UNAVAILABLE" };
      let result;
      switch (input.action) {
        case "signIn": result = await active.service.signIn(input.email, input.password); break;
        case "catalog": result = await active.service.catalog(input.query); break;
        case "prepare": result = await active.service.prepare(input.lines); break;
        case "collect": result = await active.service.collect(input.tender); break;
        case "findRefunds": result = await active.service.findRefunds(input.query); break;
        case "prepareRefund": result = await active.service.prepareRefund(input.invoice, input.lines); break;
        case "recordExpense": case "closeDrawer": result = active.service[input.action](input.details); break;
        case "finishRefund": result = active.service.finishRefund(false); break;
        case "cancelRefund": result = active.service.finishRefund(true); break;
        default: result = await active.service[input.action]();
      }
      return current === active ? { ok: true, result } : { ok: false, code: "UNAVAILABLE" };
    } catch (error) { return { ok: false, code: errors.has(error?.code) ? error.code : "UNAVAILABLE" }; }
    finally {
      active.busy = false;
      if (finishBackground) { active.background = undefined; finishBackground(); }
      if (active.window.isDestroyed()) {
        active.service?.signOut();
        if (current === active) current = undefined;
        if (active.reopen) open();
      }
    }
  });

  function focus() {
    if (!current || current.window.isDestroyed()) return false;
    current.window.show(); current.window.focus(); return true;
  }
  function open() {
    if (focus()) return;
    if (current?.busy) { current.reopen = true; return; }
    const window = new BrowserWindow({ width: 900, height: 760, minWidth: 480, minHeight: 560, icon, title: "Shop POS Shared Counter",
      webPreferences: preferences("shared-counter-" + Date.now(), path.join(__dirname, "cloud-counter-preload.cjs")) });
    const active = { window, busy: false, service: undefined };
    current = active;
    harden(window, url => url === pageUrl);
    window.on("closed", () => {
      if (active.busy) return;
      active.service?.signOut();
      if (current === active) current = undefined;
    });
    window.loadFile(page).catch(() => { if (!window.isDestroyed()) window.destroy(); });
  }
  return {
    open,
    close() { if (current && !current.window.isDestroyed()) current.window.destroy(); },
    focus,
  };
}

module.exports = { createCloudCounterWindow };
