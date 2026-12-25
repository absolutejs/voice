import {
  workflowCheck as check,
  workflowRef as ref,
  workflowHash as hash,
} from "./workflows";
import {
  consumeHandoff,
  type HandoffRequest,
  type HandoffTransport,
} from "./managedHandoffs";
import { boundedWorkflowBody } from "./vendors";
import { requireWorkflowFixture } from "./workflowFixtures";
export interface TwilioHandoffHost {
  accountSid: string;
  credential: (
    a: HandoffRequest,
  ) => Promise<{ accountSid: string; token: string; expires: number }>;
  bridge: (a: HandoffRequest) => Promise<{
    attempt: string;
    parent: string;
    child: string;
    destination: string;
    connected: true;
    evidence: string;
  }>;
}
type Send = (url: string, init: RequestInit) => Promise<Response>;
const sid = (prefix: string, id: string) => {
  check(
    id?.length === 34 &&
      id.startsWith(prefix) &&
      /^[0-9a-fA-F]{32}$/.test(id.slice(2)),
  );
  return id;
};
function twilio(host: TwilioHandoffHost, send: Send): HandoffTransport {
  const account = sid("AC", host.accountSid);
  const root = "https://api.twilio.com/2010-04-01/Accounts/" + account + "/";
  function context(
    a: HandoffRequest,
    current: () => Promise<void>,
    read: boolean,
    signal?: AbortSignal,
  ) {
    consumeHandoff(a, current, read);
    const { plan: p, step } = a;
    check(
      p.provider === "twilio" &&
        a.scope.account === account &&
        /^\+[1-9]\d{7,14}$/.test(p.destination),
    );
    sid("CA", p.call);
    const name = "voice-" + a.binding;
    const label = (role: string) => role + "-" + a.binding;
    const request = async (
      path: string,
      method = "GET",
      values?: Record<string, string>,
    ) => {
      const lease = await host.credential(structuredClone(a));
      await current();
      check(
        lease.accountSid === account &&
          typeof lease.token === "string" &&
          lease.token.length > 0 &&
          Number.isSafeInteger(lease.expires) &&
          lease.expires > Date.now() &&
          !signal?.aborted,
      );
      if (method !== "GET") check(p.deadline > Date.now());
      const url = root + path;
      const response = await send(url, {
        method,
        headers: {
          authorization:
            "Basic " +
            Buffer.from(account + ":" + lease.token).toString("base64"),
          "content-type": "application/x-www-form-urlencoded",
        },
        body: values ? new URLSearchParams(values).toString() : undefined,
        redirect: "error",
        cache: "no-store",
        signal: signal
          ? AbortSignal.any([signal, AbortSignal.timeout(5000)])
          : AbortSignal.timeout(5000),
      });
      if (
        !response.ok ||
        response.redirected ||
        (response.url && response.url !== url)
      ) {
        void response.body?.cancel().catch(() => {});
        throw Error("Twilio evidence missing");
      }
      if (method === "DELETE") {
        void response.body?.cancel().catch(() => {});
        check(response.status === 204);
        return;
      }
      const result = JSON.parse(
        await boundedWorkflowBody(response.body, 131072),
      );
      return result;
    };
    const path = (id: string) => "Calls/" + sid("CA", id) + ".json";
    const call = async (id: string) => {
      const row = await request(path(id));
      check(row.sid === id && row.account_sid === account);
      return row;
    };
    const room = async () => {
      const list = await request(
        "Conferences.json?FriendlyName=" + name + "&Status=in-progress",
      );
      check(
        list.next_page_uri === null &&
          Array.isArray(list.conferences) &&
          list.conferences.length === 1,
      );
      const r = list.conferences[0];
      check(
        r.friendly_name === name &&
          r.account_sid === account &&
          r.status === "in-progress" &&
          (!a.conference || a.conference === r.sid),
      );
      return sid("CF", r.sid);
    };
    const roster = async (cf: string, roles: Record<string, string>) => {
      const list = await request(
        "Conferences/" + sid("CF", cf) + "/Participants.json?PageSize=10",
      );
      check(
        list.next_page_uri === null &&
          Array.isArray(list.participants) &&
          list.participants.length === Object.keys(roles).length,
      );
      for (const [role, id] of Object.entries(roles)) {
        const participant = list.participants.find(
          (x: { call_sid: string }) => x.call_sid === id,
        );
        check(
          participant?.conference_sid === cf &&
            participant.account_sid === account &&
            participant.label === label(role) &&
            participant.status === "connected" &&
            participant.muted === false &&
            participant.hold === false &&
            participant.coaching === false,
        );
      }
    };
    return { request, path, call, room, roster, name, label, p, step };
  }
  return {
    async submit(a, current, signal) {
      const { request, call, path, room, roster, name, label, p, step } =
        context(a, current, false, signal);
      const active = async (id: string) =>
        check((await call(id)).status === "in-progress");
      await active(p.call);
      const limit = () => {
        const seconds = Math.floor((p.deadline - Date.now()) / 1000);
        check(seconds > 0 && seconds <= 14400);
        return String(seconds);
      };
      if (
        step === "redirect" ||
        step === "joinCaller" ||
        step === "joinOperator"
      ) {
        const id = step === "joinOperator" ? sid("CA", p.operator!) : p.call;
        if (step === "joinOperator") {
          await active(id);
          await roster(await room(), { caller: p.call });
        }
        if (step === "joinCaller") {
          await active(p.operator!);
          const rooms = await request("Conferences.json?FriendlyName=" + name);
          check(
            rooms.next_page_uri === null && rooms.conferences?.length === 0,
          );
        }
        const item =
          step === "redirect"
            ? "<Number>" + p.destination + "</Number>"
            : '<Conference beep="false" startConferenceOnEnter="true" endConferenceOnExit="false" participantLabel="' +
              label(step === "joinCaller" ? "caller" : "operator") +
              '">' +
              name +
              "</Conference>";
        const row = await request(path(id), "POST", {
          Twiml:
            '<Response><Dial timeLimit="' +
            limit() +
            '">' +
            item +
            "</Dial><Hangup/></Response>",
        });
        check(row.account_sid === account && row.sid === id);
        return id;
      }
      const cf = await room();
      const people = { caller: p.call, operator: sid("CA", p.operator!) };
      const base = "Conferences/" + cf + "/Participants";
      if (step === "invite") {
        check(/^\+[1-9]\d{7,14}$/.test(p.from!));
        await roster(cf, people);
        const row = await request(base + ".json", "POST", {
          From: p.from!,
          To: p.destination,
          Label: label("destination"),
          TimeLimit: limit(),
          EndConferenceOnExit: "false",
        });
        check(
          row.account_sid === account &&
            row.conference_sid === cf &&
            row.label === label("destination"),
        );
        return sid("CA", row.call_sid);
      }
      check(step === "releaseOperator");
      await roster(cf, { ...people, destination: sid("CA", a.child!) });
      await request(base + "/" + people.operator + ".json", "DELETE");
      return people.operator;
    },
    async lookup(a, current) {
      const { call, room, roster, p, step } = context(a, current, true);
      const attempt = a.id;
      if (step === "redirect") {
        const proof = await host.bridge(structuredClone(a));
        check(
          proof.attempt === attempt &&
            proof.parent === p.call &&
            proof.destination === p.destination &&
            proof.connected === true,
        );
        const parent = await call(p.call),
          child = await call(sid("CA", proof.child));
        check(
          ["in-progress", "completed"].includes(parent.status) &&
            child.parent_call_sid === p.call &&
            child.to === p.destination &&
            ["in-progress", "completed"].includes(child.status),
        );
        return {
          attempt,
          child: proof.child,
          connected: true,
          evidence: ref(proof.evidence),
        };
      }
      const conference = await room();
      const roles: Record<string, string> = { caller: p.call };
      if (step !== "joinCaller" && step !== "releaseOperator")
        roles.operator = sid("CA", p.operator!);
      if (step === "invite" || step === "releaseOperator") {
        const id = sid("CA", step === "invite" ? a.response! : a.child!);
        const child = await call(id);
        check(
          child.to === p.destination &&
            child.from === p.from &&
            child.status === "in-progress",
        );
        roles.destination = id;
      }
      await roster(conference, roles);
      return {
        attempt,
        conference,
        child: roles.destination,
        connected: !!roles.destination || undefined,
        evidence: hash(attempt, conference, roles),
      };
    },
  };
}
export function twilioHandoffControl(host: TwilioHandoffHost) {
  return twilio(host, (url, init) => fetch(url, init));
}
export function syntheticTwilioHandoff(host: TwilioHandoffHost, send: Send) {
  requireWorkflowFixture();
  return twilio(host, send);
}
