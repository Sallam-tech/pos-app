"use strict";
const fs = require("node:fs");
const path = require("node:path");
const { randomUUID } = require("node:crypto");
const { safeStorage } = require("electron");
const maxBytes = 16 * 1024 * 1024;

function createCloudCounterStore(dataRoot) {
  const file = path.join(dataRoot, "shared-counter.dpapi");
  const load = () => {
    let info;
    try { info = fs.lstatSync(file); }
    catch (error) { if (error?.code === "ENOENT") return {}; throw error; }
    if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1 || info.size > maxBytes || !safeStorage.isEncryptionAvailable()) throw Error("Counter data unavailable.");
    const value = JSON.parse(safeStorage.decryptString(fs.readFileSync(file)));
    if (!value || typeof value !== "object" || Array.isArray(value)) throw Error("Counter data unavailable.");
    return value;
  };
  function save(value) {
    if (!safeStorage.isEncryptionAvailable()) throw Error("Windows protection unavailable.");
    const bytes = safeStorage.encryptString(JSON.stringify(value));
    if (bytes.length > maxBytes) throw Error("Counter data too large.");
    const temporary = file + "." + randomUUID() + ".pending";
    const handle = fs.openSync(temporary, "wx", 0o600);
    try { fs.writeFileSync(handle, bytes); fs.fsyncSync(handle); }
    finally { fs.closeSync(handle); }
    try { fs.renameSync(temporary, file); }
    catch (error) { try { fs.unlinkSync(temporary); } catch { /* Protected temporary data remains. */ } throw error; }
  }
  return { load, save };
}

module.exports = { createCloudCounterStore };
