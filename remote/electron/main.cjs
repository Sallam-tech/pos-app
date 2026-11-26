"use strict";
// Shop POS Remote: read-only owner viewer. No shop database, no selling, no Node access in the page.
const { app, BrowserWindow, ipcMain, session, safeStorage } = require("electron");
const fs = require("node:fs");
const path = require("node:path");
const { pathToFileURL } = require("node:url");

const projectUrl = /^https:\/\/[a-z0-9]{20}\.supabase\.co$/;
const publishableKey = /^(?:sb_publishable_[A-Za-z0-9_-]{20,120}|eyJ[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,})$/;
const appRoot = path.join(__dirname, "..");
const pageUrl = pathToFileURL(path.join(appRoot, "dist", "index.html")).href;

function readConfig() {
  const candidates = app.isPackaged ? [path.join(process.resourcesPath, "cloud.json")]
    : [process.env.POS_REMOTE_CLOUD_JSON, path.join(appRoot, "cloud.json")].filter(Boolean);
  for (const file of candidates) {
    try {
      const value = JSON.parse(fs.readFileSync(file, "utf8"));
      if (value && Object.keys(value).sort().join(",") === "publishableKey,url" && projectUrl.test(value.url) && publishableKey.test(value.publishableKey)) return { url: value.url, publishableKey: value.publishableKey };
    } catch { /* try the next place */ }
  }
  return null;
}
const config = readConfig();
const sessionFile = () => path.join(app.getPath("userData"), "session.bin");

function csp() {
  const connect = config ? config.url : "'none'";
  return ["default-src 'none'", "script-src 'self'", "style-src 'self'", "img-src 'self' data:", "font-src 'self'", "connect-src " + connect,
    "object-src 'none'", "base-uri 'none'", "form-action 'none'", "frame-ancestors 'none'"].join("; ");
}
const trustedSender = (event) => { try { return event.senderFrame && event.senderFrame.url.startsWith(pathToFileURL(path.join(appRoot, "dist")).href); } catch { return false; } };

ipcMain.handle("remote:config", (event) => { if (!trustedSender(event) || !config) throw new Error("Unavailable"); return config; });
ipcMain.handle("remote:load-session", async (event) => {
  if (!trustedSender(event)) throw new Error("Unavailable");
  try {
    if (!(await safeStorage.isAsyncEncryptionAvailable()) || !fs.existsSync(sessionFile())) return null;
    const value = JSON.parse(safeStorage.decryptString(fs.readFileSync(sessionFile())));
    return value && typeof value.refreshToken === "string" && value.refreshToken.length < 4096 ? { refreshToken: value.refreshToken } : null;
  } catch { return null; }
});
ipcMain.handle("remote:save-session", async (event, value) => {
  if (!trustedSender(event)) throw new Error("Unavailable");
  if (value === null) { try { fs.rmSync(sessionFile(), { force: true }); } catch { /* nothing saved */ } return; }
  if (!value || typeof value.refreshToken !== "string" || value.refreshToken.length > 4096 || Object.keys(value).length !== 1) throw new Error("Unavailable");
  // Without OS-level encryption the token is simply not remembered; the owner signs in again next time.
  if (!(await safeStorage.isAsyncEncryptionAvailable())) return;
  const pending = sessionFile() + ".pending";
  fs.writeFileSync(pending, safeStorage.encryptString(JSON.stringify({ refreshToken: value.refreshToken })), { mode: 0o600 });
  fs.renameSync(pending, sessionFile());
});

if (!app.requestSingleInstanceLock()) app.quit();
app.on("second-instance", () => { const w = BrowserWindow.getAllWindows()[0]; if (w) { if (w.isMinimized()) w.restore(); w.focus(); } });
app.on("web-contents-created", (_e, contents) => {
  contents.on("will-navigate", (event, url) => { if (url !== pageUrl) event.preventDefault(); });
  contents.on("will-attach-webview", (event) => event.preventDefault());
  contents.setWindowOpenHandler(() => ({ action: "deny" }));
});
app.whenReady().then(() => {
  session.defaultSession.setPermissionRequestHandler((_c, _p, callback) => callback(false));
  session.defaultSession.webRequest.onHeadersReceived((details, callback) => {
    callback({ responseHeaders: { ...details.responseHeaders, "Content-Security-Policy": [csp()] } });
  });
  const win = new BrowserWindow({
    width: 1280, height: 820, minWidth: 420, minHeight: 600, title: "Shop POS Remote", backgroundColor: "#f1f5f3",
    webPreferences: { preload: path.join(__dirname, "preload.cjs"), contextIsolation: true, sandbox: true, nodeIntegration: false, webSecurity: true, devTools: !app.isPackaged },
  });
  win.setMenuBarVisibility(false);
  void win.loadURL(pageUrl);
  // Development check only (never in the installed app): load the page, save its text and a picture, then quit.
  if (!app.isPackaged && process.env.POS_REMOTE_SMOKE) {
    win.webContents.on("did-finish-load", () => setTimeout(async () => {
      const text = await win.webContents.executeJavaScript("document.body.innerText");
      fs.writeFileSync(process.env.POS_REMOTE_SMOKE + ".txt", String(text));
      fs.writeFileSync(process.env.POS_REMOTE_SMOKE + ".png", (await win.webContents.capturePage()).toPNG());
      app.quit();
    }, 2500));
  }
});
app.on("window-all-closed", () => app.quit());
