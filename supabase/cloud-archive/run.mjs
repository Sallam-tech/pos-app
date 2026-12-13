import { appendFile, mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { claimBackup, confirmBackup, databaseConfig, makeBackup, verifyRestore } from "./archive.mjs";

function required(value, label) {
  if (!value) throw Error(label + " is required.");
  return value;
}

const env = process.env;
const [command, location, proof] = process.argv.slice(2);
const bin = env.POS_BACKUP_PG_BIN;
const receiptPath = folder => path.join(folder, "receipt.json");
const claimPath = folder => path.join(folder, "claim.json");
const source = () => databaseConfig(required(env.POS_BACKUP_DB_URL, "POS_BACKUP_DB_URL"), env.POS_BACKUP_CA_FILE);

async function output(key, value) {
  if (env.GITHUB_OUTPUT) await appendFile(env.GITHUB_OUTPUT, key + "=" + value + "\n");
}

async function claim(folder) {
  const request = await claimBackup(source());
  await output("ready", String(!!request));
  if (!request) { console.log("No cloud backup due."); return; }
  await mkdir(folder, { mode: 0o700 });
  await writeFile(claimPath(folder), JSON.stringify({ id: request.id }), { flag: "wx", mode: 0o600 });
  await output("name", "shop-pos-" + request.id);
}

async function create(folder) {
  const recipient = required(env.POS_BACKUP_RECIPIENT, "POS_BACKUP_RECIPIENT");
  const { id } = JSON.parse(await readFile(claimPath(folder), "utf8"));
  const archive = path.join(folder, "backup.age");
  const receipt = await makeBackup(source(), { archive, recipient, bin });
  await writeFile(receiptPath(folder), JSON.stringify({ id, ...receipt }), { flag: "wx", mode: 0o600 });
  console.log("Cloud backup encrypted.");
}

async function complete(folder, artifactId) {
  const receipt = JSON.parse(await readFile(receiptPath(folder), "utf8"));
  await confirmBackup(source(), { ...receipt, artifactId });
  const message = "Saved encrypted archive " + artifactId + " for " + receipt.capturedAt + "\nSHA-256 " + receipt.sha256 + "\n";
  if (env.GITHUB_STEP_SUMMARY) await appendFile(env.GITHUB_STEP_SUMMARY, message);
  console.log(message.trimEnd());
}

async function verify(archive, sha256) {
  const database = databaseConfig(required(env.POS_BACKUP_RESTORE_DB_URL, "POS_BACKUP_RESTORE_DB_URL"));
  const identity = (await readFile(required(env.POS_BACKUP_IDENTITY_FILE, "POS_BACKUP_IDENTITY_FILE"), "utf8"))
    .split(/\r?\n/).find(line => line.startsWith("AGE-SECRET-KEY-"));
  const result = await verifyRestore(database, { archive, sha256, bin, identity: required(identity, "Recovery identity") });
  console.log("Restored and verified " + result.tablesVerified + " tables from " + result.capturedAt);
}

try {
  if (command === "claim") await claim(path.resolve(required(location, "Private backup work directory")));
  else if (command === "create") await create(path.resolve(required(location, "Private backup work directory")));
  else if (command === "complete") await complete(path.resolve(required(location, "Private backup work directory")), required(proof, "Uploaded artifact ID"));
  else if (command === "verify") await verify(path.resolve(required(location, "Encrypted backup file")), required(proof, "Trusted backup SHA-256"));
  else throw Error("Expected claim, create, complete or verify.");
} catch (error) {
  // Keep driver diagnostics, connection details, and archive contents out of workflow logs.
  console.error("Shop POS cloud backup " + (["claim", "create", "complete", "verify"].includes(command) ? command : "command") +
    " failed." + (error?.code && /^[A-Z0-9_]{2,24}$/.test(error.code) ? " " + error.code : ""));
  process.exitCode = 1;
}
