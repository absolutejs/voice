import { createProviderBudget } from "@absolutejs/billing/provider-budget";
import type { TransactionSQL } from "bun";
import type { InboundEvent, StreamGrant } from "./inbound";
import { valid, json, micros } from "../core/managedCampaigns";

export type CallContract = {
  version: string;
  expires: number;
  verifiedAt: number;
  started: number;
  maximumSeconds: number;
  maximumMicros: number;
  budget: string;
  period: string;
  from: string;
  leg: string;
  wholeCallUSD: true;
  carrierEnforced: true;
  direction: "inbound" | "outbound";
  campaignKey?: string;
  campaignProviderId?: string;
};
export type CallProof = {
  terms: CallContract;
  eventDigest: string;
  grant: StreamGrant;
};
export type CallStatement = {
  reservation: string;
  version: string;
  call: string;
  leg: string;
  tenant: string;
  account: string;
  provider: StreamGrant["provider"];
  destination: string;
  from: string;
  actualMicros: number;
  carrierMicros: number;
  seconds: number;
  allCharges: true;
  currency: "USD";
  final: true;
  verifiedAt: number;
  evidence: string;
};
type Budget = Pick<
  ReturnType<typeof createProviderBudget>,
  "reserve" | "settle"
> & {
  held(
    request: Parameters<ReturnType<typeof createProviderBudget>["reserve"]>[0],
  ): Promise<boolean>;
};
export function inboundPostgresBudget(
  tx: TransactionSQL,
  schema = "billing_provider",
): Budget {
  const query = async (q: string, args: readonly unknown[]) => ({
    rows: (await tx.unsafe(q, [...args] as never[])) as unknown as Record<
      string,
      unknown
    >[],
  });
  const billing = createProviderBudget(
    { query, transaction: (run) => run({ query }) },
    schema,
  );
  return {
    ...billing,
    async held(r) {
      requireCall(/^[a-z][a-z0-9_]{0,62}$/.test(schema));
      const { rows } = await query(
        "SELECT status FROM " +
          schema +
          ".requests WHERE scope=$1 AND period=$2 AND id=$3 AND digest=$4 AND maximum=$5 FOR UPDATE",
        [r.scope, r.period, r.id, r.requestDigest, r.maximumMicros],
      );
      return rows.length === 1 && rows[0]?.status === "reserved";
    },
  };
}
export type CarrierOperations<T> = {
  credential: string;
  budget(tx: T): Budget;
  contract(tx: T, event: InboundEvent, digest: string): Promise<CallContract>;
  current(tx: T, proof: CallProof): Promise<boolean>;
  statement(proof: CallProof): Promise<CallStatement | undefined>;
  alert(input: {
    tenant: string;
    account: string;
    key: string;
    reason: "pending" | "overrun" | "unavailable";
  }): Promise<void>;
};
function requireCall(ok: unknown): asserts ok {
  if (!ok) throw Error("Unverified carrier evidence");
}
export function carrierControl<T>(
  ops: CarrierOperations<T>,
  transport?: typeof fetch,
) {
  const { credential } = ops;
  requireCall(
    typeof credential === "string" &&
      credential.trim() &&
      ["budget", "contract", "current", "statement", "alert"].every(
        (k) => typeof ops[k as keyof typeof ops] === "function",
      ),
  );
  const send = transport ?? globalThis.fetch;
  async function request(
    proof: CallProof,
    action: "live" | "final" | "stop",
    attempt: string = "",
  ) {
    const { provider: p, call, account } = proof.grant;
    requireCall(valid(p, call) && /^[a-zA-Z0-9_-]{1,128}$/.test(account));
    const tw = p === "twilio",
      tel = p === "telnyx",
      stop = action === "stop";
    const url = tw
      ? "https://api.twilio.com/2010-04-01/Accounts/" +
        account +
        "/Calls/" +
        call +
        ".json"
      : tel
        ? "https://api.telnyx.com/v2/calls/" +
          encodeURIComponent(call) +
          (stop ? "/actions/hangup" : "")
        : "https://api.plivo.com/v1/Account/" +
          account +
          "/Call/" +
          call +
          "/" +
          (action === "live" ? "?live=true" : "");
    const headers = new Headers({
      authorization: tel
        ? "Bearer " + credential
        : "Basic " + Buffer.from(account + ":" + credential).toString("base64"),
    });
    if (stop)
      headers.set(
        "content-type",
        tel ? "application/json" : "application/x-www-form-urlencoded",
      );
    const response = await send(url, {
      headers,
      method: !stop ? "GET" : tw || tel ? "POST" : "DELETE",
      body: !stop
        ? undefined
        : tw
          ? "Status=completed"
          : tel
            ? JSON.stringify({ command_id: attempt })
            : undefined,
      redirect: "error",
      signal: AbortSignal.timeout(4000),
    });
    if (stop || response.status !== 200 || response.redirected) {
      void response.body?.cancel().catch(() => {});
      requireCall(stop && response.ok && !response.redirected);
      return;
    }
    return json(response);
  }
  async function lookup(proof: CallProof, statement?: CallStatement) {
    const { terms: c, grant: g } = proof;
    const r = await request(proof, statement ? "final" : "live");
    requireCall(r);
    if (g.provider === "twilio") {
      requireCall(
        r.account_sid === g.account &&
          r.sid === g.call &&
          r.to === g.destination &&
          r.from === c.from &&
          r.direction ===
            (g.direction === "outbound" ? "outbound-api" : "inbound"),
      );
      requireCall(
        statement
          ? ["completed", "failed", "canceled", "no-answer", "busy"].includes(
              r.status,
            ) &&
              r.price_unit === "USD" &&
              micros(r.price, true) === statement.carrierMicros &&
              r.duration === String(statement.seconds)
          : r.status === "in-progress",
      );
    } else if (g.provider === "plivo") {
      requireCall(
        r.call_uuid === g.call &&
          (statement ? r.call_direction : r.direction) === g.direction &&
          (statement ? r.from_number : r.from) === c.from.slice(1) &&
          (statement ? r.to_number : r.to) === g.destination.slice(1),
      );
      requireCall(
        statement
          ? r.call_duration === statement.seconds &&
              !!r.hangup_cause_name &&
              micros(r.total_amount) === statement.carrierMicros
          : r.call_status === "in-progress",
      );
    } else {
      const d = r.data;
      requireCall(
        d?.call_control_id === g.call &&
          d.call_leg_id === c.leg &&
          d.is_alive === !statement,
      );
      if (statement) requireCall(d.call_duration === statement.seconds);
    }
  }
  return {
    lookup,
    async stop(proof: CallProof, attempt: string) {
      await request(proof, "stop", attempt);
    },
    async final(proof: CallProof) {
      const f = structuredClone(await ops.statement(structuredClone(proof)));
      if (!f) return;
      const { grant: g, terms: c } = proof;
      requireCall(
        f.final === true &&
          f.allCharges === true &&
          f.currency === "USD" &&
          f.version === c.version &&
          f.leg === c.leg &&
          f.from === c.from &&
          f.call === g.call &&
          f.tenant === g.tenant &&
          f.provider === g.provider &&
          f.account === g.account &&
          f.reservation === g.reservation &&
          f.destination === g.destination &&
          [f.seconds, f.actualMicros, f.carrierMicros, f.verifiedAt].every(
            (n) => Number.isSafeInteger(n) && n >= 0,
          ) &&
          f.actualMicros >= f.carrierMicros &&
          f.verifiedAt >= c.started &&
          f.verifiedAt <= Date.now() &&
          Date.now() - f.verifiedAt <= 300000,
      );
      await lookup(proof, f);
      return f;
    },
  };
}
