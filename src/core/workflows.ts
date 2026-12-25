import { createHash } from "node:crypto";
import type { SQL, TransactionSQL } from "bun";
import type {
  DiagnosticScope,
  DiagnosticLedger,
  DiagnosticAuthority,
  DiagnosticCopy,
} from "./managedDiagnostics";

export type WorkflowIntent = {
  kind: "task" | "sink" | "webhook";
  route: string;
  title: string;
  due: number;
  update?: { ticket: string; stamp: string };
};
export type WorkflowRecord = {
  id: string;
  at: number;
  outcome:
    | "completed"
    | "failed"
    | "escalated"
    | "voicemail"
    | "transferred"
    | "no-answer";
  summary: string;
  intents: WorkflowIntent[];
};
type Incoming = { source: string; eventId: string; digest: string };
export type WorkflowAttempt = {
  incoming?: Incoming;
  id: string;
  grant: string;
  version: number;
  operation: string;
  intent: WorkflowIntent;
  scope: DiagnosticScope;
  providerId?: string;
};
export type WorkflowReceipt = {
  attempt: string;
  providerId: string;
  evidence: string;
};
export type WorkflowReview = { evidence: string; reason: string };
type Job = {
  incoming?: Incoming;
  id: string;
  intent: WorkflowIntent;
  state: "pending" | "started" | "done" | "held" | "cancelled" | "no-effect";
  assignee?: string;
  attempt?: WorkflowAttempt;
  receipt?: WorkflowReceipt;
  escalated?: boolean;
};
type State = {
  version: number;
  active: boolean;
  purged?: string;
  record?: WorkflowRecord;
  decision?: "approved" | "rejected";
  jobs: Record<string, Job>;
  fences: Record<string, string>;
  audit: { actor: string; action: string; binding: string; at: number }[];
};
export interface WorkflowAuthority<T> {
  ledger: DiagnosticLedger<T>;
  codec: DiagnosticAuthority<T>["codec"];
  authorize: (
    tx: T,
    scope: DiagnosticScope,
    action: string,
    binding: string,
  ) => Promise<boolean>;
  review: (
    tx: T,
    scope: DiagnosticScope,
    action: string,
    binding: string,
    proof: WorkflowReview,
  ) => Promise<boolean>;
  stopped: (
    tx: T,
    scope: DiagnosticScope,
    operation: string,
    attempt: string,
  ) => Promise<boolean>;
  grant: (tx: T, attempt: WorkflowAttempt) => Promise<boolean>;
  submit: (
    attempt: WorkflowAttempt,
    current: () => Promise<void>,
  ) => Promise<string>;
  lookup: (
    attempt: WorkflowAttempt,
    current: () => Promise<void>,
  ) => Promise<WorkflowReceipt>;
}
export const voiceWorkflowDDL =
  "CREATE TABLE IF NOT EXISTS voice_workflows_v1 (id text PRIMARY KEY, box text)";
export function postgresVoiceWorkflows(
  db: SQL,
): DiagnosticLedger<TransactionSQL> {
  return {
    async transaction<R>(
      key: string,
      fn: (
        tx: TransactionSQL,
        box: string | null,
        save: (box: string) => void,
      ) => Promise<R>,
    ) {
      return (await db.begin(async (tx) => {
        await tx`INSERT INTO voice_workflows_v1(id) VALUES(${key}) ON CONFLICT DO NOTHING`;
        const [row] =
          await tx`SELECT box FROM voice_workflows_v1 WHERE id=${key} FOR UPDATE`;
        let next: string | undefined;
        const result = await fn(tx, row.box, (value) => {
          next = value;
        });
        if (next !== undefined)
          await tx`UPDATE voice_workflows_v1 SET box=${next} WHERE id=${key}`;
        return result;
      })) as R;
    },
  };
}
export function workflowCheck(value: unknown): asserts value {
  if (value !== true) throw Error("Workflow denied or unresolved");
}
export function workflowRef(v: string) {
  workflowCheck(
    typeof v === "string" &&
      /^[a-zA-Z0-9_:.@-]{1,160}$/.test(v) &&
      !Object.hasOwn(Object.prototype, v),
  );
  return v;
}
export const workflowHash = (...v: unknown[]) =>
  createHash("sha256").update(JSON.stringify(v)).digest("hex");
