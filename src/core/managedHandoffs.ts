import type {
  DiagnosticLedger,
  DiagnosticAuthority,
  DiagnosticScope,
} from "./managedDiagnostics";
import {
  workflowCheck as check,
  workflowHash as hash,
  workflowRef as ref,
  type WorkflowReview,
} from "./workflows";
export type HandoffPlan = {
  key: string;
  provider: string;
  call: string;
  consent: string;
  destination: string;
  registration: string;
  reservation: string;
  maximumMicros: number;
  deadline: number;
  mode: "cold" | "warm" | "escalate";
  operator?: string;
  from?: string;
  notifications: string[];
};
export type HandoffStep =
  | "redirect"
  | "joinCaller"
  | "joinOperator"
  | "invite"
  | "releaseOperator"
  | "notify"
  | "stop";
export type HandoffRequest = {
  scope: DiagnosticScope;
  plan: HandoffPlan;
  binding: string;
  step: HandoffStep;
  route: string;
  grant: string;
  id: string;
  conference?: string;
  child?: string;
  response?: string;
};
export type HandoffProof = {
  attempt: string;
  evidence: string;
  conference?: string;
  child?: string;
  connected?: true;
  failedConnection?: true;
  stopped?: true;
  accepted?: true;
};
type Entry = {
  request: HandoffRequest;
  proof?: HandoffProof;
  excluded?: string;
};
type State = {
  version: number;
  active?: boolean;
  blocked?: boolean;
  plan?: HandoffPlan;
  binding?: string;
  permission?: string;
  cancelled?: boolean;
  settled?: string;
  steps: Record<string, Entry>;
  used: Record<string, string>;
  audit: string[];
  erased?: string;
};
export interface HandoffTransport {
  submit: (
    a: HandoffRequest,
    current: () => Promise<void>,
    signal: AbortSignal,
  ) => Promise<string>;
  lookup: (
    a: HandoffRequest,
    current: () => Promise<void>,
  ) => Promise<HandoffProof>;
}
export interface HandoffHost<T> {
  ledger: DiagnosticLedger<T>;
  codec: DiagnosticAuthority<T>["codec"];
  authorize: (
    tx: T,
    scope: DiagnosticScope,
    action: string,
    detail: unknown,
  ) => Promise<boolean>;
  grant: (tx: T, request: HandoffRequest) => Promise<boolean>;
  coverage: (
    tx: T,
    scope: DiagnosticScope,
    plan: HandoffPlan,
    binding: string,
  ) => Promise<{
    reservation: string;
    binding: string;
    maximumMicros: number;
    deadline: number;
    allLegs: true;
    enforced: true;
  }>;
  review: (
    tx: T,
    scope: DiagnosticScope,
    detail: unknown,
    proof: WorkflowReview,
  ) => Promise<boolean>;
  stopped: (tx: T, request: HandoffRequest) => Promise<boolean>;
  settlement: (
    scope: DiagnosticScope,
    plan: HandoffPlan,
    binding: string,
  ) => Promise<{
    binding: string;
    reservation: string;
    legs: string[];
    allCharges: true;
    final: true;
    actualMicros: number;
    evidence: string;
  }>;
  control: HandoffTransport;
  notification: HandoffTransport;
  termination: HandoffTransport;
}
const stages: Record<HandoffPlan["mode"], HandoffStep[]> = {
  cold: ["redirect"],
  warm: ["joinCaller", "joinOperator", "invite", "releaseOperator"],
  escalate: [],
};
function address(value: string) {
  return typeof value === "string" && /^\+[1-9]\d{7,14}$/.test(value)
    ? value
    : ref(value);
}
function parse(p: HandoffPlan) {
  check(
    Object.hasOwn(stages, p.mode) &&
      Number.isSafeInteger(p.maximumMicros) &&
      p.maximumMicros >= 0 &&
      Number.isSafeInteger(p.deadline) &&
      p.deadline > Date.now(),
  );
  check(Array.isArray(p.notifications) && p.notifications.length <= 16);
  const notifications = Array.from(p.notifications, ref).sort();
  check(new Set(notifications).size === notifications.length);
  check(p.mode !== "escalate" || notifications.length > 0);
  const plan: HandoffPlan = {
    key: ref(p.key),
    provider: ref(p.provider),
    call: ref(p.call),
    consent: ref(p.consent),
    registration: ref(p.registration),
    destination: address(p.destination),
    reservation: ref(p.reservation),
    maximumMicros: p.maximumMicros,
    deadline: p.deadline,
    mode: p.mode,
    notifications,
  };
  if (p.from !== undefined) plan.from = address(p.from);
  if (p.mode === "warm") {
    plan.operator = ref(p.operator!);
    check(plan.call !== plan.operator);
  }
  check(Object.keys(p).every((k) => Object.hasOwn(plan, k)));
  return plan;
}
const permits = new WeakMap<() => Promise<void>, string>();
export function consumeHandoff(
  a: HandoffRequest,
  current: () => Promise<void>,
  read: boolean,
) {
  const token = permits.get(current);
  permits.delete(current);
  check(token === hash(a, read));
}
const running = new Map<string, Set<AbortController>>();
export function managedVoiceHandoffs<T>(host: HandoffHost<T>) {
  const { ledger, codec } = host;
  return (who: DiagnosticScope, provider: string, call: string) => {
    const scope = Object.freeze({
      tenant: ref(who.tenant),
      account: ref(who.account),
      session: ref(who.session),
      actor: ref(who.actor),
      purpose: ref(who.purpose),
      revision: ref(who.revision),
    });
    const key = hash(
      "handoff",
      scope.tenant,
      scope.account,
      ref(provider),
      ref(call),
    );
    const owner = hash(
      scope.tenant,
      scope.account,
      scope.session,
      provider,
      call,
    );
    async function run<R>(
      action: string,
      detail: unknown,
      fn: (s: State, tx: T) => Promise<R>,
      version?: number,
      review?: WorkflowReview,
    ) {
      const info = structuredClone({ action, owner, version, detail });
      const proof = review && {
        reason: ref(review.reason),
        evidence: ref(review.evidence),
      };
      return ledger.transaction(key, async (tx, box, save) => {
        const live = async () =>
          check(await host.authorize(tx, scope, action, structuredClone(info)));
        await live();
        const s: State =
          box === null
            ? { version: 0, steps: {}, used: {}, audit: [] }
            : JSON.parse(await codec.open(key, box));
        check(!s.used.owner || s.used.owner === owner);
        if (version !== undefined)
          check(Number.isSafeInteger(version) && version === s.version);
        if (action === "migrate" || action === "activate") check(!s.active);
        else if (action !== "inspect")
          check(s.active && !s.blocked && !s.erased);
        if (
          ["activate", "migrate", "exclude", "erase", "recover"].includes(
            action,
          )
        )
          check(!!proof && (await host.review(tx, scope, info, proof)));
        const before = JSON.stringify(s);
        const result = await fn(s, tx);
        if (before !== JSON.stringify(s)) {
          s.used.owner = owner;
          s.version++;
          s.audit.push(hash(action, scope, info, proof, Date.now()));
          const clear = JSON.stringify(s);
          check(clear.length < 2000000);
          const sealed = await codec.seal(key, clear);
          check(
            !!sealed &&
              sealed !== clear &&
              (await codec.open(key, sealed)) === clear,
          );
          save(sealed);
        }
        await live();
        return structuredClone(result);
      });
    }
    const slot = (step: HandoffStep, route: string) => hash(step, route);
    const done = (s: State, step: HandoffStep, route = "control") =>
      s.steps[slot(step, route)]?.proof;
    const conference = (s: State) => done(s, "joinCaller")?.conference;
    const child = (s: State) =>
      done(s, "invite")?.child ?? done(s, "redirect")?.child;
    const controlled = (s: State) =>
      stages[s.plan!.mode].every((step) => !!done(s, step));
    const outstanding = (s: State, controlOnly = false) =>
      Object.values(s.steps).some(
        (e) =>
          (!controlOnly || e.request.step !== "notify") &&
          !e.proof &&
          !e.excluded,
      );
    async function cover(s: State, tx: T) {
      const plan = s.plan!;
      check(
        !s.cancelled &&
          s.permission === scope.revision &&
          Date.now() < plan.deadline,
      );
      const proof = await host.coverage(
        tx,
        scope,
        structuredClone(plan),
        s.binding!,
      );
      check(
        proof.allLegs === true &&
          proof.enforced === true &&
          proof.reservation === plan.reservation &&
          proof.binding === s.binding &&
          proof.maximumMicros === plan.maximumMicros &&
          proof.deadline === plan.deadline &&
          Date.now() < plan.deadline,
      );
    }
    const transport = (step: HandoffStep) =>
      step === "notify"
        ? host.notification
        : step === "stop"
          ? host.termination
          : host.control;
    function guard(a: HandoffRequest, read: boolean) {
      return async () => {
        await run(read ? "lookup" : "dispatch", a, async (s, tx) => {
          const e = s.steps[slot(a.step, a.route)];
          check(e?.request.id === a.id && !e.proof && !e.excluded);
          if (!read && a.step !== "stop") await cover(s, tx);
        });
      };
    }
    function validate(a: HandoffRequest, p: HandoffProof) {
      const { step } = a;
      check(p.attempt === a.id && p.failedConnection === undefined);
      ref(p.evidence);
      if (step === "notify") check(p.accepted === true);
      else if (step === "stop") check(p.stopped === true);
      else if (step === "redirect" || step === "invite") {
        check(p.connected === true);
        ref(p.child!);
        check(p.child !== call && p.child !== a.plan.operator);
      } else if (step === "releaseOperator") check(p.connected === true);
      if (a.plan.mode === "warm" && step !== "notify" && step !== "stop") {
        ref(p.conference!);
        if (a.conference) check(p.conference === a.conference);
      }
    }
    async function lookup(step: HandoffStep, route = "control") {
      const k = slot(step, route);
      const e = await run("lookup", { step, route }, async (s) => {
        const entry = s.steps[k];
        check(!!entry && !entry.excluded);
        return entry;
      });
      if (e.proof) return e.proof;
      const a = e.request,
        current = guard(a, true);
      await current();
      permits.set(current, hash(a, true));
      let p: HandoffProof;
      try {
        p = structuredClone(
          await transport(step).lookup(structuredClone(a), current),
        );
      } catch {
        throw Error("Handoff evidence pending review");
      } finally {
        permits.delete(current);
      }
      validate(a, p);
      return run("confirm", { a, p }, async (s) => {
        const item = s.steps[k];
        check(item?.request.id === a.id && !item.proof && !item.excluded);
        item.proof = p;
        return p;
      });
    }
    async function dispatch(
      version: number,
      step: HandoffStep,
      grant: string,
      route = "control",
    ) {
      check(Number.isSafeInteger(version));
      ref(grant);
      ref(route);
      check(
        [
          "redirect",
          "joinCaller",
          "joinOperator",
          "invite",
          "releaseOperator",
          "notify",
          "stop",
        ].includes(step),
      );
      const k = slot(step, route);
      const a = await run(
        "claim",
        { step, route, grant },
        async (s, tx) => {
          const p = s.plan;
          check(
            !!p &&
              (!s.settled || step === "notify") &&
              !s.used[hash(grant)] &&
              (!s.steps[k] || !!s.steps[k]!.excluded),
          );
          if (step === "stop") check(s.cancelled && route === "control");
          else {
            await cover(s, tx);
            if (step === "notify") check(p.notifications.includes(route));
            else
              check(
                route === "control" &&
                  stages[p.mode].find((x) => !done(s, x)) === step &&
                  typeof step === "string",
              );
          }
          const id = hash(s.binding, step, route, grant, scope, version);
          const req: HandoffRequest = {
            scope,
            plan: p,
            binding: s.binding!,
            step,
            route,
            grant,
            id,
            conference: conference(s),
            child: child(s),
          };
          const request = JSON.parse(JSON.stringify(req)) as HandoffRequest;
          check(await host.grant(tx, structuredClone(request)));
          s.used[hash(grant)] = id;
          s.steps[k] = { request };
          return request;
        },
        version,
      );
      const c = new AbortController(),
        set = running.get(key) ?? new Set<AbortController>();
      if (step !== "stop") {
        set.add(c);
        running.set(key, set);
      }
      const current = guard(a, false);
      let checking = false;
      const watch = setInterval(() => {
        if (checking) {
          c.abort();
          return;
        }
        checking = true;
        void current()
          .catch(() => c.abort())
          .finally(() => {
            checking = false;
          });
      }, 1000);
      try {
        await current();
        check(!c.signal.aborted);
        permits.set(current, hash(a, false));
        const response = ref(
          await transport(step).submit(structuredClone(a), current, c.signal),
        );
        await run("capture", { id: a.id, response }, async (s) => {
          const entry = s.steps[k];
          check(entry?.request.id === a.id && !entry.excluded && !entry.proof);
          entry.request.response = response;
        });
      } catch {
        throw Error("Handoff held for reconciliation");
      } finally {
        clearInterval(watch);
        permits.delete(current);
        set.delete(c);
        if (!set.size) running.delete(key);
      }
      return lookup(step, route);
    }
    return {
      inspect: () =>
        run("inspect", key, async (s) => ({
          version: s.version,
          active: s.active,
          blocked: s.blocked,
          binding: s.binding,
          cancelled: s.cancelled,
          settled: s.settled,
          erased: s.erased,
          attempts: Object.values(s.steps).map((e) => ({
            id: e.request.id,
            step: e.request.step,
            route: e.request.route,
            submitted: !!e.request.response,
            verified: !!e.proof,
            excluded: !!e.excluded,
          })),
          complete:
            !!s.settled &&
            !s.cancelled &&
            !!s.plan &&
            controlled(s) &&
            s.plan.notifications.every((route) => !!done(s, "notify", route)),
        })),
      migrate: (legacyId: string, proof: WorkflowReview) =>
        run(
          "migrate",
          ref(legacyId),
          async (s) => {
            s.used[hash("legacy", legacyId)] = "blocked";
            s.blocked = true;
          },
          undefined,
          proof,
        ),
      activate: (version: number, proof: WorkflowReview) =>
        run(
          "activate",
          key,
          async (s) => {
            check(Number.isSafeInteger(version));
            s.active = true;
          },
          version,
          proof,
        ),
      prepare: (input: HandoffPlan) => {
        const plan = parse(input);
        check(plan.call === call && plan.provider === provider);
        const binding = hash(scope, plan);
        return run("prepare", { plan, binding }, async (s, tx) => {
          check(!s.binding || s.binding === binding);
          if (!s.binding) {
            s.binding = binding;
            s.permission = scope.revision;
            s.plan = plan;
            await cover(s, tx);
          }
          return binding;
        });
      },
      dispatch,
      lookup,
      recover: (
        version: number,
        step: HandoffStep,
        route: string,
        evidence: HandoffProof,
        proof: WorkflowReview,
      ) => {
        const receipt = structuredClone(evidence);
        return run(
          "recover",
          { step, route, receipt },
          async (s, tx) => {
            const e = s.steps[slot(step, route)];
            check(
              Number.isSafeInteger(version) &&
                !!e &&
                !e.excluded &&
                !e.proof &&
                (await host.stopped(tx, structuredClone(e.request))),
            );
            if (receipt.failedConnection === true) {
              check(
                (step === "invite" || step === "redirect") &&
                  receipt.attempt === e.request.id &&
                  receipt.connected === undefined &&
                  receipt.child !== call &&
                  receipt.child !== e.request.plan.operator,
              );
              ref(receipt.evidence);
              ref(receipt.child!);
              if (step === "invite")
                check(receipt.conference === e.request.conference);
              s.cancelled = true;
            } else validate(e.request, receipt);
            e.proof = receipt;
          },
          version,
          proof,
        );
      },

      async supervise(stopGrant: string) {
        const needsStop = await run("supervise", key, async (s, tx) => {
          if (s.settled || !s.plan) return false;
          if (!s.cancelled) {
            try {
              await cover(s, tx);
              check(
                await host.authorize(
                  tx,
                  scope,
                  "continue",
                  structuredClone(s.plan),
                ),
              );
              return false;
            } catch {
              s.cancelled = true;
            }
          }
          return true;
        });
        if (!needsStop) return;
        for (const worker of running.get(key) ?? []) worker.abort();
        const next = await run("supervise", key, async (s) =>
          s.steps[slot("stop", "control")] ? undefined : s.version,
        );
        if (next !== undefined) return dispatch(next, "stop", stopGrant);
      },
      cancel: async () => {
        await run("cancel", key, async (s) => {
          check(!!s.plan);
          s.cancelled = true;
        });
        for (const worker of running.get(key) ?? []) worker.abort();
      },
      exclude: (
        version: number,
        step: HandoffStep,
        route: string,
        proof: WorkflowReview,
      ) =>
        run(
          "exclude",
          { step, route },
          async (s, tx) => {
            const e = s.steps[slot(step, route)];
            check(
              Number.isSafeInteger(version) &&
                !!e &&
                !e.excluded &&
                !e.proof &&
                (await host.stopped(tx, structuredClone(e.request))),
            );
            e.excluded = hash(proof);
          },
          version,
          proof,
        ),
      async settle() {
        const record = await run("settle", key, async (s) => {
          check(!!s.plan);
          if (!s.settled)
            check(
              !outstanding(s, true) &&
                (s.cancelled ? !!done(s, "stop") : controlled(s)),
            );
          return s;
        });
        if (record.settled) return record.settled;
        const f = await host.settlement(
          scope,
          structuredClone(record.plan!),
          record.binding!,
        );
        const legs = [call, record.plan!.operator, child(record)]
          .filter((x): x is string => !!x)
          .sort();
        check(
          f.binding === record.binding &&
            f.final === true &&
            f.allCharges === true &&
            f.reservation === record.plan!.reservation &&
            hash([...f.legs].sort()) === hash(legs) &&
            Number.isSafeInteger(f.actualMicros) &&
            f.actualMicros >= 0 &&
            f.actualMicros <= record.plan!.maximumMicros,
        );
        return run(
          "close",
          f,
          async (s) => (s.settled = hash(ref(f.evidence))),
          record.version,
        );
      },
      erase: (version: number, proof: WorkflowReview) =>
        run(
          "erase",
          key,
          async (s) => {
            check(
              Number.isSafeInteger(version) &&
                !!s.settled &&
                !outstanding(s) &&
                (s.cancelled ||
                  s.plan!.notifications.every((r) => !!done(s, "notify", r))),
            );
            s.erased = hash(s.binding, version);
            delete s.permission;
            delete s.plan;
            s.steps = {};
          },
          version,
          proof,
        ),
    };
  };
}

export function voiceHandoffProposal(
  action: "transfer" | "escalate",
  destinationId: string,
) {
  check(action === "transfer" || action === "escalate");
  return Object.freeze({
    action,
    destinationId: ref(destinationId),
    status: "proposed" as const,
  });
}

export function createVoiceHandoffProposalTool(destinations: string[]) {
  const choices = Array.from(destinations, ref);
  check(
    choices.length > 0 &&
      choices.length <= 64 &&
      new Set(choices).size === choices.length,
  );
  return {
    name: "proposeHandoff",
    description: "Request a host decision. No call is placed.",
    execution: "read-only" as const,
    parameters: {
      type: "object",
      properties: {
        action: { enum: ["transfer", "escalate"] },
        destinationId: { enum: [...choices] },
      },
      additionalProperties: false,
      required: ["action", "destinationId"],
    },
    async execute({
      args,
    }: {
      args: { action: "transfer" | "escalate"; destinationId: string };
    }) {
      check(choices.includes(args.destinationId));
      return voiceHandoffProposal(args.action, args.destinationId);
    },
  };
}
