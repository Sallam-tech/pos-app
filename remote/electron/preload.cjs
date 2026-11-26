"use strict";
const { contextBridge, ipcRenderer } = require("electron");
// The only things the page can ask the app for: the project address, and the saved owner session.
contextBridge.exposeInMainWorld("remote", Object.freeze({
  config: () => ipcRenderer.invoke("remote:config"),
  loadSession: () => ipcRenderer.invoke("remote:load-session"),
  saveSession: (value) => ipcRenderer.invoke("remote:save-session", value),
}));
