import { createHash } from "node:crypto";
import type { SQL, TransactionSQL } from "bun";
import {
  SpendBlocked,
  withSpendRun,
  requireSpendRun,
  type SpendPolicy,
} from "@absolutejs/billing/spend";
import type { AIProviderConfig, AIProviderStreamParams } from "@absolutejs/ai";
import { voiceModelStream } from "./spend";
import {
  matchesVoiceGrant,
  type managedVoiceProviders,
  type VoiceProviderGrant,
} from "./provider";
import type {
  AudioFormat,
  STTAdapter,
  TTSAdapter,
  TTSAudioEvent,
} from "./core/types";

type Scope = {
  tenant: string;
  account: string;
  actor: string;
  session: string;
  revision: string;
};
type Ticket = Scope & {
  operation: string;
  approval: string;
  expiresAt: number;
  timeoutMs: number;
  model: string;
  settings: Record<string, unknown>;
  fixedPrompt?: string;
};
type Review = {
  operator: string;
  reason: string;
  evidence: string;
  stopped: true;
};
type Route = {
  ticket: Ticket;
  kind: "render" | "transcribe" | "model";
  request: string;
  binding: string;
};
type Row = {
  binding: string;
  request: string;
  attempt: string;
  state: "started" | "ready" | "purged" | "quarantined" | "no-effect";
  expiresAt: number;
  box?: string;
  digest?: string;
  evidence?: string;
  review?: Review & { decision: string };
  owner?: string;
  kind?: Route["kind"];
  providerGrant?: string;
  successor?: string;
};
export type VoiceRouteStore<T> = {
  transaction<R>(
    key: string,
    work: (
      tx: T,
      row: Row | undefined,
      save: (next: Row) => void,
    ) => Promise<R>,
  ): Promise<R>;
};
export const voiceRoutingDDL =
  "CREATE TABLE IF NOT EXISTS voice_routes_v1(id text PRIMARY KEY,state jsonb);CREATE UNIQUE INDEX IF NOT EXISTS voice_route_approval ON voice_routes_v1((state->>'attempt'))";
export function postgresVoiceRouteStore(
  db: SQL,
): VoiceRouteStore<TransactionSQL> {
  return {
    async transaction<R>(
      id: string,
      work: (
        tx: TransactionSQL,
        row: Row | undefined,
        save: (next: Row) => void,
      ) => Promise<R>,
    ) {
      return (await db.begin(async (tx) => {
        await tx`INSERT INTO voice_routes_v1(id) VALUES(${id}) ON CONFLICT DO NOTHING`;
        const [r] =
          await tx`SELECT state::text AS data FROM voice_routes_v1 WHERE id=${id} FOR UPDATE`;
        let next: Row | undefined;
        const result = await work(
          tx,
          r.data ? JSON.parse(r.data) : undefined,
          (v) => {
            next = v;
          },
        );
        if (next)
          await tx`UPDATE voice_routes_v1 SET state=${JSON.stringify(next)}::text::jsonb WHERE id=${id}`;
        return result;
      })) as R;
    },
  };
}
export type VoiceRoutingHost<T> = {
  store: VoiceRouteStore<T>;
  providers: ReturnType<typeof managedVoiceProviders<T>>;
  codec: {
    seal(context: string, value: string): Promise<string>;
    open(context: string, box: string): Promise<string>;
  };
  authorize(
    tx: T,
    route: Route,
    phase:
      | "claim"
      | "dispatch"
      | "commit"
      | "read"
      | "purge"
      | "share"
      | "fallback"
      | "quality",
  ): Promise<boolean>;
  live(route: Route): boolean;
  verify(
    route: Route,
    digest: string,
  ): Promise<{
    digest: string;
    binding: string;
    complete: true;
    evidence: string;
  }>;
  review(
    tx: T,
    ticket: Ticket,
    proof: Review,
    decision: "quarantine" | "no-effect" | "purge" | "confirm",
  ): Promise<boolean>;
};
function check(x: unknown): asserts x {
  if (!x) throw new SpendBlocked("review");
}
function valid(x: unknown) {
  return typeof x === "string" && x.trim().length > 0 && x.length <= 512;
}
function json(value: unknown) {
  const s = JSON.stringify(value, (_, v) => {
    check(
      v !== undefined &&
        typeof v !== "function" &&
        typeof v !== "symbol" &&
        (typeof v !== "number" || Number.isFinite(v)),
    );
    return v;
  });
  check(s && Buffer.byteLength(s) <= 16 * 1024 * 1024);
  return s;
}
const hash = (v: unknown) => createHash("sha256").update(json(v)).digest("hex");
const copy = <A>(v: A): A => JSON.parse(json(v));
function key(t: Ticket) {
  check(
    [
      t.tenant,
      t.account,
      t.actor,
      t.session,
      t.revision,
      t.operation,
      t.approval,
      t.model,
    ].every(valid),
  );
  return hash([t.tenant, t.operation]);
}
type Prior = { operation: string; mode: "quality" | "fallback" };
type Speech = { grant: VoiceProviderGrant; format: AudioFormat };
type Limit = Pick<
  SpendPolicy,
  "scope" | "period" | "authorizationId" | "runId" | "maxMicros" | "maxRequests"
