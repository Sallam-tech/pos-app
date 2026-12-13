"use client";
import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Field } from "@/components/ui/field";
import { Input } from "@/components/ui/input";

type Status = {
  state: "NOT_CONFIGURED" | "NOT_CONNECTED" | "BUILDING" | "CONNECTED" | "WAITING" | "RECONNECT_NEEDED" | "PAUSED";
  connected: boolean; shopName: string | null; computerName: string | null;
  lastSyncedAtMs: string | null; dataAsOf: string | null; changesWaiting: boolean; buildingStage: string | null; error: string | null; lastFullCheckAtMs: string | null;
};
const words: Record<Status["state"], string> = {
  NOT_CONFIGURED: "Not configured on this computer",
  NOT_CONNECTED: "Not connected",
  BUILDING: "Connected. Sending the first full copy",
  CONNECTED: "Connected and up to date",
  WAITING: "Waiting for the internet. Selling continues normally",
  RECONNECT_NEEDED: "Reconnect needed. Ask the owner for a new connect code",
  PAUSED: "Paused. Selling is not affected",
};
async function call<T = Status>(path: string, body?: unknown): Promise<T> {
  const r = await fetch("/api/admin/cloud/" + path, {
    method: body === undefined ? "GET" : "POST", credentials: "same-origin", cache: "no-store", redirect: "error",
    signal: AbortSignal.timeout(90000),
    ...(body === undefined ? {} : { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
  });
  const value = await r.json().catch(() => ({}));
  if (!r.ok) throw Object.assign(Error(typeof value.error === "string" ? value.error : "Cloud sync unavailable."), { handled: true });
  return value as T;
}
const when = (ms: string | null) => (ms ? new Date(Number(ms)).toLocaleString("en-PK", { timeZone: "Asia/Karachi" }) : "Not yet");

function OwnerConnection({ onConnected }: { onConnected: (value: Status) => void }) {
  const [email, setEmail] = useState(""), [ownerPassword, setOwnerPassword] = useState(""), [password, setPassword] = useState("");
  const [code, setCode] = useState(""), [label, setLabel] = useState("");
  const [setup, setSetup] = useState<{ setupId: string; authenticatorKey?: string }>(), [shopName, setShopName] = useState("");
  const [busy, setBusy] = useState(false), [error, setError] = useState("");

  async function run(work: () => Promise<void>) {
    if (busy) return;
    setBusy(true); setError("");
    try { await work(); }
    catch (error) { setError((error as { handled?: boolean }).handled ? (error as Error).message : "Cloud setup is unavailable. Try again when the connection is ready."); }
    finally { setBusy(false); }
  }
  async function start() {
    const request = call<typeof setup>("owner-start", { email: email.trim(), ownerPassword, password });
    setOwnerPassword(""); setPassword("");
    setSetup(await request);
  }
  async function verify() {
    const reply = await call<{ shopName: string }>("owner-verify", { setupId: setup?.setupId, code });
    setCode(""); setShopName(reply.shopName);
  }
  async function reset() {
    const id = setup?.setupId;
    setSetup(undefined); setShopName(""); setCode(""); setLabel("");
    if (id) await call("owner-cancel", { setupId: id }).catch(() => undefined);
  }

  return <form className="grid gap-3" onSubmit={event => {
    event.preventDefault();
    void run(() => !setup ? start() : !shopName ? verify() : call("owner-connect", { setupId: setup.setupId, label: label.trim() }).then(onConnected));
  }}>
    {!setup ? <>
      <Field id="cloud-owner-email" label="Cloud owner email">
        <Input id="cloud-owner-email" type="email" autoComplete="off" value={email} maxLength={254} onChange={e => setEmail(e.target.value)} required />
      </Field>
      <Field id="cloud-owner-password" label="Cloud owner password">
        <Input id="cloud-owner-password" type="password" autoComplete="off" value={ownerPassword} maxLength={512} onChange={e => setOwnerPassword(e.target.value)} required />
      </Field>
      <Field id="cloud-local-admin" label="Shop POS Admin password">
        <Input id="cloud-local-admin" type="password" autoComplete="off" value={password} maxLength={128} onChange={e => setPassword(e.target.value)} required />
      </Field>
    </> : !shopName ? <>
      {setup.authenticatorKey && <p className="text-sm">Add this setup key in your authenticator app <code className="break-all font-semibold">{setup.authenticatorKey}</code></p>}
      <Field id="cloud-owner-code" label="Six-digit authenticator code">
        <Input id="cloud-owner-code" inputMode="numeric" pattern="[0-9]{6}" autoComplete="one-time-code" maxLength={6} value={code} onChange={e => setCode(e.target.value)} required />
      </Field>
    </> : <>
      <p className="text-sm">Connect this computer to <strong>{shopName}</strong> for cloud sync.</p>
      <Field id="cloud-owner-computer" label="Computer name (optional)">
        <Input id="cloud-owner-computer" maxLength={60} value={label} onChange={e => setLabel(e.target.value)} />
      </Field>
    </>}
    <div className="flex flex-wrap gap-3">
      <Button type="submit" disabled={busy}>{busy ? "Please wait…" : !setup ? "Sign in to cloud" : !shopName ? "Verify code" : "Connect this computer"}</Button>
      {setup && <Button type="button" variant="outline" disabled={busy} onClick={() => void run(reset)}>Start again</Button>}
    </div>
    {error && <p role="alert" className="text-sm text-danger">{error}</p>}
  </form>;
}

export function CloudSyncSection() {
  const [status, setStatus] = useState<Status | null>(null), [code, setCode] = useState(""), [label, setLabel] = useState(""),
    [password, setPassword] = useState(""), [message, setMessage] = useState(""), [busy, setBusy] = useState(false);
  useEffect(() => {
    let live = true;
    const load = () => call("status").then(v => { if (live) setStatus(v); }).catch(() => { if (live) setMessage("Cloud status unavailable."); });
    void load();
    const timer = setInterval(() => void load(), 10000);
    return () => { live = false; clearInterval(timer); };
  }, []);
  async function run(path: string, body?: unknown) {
    if (busy) return;
    setBusy(true); setMessage("");
    try { setStatus(await call(path, body)); setCode(""); }
    catch (error) { setMessage((error as { handled?: boolean }).handled ? (error as Error).message : "Cloud sync unavailable."); }
    finally { setPassword(""); setBusy(false); }
  }
  const state = status?.state, canConnect = state === "NOT_CONNECTED" || state === "RECONNECT_NEEDED";
  return (
    <section className="mt-6 border-t pt-4" aria-labelledby="cloud-sync-heading">
      <h3 id="cloud-sync-heading" className="font-semibold">Cloud sync (owner remote viewing)</h3>
      <p className="mt-1 text-xs text-muted-foreground">Sends a read-only copy of sales, stock and profit to your private cloud so the owner can view it from another place. Customer details and passwords are never sent. The shop keeps working without internet.</p>
      <dl className="mt-3 grid gap-2 text-sm">
        {[["Status", state ? words[state] : "Checking"],
          ["Shop", status?.shopName || "Not connected"],
          ["This computer", status?.computerName || "Not connected"],
          ["Last sent", when(status?.lastSyncedAtMs ?? null)],
          ["Changes waiting", status?.changesWaiting ? "Yes, will send when online" : "None"],
          ["Last full check", when(status?.lastFullCheckAtMs ?? null)]].map(([label, value]) => (
          <div key={label} className="flex flex-wrap justify-between gap-2"><dt className="text-muted-foreground">{label}</dt><dd>{value}</dd></div>
        ))}
      </dl>
      {state === "NOT_CONNECTED" && <details className="mt-3 rounded-md border p-3">
        <summary className="cursor-pointer font-medium">Set up cloud sync in Shop POS</summary>
        <div className="mt-3"><OwnerConnection onConnected={setStatus} /></div>
      </details>}
      {state && state !== "NOT_CONFIGURED" && (
        <details className="mt-3 rounded-md border p-3" open={state !== "NOT_CONNECTED"}>
          <summary className="cursor-pointer font-medium">{state === "NOT_CONNECTED" ? "Use an existing connect code" : "Manage cloud sync"}</summary>
          <div className="mt-3 grid gap-3">
            <Field id="cloud-admin-password" label="Admin password to connect or disconnect">
              <Input id="cloud-admin-password" type="password" autoComplete="off" value={password} onChange={e => setPassword(e.target.value)} />
            </Field>
            {canConnect && (
              <>
                <Field id="cloud-connect-code" label="Connect code from the owner (valid for 15 minutes)">
                  <Input id="cloud-connect-code" autoComplete="off" value={code} onChange={e => setCode(e.target.value)} />
                </Field>
                <Field id="cloud-computer-name" label="Name for this computer (optional)">
                  <Input id="cloud-computer-name" autoComplete="off" maxLength={60} value={label} onChange={e => setLabel(e.target.value)} />
                </Field>
              </>
            )}
            <div className="flex flex-wrap gap-3">
              {canConnect && <Button disabled={busy || !password || !code} onClick={() => void run("connect", { code, password, ...(label ? { label } : {}) })}>Connect</Button>}
              {status?.connected && <Button variant="outline" disabled={busy} onClick={() => void run("sync-now", {})}>Send now</Button>}
              {status?.connected && <Button variant="outline" disabled={busy || !password} onClick={() => void run("disconnect", { password })}>Disconnect</Button>}
            </div>
          </div>
        </details>
      )}
      {message && <p role="status" className="mt-2 text-sm">{message}</p>}
    </section>
  );
}
