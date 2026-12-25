import { createHmac, timingSafeEqual } from "node:crypto";
import type {
  DiagnosticLedger,
  DiagnosticAuthority,
} from "./managedDiagnostics";
import {
  workflowCheck as check,
  workflowHash as hash,
  workflowRef as ref,
} from "./workflows";
import {
  consumeHandoff,
  type HandoffRequest,
  type HandoffTransport,
} from "./managedHandoffs";
import { boundedWorkflowBody } from "./vendors";
import { requireWorkflowFixture } from "./workflowFixtures";
type Notice = {
  id: string;
  binding: string;
  route: string;
  tenant: string;
  account: string;
  session: string;
  mode: "cold" | "warm" | "escalate";
};
type Receipt = { id: string; digest: string; receipt: string };
type Registration = {
  route: string;
  tenant: string;
  account: string;
  url: string;
  secret: string;
  expires: number;
};
const sign = (secret: string, direction: string, ts: string, body: string) =>
  createHmac("sha256", secret)
    .update(JSON.stringify([direction, ts, body]))
    .digest("hex");
function verify(secret: string, direction: string, h: Headers, body: string) {
  const ts = h.get("x-voice-time"),
    value = h.get("x-voice-signature");
  check(
    !!ts &&
      /^\d{13}$/.test(ts) &&
      Math.abs(Date.now() - Number(ts)) <= 60000 &&
      !!value &&
      /^[a-f0-9]{64}$/.test(value),
  );
  check(
    timingSafeEqual(
      Buffer.from(value, "hex"),
      Buffer.from(sign(secret, direction, ts, body), "hex"),
    ),
  );
}
function headers(secret: string, direction: string, body: string) {
  const ts = String(Date.now());
  return {
    "x-voice-time": ts,
    "x-voice-signature": sign(secret, direction, ts, body),
    "content-type": "application/json",
    "cache-control": "no-store",
  };
}
function registered(r: Registration, n: Notice) {
  const url = new URL(r.url);
  check(
    url.protocol === "https:" &&
      !url.username &&
      !url.password &&
      !url.search &&
      !url.hash &&
      url.href === r.url &&
      r.secret.length >= 32 &&
      Number.isSafeInteger(r.expires) &&
      r.expires > Date.now() &&
      r.route === n.route &&
      r.tenant === n.tenant &&
      r.account === n.account,
  );
}
export type HandoffRegistration = (
  attempt: HandoffRequest,
  lookup: boolean,
) => Promise<Registration>;
function sender(
  resolve: HandoffRegistration,
  send: (url: string, init: RequestInit) => Promise<Response>,
): HandoffTransport {
  async function sendNotice(
    a: HandoffRequest,
    current: () => Promise<void>,
    read: boolean,
    signal?: AbortSignal,
  ) {
    consumeHandoff(a, current, read);
    check(a.step === "notify" && a.plan.notifications.includes(a.route));
    const { tenant, account, session } = a.scope;
    const n: Notice = {
      id: a.id,
      binding: a.binding,
      route: a.route,
      tenant,
      account,
      session,
      mode: a.plan.mode,
    };
    const r = structuredClone(await resolve(structuredClone(a), read));
    const body = JSON.stringify({
      action: read ? "lookup" : "accept",
      notice: n,
    });
    await current();
    registered(r, n);
    const res = await send(r.url, {
      method: "POST",
      headers: headers(r.secret, "request", body),
      body,
      redirect: "error",
      cache: "no-store",
      signal: signal
        ? AbortSignal.any([signal, AbortSignal.timeout(5000)])
        : AbortSignal.timeout(5000),
    });
    if (
      res.status !== 200 ||
      res.redirected ||
      (res.url && res.url !== r.url)
    ) {
      void res.body?.cancel().catch(() => {});
      throw Error("No verified receipt");
    }
    const raw = await boundedWorkflowBody(res.body, 4096);
    verify(r.secret, "reply", res.headers, raw);
    const reply = JSON.parse(raw);
    check(
      reply.request === hash(body) &&
        reply.id === a.id &&
        reply.digest === hash(n) &&
        reply.committed === true &&
        (!a.response || a.response === reply.receipt),
    );
    return ref(reply.receipt);
  }
  return {
    submit: (a, c, s) => sendNotice(a, c, false, s),
    lookup: async (a, c) => ({
      attempt: a.id,
      accepted: true,
      evidence: await sendNotice(a, c, true),
    }),
  };
}
export const signedHandoffNotifications = (resolve: HandoffRegistration) =>
  sender(resolve, (url, init) => fetch(url, init));
export function syntheticHandoffNotifications(
  resolve: HandoffRegistration,
  send: (url: string, init: RequestInit) => Promise<Response>,
) {
  requireWorkflowFixture();
  return sender(resolve, send);
}
export function voiceHandoffReceiver<T>(host: {
  ledger: DiagnosticLedger<T>;
  codec: DiagnosticAuthority<T>["codec"];
  registration: (request: Request) => Promise<Registration>;
  authorize: (
    tx: T,
    notice: Notice,
    action: "accept" | "lookup",
  ) => Promise<boolean>;
  enqueue: (tx: T, notice: Notice, receipt: Receipt) => Promise<void>;
}) {
  return async (request: Request) => {
    try {
      check(
        request.method === "POST" &&
          request.headers.get("content-type") === "application/json" &&
          !request.headers.has("content-encoding"),
      );
      const r = structuredClone(await host.registration(request));
      check(request.url === r.url);
      const body = await boundedWorkflowBody(
        request.body,
        4096,
        AbortSignal.timeout(5000),
      );
      verify(r.secret, "request", request.headers, body);
      const { action, notice: n } = JSON.parse(body);
      check(action === "accept" || action === "lookup");
      const notice: Notice = {
        id: ref(n.id),
        binding: ref(n.binding),
        route: ref(n.route),
        tenant: ref(n.tenant),
        account: ref(n.account),
        session: ref(n.session),
        mode: n.mode,
      };
      check(
        ["cold", "warm", "escalate"].includes(n.mode) &&
          JSON.stringify({ action, notice }) === body,
      );
      registered(r, notice);
      const key = hash("notice", n.tenant, n.account, n.route, n.id);
      const result = await host.ledger.transaction(
        key,
        async (tx, box, save) => {
          check(await host.authorize(tx, structuredClone(notice), action));
          const digest = hash(notice);
          if (box !== null) {
            const saved: Receipt = JSON.parse(await host.codec.open(key, box));
            check(saved.id === n.id && saved.digest === digest);
            return saved;
          }
          check(action === "accept");
          const receipt = { id: n.id, digest, receipt: crypto.randomUUID() };
          const clear = JSON.stringify(receipt),
            sealed = await host.codec.seal(key, clear);
          check(
            !!sealed &&
              sealed !== clear &&
              (await host.codec.open(key, sealed)) === clear,
          );
          await host.enqueue(
            tx,
            structuredClone(notice),
            structuredClone(receipt),
          );
          registered(r, notice);
          check(await host.authorize(tx, structuredClone(notice), action));
          save(sealed);
          return receipt;
        },
      );
      const raw = JSON.stringify({
        ...result,
        request: hash(body),
        committed: true,
      });
      return new Response(raw, { headers: headers(r.secret, "reply", raw) });
    } catch {
      return new Response(null, { status: 403 });
    }
  };
}
