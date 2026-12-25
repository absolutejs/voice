import { expect, test } from "bun:test";
import { SQL, type TransactionSQL } from "bun";
import {
  managedVoiceHandoffs,
  postgresVoiceWorkflows,
  voiceWorkflowDDL,
  voiceHandoffReceiver,
  syntheticHandoffNotifications,
  syntheticTwilioHandoff,
  createVoiceHandoffProposalTool,
  type HandoffHost,
  type HandoffPlan,
  type HandoffTransport,
  type HandoffStep,
} from "../src";

const pg = process.env.RECORD_TEST_URL ? test : test.skip;
const sid = (prefix: string, letter: string) => prefix + letter.repeat(32);
const account = sid("AC", "a"),
  caller = sid("CA", "b"),
  operator = sid("CA", "c"),
  child = sid("CA", "d"),
  conference = sid("CF", "e");
const proof = { reason: "review", evidence: "verified" };
async function setup(
  mode: HandoffPlan["mode"] = "cold",
  notifications: string[] = [],
) {
  const db = new SQL(process.env.RECORD_TEST_URL!);
  await db.unsafe(voiceWorkflowDDL);
  const scope = {
    tenant: crypto.randomUUID(),
    account,
    actor: "operator",
    session: "session",
    purpose: "care",
    revision: "r1",
  };
  const plan: HandoffPlan = {
    key: "key",
    call: caller,
    mode,
    provider: "twilio",
    consent: "c1",
    registration: "d1",
    destination: "+12025550122",
    from: "+12025550123",
    deadline: Date.now() + 120000,
    maximumMicros: 1000,
    reservation: "original",
    notifications,
    ...(mode === "warm" ? { operator } : {}),
  };
  const flags = {
    current: true,
    lost: false,
    review: true,
    stopped: true,
    complete: true,
    fail: false,
    connected: true,
    starts: 0,
    stops: 0,
    notices: 0,
  };
  const transport: HandoffTransport = {
    submit: async (a, current) => {
      await current();
      if (a.step === "stop") flags.stops++;
      else flags.starts++;
      if (flags.lost) throw Error("private");
      return "submitted";
    },
    lookup: async (a) => ({
      attempt: a.id,
      evidence: "receipt",
      child,
      connected: flags.connected ? true : undefined,
      stopped: true,
      accepted: true,
    }),
  };
  const host: HandoffHost<TransactionSQL> = {
    ledger: postgresVoiceWorkflows(db),
    codec: {
      seal: async (k, v) => {
        if (flags.fail) throw Error("lost");
        return k + Buffer.from(v).toString("base64");
      },
      open: async (k, b) => {
        expect(b.startsWith(k)).toBe(true);
        return Buffer.from(b.slice(k.length), "base64").toString();
      },
    },
    authorize: async (_, s, action) =>
      s.actor === scope.actor && (action !== "continue" || flags.current),
    review: async () => flags.review,
    grant: async () => true,
    stopped: async () => flags.stopped,
    coverage: async (_, s, p, binding) => ({
      binding,
      reservation: p.reservation,
      maximumMicros: p.maximumMicros,
      deadline: p.deadline,
      enforced: true,
      allLegs: flags.current as true,
    }),
    settlement: async (_, p, binding) => ({
      binding,
      reservation: p.reservation,
      allCharges: true,
      final: true,
      evidence: "statement",
      actualMicros: 80,
      legs: [
        caller,
        ...(p.operator ? [p.operator] : []),
        ...(flags.complete && mode !== "escalate" ? [child] : []),
      ],
    }),
    control: transport,
    termination: transport,
    notification: transport,
  };
  const api = managedVoiceHandoffs(host)(scope, "twilio", caller);
  const prepare = async () => {
    await api.activate(0, proof);
    return api.prepare(plan);
  };
  const dispatch = async (
    step: HandoffStep,
    grant = step as string,
    route = "control",
  ) => api.dispatch((await api.inspect()).version, step, grant, route);
  return { db, scope, plan, host, flags, api, prepare, dispatch };
}
test("model proposals only select a configured identifier", async () => {
  const tool = createVoiceHandoffProposalTool(["support"]);
  expect(
    (
      await tool.execute({
        args: { action: "transfer", destinationId: "support" },
      })
    ).status,
  ).toBe("proposed");
  await expect(
    tool.execute({ args: { action: "transfer", destinationId: "other" } }),
  ).rejects.toThrow();
});
pg(
  "crashed worker cannot repeat control or change destination and delayed evidence settles all legs",
  async () => {
    const { prepare, db, api, plan, flags, scope, host } = await setup();
    try {
      await prepare();
      await expect(
        api.prepare({ ...plan, destination: "+12025550124" }),
      ).rejects.toThrow();
      await expect(
        managedVoiceHandoffs(host)(
          { ...scope, session: "other" },
          "twilio",
          caller,
        ).inspect(),
      ).rejects.toThrow();
      flags.lost = true;
      await Promise.allSettled([
        api.dispatch(2, "redirect", "a"),
        api.dispatch(2, "redirect", "b"),
      ]);
      expect(flags.starts).toBe(1);
      await expect(api.dispatch(3, "redirect", "c")).rejects.toThrow();
      flags.connected = false;
      await expect(api.lookup("redirect")).rejects.toThrow();
      flags.connected = true;
      await api.lookup("redirect");
      flags.complete = false;
      await expect(api.settle()).rejects.toThrow();
      flags.complete = true;
      await api.settle();
      expect((await api.inspect()).complete).toBe(true);
      expect(flags.starts).toBe(1);
    } finally {
      await db.close();
    }
  },
);
pg(
  "review and quiescence are mandatory for no effect, fresh grant only",
  async () => {
    const { prepare, db, api, dispatch, flags } = await setup();
    try {
      await prepare();
      flags.lost = true;
      await expect(dispatch("redirect", "old")).rejects.toThrow("held");
      flags.stopped = false;
      await expect(
        api.exclude(3, "redirect", "control", proof),
      ).rejects.toThrow();
      flags.stopped = true;
      flags.review = false;
      await expect(
        api.exclude(3, "redirect", "control", proof),
      ).rejects.toThrow();
      flags.review = true;
      await api.exclude(3, "redirect", "control", proof);
      await expect(dispatch("redirect", "old")).rejects.toThrow();
      flags.lost = false;
      await dispatch("redirect", "fresh");
      expect(flags.starts).toBe(2);
    } finally {
      await db.close();
    }
  },
);
pg("supervisor cancels queued work and never repeats termination", async () => {
  const { prepare, db, api, dispatch, flags } = await setup();
  try {
    await prepare();
    flags.current = false;
    flags.complete = false;
    await api.supervise("stop1");
    await api.supervise("stop2");
    await expect(dispatch("redirect")).rejects.toThrow();
    expect(flags.stops).toBe(1);
    expect(flags.starts).toBe(0);
    await api.settle();
    expect((await api.inspect()).complete).toBe(false);
  } finally {
    await db.close();
  }
});
pg(
  "active abort, crash after effect and independent confirmation",
  async () => {
    const { prepare, db, api, host, flags, dispatch } = await setup();
    try {
      await prepare();
      const started = Promise.withResolvers<void>();
      host.control = {
        ...host.control,
        submit: async (a, c, signal) => {
          started.resolve();
          await new Promise((resolve) =>
            signal.addEventListener("abort", resolve, { once: true }),
          );
          throw Error("interrupted");
        },
      };
      const pending = dispatch("redirect").catch(() => null);
      await started.promise;
      await api.cancel();
      expect(await pending).toBeNull();
      const state = await api.inspect();
      await api.recover(
        state.version,
        "redirect",
        "control",
        {
          attempt: state.attempts[0]!.id,
          child,
          connected: true,
          evidence: "independent",
        },
        proof,
      );
      await api.supervise("stop");
      await api.settle();
      expect(flags.stops).toBe(1);
    } finally {
      await db.close();
    }
  },
);
pg("reviewed cutover blocks old calls and unknown grants", async () => {
  const { api, db, plan, flags } = await setup();
  try {
    await expect(api.prepare(plan)).rejects.toThrow();
    flags.review = false;
    await expect(api.migrate("old", proof)).rejects.toThrow();
    flags.review = true;
    await api.migrate("old", proof);
    await api.activate(1, proof);
    await expect(api.prepare(plan)).rejects.toThrow();
    expect((await api.inspect()).blocked).toBe(true);
  } finally {
    await db.close();
  }
});
for (const mode of ["cold", "escalate"] as const)
  pg(
    mode +
      " signed acceptance survives lost reply without repeating another destination",
    async () => {
      const { api, db, host, scope, prepare, dispatch, flags } = await setup(
        mode,
        ["ops", "audit"],
      );
      try {
        await prepare();
        const registration = {
          route: "ops",
          tenant: scope.tenant,
          account,
          secret: "s".repeat(40),
          url: "https://fixture.test/in",
          expires: Date.now() + 60000,
        };
        const receiver = voiceHandoffReceiver({
          ledger: host.ledger,
          codec: host.codec,
          registration: async () => registration,
          authorize: async () => true,
          enqueue: async (tx, n) => {
            flags.notices++;
          },
        });
        const requests: Request[] = [];
        host.notification = syntheticHandoffNotifications(
          async (a) => ({ ...registration, route: a.route }),
          async (url, init) => {
            const req = new Request(url, init);
            requests.push(req.clone());
            const res = await receiver(req);
            if (requests.length === 1) throw Error("lost");
            return res;
          },
        );
        if (mode === "cold") await dispatch("redirect");
        await expect(dispatch("notify", "notify1", "ops")).rejects.toThrow();
        expect(flags.notices).toBe(1);
        await api.settle();
        expect((await api.inspect()).complete).toBe(false);
        await api.lookup("notify", "ops");
        expect((await receiver(requests[0]!.clone())).status).toBe(200);
        expect(flags.notices).toBe(1);
        await expect(dispatch("notify", "other", "ops")).rejects.toThrow();
        registration.route = "audit";
        await dispatch("notify", "notify2", "audit");
        expect(flags.notices).toBe(2);
        expect((await api.inspect()).complete).toBe(true);
        expect(flags.starts).toBe(mode === "cold" ? 1 : 0);
        await api.erase((await api.inspect()).version, proof);
        await expect(dispatch("notify", "after", "audit")).rejects.toThrow();
        expect(
          (
            await receiver(
              new Request(registration.url, {
                method: "POST",
                body: "{}".repeat(3000),
                headers: { "content-type": "application/json" },
              }),
            )
          ).status,
        ).toBe(403);
      } finally {
        await db.close();
      }
    },
  );
