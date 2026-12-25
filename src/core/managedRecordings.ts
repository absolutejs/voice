import type { SQL } from "bun";
import { createHash } from "node:crypto";
import type { AudioFormat } from "./types";
import type { VoiceRecordingChannel as Channel } from "./recordingStore";
import { DEFAULT_VOICE_REDACTION_PATTERNS } from "./redaction";

export type RecordingScope = {
  tenant: string;
  session: string;
  actor: string;
  purpose: string;
  consent: string;
  expires: number;
};
export type RecordingTrack = {
  channel: Channel;
  format: AudioFormat;
  pcm: Uint8Array;
};
type Span = { start: number; end: number };
export type RecordingPlan = {
  channel: Channel;
  digest: string;
  coverage: (Span & ({ kind: "silence" } | { kind: "speech"; text: string }))[];
  mask: Span[];
};
type Review = { operator: string; evidence: string; reason: string };
type Action =
  | "begin"
  | "commit"
  | "inspect"
  | "export"
  | "withdraw"
  | "adopt"
  | "quarantine";
type Tx = import("bun").TransactionSQL;
export interface RecordingHost {
  db: SQL;
  maxRetentionMs: number;
  identity(): Promise<RecordingScope>;
  authorize(
    tx: Tx,
    scope: RecordingScope,
    action: Action,
    detail: unknown,
  ): Promise<boolean>;
  verifyCoverage(
    scope: RecordingScope,
    plan: RecordingPlan,
    binding: string,
  ): Promise<boolean>;
  review(
    scope: RecordingScope,
    action: "export" | "adopt" | "quarantine",
    binding: string,
    proof: Review,
  ): Promise<boolean>;
  codec: {
    seal(context: string, pcm: Uint8Array): Promise<string>;
    open(context: string, sealed: string): Promise<Uint8Array>;
  };
  captureAllowed(scope: RecordingScope, channel: Channel): boolean;
}
export const recordingDDL = `
CREATE TABLE IF NOT EXISTS voice_captures_v1(
 id text PRIMARY KEY, binding text NOT NULL, expires bigint NOT NULL, state text NOT NULL,
 tracks text, CHECK((state='ready')=(tracks IS NOT NULL)));
CREATE INDEX IF NOT EXISTS voice_captures_expiry_v1 ON voice_captures_v1(expires) WHERE state IN ('ready','capturing');
CREATE TABLE IF NOT EXISTS voice_capture_audit_v1(
 seq bigserial PRIMARY KEY,id text NOT NULL,occurred_at timestamptz NOT NULL DEFAULT clock_timestamp(),action text NOT NULL,evidence text NOT NULL)`;
const hash = (x: unknown) =>
  createHash("sha256").update(JSON.stringify(x)).digest("hex");
const digest = (pcm: Uint8Array) =>
  createHash("sha256").update(pcm).digest("hex");
function check(v: unknown): asserts v {
  if (!v) throw Error("Recording unavailable");
}
const id = (s: RecordingScope) => hash([s.tenant, s.session]);
const binding = (s: RecordingScope) =>
  hash([id(s), s.actor, s.purpose, s.consent, s.expires]);
const token = (s: unknown) =>
  typeof s === "string" && /^[a-zA-Z0-9_./:-]{1,200}$/.test(s);
