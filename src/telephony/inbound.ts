import { valid, isLiveCampaignAuthority } from "../core/managedCampaigns";
import {
  carrierControl,
  type CarrierOperations,
  type CallContract,
  type CallProof,
} from "./carrierOps";
import { resolveSocketHeaders } from "../core/plugin";
import {
  createHash,
  createHmac,
  timingSafeEqual,
  createPublicKey,
  verify,
} from "node:crypto";
import type { SQL, TransactionSQL } from "bun";
import { Elysia } from "elysia";
import { websocket } from "elysia/websocket";
import type { managedVoiceCampaigns } from "../core/managedCampaigns";

type Carrier = "twilio" | "telnyx" | "plivo";
type Scope = {
  tenant: string;
  provider: Carrier;
  account: string;
  call: string;
  session: string;
  destination: string;
};
export type InboundEvent = Scope & {
  id: string;
  kind: "answer" | "callback";
  body: Record<string, unknown>;
};
type Review = {
  operator: string;
  reason: string;
  evidence: string;
  stopped: true;
};
type Result = { evidence: string; xml?: string };
type EventRow = {
  ref: string;
  digest: string;
  event: InboundEvent;
  phase: "pending" | "started" | "confirmed" | "excluded";
  grant?: string;
  result?: Result;
  review?: Review;
};
export type StreamGrant = Scope & {
  verified: true;
  stream: string;
  grant: string;
  issued: number;
  expires: number;
  deadline: number;
  maximumMicros: number;
  reservation: string;
  campaignProviderId?: string;
  campaignKey?: string;
  direction: "inbound" | "outbound";
};
type StreamRow = {
  binding: StreamGrant;
  digest: string;
  terms?: CallContract;
  eventDigest?: string;
  attempts?: number;
  retries?: (Review & { attempt: string; at: number })[];
  stage: "waiting" | "live" | "stopping" | "closed";
  actualMicros?: number;
  heartbeat: number;
  stopRequested?: boolean;
  evidence?: string;
};
type State = {
  activation?: { expected: string; proof: Review };
  migration: { digest: string; review: Review; fences: string[] };
  events: EventRow[];
  streams: StreamRow[];
};
export interface InboundLedger<T> {
  transaction<R>(
    tenant: string,
    fn: (
      tx: T,
      state: State | undefined,
      save: (state: State) => void,
    ) => Promise<R>,
  ): Promise<R>;
}
export const inboundVoiceDDL =
  "CREATE TABLE IF NOT EXISTS voice_inbound_v1(tenant_hash text primary key,rev bigint not null default 0,box text)";
function check(v: unknown): asserts v {
  if (!v) throw Error("Inbound Voice blocked");
}
const id = (v: unknown): v is string =>
  typeof v === "string" &&
  v.length > 0 &&
  v.length <= 256 &&
  v.trim() === v &&
  !/[\x00-\x1f]/.test(v);
const digest = (v: unknown) =>
  createHash("sha256").update(JSON.stringify(v)).digest("hex");
export function postgresInboundLedger(
  db: SQL,
  codec: {
    seal(context: string, raw: string): Promise<string>;
    open(context: string, box: string): Promise<string>;
  },
): InboundLedger<TransactionSQL> {
  return {
    async transaction<R>(
      tenant: string,
      fn: (
        tx: TransactionSQL,
        state: State | undefined,
        save: (state: State) => void,
      ) => Promise<R>,
    ) {
      const key = digest(["inbound", tenant]);
      return (await db.begin(async (tx) => {
        await tx`INSERT INTO voice_inbound_v1(tenant_hash) VALUES (${key}) ON CONFLICT DO NOTHING`;
        const [row] =
          await tx`SELECT rev::text,box FROM voice_inbound_v1 WHERE tenant_hash=${key} FOR UPDATE`;
        const rev = BigInt(row.rev);
        check(rev === 0n ? row.box === null : !!row.box);
        const state =
          rev === 0n
            ? undefined
            : (JSON.parse(await codec.open(key + "/" + rev, row.box)) as State);
        if (rev)
          check(
            state?.migration &&
              Array.isArray(state.events) &&
              Array.isArray(state.streams),
          );
        let next: State | undefined;
        const result = await fn(tx, state, (s) => {
          next = s;
        });
        if (next) {
          const ctx = key + "/" + (rev + 1n),
            raw = JSON.stringify(next);
          check(Buffer.byteLength(raw) <= 16 * 1024 * 1024);
          const box = await codec.seal(ctx, raw);
          check(
            typeof box === "string" &&
              box !== raw &&
              (await codec.open(ctx, box)) === raw,
          );
          await tx`UPDATE voice_inbound_v1 SET box=${box},rev=rev+1 WHERE tenant_hash=${key}`;
        }
        return result;
      })) as R;
    },
  };
}
type Socket = {
  send(data: string): void;
  close(code?: number, reason?: string): void;
};
type Handler = {
  handleMessage(message: string): Promise<void>;
  close(reason?: string): Promise<void>;
};
type Phase =
  | "adopt"
  | "receive"
  | "enqueue"
  | "start"
  | "apply"
  | "inspect"
  | "confirm"
  | "review"
  | "admit"
  | "media"
  | "stop"
  | "reconcile";
