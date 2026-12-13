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
const errors = new Set(["PASSWORD", "COUNTER", "SETUP", "INPUT", "CONFLICT", "REVIEW", "UNAVAILABLE", "OFFLINE", "REFUNDS", "DRAWER", "CLOSED"]);
const page = path.join(__dirname, "cloud-counter.html"), pageUrl = pathToFileURL(page).href;
const failure = error => ({ ok: false, code: errors.has(error?.code) ? error.code : "UNAVAILABLE" });

function createCloudCounterWindow({ payload, preferences, harden, icon, getStore }) {
  let current;

  function dispose(active) {
    clearTimeout(active.syncTimer);
    active.service?.signOut();
    if (current === active) current = undefined;
    if (active.reopen) open();
  }

  function scheduleSync(active, delay) {
    clearTimeout(active.syncTimer);
    if (current !== active || !active.signedIn || active.window.isDestroyed()) return;
    active.syncTimer = setTimeout(() => void syncInBackground(active), delay);
  }

  function publishSyncStatus(active, reply) {
    const contents = active.window.webContents;
    try {
      if (!contents.isDestroyed() && contents.getURL() === pageUrl) contents.send("shop-pos:counter-sync-status", reply);
    } catch { /* A renderer reload does not stop the upload schedule. */ }
  }

  async function syncInBackground(active) {
    if (current !== active || !active.signedIn || active.window.isDestroyed()) return;
    if (active.waitingForNetwork) {
      // Probe without holding the cashier's transaction lock during an outage.
      const generation = active.generation;
      const reachable = await active.service.cloudReachable();
      if (current !== active || !active.signedIn || generation !== active.generation || active.window.isDestroyed()) return;
      if (!reachable) {
        try { publishSyncStatus(active, { ok: true, result: active.service.syncStatus() }); }
        catch (error) { publishSyncStatus(active, failure(error)); }
        active.retryDelay = Math.min(active.retryDelay * 2, 16000);
        scheduleSync(active, active.retryDelay);
        return;
      }
    }
    if (active.busy) { scheduleSync(active, 1000); return; }
    active.busy = true;
    let unlock;
    active.background = new Promise(resolve => { unlock = resolve; });
    let reply;
    try { reply = { ok: true, result: await active.service.sync(true) }; }
    catch (error) { reply = failure(error); }
    finally {
      active.busy = false;
      active.background = undefined;
      unlock();
    }
    if (active.window.isDestroyed()) { dispose(active); return; }
    if (current !== active) return;
    publishSyncStatus(active, reply);
    if (!reply.ok && ["PASSWORD", "COUNTER"].includes(reply.code)) { active.signedIn = false; return; }
    const status = reply.result;
    if (status?.disconnected) {
      active.waitingForNetwork = true;
      active.retryDelay = Math.min(active.retryDelay * 2, 16000);
      scheduleSync(active, active.retryDelay);
    } else {
      active.waitingForNetwork = false;
      active.retryDelay = 2000;
      const draining = status && !status.cashPending && !status.needsReview && (status.queued || status.sealPending);
      scheduleSync(active, draining ? 350 : 10000);
    }
  }

  ipcMain.handle("shop-pos:shared-counter", async (event, input) => {
    const active = current;
    if (!active || event.sender !== active.window.webContents || event.senderFrame !== event.sender.mainFrame ||
      event.senderFrame?.url !== pageUrl || event.sender.getURL() !== pageUrl ||
      !input || typeof input !== "object" || Array.isArray(input) || actions.get(input.action) !== Object.keys(input).sort().join(",")) return { ok: false, code: "UNAVAILABLE" };
    if (active.background) await active.background;
    if (current !== active || active.busy || active.window.isDestroyed()) return { ok: false, code: "UNAVAILABLE" };
    active.busy = true;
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
        case "signIn":
          active.generation++;
          active.signedIn = false;
          clearTimeout(active.syncTimer);
          result = await active.service.signIn(input.email, input.password);
          active.signedIn = true;
          active.waitingForNetwork = false;
          active.retryDelay = 2000;
          scheduleSync(active, 500);
          break;
        case "signOut":
          active.generation++;
          active.signedIn = false;
          clearTimeout(active.syncTimer);
          active.service.signOut();
          break;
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
    } catch (error) { return failure(error); }
    finally {
      active.busy = false;
      if (active.window.isDestroyed()) dispose(active);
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
    const active = { window, busy: false, signedIn: false, generation: 0, retryDelay: 2000, service: undefined };
    current = active;
    harden(window, url => url === pageUrl);
    window.on("closed", () => {
      clearTimeout(active.syncTimer);
      if (!active.busy) dispose(active);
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