function scope(raw: RecordingScope) {
  const { tenant, session, actor, purpose, consent, expires } = raw;
  check(
    [tenant, session, actor, purpose, consent].every(token) &&
      Number.isSafeInteger(expires),
  );
  return { tenant, session, actor, purpose, consent, expires };
}
const validChannel = (c: Channel) => c === "user" || c === "assistant";
const maximum = 50 * 1024 * 1024;
function describe(t: RecordingTrack) {
  const { format: f, channel: c, pcm } = t;
  check(
    validChannel(c) &&
      pcm instanceof Uint8Array &&
      pcm.length > 0 &&
      pcm.length <= maximum &&
      f.container === "raw" &&
      f.encoding === "pcm_s16le" &&
      [1, 2].includes(f.channels) &&
      pcm.length % (2 * f.channels) === 0 &&
      Number.isSafeInteger(f.sampleRateHz) &&
      f.sampleRateHz >= 1 &&
      f.sampleRateHz <= 384000,
  );
  return {
    channel: c,
    channels: f.channels,
    sampleRateHz: f.sampleRateHz,
    frames: pcm.length / (2 * f.channels),
    digest: digest(pcm),
  };
}
type TrackInfo = ReturnType<typeof describe>;
type Stored = TrackInfo & { sealed: string };
function context(s: RecordingScope, t: TrackInfo) {
  return hash([
    binding(s),
    t.channel,
    t.channels,
    t.sampleRateHz,
    t.frames,
    t.digest,
  ]);
}
function list(tracks: RecordingTrack[]) {
  check(
    tracks.length > 0 &&
      tracks.length <= 2 &&
      new Set(tracks.map((t) => t.channel)).size === tracks.length,
  );
  return tracks.map(describe);
}
const copy = structuredClone;
function proof(p: Review) {
  check(
    token(p.operator) &&
      token(p.evidence) &&
      typeof p.reason === "string" &&
      p.reason.trim() &&
      p.reason.length <= 512,
  );
  return hash([p.operator, p.evidence, p.reason]);
}
async function safe<T>(f: () => Promise<T>) {
  try {
    return await f();
  } catch {
    throw Error("Recording unavailable");
  }
}
const patterns = DEFAULT_VOICE_REDACTION_PATTERNS.map(
  (p) => new RegExp(p.regex.source, "g"),
);
function redacted(p: RecordingPlan, track: TrackInfo, raw: Uint8Array) {
  check(
    p.digest === track.digest &&
      p.channel === track.channel &&
      Array.isArray(p.coverage) &&
      Array.isArray(p.mask) &&
      p.coverage.length <= 20000 &&
      p.mask.length <= 20000,
  );
  let end = 0,
    total = 0;
  const spans: Span[] = [];
  const text: { start: number; end: number; text: string }[] = [];
  function validate(x: Span) {
    check(
      Number.isSafeInteger(x.start) &&
        Number.isSafeInteger(x.end) &&
        x.start >= 0 &&
        x.end > x.start &&
        x.end <= track.frames,
    );
  }
  for (const part of p.coverage) {
    validate(part);
    check(part.start === end);
    end = part.end;
    if (part.kind === "silence") {
      check(!("text" in part));
      spans.push(part);
      continue;
    }
    check(
      part.kind === "speech" &&
        typeof part.text === "string" &&
        part.text.trim() &&
        part.text.length <= 4096,
    );
    total += part.text.length;
    check(total <= 131072);
    text.push(part);
  }
  check(end === track.frames);
  for (const x of p.mask) {
    validate(x);
    spans.push(x);
  }
  // Scan both joined token fragments and space-separated speech. Mute each overlapping segment.
  for (const separator of ["", " "]) {
    let joined = "";
    const offsets = text.map((t) => {
      if (joined) joined += separator;
      const from = joined.length;
      joined += t.text;
      return { from, to: joined.length, t };
    });
    for (const re of patterns) {
      let i = 0;
      for (const m of joined.matchAll(re)) {
        const at = m.index!;
        while (i < offsets.length && offsets[i]!.to <= at) i++;
        for (
          let j = i;
          j < offsets.length && offsets[j]!.from < at + m[0].length;
          j++
        )
          spans.push(offsets[j]!.t);
      }
    }
  }
  const out = Uint8Array.from(raw),
    stride = track.channels * 2;
  let until = 0;
  for (const x of spans.sort((a, b) => a.start - b.start)) {
    if (x.end > until)
      out.fill(0, Math.max(x.start, until) * stride, x.end * stride);
    until = Math.max(until, x.end);
  }
  return out;
}
type Capture = {
  signal: AbortSignal;
  expires: number;
  channels: Channel[];
  check: (c: Channel) => boolean;
  finish: (tracks: RecordingTrack[]) => Promise<void>;
  fail: () => Promise<void>;
};
export type RecordingPermit = { readonly managed: true };
const permits = new WeakMap<RecordingPermit, Capture & { session: string }>();
export function takeRecordingPermit(
  key: RecordingPermit,
  session: string,
): Capture {
  const permit = permits.get(key);
  check(permit && permit.session === session);
  permits.delete(key);
  return permit;
}
export function managedVoiceRecordings(h: RecordingHost) {
  const live = new Map<
    string,
    { revoke: AbortController; signal: AbortSignal; expires: number }
  >();
  const retention = h.maxRetentionMs;
  check(
    Number.isSafeInteger(retention) &&
      retention > 0 &&
      retention <= 365 * 86400000,
  );
  async function who() {
    return scope(await h.identity());
  }
  function current(s: RecordingScope) {
    const now = Date.now();
    check(
      !live.get(binding(s))?.signal.aborted &&
        s.expires > now &&
        s.expires - now <= retention,
    );
  }
  async function gate(tx: Tx, s: RecordingScope, a: Action, d: unknown) {
    check(
      (await h.authorize(tx, copy(s), a, copy(d))) === true &&
        binding(await who()) === binding(s),
    );
    if (a !== "withdraw" && a !== "quarantine") {
      const [clock] =
        await tx`SELECT extract(epoch from clock_timestamp())*1000 < ${s.expires}::bigint AS ok`;
      check(clock?.ok === true);
      current(s);
    }
  }
  async function event(tx: Tx, s: RecordingScope, a: string, evidence: string) {
    await tx`INSERT INTO voice_capture_audit_v1(id,action,evidence) VALUES(${id(s)},${a},${evidence})`;
  }
  async function create(tx: Tx, s: RecordingScope, state: string) {
    await tx`INSERT INTO voice_captures_v1(id,binding,expires,state) VALUES (${id(s)},${binding(s)},${s.expires},${state})`;
  }
  async function lock(tx: Tx, s: RecordingScope, state: string) {
    const [row] =
      await tx`SELECT * FROM voice_captures_v1 WHERE id=${id(s)} FOR UPDATE`;
    check(
      row &&
        row.binding === binding(s) &&
        row.state === state &&
        Number(row.expires) === s.expires,
    );
    return (row.tracks ? JSON.parse(row.tracks) : []) as Stored[];
  }
  async function save(
    s: RecordingScope,
    tracks: RecordingTrack[],
    legacy?: { capturedAt: number; review: Review },
    signal?: AbortSignal,
  ) {
    const info = list(tracks);
    const action = legacy ? "adopt" : "commit";
    const ref = hash([binding(s), info, legacy?.capturedAt]);
    if (legacy) {
      check(
        Number.isSafeInteger(legacy.capturedAt) &&
          legacy.capturedAt > 0 &&
          legacy.capturedAt <= Date.now() &&
          s.expires - legacy.capturedAt <= retention,
      );
      proof(legacy.review);
      check(
        (await h.review(copy(s), "adopt", ref, copy(legacy.review))) === true,
      );
    }
    await h.db.begin(async (tx) => {
      if (legacy) await create(tx, s, "capturing");
      await lock(tx, s, "capturing");
      await gate(tx, s, action, { info, ref });
      const values: Stored[] = [];
      for (const [i, t] of tracks.entries()) {
        const x = info[i]!,
          ctx = context(s, x);
        const sealed = await h.codec.seal(ctx, Uint8Array.from(t.pcm));
        check(
          typeof sealed === "string" &&
            sealed.length > 0 &&
            sealed.length <= maximum * 2 &&
            sealed !== Buffer.from(t.pcm).toString("base64"),
        );
        const test = await h.codec.open(ctx, sealed);
        check(digest(test) === x.digest);
        test.fill(0);
        values.push({ ...x, sealed });
      }
      await event(
        tx,
        s,
        action,
        legacy ? hash([ref, proof(legacy.review)]) : ref,
      );
      await gate(tx, s, action, { info, ref });
      check(!signal?.aborted);
      const [w] =
        await tx`UPDATE voice_captures_v1 SET tracks=${JSON.stringify(values)},state='ready' WHERE id=${id(s)} AND expires>extract(epoch from clock_timestamp())*1000 RETURNING id`;
      check(w && !signal?.aborted);
      current(s);
    });
  }
  async function purge(s: RecordingScope, failed: boolean) {
    await h.db.begin(async (tx) => {
      if (!failed) await gate(tx, s, "withdraw", {});
      const [r] =
        await tx`UPDATE voice_captures_v1 SET tracks=null,state='purged' WHERE id=${id(s)} AND binding=${binding(s)} AND state IN ('capturing','ready') RETURNING id`;
      if (r)
        await event(tx, s, failed ? "capture-failed" : "withdraw", binding(s));
      else if (!failed) await lock(tx, s, "purged");
    });
  }
  return {
    begin: (channels: Channel[], signal: AbortSignal) =>
      safe(async () => {
        const selected = copy(channels);
        check(Array.isArray(selected));
        check(
          selected.length > 0 &&
            selected.length <= 2 &&
            new Set(selected).size === selected.length &&
            selected.every(validChannel) &&
            signal instanceof AbortSignal &&
            !signal.aborted,
        );
        const s = await who();
        await h.db.begin(async (tx) => {
          await create(tx, s, "capturing");
          await event(tx, s, "begin", hash([binding(s), selected]));
          await gate(tx, s, "begin", selected);
          check(!signal.aborted);
        });
        const permit = { managed: true } as const;
        const revoke = new AbortController();
        signal = AbortSignal.any([revoke.signal, signal]);
        live.set(binding(s), { revoke, signal, expires: s.expires });

        const allowed = (c: Channel) => {
          try {
            current(s);
            return (
              !signal.aborted &&
              selected.includes(c) &&
              h.captureAllowed(copy(s), c) === true
            );
          } catch {
            return false;
          }
        };
        const forget = () => {
          live.delete(binding(s));
          signal.removeEventListener("abort", onAbort);
        };
        const fail = () => {
          return safe(async () => {
            await purge(s, true);
            forget();
          });
        };
        const onAbort = () => {
          void fail().catch(() => {});
        };
        signal.addEventListener("abort", onAbort, { once: true });
        if (signal.aborted) {
          await fail();
          throw Error();
        }
        permits.set(permit, {
          signal,
          expires: s.expires,
          session: s.session,
          channels: selected,
          check: allowed,
          fail,
          finish: (tracks) =>
            safe(async () => {
              check(
                selected.every(allowed) &&
                  tracks.length === selected.length &&
                  tracks.every((t) => selected.includes(t.channel)),
              );
              await save(s, tracks, undefined, signal);
              check(!signal.aborted);
            }),
        });
        return permit;
      }),
    withdraw: () =>
      safe(async () => {
        const s = await who();
        await purge(s, false);
        live.get(binding(s))?.revoke.abort();
        live.delete(binding(s));
      }),
    expire: (): Promise<number> =>
      safe(async () => {
        for (const [k, item] of live)
          if (item.expires <= Date.now()) {
            live.delete(k);
            item.revoke.abort();
          }
        return h.db.begin(async (tx) => {
          const rows =
            await tx`WITH due AS (SELECT id FROM voice_captures_v1 WHERE expires<=extract(epoch from clock_timestamp())*1000 AND state IN ('capturing','ready') ORDER BY expires LIMIT 100 FOR UPDATE SKIP LOCKED), gone AS (UPDATE voice_captures_v1 SET tracks=null,state='purged' WHERE id IN (SELECT id FROM due) RETURNING id,binding) INSERT INTO voice_capture_audit_v1(id,action,evidence) SELECT id,'expired',binding FROM gone RETURNING seq`;
          return rows.length;
        });
      }),
    quarantine: (review: Review) =>
      safe(async () => {
        const r = copy(review),
          s = await who(),
          ref = proof(r);
        check((await h.review(copy(s), "quarantine", binding(s), r)) === true);
        await h.db.begin(async (tx) => {
          await gate(tx, s, "quarantine", {});
          await create(tx, s, "quarantined");
          await event(tx, s, "quarantined", ref);
        });
      }),
    adopt: (input: RecordingTrack[], capturedAt: number, review: Review) =>
      safe(async () => {
        const tracks = copy(input),
          r = copy(review);
        await save(await who(), tracks, { review: r, capturedAt });
      }),
    inspect: () =>
      safe(async () => {
        const s = await who();
        return h.db.begin(async (tx) => {
          await gate(tx, s, "inspect", {});
          const tracks = await lock(tx, s, "ready");
          const info = tracks.map(({ sealed, ...v }) => v);
          await gate(tx, s, "inspect", info);
          return info;
        });
      }),
    exportRedacted: (input: RecordingPlan, review: Review) =>
      safe(async () => {
        const plan = copy(input),
          r = copy(review),
          evidence = proof(r),
          s = await who();
        const output = await h.db.begin(async (tx) => {
          await gate(tx, s, "export", plan);
          const track = (await lock(tx, s, "ready")).find(
            (x) => x.channel === plan.channel,
          );
          check(track && track.digest === plan.digest);
          const { sealed, ...info } = track;
          const ctx = context(s, info);
          const ref = hash([ctx, plan]);
          check((await h.verifyCoverage(copy(s), copy(plan), ref)) === true);
          const pcm = await h.codec.open(ctx, sealed);
          try {
            check(
              pcm.length === track.frames * track.channels * 2 &&
                digest(pcm) === plan.digest,
            );
            const bytes = redacted(plan, info, pcm);
            const approval = hash([ref, digest(bytes)]);
            check(
              (await h.review(copy(s), "export", approval, copy(r))) === true,
            );
            await event(tx, s, "export", hash([approval, evidence]));
            await gate(tx, s, "export", { approval, info });
            return { bytes, info };
          } finally {
            pcm.fill(0);
          }
        });
        current(s);
        return output;
      }),
  };
}
