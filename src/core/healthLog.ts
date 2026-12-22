// What the package saw while it ran, for the checks in `@absolutejs/voice/health`:
// speech recognition and speech output outcomes, assistant turns, calls that
// completed or failed, sockets that could not start a session, carrier
// signatures, session-store writes, deliveries and quota refusals.
//
// The log is per process and lives on `globalThis` under a registered symbol.
// The build bundles each entry point (`@absolutejs/voice`, `/telephony/*`, …)
// with its own copy of this module; a module-level variable would give each
// entry a separate log, and a check imported from one entry would never see
// a session run from another.

export type VoiceHealthSeries =
  | "calls"
  | "deliveries"
  | "quota"
  | "replies"
  | "session_setup"
  | "session_store"
  | "speech_input"
  | "speech_output"
  | "telephony";

/** What a failure says about the app's setup. `credentials` (a refused or
 *  revoked key) and `allowance` (credit or quota used up) last until someone
 *  fixes them, so they fail a check at once; the others count in a row. */
export type VoiceFailureKind =
  | "allowance"
  | "busy"
  | "credentials"
  | "down"
  | "error"
  | "refused"
  | "timeout";

/** A plain property an adapter may set on the errors it raises, naming the
 *  kind of failure. Adapters set it on their own errors without importing
 *  anything; voice versions without it ignore it. */
export type VoiceFailureHint = { voiceFailure?: VoiceFailureKind };

const FAILURE_KINDS: readonly VoiceFailureKind[] = [
  "allowance",
  "busy",
  "credentials",
  "down",
  "error",
  "refused",
  "timeout",
];
/* How far down an error's `cause` chain the hint is looked for. */
const MAX_CAUSE_DEPTH = 5;

const isFailureKind = (value: unknown): value is VoiceFailureKind =>
  FAILURE_KINDS.some((kind) => kind === value);

/** The kind an error names through `voiceFailure`, on itself or a cause. */
export const voiceFailureKind = (error: unknown) => {
  let current: unknown = error;
  for (
    let depth = 0;
    depth < MAX_CAUSE_DEPTH && current instanceof Object;
    depth += 1
  ) {
    const hint: unknown = Reflect.get(current, "voiceFailure");
    if (isFailureKind(hint)) return hint;
    current = Reflect.get(current, "cause");
  }

  return undefined;
};

export type VoiceHealthEvent = {
  at: number;
  /** False only for a failure that counts against the series' health. */
  ok: boolean;
  /** What happened: "success", "open-failed", "error", "deaf", "rejected", … */
  kind: string;
  /** What the failure says about the app's setup, when the error named it. */
  failure?: VoiceFailureKind;
  error?: string;
  /** Extra facts the check shows, e.g. the carrier or the adapter kind. */
  detail?: Record<string, string>;
};

type VoiceHealthLog = {
  series: Map<VoiceHealthSeries, VoiceHealthEvent[]>;
  /** By series and provider. */
  lastSuccess: Map<string, number>;
};

const RETENTION_MS = 60 * 60_000;
const MAX_EVENTS = 500;
const MAX_ERROR_LENGTH = 300;
/* A stream reports success on every transcript or audio chunk; one entry per
 * second per series is evidence enough and keeps failures from being pushed
 * out of the log by chatter. */
const SUCCESS_SPACING_MS = 1_000;
const STATE = Symbol.for("@absolutejs/voice/health-log");

const isLog = (value: unknown): value is VoiceHealthLog =>
  value instanceof Object &&
  Reflect.get(value, "series") instanceof Map &&
  Reflect.get(value, "lastSuccess") instanceof Map;

const sharedLog = () => {
  const existing: unknown = Reflect.get(globalThis, STATE);
  if (isLog(existing)) return existing;
  const fresh: VoiceHealthLog = { lastSuccess: new Map(), series: new Map() };
  Reflect.set(globalThis, STATE, fresh);

  return fresh;
};

const log = sharedLog();

/* Successes are spaced per provider, so a busy provider's chatter can't hide
 * another's first success after a failure. */
const successKey = (
  series: VoiceHealthSeries,
  detail?: Record<string, string>,
) => `${series}:${detail?.provider ?? ""}`;

/** The error's message, short enough to show on a dashboard. */
export const describeVoiceError = (error: unknown) => {
  let message = "unknown error";
  if (error instanceof Error) ({ message } = error);
  else if (typeof error === "string") message = error;

  return message.length > MAX_ERROR_LENGTH
    ? `${message.slice(0, MAX_ERROR_LENGTH - 3)}...`
    : message;
};

const append = (series: VoiceHealthSeries, event: VoiceHealthEvent) => {
  const events = log.series.get(series) ?? [];
  events.push(event);
  const oldest = event.at - RETENTION_MS;
  const kept = events.filter((entry) => entry.at >= oldest).slice(-MAX_EVENTS);
  log.series.set(series, kept);
};

/** Something worked: a transcript arrived, audio went out, a call ended well. */
export const clearVoiceHealthLog = () => {
  log.series.clear();
  log.lastSuccess.clear();
};
export const recordVoiceFailure = (
  series: VoiceHealthSeries,
  kind: string,
  error?: unknown,
  detail?: Record<string, string>,
  when = Date.now(),
) => {
  // The first success after a failure must be kept however soon it comes, or
  // scattered failures on a busy app would read as failures in a row.
  log.lastSuccess.delete(successKey(series, detail));
  const failure = voiceFailureKind(error);
  append(series, {
    at: when,
    kind,
    ok: false,
    ...(failure && { failure }),
    ...(error !== undefined && { error: describeVoiceError(error) }),
    ...(detail && { detail }),
  });
};
export const recordVoiceNotice = (
  series: VoiceHealthSeries,
  kind: string,
  detail?: Record<string, string>,
  when = Date.now(),
) => append(series, { at: when, kind, ok: true, ...(detail && { detail }) });
export const recordVoiceSuccess = (
  series: VoiceHealthSeries,
  detail?: Record<string, string>,
  when = Date.now(),
) => {
  const key = successKey(series, detail);
  const last = log.lastSuccess.get(key);
  if (last !== undefined && when - last < SUCCESS_SPACING_MS) return;
  log.lastSuccess.set(key, when);
  append(series, {
    at: when,
    kind: "success",
    ok: true,
    ...(detail && { detail }),
  });
};
export const voiceHealthEvents = (series: VoiceHealthSeries) =>
  log.series.get(series) ?? [];

type WatchableStore = {
  get: (id: string) => Promise<unknown>;
  getOrCreate: (id: string) => Promise<unknown>;
  set: (id: string, value: never) => Promise<void>;
};

const watched = new WeakSet<object>();

/** The same store, with each read and write's outcome recorded: every store
 *  a session uses goes through here, whatever it is backed by. */
export const watchVoiceSessionStore = <TStore extends WatchableStore>(
  store: TStore,
) => {
  if (watched.has(store)) return store;
  const observe =
    <TArgs extends unknown[], TResult>(
      operation: string,
      call: (...args: TArgs) => Promise<TResult>,
    ) =>
    async (...args: TArgs) => {
      try {
        const result = await call(...args);
        recordVoiceSuccess("session_store");

        return result;
      } catch (error) {
        recordVoiceFailure("session_store", `${operation}-failed`, error);
        throw error;
      }
    };
  const wrapped: TStore = {
    ...store,
    get: observe("read", store.get.bind(store)),
    getOrCreate: observe("read", store.getOrCreate.bind(store)),
    set: observe("write", store.set.bind(store)),
  };
  watched.add(wrapped);

  return wrapped;
};