> & { expiresAt: number; maxOutputTokens: number };
type ModelPath =
  | {
      grant: Limit;
      gateway: {
        run<R>(
          grant: Limit,
          fn: (api: {
            generate: (req: {
              input: string;
              maxOutputTokens: number;
            }) => Promise<string>;
          }) => Promise<R>,
        ): Promise<R>;
      };
      input: string;
    }
  | {
      grant: Limit;
      policy: SpendPolicy;
      provider: AIProviderConfig;
      params: Pick<
        AIProviderStreamParams,
        "messages" | "tools" | "systemPrompt"
      >;
    };
export function managedVoiceRouting<T>(host: VoiceRoutingHost<T>) {
  const transaction = host.store.transaction.bind(host.store);
  async function run<R>(
    ticket: Ticket,
    kind: Route["kind"],
    input: unknown,
    config: unknown,
    work: (signal: AbortSignal, guard: () => void) => Promise<R>,
    signal?: AbortSignal,
    prior?: Prior,
    play?: (result: R, guard: () => void) => Promise<void>,
    providerGrant?: VoiceProviderGrant,
  ) {
    const t = copy(ticket),
      id = key(t),
      request = hash([
        t.tenant,
        t.account,
        t.revision,
        t.fixedPrompt ?? [t.actor, t.session],
        kind,
        input,
      ]);
    if (prior) prior = copy(prior);
    const shared = t.fixedPrompt !== undefined;
    if (shared) check(kind === "render" && valid(t.fixedPrompt));
    const binding = hash([
      shared ? { ...t, actor: null, session: null } : t,
      request,
      config,
      prior ?? null,
    ]);
    const route = { ticket: t, kind, request, binding },
      attempt = hash([t.tenant, t.approval]);
    check(
      Number.isSafeInteger(t.timeoutMs) &&
        t.timeoutMs > 0 &&
        t.timeoutMs <= 300000 &&
        Number.isSafeInteger(t.expiresAt) &&
        t.expiresAt > Date.now() &&
        t.expiresAt <= Date.now() + 86400000,
    );
    const ctrl = new AbortController(),
      stop = () => ctrl.abort(),
      deadline = Math.min(t.expiresAt, Date.now() + t.timeoutMs);
    const timer = setTimeout(stop, deadline - Date.now());
    signal?.addEventListener("abort", stop, { once: true });
    function guard() {
      check(
        !signal?.aborted &&
          !ctrl.signal.aborted &&
          Date.now() < deadline &&
          host.live(copy(route)) === true,
      );
    }
    async function allow(tx: T, phase: Parameters<typeof host.authorize>[2]) {
      guard();
      check((await host.authorize(tx, copy(route), phase)) === true);
      if (shared)
        check((await host.authorize(tx, copy(route), "share")) === true);
      guard();
    }
    async function execute() {
      guard();
      if (prior) {
        check(
          prior.operation !== t.operation &&
            (prior.mode === "fallback" ||
              (prior.mode === "quality" && kind === "transcribe")),
        );
        await transaction(
          key({ ...t, operation: prior.operation }),
          async (tx, row, put) => {
            check(
              row &&
                row.request === request &&
                row.attempt !== attempt &&
                row.state ===
                  (prior.mode === "quality" ? "ready" : "no-effect") &&
                (!row.successor || row.successor === binding),
            );
            await allow(tx, prior.mode);
            put({ ...row, successor: binding });
          },
        );
      }
      const miss = await transaction(id, async (tx, row, put) => {
        await allow(tx, "claim");
        if (row) {
          check(row.binding === binding && row.state === "ready");
          return false;
        }
        put({
          binding,
          request,
          attempt,
          expiresAt: t.expiresAt,
          state: "started",
          owner: hash(t),
          kind,
          ...(providerGrant ? { providerGrant: hash(providerGrant) } : {}),
        });
        return true;
      });
      if (miss) {
        await transaction(id, async (tx, r) => {
          check(r?.binding === binding && r.state === "started");
          await allow(tx, "dispatch");
        });
        guard();
        const result = await work(ctrl.signal, guard);
        guard();
        const value = json(result),
          digest = hash(value);
        const verified = await host.verify(copy(route), digest);
        check(
          verified.complete === true &&
            verified.binding === binding &&
            verified.digest === digest &&
            valid(verified.evidence),
        );
        const context = hash([binding, digest]);
        const box = await host.codec.seal(context, value);
        check(
          typeof box === "string" &&
            box.length > 0 &&
            box !== value &&
            box.length <= 33554432 &&
            (await host.codec.open(context, box)) === value,
        );
        await transaction(id, async (tx, row, put) => {
          check(row?.binding === binding && row.state === "started");
          await allow(tx, "commit");
          put({
            ...row,
            state: "ready",
            box,
            digest,
            evidence: hash(verified.evidence),
          });
        });
      }
      const row = await transaction(id, async (tx, r) => {
        check(r?.binding === binding && r.state === "ready");
        await allow(tx, "read");
        return r;
      });
      check(row.box && row.digest);
      const value = await host.codec.open(hash([binding, row.digest]), row.box);
      check(hash(value) === row.digest);
      guard();
      const output = JSON.parse(value) as R;
      if (play) await play(output, guard);
      guard();
      return output;
    }
    try {
      return await Promise.race([
        execute(),
        new Promise<never>((_, reject) =>
          ctrl.signal.addEventListener(
            "abort",
            () => reject(new SpendBlocked("review")),
            { once: true },
          ),
        ),
      ]);
    } catch {
      throw new SpendBlocked("review");
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", stop);
      stop();
    }
  }
  function speech(t: Ticket, p: Speech) {
    const { grant: g, format: f } = p;
    check(
      g.tenant === t.tenant &&
        g.account === t.account &&
        g.actor === t.actor &&
        g.session === t.session &&
        g.revision === t.revision,
    );
    check(
      f.container === "raw" &&
        ["alaw", "mulaw", "pcm_s16le"].includes(f.encoding) &&
        [1, 2].includes(f.channels) &&
        Number.isSafeInteger(f.sampleRateHz) &&
        f.sampleRateHz >= 8000 &&
        f.sampleRateHz <= 96000,
    );
    return {
      provider: g.provider,
      config: g.configDigest,
      format: f,
      grant: t.fixedPrompt ? null : g,
    };
  }
  async function render(
    ticket: Ticket,
    plan: Speech & { voice: string; text: string },
    make: () => TTSAdapter,
    listener: (event: TTSAudioEvent) => Promise<void> | void,
    signal: AbortSignal,
    previous?: Prior,
  ) {
    const t = copy(ticket),
      p = copy(plan),
      { grant: g, text, voice, format } = p;
    check(
      valid(voice) &&
        typeof text === "string" &&
        text.trim() &&
        text.length <= 16384,
    );
    const config = speech(t, p);
    await run(
      t,
      "render",
      text,
      { ...config, voice },
      async (signal, guard) => {
        const adapter = host.providers.bind(g, make);
        check(matchesVoiceGrant(adapter.open, g) && adapter.kind === "tts");
        const session = await adapter.open({ sessionId: g.session, signal });
        const chunks: string[] = [];
        let size = 0,
          bad = false;
        try {
          session.on("error", () => {
            bad = true;
          });
          session.on("audio", (event) => {
            const c = event.chunk;
            if (
              !c ||
              !c.byteLength ||
              c.byteLength %
                ((format.encoding === "pcm_s16le" ? 2 : 1) * format.channels) ||
              chunks.length >= 4096 ||
              (size += c.byteLength) > 8388608 ||
              event.format.channels !== format.channels ||
              event.format.sampleRateHz !== format.sampleRateHz ||
              event.format.container !== format.container ||
              event.format.encoding !== format.encoding
            ) {
              bad = true;
              return;
            }
            chunks.push(
              (ArrayBuffer.isView(c)
                ? Buffer.from(c.buffer, c.byteOffset, c.byteLength)
                : Buffer.from(c)
              ).toString("base64"),
            );
          });
          guard();
          await session.send(text);
        } finally {
          await session.close();
        }
        check(
          !bad &&
            chunks.length > 0 &&
            (await host.providers.reconcile(g)).outcome === "fulfilled",
        );
        return chunks;
      },
      signal,
      previous,
      async (chunks, guard) => {
        for (const chunk of chunks) {
          await transaction(key(t), async (tx, row) => {
            check(
              row?.state === "ready" &&
                row.attempt === hash([t.tenant, t.approval]),
            );
            const route = {
              ticket: t,
              kind: "render" as const,
              request: row.request,
              binding: row.binding,
            };
            check((await host.authorize(tx, copy(route), "read")) === true);
            if (t.fixedPrompt)
              check((await host.authorize(tx, copy(route), "share")) === true);
            guard();
            await listener({
              type: "audio",
              chunk: Uint8Array.from(Buffer.from(chunk, "base64")),
              format: copy(format),
              receivedAt: Date.now(),
            });
          });
        }
      },
      g,
    );
  }
  function transcribe(
    ticket: Ticket,
    plan: Speech,
    audio: Uint8Array,
    make: () => STTAdapter,
    signal: AbortSignal,
    previous?: Prior,
  ) {
    check(audio.byteLength > 0 && audio.byteLength <= 8388608);
    const t = copy(ticket),
      p = copy(plan),
      g = p.grant,
      bytes = Uint8Array.from(audio);
    return run(
      t,
      "transcribe",
      [p.format, Buffer.from(bytes).toString("base64")],
      speech(t, p),
      async (signal, guard) => {
        const adapter = host.providers.bind(g, make);
        check(matchesVoiceGrant(adapter.open, g) && adapter.kind === "stt");
        const session = await adapter.open({
          sessionId: g.session,
          format: p.format,
          signal,
        });
        let finish!: () => void;
        const finalEvent = new Promise<void>((resolve) => {
          finish = resolve;
        });
        let bad = false;
        const results: unknown[] = [];
        try {
          session.on("error", () => {
            bad = true;
          });
          session.on("final", (e) => {
            if (results.length >= 128) bad = true;
            else results.push(copy(e.transcript));
            finish();
          });
          guard();
          await session.send(bytes);
          if ("flush" in session && typeof session.flush === "function") {
            guard();
            await session.flush();
          }
          if (!results.length)
            await Promise.race([
              finalEvent,
              new Promise<void>((resolve) =>
                signal.aborted
                  ? resolve()
                  : signal.addEventListener("abort", () => resolve(), {
                      once: true,
                    }),
              ),
            ]);
          guard();
        } finally {
          await session.close();
        }
        check(
          !bad &&
            results.length &&
            (await host.providers.reconcile(g)).outcome === "fulfilled",
        );
        return results;
      },
      signal,
      previous,
      undefined,
      g,
    );
  }
  function model(
    ticket: Ticket,
    path: ModelPath,
    signal: AbortSignal,
    previous?: Prior,
  ) {
    const t = copy(ticket),
      g = copy(path.grant);
    check(
      g.maxRequests === 1 &&
        g.expiresAt >= t.expiresAt &&
        Number.isSafeInteger(g.maxOutputTokens) &&
        g.maxOutputTokens > 0 &&
        g.maxOutputTokens <= 32768,
    );
    if ("gateway" in path) {
      const { input, gateway } = path;
      check(
        typeof input === "string" && input.length > 0 && input.length <= 65536,
      );
      return run(
        t,
        "model",
        input,
        g,
        async (_, guard) => {
          let used = false;
          const assistantText = await gateway.run(g, async (api) => {
            requireSpendRun();
            guard();
            check(!used);
            used = true;
            return api.generate({ input, maxOutputTokens: g.maxOutputTokens });
          });
          check(
            used &&
              typeof assistantText === "string" &&
              assistantText.trim() &&
              assistantText.length <= 262144,
          );
          return { assistantText };
        },
        signal,
        previous,
      );
    }
    const { provider } = path,
      params = copy(path.params),
      policy = { ...path.policy };
    check(
      Object.keys(params).every((k) =>
        ["messages", "systemPrompt", "tools"].includes(k),
      ),
    );
    for (const k of [
      "scope",
      "period",
      "authorizationId",
      "runId",
      "maxMicros",
      "maxRequests",
    ] as const)
      check(policy[k] === g[k]);
    return run(
      t,
      "model",
      params,
      g,
      async (signal, guard) => {
        const approve = policy.approve;
        return withSpendRun(
          {
            ...policy,
            approve: async (a, b) => {
              guard();
              const proof = await approve(a, b);
              guard();
              return proof;
            },
          },
          async () => {
            guard();
            const stream = voiceModelStream(provider, {
              ...params,
              model: t.model,
              maxTokens: g.maxOutputTokens,
              signal,
            });
            const toolCalls: { name: string; id: string; args: unknown }[] = [];
            let assistantText = "",
              done = false,
              n = 0;
            for await (const c of stream) {
              guard();
              check(!done && ++n <= 8192);
              if (c.type === "text") {
                assistantText += c.content;
                check(assistantText.length <= 262144);
              } else if (c.type === "tool_use") {
                check(
                  valid(c.id) &&
                    !toolCalls.some((x) => x.id === c.id) &&
                    toolCalls.length < 32 &&
                    params.tools?.some((x) => x.name === c.name) &&
                    json(c.input).length <= 65536,
                );
                toolCalls.push({ id: c.id, name: c.name, args: copy(c.input) });
              } else check(c.type === "done" && (done = true));
            }
            check(done && (assistantText.trim() || toolCalls.length));
            return { assistantText, toolCalls };
          },
        );
      },
      signal,
      previous,
    );
  }
  async function review(
    ticket: Ticket,
    decision: Parameters<typeof host.review>[3],
    proof: Review,
    grant?: VoiceProviderGrant,
  ) {
    const t = copy(ticket),
      p = copy(proof);
    const original = grant ? copy(grant) : undefined;
    const final =
      decision === "no-effect" && original
        ? (await host.providers.inspect(original)).final
        : undefined;
    check(
      p.stopped === true && [p.operator, p.reason, p.evidence].every(valid),
    );
    await transaction(key(t), async (tx, r, put) => {
      check((await host.review(tx, copy(t), copy(p), decision)) === true);
      const review = { ...p, decision };
      if (decision === "quarantine") {
        check(!r);
        put({
          binding: "legacy",
          request: "legacy",
          state: "quarantined",
          attempt: hash(t.approval),
          expiresAt: 0,
          review,
        });
        return;
      }
      check(
        r && r.owner === hash(t) && r.attempt === hash([t.tenant, t.approval]),
      );
      if (decision === "no-effect" && r.providerGrant)
        check(
          original &&
            r.providerGrant === hash(original) &&
            final?.outcome === "no-effect" &&
            final.stopped === true,
        );
      if (decision === "purge") {
        check(r.state === "ready");
        const { box, ...fence } = r;
        put({ ...fence, state: "purged", review });
        return;
      }
      check(
        r.state === "started" &&
          (decision === "no-effect" || decision === "confirm"),
      );
      put({
        ...r,
        state: decision === "no-effect" ? "no-effect" : "quarantined",
        review,
      });
    });
  }
  async function purge(ticket: Ticket) {
    const t = copy(ticket);
    await transaction(key(t), async (tx, r, put) => {
      check(
        r?.state === "ready" &&
          r.owner === hash(t) &&
          r.kind &&
          r.attempt === hash([t.tenant, t.approval]) &&
          (await host.authorize(
            tx,
            {
              ticket: t,
              request: r.request,
              binding: r.binding,
              kind: r.kind,
            },
            "purge",
          )) === true,
      );
      const { box, ...fence } = r;
      put({ ...fence, state: "purged" });
    });
  }
  return Object.freeze({ render, transcribe, model, review, purge });
}
