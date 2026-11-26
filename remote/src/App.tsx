import { useCallback, useEffect, useMemo, useState, type FormEvent } from "react";
import { ApiError, createApi, type Api, type Config, type Enrollment, type SessionStore } from "./api";
import { Closings, Devices, Expenses, Notice, Overview, Products, Reports, Sales, StatusBanner } from "./views";

declare global {
  interface Window { remote?: { config(): Promise<Config>; loadSession(): Promise<{ refreshToken: string } | null>; saveSession(v: { refreshToken: string } | null): Promise<void> } }
}
const pages = [["overview", "Overview"], ["sales", "Sales"], ["products", "Products and stock"], ["reports", "Reports"], ["expenses", "Expenses"], ["closings", "Daily closings"], ["devices", "Shop computers"]] as const;
type Page = (typeof pages)[number][0];
type Phase = "loading" | "signin" | "code" | "enroll" | "setup" | "ready";
const problem = (e: unknown) => {
  if (!(e instanceof ApiError)) return "Something went wrong.";
  const text = e.kind === "NETWORK" ? "No internet connection."
    : e.step === "SIGN_IN" && e.kind === "AUTH" ? "Wrong email or password."
    : e.step === "ENROLL" ? "The authenticator set-up could not start. Check that TOTP MFA is turned on in Supabase."
    : e.kind === "AUTH" ? "That did not work. Check your details and try again."
    : e.kind === "BAD" ? "That code was not accepted. Wait for a new code and try again." : "The cloud could not answer. Try again in a moment.";
  const detail = [e.step, e.status ? "HTTP " + e.status : "", e.reason].filter(Boolean).join(", ");
  return detail ? text + " (" + detail + ")" : text;
};

export function App() {
  const [api, setApi] = useState<Api>(), [fatal, setFatal] = useState(""), [phase, setPhase] = useState<Phase>("loading");
  useEffect(() => {
    (async () => {
      if (!window.remote) throw Error("Run Shop POS Remote from its installed app.");
      const config = await window.remote.config();
      const store: SessionStore = { load: () => window.remote!.loadSession(), save: v => window.remote!.saveSession(v) };
      const a = createApi(config, store);
      setApi(a);
      setPhase((await a.restore().catch(() => false)) ? "ready" : "signin");
    })().catch(e => setFatal(e instanceof Error ? e.message : "Cannot start."));
  }, []);
  const signOut = useCallback(() => { void api?.signOut(); setPhase("signin"); }, [api]);
  const needSetup = useCallback(() => setPhase("setup"), []);
  if (fatal) return <main className="center"><Notice tone="error">{fatal}</Notice></main>;
  if (!api || phase === "loading") return <main className="center"><p>Starting...</p></main>;
  if (phase === "ready") return <Shell api={api} onSignOut={signOut} onNeedSetup={needSetup} />;
  if (phase === "setup") return <Setup api={api} onDone={() => setPhase("ready")} />;
  return <SignIn api={api} phase={phase} setPhase={setPhase} />;
}

function SignIn({ api, phase, setPhase }: { api: Api; phase: "signin" | "code" | "enroll"; setPhase: (p: Phase) => void }) {
  const [email, setEmail] = useState(""), [password, setPassword] = useState(""), [code, setCode] = useState(""), [error, setError] = useState("");
  const [busy, setBusy] = useState(false), [enrollment, setEnrollment] = useState<Enrollment>();
  async function submit(e: FormEvent) {
    e.preventDefault(); setBusy(true); setError("");
    try {
      if (phase === "signin") {
        const step = await api.signIn(email.trim(), password); setPassword("");
        if (step === "ENROLL_CODE") { setEnrollment(await api.startEnrollment()); setPhase("enroll"); } else setPhase("code");
      } else { await api.verifyCode(code.trim()); setCode(""); setPhase("ready"); }
    } catch (x) { setError(problem(x)); } finally { setBusy(false); }
  }
  return (
    <main className="center"><form className="card" onSubmit={e => void submit(e)}>
      <h1>Shop POS Remote</h1><p className="muted">Read-only owner view</p>
      {phase === "signin" && <>
        <label>Email<input type="email" autoComplete="username" value={email} onChange={e => setEmail(e.target.value)} required /></label>
        <label>Password<input type="password" autoComplete="current-password" value={password} onChange={e => setPassword(e.target.value)} required /></label></>}
      {phase === "enroll" && enrollment && <>
        <p>First sign-in: add this account to an authenticator app (scan the picture, or type the secret), then enter the 6-digit code.</p>
        {enrollment.qrSvg && <img alt="Authenticator QR code" className="qr" src={enrollment.qrSvg} />}
        <p className="muted">Or type this key in the authenticator app (time-based):</p>
        <p className="secret">{enrollment.secret}</p></>}
      {phase !== "signin" && <label>6-digit code<input inputMode="numeric" pattern="[0-9]{6}" maxLength={6} autoComplete="one-time-code" value={code} onChange={e => setCode(e.target.value)} required /></label>}
      {error && <Notice tone="error">{error}</Notice>}
      <button type="submit" disabled={busy}>{phase === "signin" ? "Continue" : "Sign in"}</button>
    </form></main>
  );
}

function Setup({ api, onDone }: { api: Api; onDone: () => void }) {
  const [name, setName] = useState(""), [error, setError] = useState("");
  return (
    <main className="center"><form className="card" onSubmit={e => { e.preventDefault(); api.bootstrap(name.trim()).then(onDone).catch(x => setError(problem(x))); }}>
      <h1>Set up your shop</h1><p>This signed-in account will be the only owner of this shop in the cloud.</p>
      <label>Shop name<input value={name} maxLength={80} onChange={e => setName(e.target.value)} required /></label>
      {error && <Notice tone="error">{error}</Notice>}<button type="submit">Create</button></form></main>
  );
}

function Shell({ api, onSignOut, onNeedSetup }: { api: Api; onSignOut: () => void; onNeedSetup: () => void }) {
  const [page, setPage] = useState<Page>("overview"), [status, setStatus] = useState<Record<string, unknown>>(), [error, setError] = useState("");
  useEffect(() => {
    let live = true;
    const load = () => api.status().then(s => { if (live) { setStatus(s); setError(""); } }).catch(e => {
      if (!live) return;
      if (e instanceof ApiError && e.kind === "AUTH") onSignOut(); else if (e instanceof ApiError && e.kind === "FORBIDDEN") onNeedSetup(); else setError(problem(e));
    });
    void load(); const t = setInterval(() => void load(), 60000);
    return () => { live = false; clearInterval(t); };
  }, [api, onSignOut, onNeedSetup]);
  const body = useMemo(() => ({ overview: <Overview api={api} status={status} />, sales: <Sales api={api} />, products: <Products api={api} />, reports: <Reports api={api} />, expenses: <Expenses api={api} />, closings: <Closings api={api} />, devices: <Devices api={api} /> }), [api, status]);
  return (
    <div className="shell">
      <nav aria-label="Main"><h1>Shop POS Remote</h1>
        {pages.map(([id, label]) => <button key={id} className={page === id ? "active" : ""} aria-current={page === id ? "page" : undefined} onClick={() => setPage(id)}>{label}</button>)}
        <button className="link" onClick={onSignOut}>Sign out</button></nav>
      <main><StatusBanner status={status} />{error && <Notice tone="error">{error}</Notice>}{body[page]}</main>
    </div>
  );
}
