"use strict";
const { contextBridge, ipcRenderer } = require("electron");
const command = value => ipcRenderer.invoke("shop-pos:cloud-admin", value);
contextBridge.exposeInMainWorld("shopPOSCloudAdmin", Object.freeze({
  signIn: (email, password) => command({ action: "sign-in", email, password }),
  verify: code => command({ action: "verify", code }),
  refresh: () => command({ action: "refresh" }),
  register: label => command({ action: "register-counter", label }),
  offlineAllocations: () => command({ action: "offline-allocations" }),
  issueOfflineStock: (counter, lines) => command({ action: "issue-offline-stock", counter, lines }),
  releaseOfflineStock: (counter, grant) => command({ action: "release-offline-stock", counter, grant }),
  drawerReport: date => command({ action: "drawerReport", date }),
  approveDrawer: (id, note) => command({ action: "approveDrawer", id, note }),
  recoveryCounters: () => command({ action: "recoveryCounters" }),
  retireCounter: id => command({ action: "retireCounter", id }),
  reportMissing: (id, note) => command({ action: "reportMissing", id, note }),
  inspectCheckout: id => command({ action: "inspectCheckout", id }),
  reconcileCheckout: (id, details) => command({ action: "reconcileCheckout", id, details }),
  reconcileMissing: (id, details) => command({ action: "reconcileMissing", id, details }),
  pendingInspections: query => command({ action: "pendingInspections", query }),
  saveInspection: (id, details) => command({ action: "saveInspection", id, details }),
  signOut: () => command({ action: "sign-out" }),
}));
