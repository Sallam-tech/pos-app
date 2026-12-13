import "server-only";
import { randomUUID } from "node:crypto";
import { text, uuid } from "../inventory/validation";
import type { Api } from "./owner-api";
import type { CloudSync } from "./worker";

type Attempt = {
  id: string;
  sessionId: string;
  api: Api;
  expiresAt: number;
  shopName?: string;
  busy: boolean;
};

export class OwnerSetupRejected extends Error {
  constructor(readonly code: "EXPIRED" | "BUSY" | "PUBLISHER_EXISTS") { super(code); }
}

export function createOwnerSetup(cloud: Pick<CloudSync, "ownerClient" | "status" | "connect">) {
  let active: Attempt | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;

  function clear(attempt: Attempt) {
    if (active === attempt) { active = undefined; clearTimeout(timer); }
    void attempt.api.signOut();
  }
  function find(sessionId: string, id: unknown) {
    if (!active || active.sessionId !== sessionId || active.id !== uuid(id) || Date.now() >= active.expiresAt) throw new OwnerSetupRejected("EXPIRED");
    return active;
  }
  async function run<T>(attempt: Attempt, action: () => Promise<T>) {
    if (attempt.busy) throw new OwnerSetupRejected("BUSY");
    attempt.busy = true;
    try {
      const result = await action();
      find(attempt.sessionId, attempt.id);
      return result;
    } finally {
      attempt.busy = false;
      if (active !== attempt) void attempt.api.signOut();
    }
  }

  return {
    async begin(sessionId: string, emailInput: unknown, passwordInput: unknown) {
      if (cloud.status().connected) throw new OwnerSetupRejected("PUBLISHER_EXISTS");
      if (active?.busy) throw new OwnerSetupRejected("BUSY");
      const email = text(emailInput, 254);
      if (!email.includes("@") || typeof passwordInput !== "string" || passwordInput.length < 1 || passwordInput.length > 512) throw Object.assign(Error(), { code: "INVALID_INPUT" });
      if (active) clear(active);
      const attempt: Attempt = { id: randomUUID(), sessionId, api: cloud.ownerClient(), expiresAt: Date.now() + 600000, busy: false };
      active = attempt;
      timer = setTimeout(() => clear(attempt), 600000);
      timer.unref();
      try {
        return await run(attempt, async () => {
          const step = await attempt.api.signIn(email, passwordInput);
          if (step === "VERIFY_CODE") return { setupId: attempt.id };
          const { secret } = await attempt.api.startEnrollment("Shop POS");
          if (typeof secret !== "string" || !/^[A-Z2-7]{16,128}$/i.test(secret)) throw Error();
          return { setupId: attempt.id, authenticatorKey: secret };
        });
      } catch (error) { clear(attempt); throw error; }
    },
    async verify(sessionId: string, id: unknown, code: unknown) {
      const attempt = find(sessionId, id);
      if (attempt.shopName || typeof code !== "string" || !/^[0-9]{6}$/.test(code)) throw Object.assign(Error(), { code: "INVALID_INPUT" });
      return run(attempt, async () => {
        await attempt.api.verifyCode(code);
        const status = await attempt.api.status();
        if (status.device || status.visibleGeneration !== null && status.visibleGeneration !== undefined) throw new OwnerSetupRejected("PUBLISHER_EXISTS");
        const shopName = text(status.shopName, 80);
        attempt.shopName = shopName;
        return { shopName };
      });
    },
    async finish(sessionId: string, id: unknown, label: unknown, authorize: () => Promise<void>) {
      const attempt = find(sessionId, id);
      const shopName = attempt.shopName;
      if (!shopName) throw new OwnerSetupRejected("EXPIRED");
      const name = text(label ?? "", 60, true);
      const status = await run(attempt, async () => {
        const grant = await attempt.api.createConnectCode();
        find(sessionId, id);
        await authorize();
        find(sessionId, id);
        return cloud.connect(grant.code, name, shopName);
      });
      clear(attempt);
      return status;
    },
    cancel(sessionId: string, id: unknown) {
      const attempt = find(sessionId, id);
      if (attempt.busy) throw new OwnerSetupRejected("BUSY");
      clear(attempt);
    },
  };
}