type BaseHost<T> = {
  tenant: string;
  account: string;
  provider: Carrier;
  secret: string;
  answerURL: string;
  webhookURL: string;
  streamURL: string;
  ledger: InboundLedger<T>;
  authorize(tx: T, phase: Phase, detail: unknown): Promise<boolean>;
  resolve(event: {
    kind: InboundEvent["kind"];
    body: Record<string, unknown>;
    call: string;
  }): Promise<Scope & { id: string }>;
  approve(
    tx: T,
    event: InboundEvent,
    digest: string,
  ): Promise<{ grant: string; expires: number }>;
  apply(
    event: InboundEvent,
    digest: string,
    signal: AbortSignal,
    ticket?: StreamGrant,
  ): Promise<Result>;
  verifyResult(
    tx: T,
    event: InboundEvent,
    digest: string,
    result: Result,
  ): Promise<boolean>;
  review(tx: T, detail: unknown, review: Review): Promise<boolean>;
  queue?: {
    protectedJobs?: { durable: boolean };
    enqueue(input: {
      kind: "voiceInbound";
      idempotencyKey: string;
      payload: { ref: string };
    }): Promise<unknown>;
  };
  verifyUpgrade(input: {
    headers: Headers;
    start: Record<string, unknown>;
    stream: string;
    call: string;
  }): Promise<StreamGrant>;
  verifyPlivoMapping?(g: StreamGrant): Promise<boolean>;
  verifySpend(tx: T, grant: StreamGrant): Promise<boolean>;
  live(grant: StreamGrant): boolean;
  open(
    grant: StreamGrant,
    socket: Socket,
    signal: AbortSignal,
  ): Promise<Handler>;
  terminate(grant: StreamGrant, digest: string): Promise<void>;
  settlement(
    grant: StreamGrant,
    digest: string,
  ): Promise<
    | {
        digest: string;
        reservation: string;
        evidence: string;
        actualMicros: number;
        final: true;
      }
    | undefined
  >;
  campaigns?: Pick<
    ReturnType<typeof managedVoiceCampaigns>,
    "inspect" | "stopCall" | "reconcile"
  >;
};
export type InboundVoiceHost<T> =
  | (BaseHost<T> & { synthetic: true; operations?: never })
  | (Omit<
      BaseHost<T>,
      "verifySpend" | "verifyUpgrade" | "settlement" | "terminate"
    > & { operations: CarrierOperations<T> } & (
        | { synthetic?: false; transport?: never }
        | { synthetic: true; transport: typeof fetch }
      ));