for (const mode of ["cold", "warm"] as const)
  pg(
    "Twilio " +
      mode +
      " checks exact call and independent connection before closure",
    async () => {
      const { api, db, host, plan, prepare, dispatch } = await setup(mode);
      try {
        const binding = await prepare();
        const name = "voice-" + binding;
        const people = new Map<string, string>();
        let writes = 0,
          bad = false;
        host.control = syntheticTwilioHandoff(
          {
            accountSid: account,
            credential: async () => ({
              accountSid: account,
              token: "synthetic",
              expires: Date.now() + 10000,
            }),
            bridge: async (a) => ({
              attempt: a.id,
              parent: caller,
              child,
              destination: plan.destination,
              evidence: "answer",
              connected: true,
            }),
          },
          async (url, init) => {
            expect(init.redirect).toBe("error");
            const path = new URL(url).pathname;
            const id = path.split("/").at(-1)!.split(".")[0]!;
            const form = new URLSearchParams(String(init.body));
            if (init.method !== "GET") writes++;
            if (path.endsWith("/Conferences.json"))
              return Response.json({
                next_page_uri: null,
                conferences: people.size
                  ? [
                      {
                        sid: conference,
                        friendly_name: name,
                        account_sid: account,
                        status: "in-progress",
                      },
                    ]
                  : [],
              });
            if (path.endsWith("/Participants.json")) {
              if (init.method === "POST") {
                people.set(child, "destination");
                return Response.json({
                  account_sid: account,
                  conference_sid: conference,
                  label: form.get("Label"),
                  call_sid: child,
                });
              }
              return Response.json({
                next_page_uri: null,
                participants: [...people].map(([call_sid, role]) => ({
                  account_sid: account,
                  conference_sid: conference,
                  call_sid,
                  label: role + "-" + binding,
                  status: bad ? "queued" : "connected",
                  muted: false,
                  hold: false,
                  coaching: false,
                })),
              });
            }
            if (init.method === "DELETE") {
              expect(id).toBe(operator);
              people.delete(id);
              return new Response(null, { status: 204 });
            }
            if (init.method === "POST") {
              expect(form.get("Twiml")).toContain("timeLimit=");
              if (mode === "warm")
                people.set(id, id === caller ? "caller" : "operator");
            }
            return Response.json({
              account_sid: account,
              sid: id,
              status: "in-progress",
              parent_call_sid: caller,
              to: bad ? "wrong" : plan.destination,
              from: plan.from,
            });
          },
        );
        if (mode === "warm") {
          await expect(dispatch("invite")).rejects.toThrow();
          await dispatch("joinCaller");
          await dispatch("joinOperator");
          await dispatch("invite");
          bad = true;
          await expect(api.settle()).rejects.toThrow();
          bad = false;
          await dispatch("releaseOperator");
          expect(writes).toBe(4);
        } else {
          bad = true;
          await expect(dispatch("redirect")).rejects.toThrow();
          bad = false;
          await api.lookup("redirect");
          expect(writes).toBe(1);
        }
        await api.settle();
        expect((await api.inspect()).complete).toBe(true);
      } finally {
        await db.close();
      }
    },
  );
