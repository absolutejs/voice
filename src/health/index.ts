/**
 * `@absolutejs/voice/health` — the voice package's own health checks, for
 * `@absolutejs/health`. Each check is described, so a status page can import
 * it: what it is called, what a failure means for the people using the app,
 * and whether the public sees it.
 *
 *   const checker = createHealthChecker({ checks: createVoiceHealthChecks() });
 *
 * Nothing to wire: every voice session, carrier webhook, session-store write,
 * delivery and quota decision is recorded as it happens, whichever entry point
 * it was imported from. Quiet is never broken: a process that has had no calls
 * has no evidence against it and passes. A check fails on what happened: a
 * speech provider that keeps failing, calls that keep failing, a store that
 * keeps refusing writes, a carrier whose every request fails its signature.
 */
import type {
  CheckResult,
  HealthCheckDefinition,
  HealthDescription,
  HealthStatus,
} from "@absolutejs/health";
import {
  voiceHealthEvents,
  type VoiceHealthEvent,
  type VoiceHealthSeries,
} from "../core/healthLog";

export {
  clearVoiceHealthLog,
  type VoiceFailureHint,
  type VoiceFailureKind,
  type VoiceHealthEvent,
} from "../core/healthLog";

export type VoiceHealthCheckName =
  | "voice_speech_input"
  | "voice_speech_output"
  | "voice_replies"
  | "voice_calls"
  | "voice_session_setup"
  | "voice_session_store"
  | "voice_telephony"
  | "voice_deliveries"
  | "voice_quota";

export type VoiceHealthOptions = {
  /** Suggested status page heading for the public checks. */
  group?: string;
  /** The window failures are counted over. Default 5 min. */
  windowMs?: number;
  /** Failures in a row, with no success between, that fail a check. Default 3. */
  failAfter?: number;
  /** After the checks are created, how long a failing check passes (with
   *  `observed.wouldBe`). Default 2 min. */
  graceMs?: number;
  /** Leave out checks for parts the app doesn't use, e.g. `voice_telephony`
   *  for a browser-only app. A check with no evidence passes anyway. */
  exclude?: readonly VoiceHealthCheckName[];
  /** Per check: change its title, impact, audience, group or summary. */
  describe?: Partial<Record<VoiceHealthCheckName, Partial<HealthDescription>>>;
  /** Clock, for tests. */
  now?: () => number;
};

const SOURCE = "@absolutejs/voice";
const MINUTE = 60_000;
const DEFAULT_WINDOW_MS = 5 * MINUTE;
const DEFAULT_GRACE_MS = 2 * MINUTE;
const DEFAULT_FAIL_AFTER = 3;

const verdict = (
  status: HealthStatus,
  message: string,
  observed?: Record<string, unknown>,
): CheckResult => ({ message, status, ...(observed && { observed }) });

/** Counted failures since the last success, newest last. */
const failuresInRow = (events: readonly VoiceHealthEvent[]) => {
  let count = 0;
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index];
    if (event?.kind === "success") break;
    if (event && !event.ok) count += 1;
  }

  return count;
};

const plural = (count: number, word: string) =>
  `${count} ${word}${count === 1 ? "" : "s"}`;

/** The newest failure's words, for the message a status page quotes. */
const lastError = (events: readonly VoiceHealthEvent[]) => {
  const failure = events.findLast((event) => !event.ok);

  return failure?.error ? `: ${failure.error}` : "";
};

type SeriesCheck = {
  series: VoiceHealthSeries;
  /** What failed, in a sentence: "Speech recognition failed". */
  failed: string;
  /** What working looks like, in a sentence. */
  working: string;
  /** The word for one failure: "error", "call", "write". */
  unit: string;
  /** The events to judge; default the series' events in the window. */
  events?: readonly VoiceHealthEvent[];
};

/* Kinds that last until someone fixes them: a refused key, used-up credit. */
const LASTING: ReadonlySet<string> = new Set(["allowance", "credentials"]);
const LASTING_REASON: Record<string, string> = {
  allowance: "its credit or quota is used up",
  credentials: "it refuses the app's credentials",
};
const RANK: Record<HealthStatus, number> = { fail: 2, pass: 0, warn: 1 };