function same(
  scope: Scope,
  tenant: string,
  account: string,
  provider: Carrier,
) {
  check(
    scope.tenant === tenant &&
      scope.account === account &&
      scope.provider === provider &&
      id(scope.session) &&
      id(scope.call) &&
      /^\+[1-9]\d{6,14}$/.test(scope.destination),
  );
}
async function bounded<T>(p: Promise<T>, ms = 5000) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      p,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(Error("Voice timeout")), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
async function body(req: Request) {
  check(Number(req.headers.get("content-length") ?? 0) <= 65536);
  const reader = req.body?.getReader();
  check(reader);
  const b = new Uint8Array(65536);
  try {
    return await bounded(
      (async () => {
        let n = 0;
        for (let i = 0; i < 1024; i++) {
          const r = await reader.read();
          if (r.done)
            return new TextDecoder("utf8", { fatal: true }).decode(
              b.subarray(0, n),
            );
          check(n + r.value.length <= b.length);
          b.set(r.value, n);
          n += r.value.length;
        }
        throw Error("Too many chunks");
      })(),
    );
  } finally {
    void reader.cancel().catch(() => {});
  }
}
function signature(
  secret: string,
  algorithm: string,
  text: string,
  provided: string,
) {
  const expected = createHmac(algorithm, secret).update(text).digest("base64");
  check(
    Buffer.byteLength(provided) === expected.length &&
      timingSafeEqual(Buffer.from(provided), Buffer.from(expected)),
  );
}
async function authenticate(
  req: Request,
  url: string,
  p: Carrier,
  account: string,
  secret: string,
) {
  check(req.url === url && req.method === "POST");
  const raw = await body(req),
    type = req.headers.get("content-type")?.split(";")[0]?.trim();
  const h = (k: string) => req.headers.get(k) ?? "";
  if (p === "telnyx") {
    const ts = h("telnyx-timestamp"),
      sig = h("telnyx-signature-ed25519");
    check(
      type === "application/json" &&
        /^\d{10}$/.test(ts) &&
        Math.abs(Date.now() - Number(ts) * 1000) <= 300000 &&
        /^[a-zA-Z0-9+/]{86}==$/.test(sig),
    );
    const key = createPublicKey({
      key: Buffer.concat([
        Buffer.from("302a300506032b6570032100", "hex"),
        Buffer.from(secret, "base64"),
      ]),
      format: "der",
      type: "spki",
    });
    check(
      verify(
        null,
        Buffer.from(ts + "|" + raw),
        key,
        Buffer.from(sig, "base64"),
      ),
    );
    const data = JSON.parse(raw).data;
    check(
      id(data.id) &&
        id(data.payload.call_control_id) &&
        data.event_type.startsWith("call."),
    );
    return {
      call: String(data.payload.call_control_id),
      body: data as Record<string, unknown>,
      eventId: String(data.id),
    };
  }
  check(
    type === "application/x-www-form-urlencoded" &&
      !/%(?![\da-f]{2})/i.test(raw),
  );
  const form = new URLSearchParams(raw),
    names = [...form.keys()].sort();
  check(
    names.length <= 128 &&
      new Set(names).size === names.length &&
      names.every((k) => /^[a-zA-Z0-9_.-]+$/.test(k)),
  );
  const params = names.map((k) => k + form.get(k)).join(""),
    twilio = p === "twilio";
  if (twilio) {
    signature(secret, "sha1", url + params, h("x-twilio-signature"));
    check(form.get("AccountSid") === account);
  } else {
    const nonce = h("x-plivo-signature-v3-nonce");
    check(/^[a-zA-Z0-9_-]{1,128}$/.test(nonce));
    signature(
      secret,
      "sha256",
      url + "." + params + "." + nonce,
      h("x-plivo-signature-v3"),
    );
  }
  const call = form.get(twilio ? "CallSid" : "CallUUID");
  check(id(call));
  return {
    call,
    body: Object.fromEntries(names.map((k) => [k, form.get(k)])) as Record<
      string,
      unknown
    >,
    eventId: undefined,
  };
}
const services = new WeakSet<object>();
export type ManagedInbound = ReturnType<typeof managedVoiceInbound>;
export function managedVoiceInbound<T>(input: InboundVoiceHost<T>) {
  const host = { ...input } as BaseHost<T>;
  if (host.campaigns && input.synthetic !== true)
    check(isLiveCampaignAuthority(host.campaigns));
  const ops = input.operations && Object.freeze({ ...input.operations });
  check(ops || input.synthetic === true);
  if (input.synthetic !== true) check(!("transport" in input));
  if ("transport" in input && input.transport)
    check(input.transport !== globalThis.fetch);
  const control = ops
    ? carrierControl(
        ops,
        input.synthetic === true && "transport" in input
          ? input.transport
          : undefined,
      )
    : undefined;
  const {
    tenant,
    account,
    provider,
    secret,
    webhookURL,
    answerURL,
    streamURL,
  } = host;
  check(
    id(tenant) &&
      id(account) &&
      id(secret) &&
      ["twilio", "telnyx", "plivo"].includes(provider),
  );
  const paths = [webhookURL, answerURL, streamURL].map((value, i) => {
    const u = new URL(value);
    check(
      u.protocol === (i === 2 ? "wss:" : "https:") &&
        !u.username &&
        !u.password &&
        !u.search &&
        !u.hash &&
        u.href === value &&
        /^\/[a-zA-Z0-9_/-]+$/.test(u.pathname),
    );
    return u.pathname;
  });
  check(
    new Set(paths).size === 3 &&
      (!host.queue || host.queue.protectedJobs?.durable === true),
  );
  function belongs(e: Scope) {
    same(e, tenant, account, provider);
  }
  async function permit(tx: T, phase: Phase, detail: unknown) {
    check((await host.authorize(tx, phase, structuredClone(detail))) === true);
  }
  async function txn<R>(fn: (tx: T, s: State, save: () => void) => Promise<R>) {
    try {
      return await host.ledger.transaction(tenant, async (tx, s, save) => {
        check(s && (!ops || s.activation));
        return structuredClone(await fn(tx, s, () => save(s)));
      });
    } catch {
      throw Error("Inbound Voice operation unresolved");
    }
  }
  async function review(tx: T, detail: unknown, p: Review) {
    check(
      p.stopped === true &&
        id(p.operator) &&
        id(p.reason) &&
        id(p.evidence) &&
        (await host.review(tx, structuredClone(detail), structuredClone(p))) ===
          true,
    );
  }
  function find(s: State, ref: string) {
    const row = s.events.find((e) => e.ref === ref);
    check(row && row.digest === digest(row.event));
    belongs(row.event);
    return row;
  }
  function validResult(row: EventRow, result: Result) {
    check(
      id(result.evidence) &&
        Object.keys(result).every((k) => k === "xml" || k === "evidence"),
    );
    if (row.event.kind === "answer")
      check(
        typeof result.xml === "string" &&
          result.xml.trim() &&
          Buffer.byteLength(result.xml) <= 32768,
      );
    else check(result.xml === undefined);
  }
  async function confirm(ref: string, result: Result, proof?: Review) {
    return txn(async (tx, s, save) => {
      const row = find(s, ref);
      check(row.phase === "started");
      validResult(row, result);
      await permit(tx, "confirm", { row, result });
      if (proof) {
        await review(tx, { row, result }, proof);
        row.review = proof;
      }
      check(
        (await host.verifyResult(
          tx,
          structuredClone(row.event),
          row.digest,
          structuredClone(result),
        )) === true,
      );
      row.phase = "confirmed";
      row.result = result;
      save();
      return result;
    });
  }
  function proof(r: StreamRow): CallProof {
    check(r.terms && r.eventDigest);
    return structuredClone({
      grant: r.binding,
      terms: r.terms,
      eventDigest: r.eventDigest,
    });
  }
  function budgetRequest(r: StreamRow) {
    const { terms, grant } = proof(r);
    return {
      scope: terms.budget,
      period: terms.period,
      id: grant.reservation,
      maximumMicros: terms.maximumMicros,
      requestDigest: grant.reservation,
    };
  }
  async function validSpend(tx: T, r: StreamRow, initial = false) {
    if (!ops) return host.verifySpend(tx, structuredClone(r.binding));
    const p = proof(r);
    return (
      (initial ||
        r.binding.direction === "outbound" ||
        (await ops.budget(tx).held(budgetRequest(r))) === true) &&
      (await ops.current(tx, structuredClone(p))) === true &&
      p.terms.expires > Date.now() &&
      r.binding.deadline > Date.now() &&
      host.live(Object.freeze(structuredClone(r.binding))) === true
    );
  }
  async function prepare(tx: T, s: State, row: EventRow, expires: number) {
    if (!ops || row.event.kind !== "answer") return;
    const e = row.event;
    check(
      valid(provider, e.call) && !s.migration.fences.includes(digest(e.call)),
    );
    check(
      !s.streams.some(
        (x) =>
          x.binding.provider === provider &&
          x.binding.account === account &&
          (x.binding.call === e.call || x.binding.session === e.session),
      ),
    );
    const c = structuredClone(
      await ops.contract(tx, structuredClone(e), row.digest),
    );
    const now = Date.now();
    check(
      c.carrierEnforced === true &&
        c.wholeCallUSD === true &&
        [c.budget, c.period, c.version, c.leg].every(id) &&
        /^\+[1-9]\d{6,14}$/.test(c.from) &&
        [
          c.started,
          c.maximumSeconds,
          c.maximumMicros,
          c.verifiedAt,
          c.expires,
        ].every(Number.isSafeInteger) &&
        c.maximumMicros > 0 &&
        c.maximumSeconds > 0 &&
        c.maximumSeconds <= 3600 &&
        c.started <= now &&
        c.verifiedAt >= c.started &&
        c.verifiedAt <= now &&
        now - c.verifiedAt <= 30000,
    );
    const deadline = c.started + c.maximumSeconds * 1000;
    check(deadline > now && c.expires >= deadline);
    const reservation = digest([
      "voice-inbound",
      tenant,
      provider,
      account,
      e.call,
      row.digest,
      c,
    ]);
    const g: StreamGrant = {
      tenant,
      provider,
      account,
      session: e.session,
      call: e.call,
      destination: e.destination,
      direction: c.direction,
      verified: true,
      stream: "",
      issued: now,
      deadline,
      expires: Math.min(expires, now + 60000, deadline),
      maximumMicros: c.maximumMicros,
      reservation,
      grant: crypto.randomUUID(),
      ...(c.direction === "outbound"
        ? {
            campaignKey: c.campaignKey,
            campaignProviderId: c.campaignProviderId,
          }
        : {}),
    };
    await campaign(g, c);
    const r: StreamRow = {
      binding: g,
      digest: digest(g),
      stage: "waiting",
      heartbeat: now,
      terms: c,
      eventDigest: row.digest,
    };
    check(await validSpend(tx, r, true));
    if (g.direction === "inbound")
      check((await ops.budget(tx).reserve(budgetRequest(r))) === true);
    s.streams.push(r);
  }
  async function ticket(tx: T, s: State, row: EventRow) {
    if (!ops || row.event.kind !== "answer") return;
    const r = s.streams.find((x) => x.eventDigest === row.digest);
    check(
      r &&
        r.stage === "waiting" &&
        (await validSpend(tx, r)) &&
        Date.now() < r.binding.expires,
    );
    await campaign(r.binding);
    check(Date.now() < r.binding.expires);
    return structuredClone(r.binding);
  }
  async function authenticateStream(
    info: Parameters<BaseHost<T>["verifyUpgrade"]>[0],
  ) {
    if (!control) return host.verifyUpgrade(info);
    const a = info.start as {
      customParameters?: { voiceGrant?: string };
      custom_parameters?: { voiceGrant?: string };
      extra_headers?: string;
    };
    const token =
      provider === "twilio"
        ? a.customParameters?.voiceGrant
        : provider === "telnyx"
          ? info.headers.get("x-telnyx-streaming-auth-token")
          : a.extra_headers?.match(/^voiceGrant=([a-f0-9-]+)$/)?.[1];
    check(
      id(token) &&
        (!a.custom_parameters?.voiceGrant ||
          a.custom_parameters.voiceGrant === token),
    );
    const r = await txn(async (tx, s) => {
      const row = s.streams.find((x) => x.binding.grant === token);
      check(
        row &&
          row.stage === "waiting" &&
          row.binding.call === info.call &&
          row.binding.expires > Date.now(),
      );
      belongs(row.binding);
      await permit(tx, "admit", row);
      return row;
    });
    await control.lookup(proof(r));
    return { ...r.binding, stream: info.stream };
  }
  async function retryTermination(
    key: string,
    expectedAttempts: number,
    input: Review,
  ) {
    const p = structuredClone(input);
    check(
      control && Number.isSafeInteger(expectedAttempts) && expectedAttempts > 0,
    );
    const prior = await txn(async (tx, s) => {
      const r = binding(s, key);
      check(r.stage === "stopping" && r.attempts === expectedAttempts);
      await permit(tx, "review", r);
      return r;
    });
    await control.lookup(proof(prior));
    const at = Date.now(),
      attempt = crypto.randomUUID();
    await txn(async (tx, s, save) => {
      const r = binding(s, key);
      check(
        r.stage === "stopping" &&
          r.attempts === expectedAttempts &&
          !s.streams.some((x) =>
            x.retries?.some((v) => v.evidence === p.evidence),
          ),
      );
      await permit(tx, "stop", r);
      await review(tx, { r, expectedAttempts, at, attempt }, p);
      check(Date.now() - at < 5000);
      r.attempts = expectedAttempts + 1;
      (r.retries ??= []).push({ ...p, at, attempt });
      save();
    });
    check(Date.now() - at < 5000);
    await control.stop(proof(prior), attempt);
  }
  async function cutoverInventory() {
    return host.ledger.transaction(tenant, async (tx, s) => {
      check(s && !s.activation);
      await permit(tx, "inspect", s.migration);
      return {
        digest: digest(s),
        streams: s.streams.length,
        events: s.events.length,
        unresolved: s.events
          .filter((x) => x.phase === "started" || x.phase === "pending")
          .map((x) => x.ref),
        open: s.streams
          .filter((x) => x.stage !== "closed")
          .map((x) => x.digest),
      };
    });
  }
  async function activate(expected: string, input: Review) {
    const p = structuredClone(input);
    await host.ledger.transaction(tenant, async (tx, s, save) => {
      check(
        s &&
          !s.activation &&
          expected === digest(s) &&
          s.streams.every((x) => x.stage === "closed") &&
          s.events.every(
            (x) => x.phase === "excluded" || x.phase === "confirmed",
          ),
      );
      await permit(tx, "adopt", { expected });
      await review(tx, { expected, drained: true }, p);
      s.activation = { expected, proof: p };
      save(s);
    });
  }

  async function apply(ref: string, signal: AbortSignal) {
    const claim = await txn(async (tx, s, save) => {
      const row = find(s, ref);
      await permit(tx, "start", row);
      if (row.phase === "confirmed") {
        await ticket(tx, s, row);
        return row;
      }
      check(row.phase === "pending" && !signal.aborted);
      const grant = await host.approve(
        tx,
        structuredClone(row.event),
        row.digest,
      );
      check(
        id(grant.grant) &&
          Number.isSafeInteger(grant.expires) &&
          grant.expires > Date.now() &&
          !s.events.some((e) => e.grant === grant.grant),
      );
      await prepare(tx, s, row, grant.expires);
      row.grant = grant.grant;
      row.phase = "started";
      save();
      return { ...row, expires: grant.expires };
    });
    if (claim.phase === "confirmed") {
      check(claim.result);
      return claim.result;
    }
    let response: Promise<Result> | undefined;
    await txn(async (tx, s) => {
      const row = find(s, ref);
      check(row.phase === "started" && row.grant === claim.grant);
      await permit(tx, "apply", row);
      const admission = await ticket(tx, s, row);
      check(
        "expires" in claim &&
          typeof claim.expires === "number" &&
          Date.now() < claim.expires &&
          !signal.aborted,
      );
      response = host.apply(
        structuredClone(row.event),
        row.digest,
        signal,
        admission,
      );
      void response.catch(() => {});
    });
    try {
      check(response);
      return await confirm(ref, structuredClone(await response));
    } catch {
      throw Error("Review required");
    }
  }
  async function submit(ref: string) {
    check(host.queue?.protectedJobs?.durable === true);
    const row = await txn(async (tx, s) => {
      const r = find(s, ref);
      check(r.event.kind === "callback");
      await permit(tx, "enqueue", r);
      return r;
    });
    if (row.phase === "pending")
      await host.queue.enqueue({
        kind: "voiceInbound",
        idempotencyKey: ref,
        payload: { ref },
      });
  }
  async function receive(
    req: Request,
    kind: InboundEvent["kind"] = "callback",
  ) {
    try {
      check(kind === "callback" || kind === "answer");
      const verified = await authenticate(
        req,
        kind === "answer" ? answerURL : webhookURL,
        provider,
        account,
        secret,
      );
      const scope = structuredClone(
        await host.resolve({
          kind,
          call: verified.call,
          body: structuredClone(verified.body),
        }),
      );
      belongs(scope);
      check(
        scope.call === verified.call &&
          id(scope.id) &&
          (!verified.eventId || verified.eventId === scope.id),
      );
      if (verified.body.To !== undefined)
        check(
          verified.body.To === scope.destination ||
            verified.body.To === scope.destination.slice(1),
        );
      const event: InboundEvent = {
        tenant,
        account,
        provider,
        call: scope.call,
        destination: scope.destination,
        session: scope.session,
        id: scope.id,
        kind,
        body: verified.body,
      };
      const ref = digest([tenant, provider, account, kind, scope.id]),
        bound = digest(event);
      const state = await txn(async (tx, s, save) => {
        await permit(tx, "receive", event);
        check(!s.migration.fences.includes(digest(scope.id)));
        const nonce = req.headers.get("x-plivo-signature-v3-nonce");
        if (provider === "plivo" && nonce)
          check(!s.migration.fences.includes(digest(nonce)));
        const old = s.events.find((r) => r.ref === ref);
        if (old) {
          check(old.digest === bound);
          return old.phase;
        }
        s.events.push({ ref, digest: bound, phase: "pending", event });
        save();
        return "pending";
      });
      check(state !== "excluded" && state !== "started");
      if (kind === "callback" && host.queue) {
        if (state === "pending") await submit(ref);
        return { ref };
      }
      const result = await apply(ref, req.signal);
      if (ops && kind === "answer")
        await txn(async (tx, s) => {
          const r = find(s, ref);
          await permit(tx, "receive", r);
          await ticket(tx, s, r);
        });
      return { ref, ...result };
    } catch {
      throw Error("Inbound Voice rejected or held");
    }
  }
  const active = new Map<string, () => void>();
  async function campaign(g: StreamGrant, c?: CallContract) {
    if (g.direction === "inbound") {
      check(!g.campaignKey && !g.campaignProviderId);
      return;
    }
    check(g.direction === "outbound" && id(g.campaignKey) && host.campaigns);
    const e = await host.campaigns.inspect(g.campaignKey);
    check(id(g.campaignProviderId));
    if (provider === "plivo")
      check((await host.verifyPlivoMapping?.(structuredClone(g))) === true);
    else check(g.campaignProviderId === g.call);
    check(
      e?.stage === "accepted" &&
        !e.stop &&
        e.call.tenant === tenant &&
        e.call.account === account &&
        e.call.route === provider &&
        e.call.to === g.destination &&
        (!c ||
          (e.call.from === c.from &&
            e.call.terms === c.version &&
            e.call.budget === c.budget &&
            e.call.period === c.period)) &&
        e.receipt?.providerId === g.campaignProviderId &&
        e.started &&
        g.deadline <= e.started + e.call.maximumSeconds * 1000 &&
        g.maximumMicros === e.call.maximumMicros,
    );
  }
  function binding(s: State, key: string) {
    const r = s.streams.find((r) => r.digest === key);
    check(r && digest(r.binding) === key);
    belongs(r.binding);
    return r;
  }
  async function stop(key: string) {
    const grant = await txn(async (tx, s, save) => {
      const r = binding(s, key);
      if (r.stage === "closed" || r.stopRequested) return;
      await permit(tx, "stop", r);
      r.stage = "stopping";
      r.stopRequested = true;
      r.attempts = 1;
      save();
      return r.binding;
    });
    active.get(key)?.();
    if (!grant) return;
    if (grant.campaignKey) {
      check(host.campaigns);
      check(
        !(
          await host.campaigns.stopCall(
            grant.campaignKey,
            tenant,
            grant.campaignProviderId!,
          )
        ).length,
      );
    } else if (control) {
      const r = await txn(async (tx, s) => {
        const r = binding(s, key);
        await permit(tx, "stop", r);
        return r;
      });
      await control.lookup(proof(r));
      await control.stop(proof(r), crypto.randomUUID());
    } else await host.terminate(grant, key);
  }
  async function reconcile(key: string) {
    const row = await txn(async (tx, s) => {
      const r = binding(s, key);
      await permit(tx, "reconcile", r);
      return r;
    });
    if (row.stage === "closed") return row.evidence;
    const g = row.binding;
    const final = await control?.final(proof(row));
    const result = control
      ? final
        ? { ...final, digest: key }
        : undefined
      : structuredClone(await host.settlement(structuredClone(g), key));
    if (!result) return;
    check(
      result.final === true &&
        result.digest === key &&
        result.reservation === g.reservation &&
        id(result.evidence) &&
        Number.isSafeInteger(result.actualMicros) &&
        result.actualMicros >= 0 &&
        (ops || result.actualMicros <= g.maximumMicros),
    );
    if (g.campaignKey) {
      const entry = await host.campaigns?.reconcile(g.campaignKey, tenant);
      check(
        entry?.stage === "settled" &&
          entry.final?.providerId === g.campaignProviderId &&
          entry.final?.actualMicros === result.actualMicros,
      );
    }
    const evidence = await txn(async (tx, s, save) => {
      const r = binding(s, key);
      await permit(tx, "reconcile", { r, result });
      check(
        !r.evidence ||
          (r.evidence === result.evidence &&
            r.actualMicros === result.actualMicros),
      );
      if (ops && r.stage !== "closed" && g.direction === "inbound")
        await ops
          .budget(tx)
          .settle(budgetRequest(r), "fulfilled", result.actualMicros);
      r.stage = "closed";
      r.evidence = result.evidence;
      r.actualMicros = result.actualMicros;
      save();
      return r.evidence;
    });
    active.get(key)?.();
    if (
      ops &&
      (result.actualMicros > g.maximumMicros ||
        (final && row.terms && final.seconds > row.terms.maximumSeconds))
    )
      await ops.alert({ tenant, account, key, reason: "overrun" });
    return evidence;
  }
  async function current(key: string, g: StreamGrant, renew = false) {
    await campaign(g);
    await txn(async (tx, s, save) => {
      const r = binding(s, key);
      check(
        r.stage === "waiting"
          ? Date.now() < g.expires
          : r.stage === "live" && Date.now() - r.heartbeat < 5000,
      );
      if (renew) {
        r.heartbeat = Date.now();
        save();
      }
      await permit(tx, "media", g);
      check((await validSpend(tx, r)) === true);
    });
    check(Date.now() < g.deadline && host.live(g) === true);
  }
  function stream(socket: Socket, headers: Headers) {
    const abort = new AbortController();
    let handler: Handler | undefined,
      g: StreamGrant | undefined,
      key = "",
      seq = 0,
      pending = 0,
      stamp = -1,
      connected = false,
      checking = false,
      last = 0;
    let chain = Promise.resolve();
    const timeout = setTimeout(close, 5000);
    let deadline: ReturnType<typeof setTimeout> | undefined;
    const timer = setInterval(() => {
      if (g && !checking) {
        checking = true;
        bounded(current(key, g, true), 1500)
          .then(() => {
            last = Date.now();
          })
          .catch(close)
          .finally(() => {
            checking = false;
          });
      }
    }, 1000);
    function close() {
      if (abort.signal.aborted) return;
      abort.abort();
      clearInterval(timer);
      clearTimeout(timeout);
      clearTimeout(deadline);
      if (key) {
        active.delete(key);
        void stop(key).catch(() => {});
      }
      try {
        socket.close(4403, "Voice stream ended");
      } catch {}
      if (handler)
        void Promise.resolve()
          .then(() => handler?.close("closed"))
          .catch(() => {});
    }
    function live() {
      check(
        g &&
          !abort.signal.aborted &&
          Date.now() < g.deadline &&
          Date.now() - last < 2500 &&
          host.live(g) === true,
      );
    }
    async function processFrame(text: string) {
      check(!abort.signal.aborted);
      const m = JSON.parse(text);
      if (m.event === "connected") {
        check(!connected && !seq);
        connected = true;
        return;
      }
      const tw = provider === "twilio",
        tel = provider === "telnyx";
      const sequence = tel ? m.sequence_number : m.sequenceNumber;
      check(sequence === seq + 1 || sequence === String(seq + 1));
      seq++;
      const a = m.start;
      const stream = tw
        ? m.streamSid
        : tel
          ? m.stream_id
          : (m.streamId ?? a?.streamId);
      check(
        id(stream) &&
          [m.streamSid, m.stream_id, m.streamId].every(
            (x) => x === undefined || x === stream,
          ),
      );
      if (!g) {
        check(m.event === "start" && seq === 1 && a);
        const call = tw
          ? a.callSid
          : tel
            ? a.call_control_id
            : (a.callId ?? a.callUuid);
        check(
          id(call) &&
            [a.callId, a.callSid, a.callUuid, a.call_control_id].every(
              (x) => x === undefined || x === call,
            ) &&
            [a.streamSid, a.stream_id, a.streamId].every(
              (x) => x === undefined || x === stream,
            ),
        );
        if (tw) {
          check(a.accountSid === account && a.streamSid === stream);
          signature(
            secret,
            "sha1",
            streamURL,
            headers.get("x-twilio-signature") ?? "",
          );
        }
        const f = tel ? a.media_format : a.mediaFormat;
        check(
          f &&
            (f.sample_rate ?? f.sampleRate) === 8000 &&
            (f.channels ?? 1) === 1 &&
            ["audio/x-mulaw", "PCMU"].includes(f.encoding),
        );
        const grant = Object.freeze(
          structuredClone(
            await authenticateStream({
              headers: new Headers(headers),
              start: {
                ...structuredClone(a),
                ...(provider === "plivo"
                  ? { extra_headers: m.extra_headers ?? a.extra_headers }
                  : {}),
              },
              stream,
              call,
            }),
          ),
        );
        belongs(grant);
        check(
          /^[a-zA-Z0-9_.:-]+$/.test(grant.session) &&
            grant.verified === true &&
            (a.to === undefined || a.to === grant.destination) &&
            grant.stream === stream &&
            grant.call === call &&
            id(grant.grant) &&
            id(grant.reservation) &&
            [
              grant.issued,
              grant.expires,
              grant.deadline,
              grant.maximumMicros,
            ].every(Number.isSafeInteger) &&
            grant.maximumMicros > 0 &&
            grant.expires - grant.issued <= 60000 &&
            grant.deadline - grant.issued <= 3600000,
        );
        await campaign(grant);
        const hash = digest(grant);
        await txn(async (tx, s, save) => {
          const waiting = ops
            ? s.streams.find((r) => r.binding.grant === grant.grant)
            : undefined;
          if (ops) {
            check(
              waiting &&
                waiting.stage === "waiting" &&
                digest({ ...grant, stream: "" }) === waiting.digest,
            );
            s.streams.splice(s.streams.indexOf(waiting), 1);
          }
          check(
            ![grant.grant, stream, call].some((k) =>
              s.migration.fences.includes(digest(k)),
            ) &&
              !s.streams.some(
                ({ binding: b, stage }) =>
                  b.grant === grant.grant ||
                  b.reservation === grant.reservation ||
                  (b.provider === provider &&
                    b.account === account &&
                    (b.stream === stream ||
                      (stage !== "closed" &&
                        (b.call === call || b.session === grant.session)))),
              ),
          );
          await permit(tx, "admit", grant);
          check(
            (waiting
              ? await validSpend(tx, waiting)
              : await host.verifySpend(tx, structuredClone(grant))) === true &&
              host.live(grant) === true &&
              !abort.signal.aborted &&
              grant.issued <= Date.now() &&
              Date.now() < Math.min(grant.expires, grant.deadline),
          );
          s.streams.push({
            ...waiting,
            binding: grant,
            digest: hash,
            heartbeat: Date.now(),
            stage: "live",
          });
          save();
        });
        if (abort.signal.aborted) {
          await stop(hash);
          return;
        }
        g = grant;
        key = hash;
        active.set(key, close);
        deadline = setTimeout(close, Math.max(0, g.deadline - Date.now()));
        await current(key, g);
        last = Date.now();
        live();
        check(Date.now() < grant.expires);
        const guarded: Socket = {
          close,
          send(data) {
            try {
              live();
              check(
                typeof data === "string" && Buffer.byteLength(data) <= 65536,
              );
              socket.send(data);
            } catch {
              close();
              throw Error("Voice closed");
            }
          },
        };
        admitted.add(guarded);
        try {
          handler = await host.open(g, guarded, abort.signal);
        } finally {
          admitted.delete(guarded);
        }
        if (abort.signal.aborted) {
          await handler.close();
          return;
        }
        clearTimeout(timeout);
        delete m.extra_headers;
        delete a.client_state;
        delete a.call_session_id;
        a.custom_parameters = a.customParameters = { sessionId: g.session };
        a.extra_headers = a.extraHeaders = "sessionId=" + g.session;
      } else {
        check(stream === g.stream);
        if (m.event === "stop") {
          close();
          return;
        }
        if (tw || tel ? m.event === "mark" : m.event === "playedStream") {
          check(id(tw || tel ? m.mark?.name : m.name));
          await current(key, g);
          last = Date.now();
          live();
          check(handler);
          await handler.handleMessage(JSON.stringify(m));
          return;
        }
        check(m.event === "media" && m.media?.track === "inbound");
        const { payload, timestamp } = m.media;
        check(
          typeof payload === "string" &&
            payload.length > 0 &&
            payload.length <= 10924 &&
            Buffer.from(payload, "base64").toString("base64") === payload,
        );
        check(
          /^\d{1,15}$/.test(String(timestamp)) && Number(timestamp) > stamp,
        );
        stamp = Number(timestamp);
        await current(key, g);
        last = Date.now();
      }
      live();
      check(handler);
      await handler.handleMessage(JSON.stringify(m));
    }
    return {
      close,
      handleMessage(raw: unknown) {
        try {
          const text = typeof raw === "string" ? raw : JSON.stringify(raw);
          check(
            !abort.signal.aborted &&
              typeof text === "string" &&
              Buffer.byteLength(text) <= 32768 &&
              pending < 16,
          );
          pending++;
          chain = chain
            .then(() => bounded(processFrame(text), 5000))
            .catch(close)
            .finally(() => {
              pending--;
            });
        } catch {
          close();
        }
        return chain;
      },
    };
  }
  async function inspect(ref: string) {
    return txn(async (tx, s) => {
      const r = find(s, ref);
      await permit(tx, "inspect", r);
      return { phase: r.phase, evidence: r.result?.evidence };
    });
  }
  const internalAccess = Symbol();
  const api = {
    provider,
    paths: Object.freeze(paths),
    receive,
    stream,
    inspect,
    stop,
    reconcile,
    submit,
    activate,
    cutoverInventory,
    retryTermination,
    async adopt(ids: string[], proof: Review) {
      const list = structuredClone(ids),
        p = structuredClone(proof);
      check(list.every(id) && new Set(list).size === list.length);
      const inventory = { tenant, ids: list.sort() },
        hash = digest(inventory);
      await host.ledger.transaction(tenant, async (tx, s, save) => {
        check(!s);
        await permit(tx, "adopt", inventory);
        await review(tx, { inventory, hash }, p);
        save({
          activation: { expected: hash, proof: p },
          migration: { digest: hash, review: p, fences: list.map(digest) },
          events: [],
          streams: [],
        });
      });
    },
    async resolve(ref: string, result: Result | null, proof: Review) {
      const p = structuredClone(proof);
      if (result !== null) return confirm(ref, structuredClone(result), p);
      await txn(async (tx, s, save) => {
        const r = find(s, ref);
        check(r.phase === "started");
        await permit(tx, "review", r);
        await review(tx, { row: r, noEffect: true }, p);
        r.phase = "excluded";
        r.review = p;
        save();
      });
    },
    async worker(
      payload: { ref: string },
      context: {
        operation?: { tenant: string; businessKey: string; kind: string };
        signal: AbortSignal;
      },
    ) {
      const ref = payload.ref,
        o = context.operation;
      check(
        host.queue &&
          o?.tenant === tenant &&
          o.kind === "voiceInbound" &&
          o.businessKey === ref,
      );
      await txn(async (tx, s) => {
        const r = find(s, ref);
        check(r.event.kind === "callback");
        await permit(tx, "inspect", r);
      });
      await apply(ref, context.signal);
    },
    async lookup(ref: string) {
      const r = await inspect(ref);
      return r.phase === "confirmed" && r.evidence
        ? { status: "confirmed" as const, evidence: r.evidence }
        : { status: "unknown" as const };
    },
    async inventory(internal?: symbol) {
      return txn(async (tx, s) => {
        await permit(tx, "inspect", { tenant, provider, account });
        const owns = (e: Scope) =>
          e.provider === provider && e.account === account;
        return {
          events: s.events
            .filter((r) => owns(r.event))
            .map((r) => ({ ref: r.ref, phase: r.phase })),
          streams: s.streams
            .filter((r) => owns(r.binding) && r.stage !== "closed")
            .map((r) => ({
              key: r.digest,
              stage: r.stage,
              attempts: r.attempts ?? 0,
              grant:
                internal === internalAccess
                  ? r.binding
                  : { ...r.binding, grant: "redacted" },
            })),
        };
      });
    },
    async runSupervisor(signal: AbortSignal) {
      check(ops);
      while (!signal.aborted) {
        try {
          await api.supervise();
        } catch {
          await bounded(
            ops.alert({
              tenant,
              account,
              key: provider,
              reason: "unavailable",
            }),
          );
        }
        if (!signal.aborted)
          await new Promise<void>((resolve) => setTimeout(resolve, 1000));
      }
    },
    async supervisionWorker(
      payload: { tenant: string; account: string; provider: Carrier },
      context: {
        signal: AbortSignal;
        operation?: { tenant: string; kind: string };
      },
    ) {
      check(
        ops &&
          payload.tenant === tenant &&
          payload.account === account &&
          payload.provider === provider &&
          context.operation?.tenant === tenant &&
          context.operation.kind === "voiceSupervision" &&
          !context.signal.aborted,
      );
      await api.supervise();
    },
    async supervise(): Promise<string[]> {
      const { streams } = await api.inventory(internalAccess);
      const unresolved: string[] = [];
      const work = streams.values();
      await Promise.all(
        Array.from({ length: Math.min(8, streams.length) }, async () => {
          for (const { key, stage, grant } of work) {
            try {
              if (stage === "live" || stage === "waiting")
                try {
                  await bounded(current(key, grant));
                } catch {
                  await bounded(stop(key), 10000);
                }
              if (!(await bounded(reconcile(key), 10000))) {
                unresolved.push(key);
                if (
                  ops &&
                  (stage === "stopping" || grant.deadline <= Date.now())
                )
                  await bounded(
                    ops.alert({ tenant, account, key, reason: "pending" }),
                  );
              }
            } catch {
              unresolved.push(key);
              if (ops)
                await bounded(
                  Promise.resolve().then(() =>
                    ops.alert({ tenant, account, key, reason: "unavailable" }),
                  ),
                ).catch(() => {});
            }
          }
        }),
      );
      return unresolved;
    },
  };
  services.add(api);
  return Object.freeze(api);
}
const socketKey = (ws: object) =>
  "raw" in ws && ws.raw && typeof ws.raw === "object" ? ws.raw : ws;
