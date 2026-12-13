"use strict";
const { contextBridge, ipcRenderer } = require("electron");
const call = (action, fields) => ipcRenderer.invoke("shop-pos:shared-counter", { action, ...fields });
contextBridge.exposeInMainWorld("shopPOSCounter", Object.freeze({
  signIn: (email, password) => call("signIn", { email, password }),
  catalog: query => call("catalog", { query }),
  prepare: lines => call("prepare", { lines }),
  collect: tender => call("collect", { tender }),
  recover: () => call("recover"),
  done: () => call("done"),
  sync: () => call("sync"),
  onSyncStatus: callback => {
    if (typeof callback === "function") ipcRenderer.on("shop-pos:counter-sync-status", (_event, reply) => callback(reply));
  },
  sealOffline: () => call("sealOffline"),
  cancelOffline: () => call("cancelOffline"),
  refundStatus: () => call("refundStatus"),
  findRefunds: query => call("findRefunds", { query }),
  prepareRefund: (invoice, lines) => call("prepareRefund", { invoice, lines }),
  collectRefund: () => call("collectRefund"),
  finishRefund: () => call("finishRefund"),
  drawerStatus: () => call("drawerStatus"),
  recordExpense: details => call("recordExpense", { details }),
  closeDrawer: details => call("closeDrawer", { details }),
  cancelRefund: () => call("cancelRefund"),
  signOut: () => call("signOut"),
}));