pg("a failed response commit only permits lookup", async () => {
  const { prepare, db, api, host, flags, dispatch } = await setup();
  try {
    await prepare();
    const send = host.control.submit;
    host.control.submit = async (...args) => {
      const accepted = await send(...args);
      flags.fail = true;
      return accepted;
    };
    await expect(dispatch("redirect")).rejects.toThrow("held");
    flags.fail = false;
    await expect(dispatch("redirect", "again")).rejects.toThrow();
    await api.lookup("redirect");
    await api.settle();
    expect(flags.starts).toBe(1);
  } finally {
    await db.close();
  }
});
pg(
  "reviewed no-answer settles the billed leg without reporting connection",
  async () => {
    const { prepare, db, api, flags, dispatch } = await setup();
    try {
      await prepare();
      flags.connected = false;
      await expect(dispatch("redirect")).rejects.toThrow();
      const state = await api.inspect();
      await api.recover(
        state.version,
        "redirect",
        "control",
        {
          attempt: state.attempts[0]!.id,
          failedConnection: true,
          evidence: "no-answer",
          child,
        },
        proof,
      );
      await api.supervise("stop");
      await api.settle();
      expect((await api.inspect()).complete).toBe(false);
      expect(flags.starts).toBe(1);
    } finally {
      await db.close();
    }
  },
);
