import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import type { SQL, TransactionSQL } from "bun";
import { SpendBlocked } from "@absolutejs/billing/spend";
import { inboundPostgresBudget } from "./telephony/carrierOps";

type Request = {
  id: string;
  requestDigest: string;
  scope: string;
  period: string;
  maximumMicros: number;
};
export type VoiceProviderGrant = {
  tenant: string;
  actor: string;
  session: string;
  account: string;
  revision: string;
  provider: string;
  grantId: string;
  configDigest: string;
  deadline: number;
  maxOperations: number;
  enforced: true;
  cost:
    | {
        kind: "standalone";
        budget: string;
        period: string;
        maximumMicros: number;
      }
    | { kind: "outer"; request: Request };
};
type Proof = {
  operator: string;
  evidence: string;
  reason: string;
  stopped: true;
};
type Final = {
  binding: string;
  operations: string;
  allCharges: true;
  stopped: true;
  actualMicros: number;
  evidence: string;
  outcome: "fulfilled" | "no-effect";
};
type RecordState = {
  binding: string;
  sequence: number;
  chain: string;
  state: "active" | "held" | "closed" | "blocked";
  proof?: Proof;
  final?: Final;
};
type Operation = { phase: string; digest: string; sequence: number };
export type VoiceProviderLedger<T> = {
  transaction<R>(
    key: string,
    fn: (
      tx: T,
      row: RecordState | undefined,
      put: (row: RecordState, op?: Operation) => void,
    ) => Promise<R>,
  ): Promise<R>;
  budget(tx: T): ReturnType<typeof inboundPostgresBudget>;
};
export type VoiceProviderHost<T> = {
  ledger: VoiceProviderLedger<T>;
  authorize(tx: T, grant: VoiceProviderGrant, op: Operation): Promise<boolean>;
  live(grant: VoiceProviderGrant): boolean;
  statement(grant: VoiceProviderGrant, chain: string): Promise<Final>;
  review(
    tx: T,
    grant: VoiceProviderGrant,
    proof: Proof,
    decision: Final | null,
  ): Promise<boolean>;
};
export const voiceProviderDDL =
  "CREATE TABLE IF NOT EXISTS voice_provider_sessions_v1(id text PRIMARY KEY,state jsonb);CREATE TABLE IF NOT EXISTS voice_provider_ops_v1(id text,seq bigint,phase text,digest text,PRIMARY KEY(id,seq))";
export function postgresVoiceProviderLedger(
  db: SQL,
  schema = "billing_provider",
): VoiceProviderLedger<TransactionSQL> {
  return {
    budget: (t) => inboundPostgresBudget(t, schema),
    async transaction<R>(
      id: string,
      fn: (
        tx: TransactionSQL,
        row: RecordState | undefined,
        put: (row: RecordState, op?: Operation) => void,
      ) => Promise<R>,
    ) {
      return (await db.begin(async (tx) => {
        await tx`INSERT INTO voice_provider_sessions_v1(id) VALUES(${id}) ON CONFLICT DO NOTHING`;
        const [r] =
          await tx`SELECT state::text AS data FROM voice_provider_sessions_v1 WHERE id=${id} FOR UPDATE`;
        let next: RecordState | undefined, operation: Operation | undefined;
        const result = await fn(
          tx,
          r.data ? JSON.parse(r.data) : undefined,
          (v, o) => {
            next = v;
            operation = o;
          },
        );
        if (operation)
          await tx`INSERT INTO voice_provider_ops_v1 VALUES(${id},${operation.sequence},${operation.phase},${operation.digest})`;
        if (next)
          await tx`UPDATE voice_provider_sessions_v1 SET state=${JSON.stringify(next)}::text::jsonb WHERE id=${id}`;
        return result;
      })) as R;
    },
  };
}
function check(ok: unknown): asserts ok {
  if (!ok) throw new SpendBlocked("review");
}
const valid = (s: unknown) =>
  typeof s === "string" && !!s.trim() && s.length <= 256;
const clone = <V>(v: V): V => structuredClone(v);
function digest(v: unknown) {
  const text = JSON.stringify(v, (_, value) => {
    if (ArrayBuffer.isView(value))
      return [
        "bytes",
        Buffer.from(value.buffer, value.byteOffset, value.byteLength).toString(
          "base64",
        ),
      ];
    if (value instanceof ArrayBuffer)
      return ["bytes", Buffer.from(value).toString("base64")];
    check(
      typeof value !== "function" &&
        (typeof value !== "number" || Number.isFinite(value)),
    );
    return value;
  });
  check(text && Buffer.byteLength(text) <= 4194304);
  return createHash("sha256").update(text).digest("hex");
}
export const voiceProviderConfigDigest = (provider: string, config: unknown) =>
  digest([provider, structuredClone(config)]);
