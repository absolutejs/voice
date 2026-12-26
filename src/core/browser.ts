import {
  normalizeClaim,
  challengeInput,
  type CaptureGrant,
} from "./captureProtocol";
import { verifyCaptureProof, type CaptureAuthority } from "./captureProof";
type TrackState = {
  active?: CaptureGrant;
  next?: CaptureGrant;
  prior?: CaptureGrant;
  mix?: { id: string; expiresAt: number };
  used: string[];
};
import { delegateVoice } from "../spend";
import { createHash, randomBytes } from "node:crypto";
import type { SQL, TransactionSQL } from "bun";
import { Elysia } from "elysia";
import { websocket } from "elysia/websocket";
import { inboundPostgresBudget } from "../telephony/carrierOps";
import { createVoiceSession as runtime } from "./session";
import { createVoiceSessionRecord } from "./store";
import { resolveTurnDetectionConfig } from "./turnProfiles";
import type {
  VoiceSocket,
  VoiceSessionStore,
  VoiceSessionRecord,
  VoiceTurnRecord,
  VoiceRouteResult,
  STTAdapter,
  TTSAdapter,
} from "./types";

export type BrowserVoiceScope = {
  tenant: string;
  account: string;
  actor: string;
  device: string;
  revision: string;
  session: string;
};
type Mode = "speaker" | "audio" | "transcript" | "control";
type Grant = {
  scope: BrowserVoiceScope;
  token: string;
  expires: number;
  until: number;
  mode: Mode;
  generation: number;
};
type Cost =
  | { kind: "local"; maximumMicros: 0 }
  | {
      kind: "paid";
      budget: string;
      period: string;
      maximumMicros: number;
      enforced: true;
    };
type Binding = {
  owner: BrowserVoiceScope;
  cost: Cost;
  deadline: number;
  reservation: string;
};
type Review = {
  operator: string;
  evidence: string;
  reason: string;
  stopped: true;
};
type Receipt = {
  key: string;
  digest: string;
  kind: "interrupt" | "turn" | "pause" | "resume" | "end";
  status: "started" | "confirmed" | "excluded";
  evidence?: string;
  result?: VoiceRouteResult;
  turn?: VoiceTurnRecord;
  review?: Review;
};
type HistoryPolicy = {
  assistant: string;
  subject: string | null;
  consent: string;
  expiresAt: number;
};
type Row = {
  history?: HistoryPolicy;
  purged?: number;
  version?: 2 | 3 | 4;
  interruption?: {
    connectionId: string;
    turnId: string | null;
    requestId: string;
    action: "pause" | "interrupt" | "end";
    resolved?: true;
  };

  legacyOwner?: BrowserVoiceScope;
  binding?: Binding;
  legacy?: Review;
  blocked?: true;
  grants: Grant[];
  generation: number;
  active?: {
    tracks?: TrackState;
    id: string;
    heartbeat: number;
    turnId?: string;
  };
  held?: boolean;
  ended?: boolean;
  final?: { actualMicros: number; evidence: string };
  snapshot?: VoiceSessionRecord;
  receipts: Receipt[];
  reviews: Review[];
};
export interface BrowserVoiceLedger<T> {
  transaction<R>(
    key: string,
    fn: (tx: T, row: Row | undefined, save: (next: Row) => void) => Promise<R>,
  ): Promise<R>;
  budget(tx: T): ReturnType<typeof inboundPostgresBudget>;
}
export const browserVoiceDDL =
  "CREATE TABLE IF NOT EXISTS browser_voice_v1(session_hash text PRIMARY KEY,revision bigint NOT NULL DEFAULT 0,box text)";
const hash = (value: unknown) =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex");
function check(value: unknown): asserts value {
  if (!value) throw Error("Browser Voice denied or held");
}
const id = (v: unknown): v is string =>
  typeof v === "string" && /^[A-Za-z0-9_.:@-]{1,192}$/.test(v);
const copy = <V>(v: V): V => structuredClone(v);
function identity(s: BrowserVoiceScope) {
  const { tenant, account, actor, device, revision, session } = s;
  check([tenant, account, actor, device, revision, session].every(id));
  return { tenant, account, actor, device, revision, session };
}
const same = (a: BrowserVoiceScope, b: BrowserVoiceScope) =>
  hash(identity(a)) === hash(identity(b));