export const createVoiceHealthChecks = (options: VoiceHealthOptions = {}) => {
  const now = options.now ?? Date.now;
  const createdAt = now();
  const windowMs = options.windowMs ?? DEFAULT_WINDOW_MS;
  const failAfter = options.failAfter ?? DEFAULT_FAIL_AFTER;
  const graceMs = options.graceMs ?? DEFAULT_GRACE_MS;
  const excluded = new Set(options.exclude ?? []);
  const minutes = `${windowMs / MINUTE} min`;
  const inWindow = (series: VoiceHealthSeries) =>
    voiceHealthEvents(series).filter((event) => event.at >= now() - windowMs);

  /* A fresh process can't know yet: it reports what it would say, and
   * passes, until the grace period is over. */
  const graced = (result: CheckResult) =>
    result.status !== "pass" && now() - createdAt < graceMs
      ? verdict("pass", `Starting: ${result.message}`, {
          ...result.observed,
          wouldBe: result.status,
        })
      : result;

  const checks: HealthCheckDefinition[] = [];
  const add = (
    name: VoiceHealthCheckName,
    description: HealthDescription,
    check: () => CheckResult,
  ) => {
    if (excluded.has(name)) return;
    checks.push({
      describe: {
        ...(options.group &&
          description.audience === "public" && { group: options.group }),
        ...description,
        ...options.describe?.[name],
        source:
          options.describe?.[name]?.source ?? description.source ?? SOURCE,
      },
      kind: "readiness",
      name,
      check: async () => graced(check()),
    });
  };

  /* The shape most voice checks share: fail on `failAfter` failures with no
   * success between, warn on failures that successes still outnumber. */
  const seriesVerdict = ({
    failed,
    series,
    unit,
    working,
    events: given,
  }: SeriesCheck) => {
    const events = given ?? inWindow(series);
    const failures = events.filter((event) => !event.ok);
    const successes = events.filter((event) => event.kind === "success");
    const observed: {
      failures: number;
      failuresInRow: number;
      successes: number;
      windowMs: number;
    } = {
      failures: failures.length,
      failuresInRow: failuresInRow(events),
      successes: successes.length,
      windowMs,
    };
    if (failures.length === 0) return verdict("pass", working, observed);
    const newest = events.at(events.length - 1);
    if (newest && !newest.ok && newest.failure && LASTING.has(newest.failure))
      return verdict(
        "fail",
        `${failed}: ${LASTING_REASON[newest.failure]}${lastError(events)}`,
        observed,
      );
    if (observed.failuresInRow >= failAfter)
      return verdict(
        "fail",
        `${failed}: ${plural(observed.failuresInRow, unit)} in a row${lastError(events)}`,
        observed,
      );

    return verdict(
      "warn",
      `${failed} ${plural(failures.length, "time")} in the last ${minutes}${lastError(events)}`,
      observed,
    );
  };

  /* Each speech provider judged by itself, so one that keeps failing can't
   * hide behind another that works. Adapters that don't name themselves are
   * judged together. */
  const providerVerdict = (check: SeriesCheck) => {
    const groups = Map.groupBy(
      inWindow(check.series),
      (event) => event.detail?.provider ?? "",
    );
    // Nothing named itself: judge the series as before.
    if (groups.size === 0 || (groups.size === 1 && groups.has("")))
      return seriesVerdict(check);
    const judged = [...groups].map(([provider, events]) => ({
      name: provider || "unnamed",
      result: seriesVerdict({ ...check, events }),
    }));
    const providers = Object.fromEntries(
      judged.map(({ name, result }) => [name, result.status]),
    );
    const [worst] = judged.toSorted(
      (left, right) => RANK[right.result.status] - RANK[left.result.status],
    );
    if (!worst || worst.result.status === "pass")
      return verdict("pass", check.working, { providers });

    return verdict(
      worst.result.status,
      (worst.result.message ?? check.failed).replace(
        check.failed,
        `${check.failed} (${worst.name})`,
      ),
      { ...worst.result.observed, providers },
    );
  };

  add(
    "voice_speech_input",
    {
      audience: "public",
      impact: "partial_outage",
      summary:
        "What people say isn't turned into text: the speech recognition provider fails, stops hearing, or refuses to start.",
      title: "Voice input",
    },
    () =>
      providerVerdict({
        failed: "Speech recognition failed",
        series: "speech_input",
        unit: "failure",
        working: "Speech recognition is hearing callers",
      }),
  );

  add(
    "voice_speech_output",
    {
      audience: "public",
      impact: "partial_outage",
      summary:
        "Replies aren't spoken: the speech provider fails to start or to send audio.",
      title: "Spoken replies",
    },
    () =>
      providerVerdict({
        failed: "Speech output failed",
        series: "speech_output",
        unit: "failure",
        working: "Replies are being spoken",
      }),
  );

  add(
    "voice_replies",
    {
      audience: "public",
      impact: "partial_outage",
      summary:
        "The assistant doesn't answer: the app's turn handler or its model fails, and callers hear the fallback acknowledgement.",
      title: "Voice assistant replies",
    },
    () =>
      seriesVerdict({
        failed: "Assistant turns failed",
        series: "replies",
        unit: "turn",
        working: "The assistant is answering",
      }),
  );

  add(
    "voice_calls",
    {
      audience: "public",
      impact: "major_outage",
      summary: "Voice calls and sessions end in failure instead of completing.",
      title: "Voice calls",
    },
    () =>
      seriesVerdict({
        failed: "Calls failed",
        series: "calls",
        unit: "call",
        working: "Calls are completing",
      }),
  );

  add(
    "voice_session_setup",
    {
      audience: "team",
      impact: "partial_outage",
      summary:
        "A connection that was allowed in couldn't start its voice session. Refused sign-ins are counted, never failed.",
      title: "Voice session setup",
    },
    () => {
      const result = seriesVerdict({
        failed: "Voice sessions failed to start",
        series: "session_setup",
        unit: "session",
        working: "Voice sessions are starting",
      });
      const refused = inWindow("session_setup").filter(
        (event) => event.kind === "refused",
      ).length;

      return { ...result, observed: { ...result.observed, refused } };
    },
  );

  add(
    "voice_session_store",
    {
      audience: "team",
      impact: "major_outage",
      summary:
        "Call state isn't being saved: the session store refuses writes, so transcripts and history are lost.",
      title: "Voice session store",
    },
    () =>
      seriesVerdict({
        failed: "Session store writes failed",
        series: "session_store",
        unit: "write",
        working: "Session state is being saved",
      }),
  );

  add(
    "voice_telephony",
    {
      audience: "team",
      impact: "partial_outage",
      summary:
        "The carrier's requests fail signature verification. A few among accepted ones is noise from the internet; nothing but rejections means the signing secret or public URL is wrong and calls can't connect.",
      title: "Phone carrier webhooks",
    },
    () => {
      const events = inWindow("telephony");
      const rejected = events.filter((event) => !event.ok);
      const accepted = events.filter((event) => event.kind === "success");
      const observed: {
        accepted: number;
        rejected: number;
        rejectedInRow: number;
        windowMs: number;
      } = {
        accepted: accepted.length,
        rejected: rejected.length,
        rejectedInRow: failuresInRow(events),
        windowMs,
      };
      if (rejected.length === 0)
        return verdict("pass", "Carrier requests are verified", observed);
      const carrier = rejected.at(-1)?.detail?.["carrier"] ?? "carrier";
      if (observed.rejectedInRow >= failAfter)
        return verdict(
          "fail",
          `Every recent ${carrier} request failed its signature (${plural(observed.rejectedInRow, "request")} in a row): check the signing secret and the public URL`,
          observed,
        );

      return verdict(
        "warn",
        `${plural(rejected.length, "request")} failed signature verification in the last ${minutes}`,
        observed,
      );
    },
  );

  add(
    "voice_deliveries",
    {
      audience: "team",
      impact: "degraded",
      summary:
        "Audit, trace and handoff deliveries to their sinks are failing; they retry, then dead-letter.",
      title: "Voice deliveries",
    },
    () =>
      seriesVerdict({
        failed: "Deliveries failed",
        series: "deliveries",
        unit: "delivery",
        working: "Deliveries are going out",
      }),
  );

  add(
    "voice_quota",
    {
      audience: "team",
      impact: "degraded",
      summary:
        "Calls are being turned away by the call quota. A limit doing its job warns; it never fails.",
      title: "Voice call quota",
    },
    () => {
      const refused = inWindow("quota").filter(
        (event) => event.kind === "rejected",
      );
      const observed: { refused: number; windowMs: number } = {
        refused: refused.length,
        windowMs,
      };
      if (refused.length === 0)
        return verdict("pass", "No calls turned away by the quota", observed);
      const reason = refused.at(-1)?.detail?.["reason"];

      return verdict(
        "warn",
        `${plural(refused.length, "call")} turned away by the quota in the last ${minutes}${reason ? ` (${reason})` : ""}`,
        observed,
      );
    },
  );

  return checks;
};