function request(g: VoiceProviderGrant): Request {
  const c = g.cost;
  return c.kind === "outer"
    ? c.request
    : {
        id: digest(["voice", g.tenant, g.grantId]),
        requestDigest: digest(g),
        scope: c.budget,
        period: c.period,
        maximumMicros: c.maximumMicros,
      };
}
function parse(input: VoiceProviderGrant) {
  const g = clone(input);
  check(
    [
      g.tenant,
      g.actor,
      g.session,
      g.account,
      g.revision,
      g.provider,
      g.grantId,
      g.configDigest,
    ].every(valid) &&
      g.enforced === true &&
      Number.isSafeInteger(g.deadline) &&
      Number.isSafeInteger(g.maxOperations) &&
      g.maxOperations > 0 &&
      g.maxOperations <= 1000000 &&
      ["standalone", "outer"].includes(g.cost.kind),
  );
  const r = request(g);
  check(
    [r.id, r.requestDigest, r.scope, r.period].every(valid) &&
      Number.isSafeInteger(r.maximumMicros) &&
      r.maximumMicros > 0,
  );
  return g;
}
const slot = (g: VoiceProviderGrant) => digest([g.tenant, g.grantId]);
const binding = new AsyncLocalStorage<{
  g: VoiceProviderGrant;
  start: (input: unknown) => Promise<Controls>;
}>();
type Controls = {
  g: VoiceProviderGrant;
  live: () => void;
  step: (phase: string, value: unknown) => Promise<void>;
  hold: () => Promise<void>;
};
export function managedVoiceProviders<T>(host: VoiceProviderHost<T>) {
  const h = { ...host },
    db = h.ledger;
  async function allow(t: T, g: VoiceProviderGrant, op: Operation) {
    check((await h.authorize(t, clone(g), clone(op))) === true);
  }
  function bind<A>(grant: VoiceProviderGrant, make: () => A): A {
    const g = parse(grant),
      key = slot(g),
      hash = digest(g);
    const live = () =>
      check(
        Date.now() < g.deadline &&
          g.deadline - Date.now() <= 3600000 &&
          h.live(clone(g)) === true,
      );
    async function start(input: unknown): Promise<Controls> {
      live();
      const op = { phase: "open", digest: digest(input), sequence: 0 };
      await db.transaction(key, async (t, r, put) => {
        check(!r);
        await allow(t, g, op);
        const b = db.budget(t);
        check(
          (g.cost.kind === "outer"
            ? await b.held(request(g))
            : await b.reserve(request(g))) === true,
        );
        live();
        put(
          {
            binding: hash,
            state: "active",
            sequence: 0,
            chain: digest([hash, op]),
          },
          op,
        );
      });
      return {
        g,
        live,
        async step(phase, value) {
          live();
          const d = digest(value);
          await db.transaction(key, async (t, r, put) => {
            check(r?.state === "active" && r.binding === hash);
            const op = { phase, digest: d, sequence: r.sequence + 1 };
            check(op.sequence <= g.maxOperations);
            await allow(t, g, op);
            check((await db.budget(t).held(request(g))) === true);
            live();
            if (phase !== "heartbeat" && phase !== "output")
              put(
                { ...r, sequence: op.sequence, chain: digest([r.chain, op]) },
                op,
              );
          });
          live();
        },
        async hold() {
          await db.transaction(key, async (_, r, put) => {
            check(r?.binding === hash);
            if (r.state === "active") put({ ...r, state: "held" });
          });
        },
      };
    }
    return binding.run({ g, start }, make);
  }
  async function inspect(grant: VoiceProviderGrant) {
    const g = parse(grant);
    return db.transaction(slot(g), async (t, r) => {
      check(r && r.binding === digest(g));
      await allow(t, g, {
        phase: "inspect",
        digest: r.chain,
        sequence: r.sequence,
      });
      return clone(r);
    });
  }
  async function reconcile(grant: VoiceProviderGrant, review?: Proof) {
    const g = parse(grant),
      r = await inspect(g),
      proof = clone(review);
    if (r.final) return r.final;
    check(r.state === "held" || (r.state === "active" && proof));
    const f = clone(await h.statement(clone(g), r.chain));
    check(
      f.binding === r.binding &&
        f.operations === r.chain &&
        f.allCharges === true &&
        f.stopped === true &&
        valid(f.evidence) &&
        Number.isSafeInteger(f.actualMicros) &&
        f.actualMicros >= 0 &&
        (f.outcome === "fulfilled" ||
          (f.outcome === "no-effect" && f.actualMicros === 0 && proof)),
    );
    await db.transaction(slot(g), async (t, row, put) => {
      check(
        row?.state === r.state &&
          row.chain === r.chain &&
          row.binding === r.binding,
      );
      await allow(t, g, {
        phase: "settle",
        digest: digest(f),
        sequence: r.sequence,
      });
      if (proof)
        check(
          proof.stopped === true &&
            [proof.operator, proof.evidence, proof.reason].every(valid) &&
            (await h.review(t, clone(g), clone(proof), clone(f))) === true,
        );
      if (g.cost.kind === "standalone")
        await db
          .budget(t)
          .settle(
            request(g),
            f.outcome === "fulfilled" ? "fulfilled" : "rejected",
            f.actualMicros,
          );
      put({ ...row, state: "closed", proof, final: f });
    });
    return f;
  }
  async function quarantine(grant: VoiceProviderGrant, review: Proof) {
    const g = parse(grant),
      proof = clone(review);
    await db.transaction(slot(g), async (t, r, put) => {
      check(
        !r &&
          proof.stopped === true &&
          [proof.operator, proof.reason, proof.evidence].every(valid) &&
          (await h.review(t, clone(g), clone(proof), null)) === true,
      );
      put({
        binding: digest(g),
        chain: digest(proof),
        sequence: 0,
        state: "blocked",
        proof,
      });
    });
  }
  return Object.freeze({ bind, inspect, reconcile, quarantine });
}
type Wire = {
  step: (phase: string, value: unknown) => Promise<void>;
  check: () => void;
  signal: AbortSignal;
  stop: () => void;
  provider: string;
  connected: boolean;
};
const wires = new AsyncLocalStorage<Wire>();
let fixtures = false;
export async function installVoiceProviderFixtures() {
  const test = "bun:test";
  const { afterAll } = await import(test);
  afterAll(() => {
    fixtures = false;
  });
  fixtures = true;
}
export function requireVoiceProviderFixture() {
  if (!fixtures) throw new SpendBlocked("policy");
}
const sockets: Record<string, RegExp> = {
  assemblyai: /^streaming\.assemblyai\.com$/,
  deepgram: /^api\.deepgram\.com$/,
  openai: /^api\.openai\.com$/,
  gemini: /^generativelanguage\.googleapis\.com$/,
  soniox: /^stt-rt\.soniox\.com$/,
  speechmatics: /^[a-z0-9-]+\.rt\.speechmatics\.com$/,
  azureSTT: /^[a-z0-9-]+\.stt\.speech\.microsoft\.com$/,
  elevenlabs: /^api\.elevenlabs\.io$/,
};
const hosts: Record<string, RegExp> = {
  azureTTS: /^[a-z0-9-]+\.tts\.speech\.microsoft\.com$/,
  cartesia: /^api\.cartesia\.ai$/,
  elevenlabs: /^api\.elevenlabs\.io$/,
  googleSpeech: /^speech\.googleapis\.com$/,
  neets: /^api\.neets\.ai$/,
  playht: /^api\.play\.ht$/,
  rime: /^users\.rime\.ai$/,
  smallest: /^waves-api\.smallest\.ai$/,
};
function target(w: Wire, url: URL, ws = false) {
  check(
    url.protocol === (ws ? "wss:" : "https:") &&
      !url.port &&
      !url.username &&
      !url.password &&
      !url.hash &&
      (ws ? sockets : hosts)[w.provider]?.test(url.hostname),
  );
}
export function voiceProviderSocket(
  address: string | URL,
  options?: unknown,
): WebSocket {
  const w = wires.getStore();
  if (!w) {
    requireVoiceProviderFixture();
    return new WebSocket(String(address), options as never);
  }
  const url = new URL(address);
  target(w, url, true);
  check(!w.connected && Bun.version === "1.4.5+absolute.2");
  w.connected = true;
  const events = new EventTarget();
  let socket: WebSocket | undefined,
    queue = Promise.resolve(),
    depth = 0,
    ended = false;
  const end = () => {
    if (ended) return;
    ended = true;
    socket?.close();
    events.dispatchEvent(new CloseEvent("close", { code: 1000 }));
    w.stop();
  };
  w.signal.addEventListener("abort", end, { once: true });
  function enqueue(fn: () => Promise<void>) {
    if (ended || depth >= 64) {
      end();
      return;
    }
    depth++;
    queue = queue
      .then(fn)
      .catch(end)
      .finally(() => {
        depth--;
      });
  }
  enqueue(async () => {
    await w.step("handshake", [url.href, options]);
    w.check();
    const ws = new WebSocket(url.href, options as never);
    socket = ws;
    ws.addEventListener("open", () =>
      enqueue(async () => {
        await w.step("output", "open");
        w.check();
        events.dispatchEvent(new Event("open"));
      }),
    );
    ws.addEventListener("message", (event) =>
      enqueue(async () => {
        const payload =
          event.data instanceof Blob
            ? await event.data.arrayBuffer()
            : event.data;
        await w.step("output", payload);
        w.check();
        events.dispatchEvent(new MessageEvent("message", { data: payload }));
      }),
    );
    ws.addEventListener("error", () => {
      events.dispatchEvent(new Event("error"));
      end();
    });
    ws.addEventListener("close", end);
  });
  Object.defineProperty(events, "readyState", {
    get: () => (ended ? 3 : (socket?.readyState ?? 0)),
  });
  return Object.assign(events, {
    close: end,
    send(value: unknown) {
      if (ended || w.signal.aborted) return;
      const frame = clone(value);
      enqueue(async () => {
        await w.step("frame", frame);
        w.check();
        check(socket?.readyState === 1);
        socket.send(frame as string);
      });
    },
  }) as unknown as WebSocket;
}
export async function voiceProviderGrpc(authority: string, path: string) {
  const w = wires.getStore();
  if (!w) {
    requireVoiceProviderFixture();
    return;
  }
  check(
    !w.connected &&
      w.provider === "googleSpeechStream" &&
      authority === "speech.googleapis.com" &&
      path === "/google.cloud.speech.v2.Speech/StreamingRecognize",
  );
  w.connected = true;
  await w.step("grpc", [authority, path]);
  w.check();
  return w;
}
async function post(w: Wire, address: string | URL, init: RequestInit) {
  const url = new URL(address);
  target(w, url);
  check(init.method === "POST" && typeof init.body === "string");
  const signal = AbortSignal.any([
    w.signal,
    AbortSignal.timeout(30000),
    ...(init.signal ? [init.signal] : []),
  ]);
  const headers = new Headers(init.headers);
  check(!headers.has("host") && !headers.has("cookie"));
  await w.step("post", [url.href, [...headers], init.body]);
  w.check();
  signal.throwIfAborted();
  const res = await fetch(url, {
    body: init.body,
    headers,
    method: "POST",
    redirect: "error",
    keepalive: false,
    signal,
  });
  if (!res.ok || res.redirected || res.url !== url.href || !res.body) {
    await res.body?.cancel();
    throw new SpendBlocked("review");
  }
  const reader = res.body.getReader();
  let total = 0;
  return new Response(
    new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          const { done, value } = await reader.read();
          if (done) {
            controller.close();
            return;
          }
          total += value.length;
          check(total <= 16777216);
          await w.step("output", value);
          w.check();
          controller.enqueue(value);
        } catch {
          w.stop();
          controller.error(new SpendBlocked("review"));
          await reader.cancel().catch(() => {});
        }
      },
      cancel() {
        return reader.cancel();
      },
    }),
    { headers: res.headers },
  );
}
type Raw = { kind: string; open: (options: never) => unknown };
type Method = (...args: unknown[]) => unknown;
const bound = new WeakMap<object, string>();
export function matchesVoiceGrant(open: object, g: VoiceProviderGrant) {
  return bound.get(open) === digest(g);
}
export function voiceProviderAdapter<C, A extends Raw>(
  provider: string,
  make: (options: C) => A,
  config: C,
): A {
  const cap = binding.getStore();
  if (!cap) {
    const raw = make(config);
    if (fixtures) return raw;
    return {
      ...raw,
      open() {
        throw new SpendBlocked("policy");
      },
    };
  }
  const options = clone(config) as Record<string, unknown>;
  const { g } = cap;
  check(
    g.provider === provider &&
      g.configDigest === voiceProviderConfigDigest(provider, options),
  );
  check(
    Object.hasOwn(hosts, provider) ||
      Object.hasOwn(sockets, provider) ||
      provider === "googleSpeechStream",
  );
  for (const k of [
    "baseUrl",
    "endpointPath",
    "sessionPath",
    "webSocket",
    "fetch",
    "authority",
    "path",
    "getAccessToken",
    "flushOnClose",
  ])
    check(!(k in options));
  check(
    options.transport === undefined || typeof options.transport === "string",
  );
  const base = make(clone(options) as C);
  const open = async (input: { signal?: AbortSignal; sessionId: string }) => {
    const grantsignal = input.signal,
      controller = new AbortController(),
      signal = controller.signal;
    const { signal: _, ...rest } = input;
    const parameters = clone(rest);
    check(parameters.sessionId === g.session && !grantsignal?.aborted);
    const ctrl = await cap.start(parameters).catch(() => {
      throw new SpendBlocked("review");
    });
    let closing: Promise<void> | undefined,
      raw: Record<string, Method> | undefined,
      checking = false;
    const timer = setTimeout(
      () => void close(),
      Math.max(0, g.deadline - Date.now()),
    );
    const heartbeat = setInterval(() => {
      if (checking) {
        void close();
        return;
      }
      checking = true;
      void step("heartbeat", null)
        .catch(cancel)
        .finally(() => {
          checking = false;
        });
    }, 2000);
    function close() {
      if (!closing) {
        closing = Promise.resolve().then(async () => {
          try {
            await Promise.race([
              Promise.resolve(raw?.close?.("closed")),
              Bun.sleep(2000),
            ]);
          } catch {
          } finally {
            await ctrl.hold();
          }
        });
        void closing.catch(() => {});
        clearTimeout(timer);
        clearInterval(heartbeat);
        controller.abort();
        grantsignal?.removeEventListener("abort", cancel);
      }
      return closing;
    }
    function cancel() {
      void close();
    }
    const live = () => {
      check(!signal.aborted && !grantsignal?.aborted);
      ctrl.live();
    };
    async function step(phase: string, data: unknown) {
      live();
      await ctrl.step(phase, data);
      live();
    }
    const wire: Wire = {
      provider,
      signal,
      check: live,
      stop: cancel,
      step,
      connected: false,
    };
    grantsignal?.addEventListener("abort", cancel, { once: true });
    try {
      live();
      const settings = {
        ...options,
        fetch: async (u: string | URL, i: RequestInit) => {
          try {
            return await post(wire, u, i);
          } catch {
            cancel();
            throw new SpendBlocked("review");
          }
        },
      };
      const adapter = make(settings as C);
      const opened = Promise.resolve(
        wires.run(wire, () => adapter.open({ ...parameters, signal } as never)),
      );
      void opened
        .then((v) => {
          if (signal.aborted) return (v as { close: () => unknown }).close();
        })
        .catch(() => {});
      raw = (await Promise.race([
        opened,
        new Promise<never>((_, reject) =>
          signal.addEventListener(
            "abort",
            () => reject(new SpendBlocked("review")),
            { once: true },
          ),
        ),
      ])) as Record<string, Method>;
      live();
      const session = raw;
      session.on?.("error", cancel);
      session.on?.("close", cancel);
      return new Proxy(session, {
        get(target, key) {
          if (key === "close" || key === "cancel") return close;
          const value = Reflect.get(target, key);
          if (typeof value !== "function") return value;
          if (key === "on")
            return (event: string, fn: Method) =>
              value.call(target, event, async (data: unknown) => {
                if (signal.aborted) return;
                try {
                  await step("output", event);
                  live();
                  await fn(
                    event === "error"
                      ? {
                          type: "error",
                          recoverable: false,
                          error: new SpendBlocked("review"),
                        }
                      : data,
                  );
                } catch {
                  cancel();
                }
              });
          return async (...args: unknown[]) => {
            try {
              const payload = clone(args);
              await step(String(key), payload);
              live();
              const result = await wires.run(wire, () =>
                value.apply(target, payload),
              );
              live();
              return result;
            } catch {
              cancel();
              throw new SpendBlocked("review");
            }
          };
        },
      });
    } catch {
      cancel();
      throw new SpendBlocked("review");
    }
  };
  Object.defineProperty(open, Symbol.for("@absolutejs/voice/guarded-open/1"), {
    value: true,
  });
  bound.set(open, digest(g));
  return { ...base, open } as A;
}