const slot = (s: BrowserVoiceScope) => hash(["browser", s.tenant, s.session]);
const initial = (): Row => ({
  version: 4,
  grants: [],
  generation: 0,
  receipts: [],
  reviews: [],
});
const token = () => randomBytes(32).toString("hex");
async function bound<T>(p: Promise<T>, ms = 3000) {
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
export function postgresBrowserVoiceLedger(
  db: SQL,
  codec: {
    seal(context: string, text: string): Promise<string>;
    open(context: string, box: string): Promise<string>;
  },
  schema = "billing_provider",
): BrowserVoiceLedger<TransactionSQL> {
  return {
    budget: (tx) => inboundPostgresBudget(tx, schema),
    async transaction<R>(
      key: string,
      fn: (
        tx: TransactionSQL,
        row: Row | undefined,
        save: (next: Row) => void,
      ) => Promise<R>,
    ) {
      return (await db.begin(async (tx) => {
        await tx`INSERT INTO browser_voice_v1(session_hash) VALUES (${key}) ON CONFLICT DO NOTHING`;
        const [r] =
          await tx`SELECT revision::text,box FROM browser_voice_v1 WHERE session_hash=${key} FOR UPDATE`;
        const n = BigInt(r.revision);
        check(n === 0n ? r.box === null : !!r.box);
        const row: Row | undefined =
          n === 0n
            ? undefined
            : JSON.parse(await codec.open(key + "/" + n, r.box));
        if (n)
          check(
            row &&
              Array.isArray(row.grants) &&
              Array.isArray(row.receipts) &&
              Number.isSafeInteger(row.generation),
          );
        let next: Row | undefined;
        const result = await fn(tx, row, (v) => {
          next = v;
        });
        if (next) {
          const text = JSON.stringify(next),
            ctx = key + "/" + (n + 1n);
          check(Buffer.byteLength(text) <= 8388608);
          const box = await codec.seal(ctx, text);
          check(box && box !== text && (await codec.open(ctx, box)) === text);
          await tx`UPDATE browser_voice_v1 SET revision=revision+1,box=${box} WHERE session_hash=${key}`;
        }
        return result;
      })) as R;
    },
  };
}
type Phase =
  | "capture"
  | "captureActivate"
  | "captureFrame"
  | "issue"
  | "connect"
  | "heartbeat"
  | "input"
  | "output"
  | "provider"
  | "turn"
  | "resume"
  | "control"
  | "review"
  | "close"
  | "inspect"
  | "settle"
  | "purge"
  | "adopt";
export type BrowserVoiceHost<T> = {
  capture: CaptureAuthority<T>;
  history(
    tx: T,
    owner: BrowserVoiceScope,
    prior?: HistoryPolicy,
  ): Promise<HistoryPolicy>;

  origin: string;
  path: string;
  ledger: BrowserVoiceLedger<T>;
  identify(
    headers: Headers,
    session: string,
    mode: Mode,
  ): Promise<BrowserVoiceScope>;
  authorize(
    tx: T,
    who: BrowserVoiceScope,
    phase: Phase,
    detail: { mode: Mode; binding?: Binding; operation?: unknown },
  ): Promise<boolean>;
  approve(
    tx: T,
    scope: BrowserVoiceScope,
  ): Promise<{ deadline: number; cost: Cost }>;
  live(binding: Binding, scope: BrowserVoiceScope, mode: Mode): boolean;
  providers(
    binding: Binding,
    signal: AbortSignal,
  ): Promise<{ stt: STTAdapter; tts?: TTSAdapter }>;
  turnKey(tx: T, binding: Binding, turn: VoiceTurnRecord): Promise<string>;
  turn(
    binding: Binding,
    turn: VoiceTurnRecord,
    key: string,
    signal: AbortSignal,
  ): Promise<{ result: VoiceRouteResult; evidence: string }>;
  verify(tx: T, binding: Binding, receipt: Receipt): Promise<boolean>;
  reconcileInterruption(
    tx: T,
    binding: Binding,
    command: NonNullable<Row["interruption"]>,
    proof: Review,
  ): Promise<boolean>;
  stopped(tx: T, binding: Binding, connection: string): Promise<boolean>;
  statement(binding: Binding): Promise<{
    reservation: string;
    actualMicros: number;
    allCharges: true;
    final: true;
    evidence: string;
  }>;
  review(
    tx: T,
    scope: BrowserVoiceScope,
    detail: unknown,
    proof: Review,
  ): Promise<boolean>;
};
function request(b: Binding) {
  const c = b.cost;
  check(c.kind === "paid");
  return {
    id: b.reservation,
    requestDigest: b.reservation,
    scope: c.budget,
    period: c.period,
    maximumMicros: c.maximumMicros,
  };
}
const brand = new WeakSet<object>();
export type ManagedBrowserVoice = ReturnType<typeof managedBrowserVoice>;
export function managedBrowserVoice<T>(input: BrowserVoiceHost<T>) {
  const h = { ...input },
    url = new URL(h.origin);
  check(
    ["policy", "consume", "overlap"].every(
      (k) => typeof Reflect.get(h.capture, k) === "function",
    ) &&
      typeof h.reconcileInterruption === "function" &&
      url.protocol === "https:" &&
      url.origin === h.origin &&
      !h.path.includes("//") &&
      /^\/[\w/-]+$/.test(h.path) &&
      !h.path.endsWith("/"),
  );
  const active = new Map<
    string,
    {
      connection: string;
      stop: (end: boolean) => Promise<void>;
      state: () => {
        connectionId: string;
        sessionId: string;
        turnId: string | null;
      };
    }
  >();
  const observers = new Map<
    string,
    Set<{
      mode: Mode;
      send: (
        data: string | Uint8Array | ArrayBuffer,
        verify?: () => Promise<void>,
      ) => Promise<void>;
      close: () => void;
    }>
  >();
  async function tx<R>(
    scope: BrowserVoiceScope,
    fn: (t: T, r: Row, save: () => void) => Promise<R>,
    create = false,
  ) {
    return h.ledger.transaction(slot(scope), async (t, old, save) => {
      check(create || old);
      const r = old ?? initial();
      return copy(await fn(t, r, () => save(r)));
    });
  }
  function clear(r: Row) {
    r.ended = true;
    r.blocked = true;
    r.purged ??= Date.now();
    r.grants = [];
    delete r.snapshot;
    delete r.history;
    for (const x of r.receipts) {
      delete x.turn;
      delete x.result;
    }
    if (r.receipts.some((x) => x.status === "started")) r.held = true;
  }
  async function policy(t: T, r: Row, who: BrowserVoiceScope) {
    const v = copy(
      await h.history(
        t,
        copy(r.binding?.owner ?? r.legacyOwner ?? who),
        copy(r.history),
      ),
    );
    check(
      !r.purged &&
        id(v.assistant) &&
        (v.subject === null || id(v.subject)) &&
        id(v.consent) &&
        Number.isSafeInteger(v.expiresAt) &&
        v.expiresAt > Date.now() &&
        v.expiresAt <= Date.now() + 365 * 86400000 &&
        (!r.history || hash(v) === hash(r.history)),
    );
    r.history = v;
  }
  async function allow(
    t: T,
    r: Row,
    who: BrowserVoiceScope,
    mode: Mode,
    phase: Phase,
    operation?: unknown,
  ) {
    if (
      !["review", "close", "inspect", "settle", "adopt", "purge"].includes(
        phase,
      )
    ) {
      check(r.version === 4 && !r.purged);
      await policy(t, r, who);
    }
    check(
      (await h.authorize(
        t,
        copy(who),
        phase,
        copy({ mode, binding: r.binding, operation }),
      )) === true,
    );
  }
  async function review(
    t: T,
    who: BrowserVoiceScope,
    detail: unknown,
    p: Review,
  ) {
    check(
      p.stopped === true &&
        [p.operator, p.evidence].every(id) &&
        typeof p.reason === "string" &&
        p.reason.trim().length > 0 &&
        p.reason.length <= 256 &&
        (await h.review(t, copy(who), copy(detail), copy(p))) === true,
    );
  }
  function validate(headers: Headers, session: string, mode: Mode) {
    check(
      headers.get("origin") === h.origin &&
        id(session) &&
        ["speaker", "audio", "transcript", "control"].includes(mode),
    );
  }
  const cookie = (session: string, mode: Mode) =>
    "__Host-voice-" + hash([h.path, session, mode]).slice(0, 32);
  async function identify(headers: Headers, session: string, mode: Mode) {
    validate(headers, session, mode);
    const who = identity(
      await bound(h.identify(new Headers(headers), session, mode)),
    );
    check(who.session === session);
    return who;
  }
  function usable(r: Row) {
    check(
      r.version === 4 &&
        !r.blocked &&
        !r.held &&
        !r.ended &&
        !r.final &&
        !r.receipts.some((x) => x.status === "started") &&
        (!r.binding || Date.now() < r.binding.deadline),
    );
  }
  async function issue(req: Request, session: string, mode: Mode = "speaker") {
    check(req.method === "POST");
    const who = await identify(req.headers, session, mode),
      secret = token();
    await tx(
      who,
      async (t, r, save) => {
        if (mode === "speaker" && r.interruption) {
          check(
            r.interruption.resolved &&
              !r.ended &&
              new URL(req.url).searchParams.get("resume") ===
                r.interruption.requestId,
          );
          await allow(t, r, who, mode, "resume", r.interruption);
        }
        usable(r);
        if (mode === "speaker")
          check(
            (!r.legacyOwner || same(r.legacyOwner, who)) &&
              !r.active &&
              (!r.binding || same(r.binding.owner, who)),
          );
        else
          check(
            r.active && r.binding && who.account === r.binding.owner.account,
          );
        await allow(t, r, who, mode, "issue");
        if (mode === "speaker") r.legacyOwner ??= who;
        const now = Date.now();
        r.grants = r.grants.filter((x) => x.expires > now);
        check(r.grants.length < 64);
        r.grants.push({
          scope: who,
          mode,
          token: hash(secret),
          generation: r.generation,
          expires: now + 30000,
          until: Math.min(now + 300000, r.binding?.deadline ?? Infinity),
        });
        save();
      },
      mode === "speaker",
    );
    return new Response(null, {
      status: 204,
      headers: {
        "cache-control": "no-store",
        "set-cookie":
          cookie(session, mode) +
          "=" +
          secret +
          "; Path=/; Max-Age=30; HttpOnly; Secure; SameSite=Strict",
      },
    });
  }
  async function claim(
    headers: Headers,
    session: string,
    mode: Mode,
    signal: AbortSignal,
  ) {
    const who = await identify(headers, session, mode);
    const tokens = (headers.get("cookie") ?? "")
      .split(";")
      .map((v) => v.trim())
      .filter((v) => v.startsWith(cookie(session, mode) + "="));
    check(tokens.length === 1);
    const fingerprint = hash(tokens[0]!.split("=").slice(1).join("="));
    return tx(who, async (t, r, save) => {
      usable(r);
      const grant = r.grants.find(
        (x) =>
          x.token === fingerprint &&
          x.mode === mode &&
          same(x.scope, who) &&
          x.generation === r.generation,
      );
      check(grant && grant.expires > Date.now());
      await allow(t, r, who, mode, "connect");
      if (mode === "speaker") {
        check(!r.active);
        if (!r.binding) {
          const { cost, deadline } = copy(await h.approve(t, copy(who)));
          check(
            Number.isSafeInteger(deadline) &&
              deadline > Date.now() &&
              deadline <= Date.now() + 3600000,
          );
          check(
            cost.kind === "local"
              ? cost.maximumMicros === 0
              : cost.kind === "paid" &&
                  cost.enforced === true &&
                  Number.isSafeInteger(cost.maximumMicros) &&
                  cost.maximumMicros > 0 &&
                  id(cost.budget) &&
                  id(cost.period),
          );
          const reservation = hash([who, cost, deadline, grant.token]);
          r.binding = { owner: who, cost, deadline, reservation };
          if (cost.kind === "paid")
            check(
              (await h.ledger.budget(t).reserve(request(r.binding))) === true,
            );
        }
        check(same(who, r.binding.owner));
        if (r.interruption) {
          check(r.interruption.resolved);
          await allow(t, r, who, mode, "resume", r.interruption);
          delete r.interruption;
        }
        r.active = { id: token(), heartbeat: Date.now() };
        r.generation++;
        r.grants = [];
      } else {
        check(r.active && r.binding && r.binding.owner.account === who.account);
        r.grants = r.grants.filter((x) => x !== grant);
      }
      const b = r.binding;
      check(
        b &&
          r.active &&
          Date.now() < grant.expires &&
          Date.now() < b.deadline &&
          h.live(copy(b), copy(who), mode) === true &&
          !signal.aborted,
      );
      save();
      return {
        who,
        b,
        connection: r.active.id,
        until: Math.min(
          r.history!.expiresAt,
          mode === "speaker" ? b.deadline : grant.until,
        ),
      };
    });
  }
  function open(
    headers: Headers,
    session: string,
    socket: VoiceSocket,
    mode: Mode = "speaker",
  ) {
    const controller = new AbortController(),
      signal = controller.signal;
    let admitted: Awaited<ReturnType<typeof claim>> | undefined,
      handle: ReturnType<typeof runtime> | undefined;
    let stopped: Promise<void> | undefined,
      last = Date.now(),
      pending = 0,
      checking = false,
      terminal = false;
    const timer = setInterval(() => {
      if (!admitted || checking) return;
      checking = true;
      void bound(guard("heartbeat"), 2000)
        .catch(() => stop(true))
        .finally(() => {
          checking = false;
        });
    }, 1000);
    let deadline = setTimeout(() => void stop(false), 5000);
    let published = false,
      batch: CaptureGrant[] = [];
    const cancelled = new Set<string>();
    let half:
      | { grant: CaptureGrant; audio: Uint8Array; time: number }
      | undefined;
    const current = (g: CaptureGrant) =>
      !cancelled.has(g.id) && Date.now() < g.expiresAt && !signal.aborted;
    async function checkAudio(list: CaptureGrant[]) {
      const { who, connection } = sync();
      check(list.length && list.every(current));
      await tx(who, async (t, r) => {
        const tracks = r.active?.tracks;
        check(
          !r.held &&
            !r.ended &&
            r.active?.id === connection &&
            tracks &&
            tracks.active?.id === list[0]!.id,
        );
        if (list.length === 2)
          check(
            tracks.prior?.id === list[1]!.id &&
              tracks.mix &&
              tracks.mix.expiresAt > Date.now(),
          );
        await allow(t, r, who, mode, "captureFrame", {
          grants: list,
          mix: list.length === 2 ? tracks.mix : undefined,
        });
      });
      sync();
      check(list.every(current));
    }
    async function capture(msg: any) {
      const { who, connection, until } = sync();
      check(
        mode === "speaker" &&
          msg.connectionId === connection &&
          msg.sessionId === session &&
          id(msg.requestId),
      );
      const reply = await tx(who, async (t, r, save) => {
        check(!r.held && !r.ended && r.active?.id === connection);
        const x: TrackState = (r.active.tracks ??= { used: [] });
        const now = Date.now();
        if (x.next && now >= x.next.activateBy) delete x.next;
        if (x.prior && (!x.mix || now >= x.mix.expiresAt)) {
          delete x.prior;
          delete x.mix;
          half = undefined;
        }
        if (x.active && !current(x.active) && msg.type !== "capture_stop")
          throw Error("Retired");
        const base = {
          connectionId: connection,
          sessionId: session,
          requestId: msg.requestId,
        };
        if (msg.type === "capture_request") {
          const claim = normalizeClaim(msg);
          check(
            !x.next &&
              !x.prior &&
              claim.previous === (x.active?.id ?? null) &&
              x.used.length < 256 &&
              !x.used.includes(msg.requestId),
          );
          if (x.active)
            check(
              x.active.registration !== claim.registration &&
                x.active.deviceId !== claim.deviceId &&
                x.active.kind === "microphone" &&
                claim.kind === "microphone",
            );
          await allow(t, r, who, mode, "capture", claim);
          const policy = await h.capture.policy(t, copy(who), copy(claim));
          const challenge = challengeInput(claim);
          const verified = await verifyCaptureProof(
            policy,
            challenge,
            msg.proof,
          );
          const { expiresAt } = await h.capture.consume(t, copy(who), {
            claim: copy(claim),
            challenge,
            platform: policy.platform,
            ...verified,
          });
          check(
            Number.isSafeInteger(expiresAt) &&
              expiresAt > Date.now() &&
              expiresAt <= now + 300000,
          );
          const g: CaptureGrant = {
            ...claim,
            id: token(),
            sequence: 0,
            expiresAt: Math.min(until, expiresAt),
            activateBy: Math.min(until, expiresAt, Date.now() + 15000),
          };
          if (x.active) {
            const mix = await h.capture.overlap(
              t,
              copy(who),
              copy(x.active),
              copy(g),
            );
            check(
              id(mix.id) &&
                !x.used.includes(mix.id) &&
                mix.id !== msg.requestId &&
                Number.isSafeInteger(mix.expiresAt) &&
                mix.expiresAt > Date.now() &&
                mix.expiresAt <=
                  Math.min(x.active.expiresAt, g.expiresAt, Date.now() + 16000),
            );
            x.mix = { id: mix.id, expiresAt: mix.expiresAt };
            x.used.push(mix.id);
            g.activateBy = Math.min(g.activateBy, mix.expiresAt);
          }
          sync();
          check(g.activateBy > Date.now());
          x.used.push(msg.requestId);
          x.next = g;
          save();
          return {
            ...base,
            type: "capture_grant",
            grant: g.id,
            expiresAt: g.expiresAt,
            activateBy: g.activateBy,
          };
        }
        check(id(msg.grant));
        if (msg.type === "capture_stop") {
          const key = (["active", "next", "prior"] as const).find(
            (k) => x[k]?.id === msg.grant,
          );
          if (!key) return;
          delete x[key];
          if (key === "active") {
            delete x.next;
            delete x.prior;
          }
          if (!x.prior && !x.next) delete x.mix;
          save();
          return;
        }
        const g = x.next;
        check(
          msg.type === "capture_activate" &&
            g &&
            g.id === msg.grant &&
            g.requestId === msg.requestId &&
            current(g) &&
            g.previous === (x.active?.id ?? null),
        );
        await allow(t, r, who, mode, "captureActivate", {
          grant: g,
          mix: x.mix,
        });
        check(Date.now() < g.activateBy && current(g));
        if (x.active) {
          check(current(x.active) && x.mix);
          x.mix.expiresAt = Math.min(x.mix.expiresAt, Date.now() + 1000);
          x.prior = x.active;
        }
        x.active = g;
        delete x.next;
        half = undefined;
        save();
        return {
          ...base,
          type: "capture_active",
          grant: g.id,
          mixUntil: x.mix?.expiresAt,
        };
      });
      if (reply) {
        sync();
        await socket.send(JSON.stringify(reply));
      }
    }
    async function ingest(bytes: Uint8Array) {
      const { who, connection } = sync();
      check(
        bytes.length > 68 && bytes.length <= 64068 && bytes.length % 2 === 0,
      );
      const key = new TextDecoder("utf-8", { fatal: true }).decode(
        bytes.subarray(0, 64),
      );
      const seq = new DataView(bytes.buffer, bytes.byteOffset).getUint32(64);
      if (cancelled.has(key)) return;
      const grants = await tx(who, async (t, r, save) => {
        const x = r.active?.tracks;
        check(r.active?.id === connection && x?.active && !r.held && !r.ended);
        const g = x.active.id === key ? x.active : x.prior;
        check(g && g.id === key && current(g) && seq === g.sequence + 1);
        const mixing =
          x.prior && x.mix && current(x.prior) && x.mix.expiresAt > Date.now();
        if (!mixing && g !== x.active) return [];
        const list = mixing ? [x.active, x.prior!] : [x.active];
        check(list.every(current));
        g.sequence = seq;
        await allow(t, r, who, mode, "captureFrame", {
          grants: list,
          mix: mixing ? x.mix : undefined,
        });
        save();
        return list;
      });
      if (!grants.length || !grants.every(current)) return;
      let pcm = bytes.slice(68);
      if (grants.length === 2) {
        const other = half;
        half = undefined;
        if (
          !other ||
          other.grant.id === key ||
          Date.now() - other.time > 250 ||
          !grants.some((g) => g.id === other.grant.id)
        ) {
          half = {
            grant: grants.find((g) => g.id === key)!,
            audio: pcm,
            time: Date.now(),
          };
          return;
        }
        const a = new DataView(pcm.buffer),
          b = new DataView(other.audio.buffer);
        pcm = pcm.slice(0, Math.min(a.byteLength, b.byteLength));
        const out = new DataView(pcm.buffer);
        for (let i = 0; i < pcm.length; i += 2)
          out.setInt16(
            i,
            (a.getInt16(i, true) + b.getInt16(i, true)) / 2,
            true,
          );
      } else half = undefined;
      await checkAudio(grants);
      batch = grants;
      try {
        for (const o of observers.get(slot(who)) ?? [])
          if (o.mode === "audio") void o.send(pcm, () => checkAudio(grants));
        await handle!.receiveAudio(pcm);
      } finally {
        batch = [];
      }
    }

    let currentTurn: string | null = null;
    const state = () => ({
      sessionId: session,
      connectionId: sync().connection,
      turnId: currentTurn,
    });
    async function announce() {
      const msg = JSON.stringify({ type: "voice_state", ...state() });
      await guard("output");
      await socket.send(msg);
      broadcast("control", msg);
    }
    function sync() {
      check(
        admitted &&
          !signal.aborted &&
          Date.now() < admitted.until &&
          Date.now() - last < 65000 &&
          h.live(copy(admitted.b), copy(admitted.who), mode) === true,
      );
      return admitted;
    }
    async function guard(phase: Phase, operation?: unknown) {
      const { who, connection, b } = sync();
      await tx(who, async (t, r, save) => {
        check(
          !r.held &&
            !r.ended &&
            r.active?.id === connection &&
            r.binding?.reservation === b.reservation &&
            Date.now() - r.active.heartbeat < 65000,
        );
        await allow(t, r, who, mode, phase, operation);
        if (
          mode === "speaker" &&
          phase === "heartbeat" &&
          r.active.tracks?.active
        ) {
          const g = r.active.tracks.active;
          if (!cancelled.has(g.id)) {
            check(current(g));
            await allow(t, r, who, mode, "captureFrame", { grants: [g] });
          }
        }
        if (b.cost.kind === "paid")
          check((await h.ledger.budget(t).held(request(b))) === true);
        if (mode === "speaker" && phase === "input") {
          r.active.heartbeat = Date.now();
          save();
        }
      });
      sync();
    }
    const observer = {
      mode,
      close: () => void stop(false),
      async send(
        data: string | Uint8Array | ArrayBuffer,
        verify?: () => Promise<void>,
      ) {
        try {
          await guard("output");
          sync();
          await verify?.();
          sync();
          await socket.send(copy(data));
        } catch {
          void stop(false);
        }
      },
    };
    function broadcast(channel: Mode, data: string | Uint8Array | ArrayBuffer) {
      for (const o of observers.get(slot(sync().who)) ?? [])
        if (o.mode === channel) void o.send(data);
    }
    function stop(end: boolean) {
      if (stopped) return stopped;
      terminal ||= end;
      stopped = Promise.resolve()
        .then(async () => {
          const a = admitted;
          if (!a) return;
          const { who, connection, b } = a,
            k = slot(who);
          if (mode !== "speaker") {
            observers.get(k)?.delete(observer);
            return;
          }
          if (active.get(k)?.connection === connection) {
            active.delete(k);
            for (const o of observers.get(k) ?? []) o.close();
            observers.delete(k);
          }
          let clean = false;
          try {
            if (handle)
              await bound(
                handle.disconnect({
                  type: "close",
                  recoverable: !terminal,
                  reason: "closed",
                  code: 1000,
                }),
              );
            clean = true;
          } catch {}
          await tx(who, async (t, r, save) => {
            if (r.active?.id !== connection) return;
            await allow(t, r, who, mode, "close", { connection });
            const verified =
              clean && (await h.stopped(t, copy(b), connection)) === true;
            if (verified) delete r.active;
            r.held =
              !!r.interruption ||
              !verified ||
              r.receipts.some((x) => x.status === "started");
            r.ended = !!r.ended || terminal || Date.now() >= b.deadline;
            r.grants = [];
            save();
          });
        })
        .catch(() => {});
      half = undefined;
      controller.abort();
      clearTimeout(deadline);
      clearInterval(timer);
      try {
        void Promise.resolve(
          socket.close(end ? 4403 : 1000, "Voice closed"),
        ).catch(() => {});
      } catch {}
      return stopped;
    }
    const output: VoiceSocket = {
      close() {
        void stop(true);
      },
      async send(data) {
        try {
          await guard("output");
          sync();
          if (typeof data === "string") {
            const msg = JSON.parse(data);
            if (msg.type === "error") {
              void stop(true);
              return;
            }
            if (msg.type === "session" || msg.type === "replay")
              msg.sessionId = session;
            if (msg.type === "replay") msg.partial = "";
            if (msg.type === "audio") {
              if (!currentTurn || msg.turnId !== currentTurn) return;
              Object.assign(msg, state());
              broadcast("audio", JSON.stringify(msg));
            }
            if (msg.type === "final" || msg.type === "assistant")
              broadcast(
                "transcript",
                JSON.stringify({
                  type: msg.type,
                  text: msg.text ?? msg.transcript?.text,
                }),
              );
            data = JSON.stringify(msg);
          }
          sync();
          await socket.send(data);
        } catch {
          void stop(true);
        }
      },
    };
    async function complete(
      key: string,
      result: VoiceRouteResult,
      evidence: string,
    ) {
      const { who, b, connection } = sync();
      await tx(who, async (t, r, save) => {
        const rec = r.receipts.find((x) => x.key === key);
        check(
          r.active?.id === connection &&
            !r.held &&
            !r.ended &&
            rec?.status === "started" &&
            id(evidence),
        );
        const verified = {
          ...rec,
          result: copy(result),
          evidence,
          status: "confirmed" as const,
        };
        check((await h.verify(t, copy(b), copy(verified))) === true);
        if (rec.kind === "end") r.ended = true;
        Object.assign(rec, verified);
        if (r.purged || !r.history || r.history.expiresAt <= Date.now())
          clear(r);
        save();
      });
    }
    async function turn(turn: VoiceTurnRecord) {
      const deadline = setTimeout(() => void stop(false), 42000);
      try {
        const { who, b, connection } = sync();
        await guard("turn");
        const intent = await tx(who, async (t, r, save) => {
          check(r.active?.id === connection && !r.held);
          check(id(turn.id));
          r.active.turnId = turn.id;
          const key = await h.turnKey(t, copy(b), copy(turn));
          check(id(key));
          const digest = hash([b.reservation, turn]),
            prior = r.receipts.find((x) => x.key === key);
          if (prior) {
            check(
              prior.digest === digest &&
                prior.status === "confirmed" &&
                prior.result,
            );
            return prior;
          }
          check(
            !r.receipts.some(
              (x) => x.status === "started" || x.turn?.id === turn.id,
            ),
          );
          const rec: Receipt = {
            key,
            digest,
            kind: "turn",
            status: "started",
            turn,
          };
          await allow(t, r, who, mode, "turn", rec);
          sync();
          r.receipts.push(rec);
          save();
          return rec;
        });
        currentTurn = turn.id;
        await announce();
        await guard("turn", intent);
        sync();
        if (intent.result) return intent.result;
        const response = copy(
          await bound(h.turn(copy(b), copy(turn), intent.key, signal), 40000),
        );
        check(
          response.result &&
            typeof response.result === "object" &&
            !response.result.transfer &&
            !("escalate" in response.result),
        );
        await complete(intent.key, response.result, response.evidence);
        await guard("output");
        return response.result;
      } catch {
        void stop(false);
        throw Error("Turn held for review");
      } finally {
        clearTimeout(deadline);
      }
    }

    async function interrupt(msg: {
      type: "interrupt" | "pause" | "end";
      sessionId: string;
      connectionId: string;
      turnId: string | null;
      requestId: string;
    }) {
      const { who, connection, b } = sync();
      const target = active.get(slot(who));
      check(
        target &&
          target.connection === connection &&
          msg.connectionId === connection &&
          msg.sessionId === session &&
          id(msg.requestId),
      );
      check(
        mode === "speaker"
          ? msg.type === "interrupt" && id(msg.turnId)
          : mode === "control" && (msg.type === "pause" || msg.type === "end"),
      );
      const command = {
        action: msg.type,
        requestId: msg.requestId,
        sessionId: session,
        connectionId: connection,
        turnId: msg.turnId,
      };
      await tx(who, async (t, r, save) => {
        check(
          !r.held &&
            !r.ended &&
            r.active?.id === connection &&
            (r.active.turnId ?? null) === msg.turnId &&
            !r.receipts.some((x) => x.key === msg.requestId),
        );
        await allow(t, r, who, mode, "control", command);
        const receipt: Receipt = {
          kind: msg.type,
          key: msg.requestId,
          digest: hash([who, command]),
          status: "confirmed",
          evidence: msg.requestId,
        };
        check((await h.verify(t, copy(b), copy(receipt))) === true);
        sync();
        r.receipts.push(receipt);
        r.interruption = command;
        r.held = true;
        r.grants = [];
        if (msg.type === "end") r.ended = true;
        save();
      });
      // An acknowledgement proves a durable stop request only. Closure and cost are verified separately.
      try {
        const sending = socket.send(
          JSON.stringify({ type: "voice_stop_ack", ...command }),
        );
        void Promise.resolve(sending).catch(() => {});
      } finally {
        await target.stop(msg.type === "end");
      }
    }
    function adapter<A extends STTAdapter | TTSAdapter>(source: A): A {
      const guarded = {
        ...source,
        open: async (options: never) => {
          await guard("provider");
          sync();
          const instance = await source.open({
            ...(options as object),
            signal,
          } as never);
          if (signal.aborted) {
            await instance.close();
            throw Error("Closed");
          }
          return new Proxy(instance, {
            get(target, key) {
              const v = Reflect.get(target, key);
              if (typeof v !== "function") return v;
              if (key === "close" || key === "cancel" || key === "on")
                return v.bind(target);
              return async (...args: unknown[]) => {
                try {
                  await guard("provider");
                  sync();
                  if (source.kind === "stt" && key === "send")
                    await checkAudio(batch);
                  return await v.apply(target, args);
                } catch {
                  void stop(false);
                  throw Error("Provider held");
                }
              };
            },
          });
        },
      } as A;
      return Reflect.get(
        source.open,
        Symbol.for("@absolutejs/voice/guarded-open/1"),
      )
        ? delegateVoice(guarded)
        : guarded;
    }
    async function start() {
      const a = await claim(new Headers(headers), session, mode, signal);
      admitted = a;
      const { who, b, connection } = a,
        k = slot(who);
      if (signal.aborted) return;
      clearTimeout(deadline);
      deadline = setTimeout(
        () => void stop(true),
        Math.max(0, a.until - Date.now()),
      );
      await guard("connect");
      if (mode !== "speaker") {
        check(active.get(k)?.connection === connection);
        const set = observers.get(k) ?? new Set<typeof observer>();
        set.add(observer);
        if (mode === "control") {
          await guard("output");
          await socket.send(
            JSON.stringify({ type: "voice_state", ...active.get(k)!.state() }),
          );
        }
        observers.set(k, set);
        return;
      }
      active.set(k, {
        connection,
        stop,
        state,
      });
      await announce();
      published = true;
      const store: VoiceSessionStore = {
        async get(key) {
          check(key === session);
          return tx(who, async (t, r) => {
            check(r.active?.id === connection);
            await allow(t, r, who, mode, "inspect");
            check(!r.purged && r.version === 4);
            await policy(t, r, who);
            const snap = copy(r.snapshot);
            if (snap) for (const turn of snap.turns) delete turn.attachments;
            return snap;
          });
        },
        async getOrCreate(key) {
          return (await store.get(key)) ?? createVoiceSessionRecord(key);
        },
        async set(key, snapshot) {
          check(key === session && snapshot.id === key);
          if (signal.aborted) return;
          const value = copy(snapshot);
          await tx(who, async (t, r, save) => {
            check(r.active?.id === connection && !r.held);
            await allow(t, r, who, mode, "input");
            if (signal.aborted) return;
            value.currentTurn = createVoiceSessionRecord(key).currentTurn;
            value.turns = value.turns.filter((x) =>
              r.receipts.some(
                (y) => y.status === "confirmed" && y.turn?.id === x.id,
              ),
            );
            for (const turn of value.turns) delete turn.attachments;
            value.transcripts = value.turns.flatMap((x) => x.transcripts);
            r.snapshot = value;
            save();
          });
        },
        async list() {
          throw Error("Denied");
        },
        async remove() {
          throw Error("Denied");
        },
      };
      const local = new Map<string, VoiceSessionRecord>();
      const working: VoiceSessionStore = {
        ...store,
        async get(key) {
          return copy(local.get(key) ?? (await store.get(key)));
        },
        async getOrCreate(key) {
          return (await working.get(key)) ?? createVoiceSessionRecord(key);
        },
        async set(key, v) {
          local.set(key, copy(v));
          await store.set(key, v);
        },
      };
      await guard("provider");
      const providers = await h.providers(copy(b), signal);
      await guard("provider");
      sync();
      handle = runtime({
        id: session,
        context: who,
        socket: output,
        store: working,
        stt: adapter(providers.stt),
        tts: providers.tts ? adapter(providers.tts) : undefined,
        sttLifecycle: "continuous",
        turnDetection: resolveTurnDetectionConfig({}),
        reconnect: {
          strategy: "resume-last-turn",
          maxAttempts: 10,
          timeout: 60000,
        },
        route: {
          onTurn: (args) => turn(copy(args.turn)),
          onComplete: async () => {
            terminal = true;
          },
        },
      });
      await handle.connect(output);
      sync();
    }
    const ready = bound(start(), 10000).catch(() => {
      void stop(true);
      throw Error("Voice admission failed");
    });
    void ready.catch(() => {});
    let queue = ready;
    return {
      ready,
      close: () => stop(false),
      async receive(raw: unknown) {
        try {
          check(!signal.aborted);
          const binary = raw instanceof ArrayBuffer || ArrayBuffer.isView(raw);
          if (binary) check(published && raw.byteLength <= 64068);
          const data = binary
            ? copy(raw)
            : typeof raw === "string"
              ? raw
              : JSON.stringify(raw);
          check(
            typeof data === "string"
              ? Buffer.byteLength(data) <= 32768
              : data.byteLength > 0 && data.byteLength <= 65536,
          );
          if (typeof data === "string") {
            const msg = JSON.parse(data);
            if (msg.type === "capture_stop") {
              check(
                mode === "speaker" && id(msg.grant) && cancelled.size < 256,
              );
              cancelled.add(msg.grant);
              half = undefined;
            }
            if (mode === "speaker" && msg.type === "close") return stop(true);
            if (["pause", "end", "interrupt"].includes(msg.type)) {
              await ready;
              await interrupt(msg);
              return;
            }
          }
          check(pending < 16);
          pending++;
          queue = queue
            .then(async () => {
              await guard("input");
              last = Date.now();
              if (typeof data === "string") {
                const msg = JSON.parse(data);
                if (msg.type === "ping") {
                  await socket.send('{"type":"pong"}');
                  return;
                }
                check(mode === "speaker" && handle);
                if (
                  [
                    "capture_request",
                    "capture_activate",
                    "capture_stop",
                  ].includes(msg.type)
                )
                  return capture(msg);
                if (msg.type === "end_turn") return handle.commitTurn("manual");
                if (msg.type === "close") {
                  void stop(true);
                  return;
                }
                check(
                  msg.type === "start" &&
                    (!msg.sessionId || msg.sessionId === session) &&
                    !msg.scenarioId,
                );
                return;
              }
              check(mode === "speaker" && handle);
              await ingest(
                data instanceof ArrayBuffer
                  ? new Uint8Array(data)
                  : new Uint8Array(
                      data.buffer,
                      data.byteOffset,
                      data.byteLength,
                    ),
              );
            })
            .finally(() => {
              pending--;
            });
          await queue;
        } catch {
          await stop(true);
        }
      },
    };
  }
  async function inspect(scope: BrowserVoiceScope) {
    const who = identity(scope);
    return tx(who, async (t, r) => {
      await allow(t, r, who, "speaker", "inspect");
      return {
        digest: hash(r),
        generation: r.generation,
        interruption: r.interruption,
        active: r.active,
        held: r.held,
        ended: r.ended,
        deadline: r.binding?.deadline,
        final: r.final,
        unresolved: r.receipts
          .filter((x) => x.status === "started")
          .map(({ key, digest, kind }) => ({ key, digest, kind })),
      };
    });
  }
  async function recover(
    scope: BrowserVoiceScope,
    expected: string,
    proof: Review,
    decisions: {
      key: string;
      digest: string;
      result?: VoiceRouteResult;
      evidence: string;
      noEffect: boolean;
    }[],
  ) {
    const who = identity(scope),
      p = copy(proof),
      items = copy(decisions);
    await tx(who, async (t, r, save) => {
      check(
        r.binding &&
          same(who, r.binding.owner) &&
          !r.final &&
          hash(r) === expected &&
          !active.has(slot(who)),
      );
      await allow(t, r, who, "speaker", "review");
      await review(t, who, { expected, items }, p);
      if (r.active)
        check((await h.stopped(t, copy(r.binding), r.active.id)) === true);
      const pending = r.receipts.filter((x) => x.status === "started");
      check(items.length === pending.length);
      for (const rec of pending) {
        const item = items.find(
          (x) => x.key === rec.key && x.digest === rec.digest,
        );
        check(
          item &&
            id(item.evidence) &&
            typeof item.noEffect === "boolean" &&
            (item.noEffect ? item.result === undefined : !!item.result),
        );
        Object.assign(rec, {
          status: item.noEffect ? "excluded" : "confirmed",
          result: item.result,
          evidence: item.evidence,
          review: p,
        });
        check((await h.verify(t, copy(r.binding), copy(rec))) === true);
      }
      if (r.interruption) {
        check(
          (await h.stopped(t, copy(r.binding), r.interruption.connectionId)) ===
            true,
        );
        check(
          (await h.reconcileInterruption(
            t,
            copy(r.binding),
            copy(r.interruption),
            copy(p),
          )) === true,
        );
        r.interruption.resolved = true;
      }
      delete r.active;
      r.held = false;
      r.grants = [];
      if (r.purged || !r.history || r.history.expiresAt <= Date.now()) clear(r);
      r.reviews.push(p);
      save();
    });
  }
  async function settle(scope: BrowserVoiceScope) {
    const who = identity(scope);
    const b = await tx(who, async (t, r, save) => {
      await allow(t, r, who, "speaker", "settle");
      check(
        r.binding &&
          !r.active &&
          !r.held &&
          !r.final &&
          !r.receipts.some((x) => x.status === "started"),
      );
      r.ended = true;
      r.grants = [];
      save();
      return r.binding;
    });
    const f = copy(await h.statement(copy(b)));
    check(
      f.reservation === b.reservation &&
        f.allCharges === true &&
        f.final === true &&
        id(f.evidence) &&
        Number.isSafeInteger(f.actualMicros) &&
        f.actualMicros >= 0 &&
        (b.cost.kind === "paid" || f.actualMicros === 0),
    );
    await tx(who, async (t, r, save) => {
      await allow(t, r, who, "speaker", "settle", f);
      check(
        r.ended &&
          !r.final &&
          !r.active &&
          r.binding?.reservation === b.reservation,
      );
      if (b.cost.kind === "paid")
        await h.ledger
          .budget(t)
          .settle(request(b), "fulfilled", f.actualMicros);
      r.final = { actualMicros: f.actualMicros, evidence: f.evidence };
      save();
    });
  }
  async function adopt(
    scope: BrowserVoiceScope,
    legacy: VoiceSessionRecord | null,
    fences: string[],
    proof: Review,
  ) {
    const who = identity(scope),
      snapshot = copy(legacy),
      p = copy(proof),
      keys = copy(fences);
    check(keys.every(id) && keys.length === new Set(keys).size);
    await h.ledger.transaction(slot(who), async (t, old, save) => {
      check(!old);
      const r = initial();
      await allow(t, r, who, "speaker", "adopt");
      await review(t, who, { snapshot, keys }, p);
      r.legacy = p;
      r.legacyOwner = who;
      if (!snapshot) {
        r.blocked = true;
        r.receipts = keys.map((key) => ({
          key,
          digest: hash(key),
          status: "excluded",
          kind: "turn",
          review: p,
        }));
      } else {
        check(
          snapshot.id === who.session &&
            snapshot.turns.length === keys.length &&
            snapshot.turns.every((x) => id(x.id)),
        );
        await policy(t, r, who);
        check(new Set(snapshot.turns.map((x) => x.id)).size === keys.length);
        for (const turn of snapshot.turns) delete turn.attachments;
        const v = createVoiceSessionRecord(who.session);
        v.turns = snapshot.turns;
        v.transcripts = v.turns.flatMap((x) => x.transcripts);
        v.committedTurnIds = v.turns.map((x) => x.id);
        v.status = "reconnecting";
        r.snapshot = v;
        r.receipts = keys.map((key, i) => ({
          key,
          kind: "turn",
          digest: hash(v.turns[i]),
          status: "confirmed",
          turn: v.turns[i],
          review: p,
        }));
      }
      save(r);
    });
  }
  function routes(monitor = false) {
    const connections = new WeakMap<object, ReturnType<typeof open>>();
    const key = (ws: object) =>
      "raw" in ws && ws.raw && typeof ws.raw === "object" ? ws.raw : ws;
    const path = h.path + (monitor ? "/monitor" : "");
    function params(req: Request) {
      const u = new URL(req.url),
        mode = (monitor ? u.searchParams.get("mode") : "speaker") as Mode;
      check(
        mode &&
          (!monitor || mode !== "speaker") &&
          [...u.searchParams.keys()].every(
            (k) => k === "sessionId" || (monitor && k === "mode"),
          ) &&
          u.searchParams.getAll("sessionId").length === 1 &&
          u.searchParams.getAll("mode").length <= 1,
      );
      return { session: u.searchParams.get("sessionId")!, mode };
    }
    return new Elysia()
      .post(path + "/grant", { parse: "none" }, async ({ request }) => {
        try {
          const { session, mode } = params(request);
          return await issue(request, session, mode);
        } catch {
          return new Response(null, { status: 403 });
        }
      })
      .use(websocket())
      .ws(path, {
        open(ws) {
          try {
            const req = ws.request;
            const { session, mode } = params(req);
            connections.set(
              key(ws),
              open(
                req.headers,
                session,
                {
                  send(data) {
                    ws.send(data);
                  },
                  close(code, reason) {
                    ws.close(code, reason);
                  },
                },
                mode,
              ),
            );
          } catch {
            ws.close(4403, "Denied");
          }
        },
        message(ws, data) {
          void connections.get(key(ws))?.receive(data);
        },
        close(ws) {
          void connections.get(key(ws))?.close();
          connections.delete(key(ws));
        },
      });
  }
  const api = {
    issue,
    async upgradeHistory(
      scope: BrowserVoiceScope,
      expected: string,
      proof: Review,
      decision: "adopt" | "quarantine",
    ) {
      const who = identity(scope),
        p = copy(proof);
      await tx(who, async (t, r, save) => {
        check(
          (!r.version || r.version === 2 || r.version === 3) &&
            !r.active &&
            hash(r) === expected &&
            (decision === "adopt" || decision === "quarantine"),
        );
        await allow(t, r, who, "speaker", "adopt");
        await review(t, who, { expected, decision }, p);
        if (decision === "adopt") {
          check(
            !r.held &&
              !r.blocked &&
              !r.receipts.some((x) => x.status === "started") &&
              same(who, r.binding?.owner ?? r.legacyOwner!),
          );
          await policy(t, r, who);
        } else clear(r);
        r.grants = [];
        r.generation++;
        r.version = 4;
        r.reviews.push(p);
        save();
      });
    },
    async purgeExpired(scope: BrowserVoiceScope) {
      const who = identity(scope);
      await tx(who, async (t, r, save) => {
        check(r.purged || (r.history && r.history.expiresAt <= Date.now()));
        await allow(t, r, who, "speaker", "purge");
        clear(r);
        save();
      });
      await active.get(slot(who))?.stop(true);
    },
    open,
    inspect,
    recover,
    settle,
    adopt,
    routes,
    async invalidate(scope: BrowserVoiceScope) {
      const who = identity(scope);
      await tx(who, async (t, r, save) => {
        await allow(t, r, who, "speaker", "close");
        check(same(who, r.binding?.owner ?? r.legacyOwner!));
        clear(r);
        save();
      });
      await active.get(slot(who))?.stop(true);
    },
  };
  brand.add(api);
  return Object.freeze(api);
}
export function browserRoutes(service: ManagedBrowserVoice, monitor = false) {
  check(brand.has(service));
  return service.routes(monitor);
}