function exact(obj: object, fields: string) {
  workflowCheck(Object.keys(obj).every((k) => fields.split(" ").includes(k)));
}
function text(v: string, n: number) {
  workflowCheck(
    typeof v === "string" &&
      v.trim().length > 0 &&
      v.length <= n &&
      !/[\x00-\x1f]/.test(v),
  );
  return v;
}
function time(v: number) {
  workflowCheck(Number.isSafeInteger(v) && v >= 0 && v <= 8640000000000000);
  return v;
}
export function workflowIntent(input: WorkflowIntent): WorkflowIntent {
  exact(input, "kind route title due update");
  const { kind, route, title, due, update } = input;
  workflowCheck(["task", "sink", "webhook"].includes(kind));
  const result: WorkflowIntent = {
    kind,
    route: workflowRef(route),
    title: text(title, 120),
    due: time(due),
  };
  if (update !== undefined) {
    exact(update, "ticket stamp");
    workflowCheck(
      kind === "sink" &&
        /^[1-9][0-9]{0,17}$/.test(workflowRef(update.ticket)) &&
        /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/.test(workflowRef(update.stamp)),
    );
    result.update = { ticket: update.ticket, stamp: update.stamp };
  }
  return result;
}
function record(input: WorkflowRecord) {
  exact(input, "id at outcome summary intents");
  workflowCheck(
    time(input.at) <= Date.now() &&
      Array.isArray(input.intents) &&
      input.intents.length <= 32 &&
      [
        "completed",
        "failed",
        "escalated",
        "voicemail",
        "transferred",
        "no-answer",
      ].includes(input.outcome),
  );
  return {
    id: workflowRef(input.id),
    at: input.at,
    outcome: input.outcome,
    summary: text(input.summary, 2048),
    intents: Array.from(input.intents, workflowIntent),
  };
}
const capabilities = new WeakMap<
  () => Promise<void>,
  { digest: string; read: boolean }