const admitted = new WeakSet<object>();
export function checkBridge(socket: object, options: { synthetic?: true }) {
  check(admitted.delete(socket) || options.synthetic === true);
}
export function inboundRoutes(
  service: ManagedInbound,
  provider: Carrier,
  callbackOnly = false,
) {
  check(services.has(service) && service.provider === provider);
  const [hook, answer, stream] = service.paths;
  const sockets = new WeakMap<object, ReturnType<ManagedInbound["stream"]>>();
  const app = new Elysia().post(
    hook!,
    { parse: "none" },
    async ({ request }) => {
      try {
        return { ref: (await service.receive(request)).ref };
      } catch {
        return new Response(null, { status: 403 });
      }
    },
  );
  if (!callbackOnly)
    app
      .post(answer!, { parse: "none" }, async ({ request }) => {
        try {
          const r = await service.receive(request, "answer");
          check("xml" in r && r.xml);
          return new Response(r.xml, {
            headers: { "content-type": "application/xml" },
          });
        } catch {
          return new Response(null, { status: 403 });
        }
      })
      .use(websocket())
      .ws(stream!, {
        open(ws) {
          sockets.set(
            socketKey(ws),
            service.stream(ws, resolveSocketHeaders(ws)),
          );
        },
        message(ws, raw) {
          return sockets.get(socketKey(ws))?.handleMessage(raw);
        },
        close(ws) {
          sockets.get(socketKey(ws))?.close();
          sockets.delete(socketKey(ws));
        },
      });
  return app;
}