>();
export function consumeWorkflowPermission(
  a: WorkflowAttempt,
  current: () => Promise<void>,
  read: boolean,
) {
  const permission = capabilities.get(current);
  capabilities.delete(current);
  workflowCheck(
    permission?.read === read && permission.digest === workflowHash(a),
  );
}
export const inboundPermission = Symbol("signed webhook");
export function managedVoiceWorkflows<T>(host: WorkflowAuthority<T>) {
  const { codec, ledger } = host;
  return (input: DiagnosticScope) => {
    const scope = Object.freeze({
      tenant: workflowRef(input.tenant),
      account: workflowRef(input.account),
      session: workflowRef(input.session),
      actor: workflowRef(input.actor),
      purpose: workflowRef(input.purpose),
      revision: workflowRef(input.revision),
    });
    const key = workflowHash(
      "workflow",
      scope.tenant,
      scope.account,
      scope.session,
    );
    async function run<R>(
      action: string,
      binding: string,
      version: number | undefined,
      fn: (s: State, tx: T) => Promise<R>,
      review?: WorkflowReview,
      read = false,
    ) {
      const proof = review && {
        reason: workflowRef(review.reason),
        evidence: workflowRef(review.evidence),
      };
      return ledger.transaction(key, async (tx, box, save) => {
        const live = async () =>
          workflowCheck(await host.authorize(tx, scope, action, binding));
        await live();
        const s: State =
          box === null
            ? { version: 0, active: false, fences: {}, jobs: {}, audit: [] }
            : JSON.parse(await codec.open(key, box));
        if (["activate", "adopt", "quarantine"].includes(action))
          workflowCheck(!s.active);
        else if (action !== "inventory") workflowCheck(s.active && !s.purged);
        if (version !== undefined) workflowCheck(s.version === time(version));
        if (
          [
            "activate",
            "adopt",
            "quarantine",
            "confirm",
            "no-effect",
            "purge",
          ].includes(action)
        )
          workflowCheck(
            !!proof && (await host.review(tx, scope, action, binding, proof)),
          );
        const before = JSON.stringify(s);
        const result = await fn(s, tx);
        if (!read && before !== JSON.stringify(s)) {
          s.version++;
          s.audit.push({
            actor: workflowHash(scope),
            action,
            binding: workflowHash(binding, proof),
            at: Date.now(),
          });
          const clear = JSON.stringify(s);
          workflowCheck(Buffer.byteLength(clear) <= 8 * 1024 * 1024);
          const sealed = await codec.seal(key, clear);
          workflowCheck(
            typeof sealed === "string" &&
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
    const view = () =>
      run(
        "view",
        key,
        undefined,
        async (s) => ({
          version: s.version,
          outcome: s.record?.outcome,
          decision: s.decision,
          jobs: Object.values(s.jobs).map(
            ({ id, state, intent, escalated, attempt, assignee }) => ({
              id,
              state,
              assignee,
              title: intent.title,
              route: intent.route,
              kind: intent.kind,
              due: intent.due,
              escalated,
              attempt: attempt?.id,
            }),
          ),
        }),
        undefined,
        true,
      );
    function add(
      s: State,
      origin: string,
      intent: WorkflowIntent,
      held = false,
    ) {
      const id = workflowHash(key, origin, intent);
      workflowCheck(!s.jobs[id]);
      s.jobs[id] = { id, intent, state: held ? "held" : "pending" };
      return id;
    }
    function commit(
      input: WorkflowRecord,
      adopt: boolean,
      proof?: WorkflowReview,
    ) {
      const data = record(input),
        action = adopt ? "adopt" : "commit",
        binding = workflowHash(key, action, scope, data),
        id = workflowHash(key, data.id);
      return run(
        action,
        binding,
        undefined,
        async (s) => {
          if (s.fences[id]) {
            workflowCheck(s.fences[id] === binding);
            return id;
          }
          workflowCheck(!s.record);
          workflowCheck(
            adopt || !data.intents.some((i) => i.kind === "webhook"),
          );
          s.record = data;
          s.fences[id] = binding;
          for (const intent of data.intents) add(s, id, intent, adopt);
          return id;
        },
        proof,
      );
    }
    function checked(s: State, id: string) {
      const item = s.jobs[workflowRef(id)];
      workflowCheck(!!item);
      return item;
    }
    function current(id: string, attempt: string, write: boolean) {
      return async () => {
        await run(
          write ? "dispatch" : "lookup",
          attempt,
          undefined,
          async (s) => {
            const j = checked(s, id);
            workflowCheck(j.state === "started" && j.attempt?.id === attempt);
            if (write)
              workflowCheck(
                workflowHash(j.attempt.scope) === workflowHash(scope),
              );
          },
          undefined,
          true,
        );
      };
    }
    async function settle(id: string, a: WorkflowAttempt) {
      const verify = current(id, a.id, false);
      await verify();
      capabilities.set(verify, { digest: workflowHash(a), read: true });
      let receipt: WorkflowReceipt;
      try {
        receipt = await host.lookup(structuredClone(a), verify);
      } catch {
        throw Error("Workflow lookup requires review");
      } finally {
        capabilities.delete(verify);
      }
      workflowCheck(
        receipt.attempt === a.id && receipt.providerId === a.providerId,
      );
      const saved = {
        attempt: a.id,
        providerId: workflowRef(receipt.providerId),
        evidence: workflowRef(receipt.evidence),
      };
      return run("settle", workflowHash(saved), undefined, async (s) => {
        const j = checked(s, id);
        workflowCheck(
          j.state === "started" &&
            j.attempt?.id === a.id &&
            j.attempt.providerId === saved.providerId,
        );
        j.receipt = saved;
        j.state = "done";
        return saved;
      });
    }
    function copies(s: State, cutoff: number): DiagnosticCopy[] {
      if (s.purged || !s.record || s.record.at > cutoff) return [];
      const rows: DiagnosticCopy[] = [
        { owner: "reviews", ref: key, revision: String(s.version) },
      ];
      for (const j of Object.values(s.jobs)) {
        if (j.state === "started" || j.state === "held")
          throw Error("Unresolved workflow");
        if (j.state === "done" && j.receipt)
          rows.push({
            owner: "sink",
            ref: j.intent.route,
            revision: j.receipt.attempt,
          });
      }
      return rows;
    }
    return {
      view,
      inventory: () =>
        run(
          "inventory",
          key,
          undefined,
          async (s) => ({
            version: s.version,
            active: s.active,
            purged: s.purged,
            audit: s.audit.slice(-100),
            fences: Object.keys(s.fences).length,
          }),
          undefined,
          true,
        ),
      activate: (version: number, proof: WorkflowReview) =>
        run(
          "activate",
          workflowHash(key, time(version)),
          version,
          async (s) => {
            s.active = true;
          },
          proof,
        ),
      quarantine: (id: string, proof: WorkflowReview) =>
        run(
          "quarantine",
          workflowHash(key, workflowRef(id)),
          undefined,
          async (s) => {
            const k = workflowHash(key, id);
            workflowCheck(!s.fences[k]);
            s.fences[k] = "blocked";
          },
          proof,
        ),
      adopt: (data: WorkflowRecord, proof: WorkflowReview) =>
        commit(data, true, proof),
      commit: (data: WorkflowRecord) => commit(data, false),
      accept: (
        permission: symbol,
        source: string,
        id: string,
        digest: string,
        intent: WorkflowIntent,
      ) => {
        const item = workflowIntent(intent);
        workflowCheck(
          permission === inboundPermission && item.kind === "webhook",
        );
        const fence = workflowHash(key, workflowRef(source), workflowRef(id)),
          binding = workflowHash(fence, workflowRef(digest), item);
        return run("webhook", binding, undefined, async (s) => {
          workflowCheck(s.fences[workflowHash(key, id)] !== "blocked");
          if (s.fences[fence]) {
            workflowCheck(s.fences[fence] === binding);
            return "duplicate";
          }
          workflowCheck(!!s.record && s.decision !== "rejected");
          s.fences[fence] = binding;
          const job = add(s, fence, item);
          s.jobs[job]!.incoming = { source, eventId: id, digest };
          return "accepted";
        });
      },
      review: () =>
        run(
          "read-review",
          key,
          undefined,
          async (s) => s.record,
          undefined,
          true,
        ),
      decide: (version: number, decision: "approved" | "rejected") =>
        run(
          "decide",
          workflowHash(key, time(version), decision),
          version,
          async (s) => {
            workflowCheck(
              !!s.record &&
                !s.decision &&
                ["approved", "rejected"].includes(decision),
            );
            s.decision = decision;
            if (decision === "rejected")
              for (const j of Object.values(s.jobs))
                if (j.state === "pending") j.state = "cancelled";
          },
        ),
      change: (
        version: number,
        id: string,
        action: "assign" | "cancel" | "escalate",
        value?: string,
      ) =>
        run(
          action,
          workflowHash(key, time(version), workflowRef(id), action, value),
          version,
          async (s) => {
            const j = checked(s, id);
            workflowCheck(
              j.state === "pending" &&
                ["assign", "cancel", "escalate"].includes(action),
            );
            if (action === "cancel") j.state = "cancelled";
            else if (action === "assign") j.assignee = workflowRef(value!);
            else {
              workflowCheck(
                j.intent.kind === "task" &&
                  !j.escalated &&
                  j.intent.due <= Date.now(),
              );
              j.escalated = true;
              const next = add(s, id, {
                kind: "task",
                title: "Overdue follow-up",
                route: workflowRef(value!),
                due: Date.now(),
              });
              s.jobs[next]!.escalated = true;
              return next;
            }
          },
        ),
      async dispatch(version: number, id: string, grant: string) {
        const a = await run(
          "start",
          workflowHash(key, time(version), workflowRef(id), workflowRef(grant)),
          version,
          async (s, tx) => {
            const j = checked(s, id);
            workflowCheck(
              s.decision === "approved" &&
                ["pending", "no-effect"].includes(j.state) &&
                (!j.assignee || j.assignee === scope.actor),
            );
            const fence = workflowHash("grant", grant);
            workflowCheck(!s.fences[fence]);
            const a: WorkflowAttempt = {
              id: workflowHash(key, id, grant, scope),
              operation: id,
              version,
              scope,
              grant,
              intent: j.intent,
              ...(j.incoming ? { incoming: j.incoming } : {}),
            };
            workflowCheck(await host.grant(tx, structuredClone(a)));
            s.fences[fence] = a.id;
            j.attempt = a;
            j.state = "started";
            return a;
          },
        );
        const check = current(id, a.id, true);
        await check();
        capabilities.set(check, { digest: workflowHash(a), read: false });
        let providerId: string;
        try {
          providerId = workflowRef(
            await host.submit(structuredClone(a), check),
          );
        } catch {
          throw Error("Workflow submission requires reconciliation");
        } finally {
          capabilities.delete(check);
        }
        await run("capture", a.id, undefined, async (s) => {
          const j = checked(s, id);
          workflowCheck(
            j.state === "started" &&
              j.attempt?.id === a.id &&
              !j.attempt.providerId,
          );
          j.attempt.providerId = providerId;
        });
        return settle(id, { ...a, providerId });
      },
      async reconcile(id: string) {
        const j = await run(
          "lookup",
          workflowRef(id),
          undefined,
          async (s) => checked(s, id),
          undefined,
          true,
        );
        if (j.state === "done" && j.receipt) return j.receipt;
        workflowCheck(j.state === "started" && !!j.attempt?.providerId);
        return settle(id, j.attempt);
      },
      resolve: (
        version: number,
        id: string,
        outcome: "confirm" | "no-effect",
        proof: WorkflowReview,
        providerId?: string,
      ) =>
        run(
          outcome,
          workflowHash(
            key,
            time(version),
            workflowRef(id),
            outcome,
            providerId,
          ),
          version,
          async (s, tx) => {
            const j = checked(s, id);
            workflowCheck(
              ["confirm", "no-effect"].includes(outcome) &&
                ["held", "started"].includes(j.state),
            );
            workflowCheck(
              await host.stopped(tx, scope, id, j.attempt?.id ?? id),
            );
            if (outcome === "confirm") {
              const ref = workflowRef(providerId!);
              workflowCheck(
                !j.attempt?.providerId || j.attempt.providerId === ref,
              );
              j.receipt = {
                attempt: j.attempt?.id ?? id,
                providerId: ref,
                evidence: workflowRef(proof.evidence),
              };
              j.state = "done";
            } else j.state = j.state === "held" ? "cancelled" : "no-effect";
          },
          proof,
        ),
      retention: (cutoff: number) =>
        run(
          "retention",
          key,
          undefined,
          async (s) => copies(s, time(cutoff)),
          undefined,
          true,
        ),
      purge: (copy: DiagnosticCopy, proof: WorkflowReview) =>
        run(
          "purge",
          workflowHash(key, copy),
          Number(copy.revision),
          async (s) => {
            workflowCheck(
              copy.ref === key &&
                copy.owner === "reviews" &&
                copy.revision === String(s.version) &&
                copies(s, Date.now()).length > 0,
            );
            s.jobs = {};
            delete s.record;
            delete s.decision;
            s.purged = copy.revision;
          },
          proof,
        ),
    };
  };
}
