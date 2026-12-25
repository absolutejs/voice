import {
  consumeWorkflowPermission,
  workflowCheck,
  workflowHash,
  workflowRef,
  type WorkflowAttempt,
} from "./workflows";
import { requireWorkflowFixture } from "./workflowFixtures";
export type WorkflowVendor = {
  account: string;
  route: string;
  destination:
    | { kind: "linear"; team: string }
    | { kind: "hubspot" }
    | { kind: "zendesk"; subdomain: string };
  credential: (
    attempt: WorkflowAttempt,
    action: "create" | "update" | "lookup",
  ) => Promise<{
    account: string;
    route: string;
    token: string;
    expires: number;
  }>;
};
export async function boundedWorkflowBody(
  body: ReadableStream<Uint8Array> | null,
  limit: number,
  signal?: AbortSignal,
) {
  workflowCheck(!!body);
  const reader = body.getReader(),
    data = new Uint8Array(limit);
  const stop = () => {
    void reader.cancel().catch(() => {});
  };
  signal?.addEventListener("abort", stop, { once: true });
  let length = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      workflowCheck(!signal?.aborted);
      if (done) break;
      workflowCheck(length + value.length <= limit);
      data.set(value, length);
      length += value.length;
    }
    return new TextDecoder("utf8", { fatal: true }).decode(
      data.subarray(0, length),
    );
  } finally {
    signal?.removeEventListener("abort", stop);
    stop();
    reader.releaseLock();
  }
}
type Transport = (url: string, options: RequestInit) => Promise<Response>;
function vendor(config: WorkflowVendor, send: Transport) {
  const { account, route, credential } = config,
    d = structuredClone(config.destination);
  workflowRef(account);
  workflowRef(route);
  workflowCheck(["linear", "zendesk", "hubspot"].includes(d.kind));
  if (d.kind === "linear") workflowRef(d.team);
  if (d.kind === "zendesk")
    workflowCheck(/^[a-z0-9][a-z0-9-]{0,61}$/.test(workflowRef(d.subdomain)));
  async function request(
    a: WorkflowAttempt,
    current: () => Promise<void>,
    read: boolean,
  ) {
    consumeWorkflowPermission(a, current, read);
    const i = a.intent,
      update = i.update;
    workflowCheck(
      a.scope.account === account &&
        i.route === route &&
        i.kind === "sink" &&
        (!update || d.kind === "zendesk"),
    );
    const marker = "voice-" + workflowRef(a.id);
    const title = i.title + " [" + marker + "]";
    const id = read ? workflowRef(a.providerId!) : update?.ticket;
    if (id)
      workflowCheck(
        d.kind === "linear"
          ? /^[a-zA-Z0-9-]+$/.test(id)
          : /^[1-9][0-9]*$/.test(id),
      );
    let method = read ? "GET" : "POST",
      url: string,
      body: unknown;
    const due = new Date(i.due).toISOString();
    if (d.kind === "hubspot") {
      url =
        "https://api.hubapi.com/crm/v3/objects/tasks" +
        (read
          ? "/" + id + "?properties=hs_task_subject,hs_task_body,hs_timestamp"
          : "");
      if (!read)
        body = {
          properties: {
            hs_task_subject: title,
            hs_task_body: marker,
            hs_timestamp: due,
          },
        };
    } else if (d.kind === "linear") {
      method = "POST";
      url = "https://api.linear.app/graphql";
      body = read
        ? {
            query:
              "query($id:String!){issue(id:$id){id title description team{id}}}",
            variables: { id },
          }
        : {
            query:
              "mutation($input:IssueCreateInput!){issueCreate(input:$input){success issue{id}}}",
            variables: {
              input: { teamId: d.team, title, description: marker },
            },
          };
    } else {
      url =
        "https://" +
        d.subdomain +
        ".zendesk.com/api/v2/tickets" +
        (id ? "/" + id : "") +
        ".json";
      if (!read) {
        if (update) {
          method = "PUT";
          body = {
            ticket: {
              subject: title,
              safe_update: true,
              updated_stamp: update.stamp,
            },
          };
        } else
          body = {
            ticket: {
              subject: title,
              external_id: marker,
              comment: { body: marker, public: false },
            },
          };
      }
    }
    const lease = await credential(
      structuredClone(a),
      read ? "lookup" : update ? "update" : "create",
    );
    workflowCheck(
      lease.account === account &&
        lease.route === route &&
        typeof lease.token === "string" &&
        lease.token.trim().length > 0,
    );
    const headers = {
      Authorization: "Bearer " + lease.token,
      "Content-Type": "application/json",
    };
    await current();
    workflowCheck(
      Number.isSafeInteger(lease.expires) && lease.expires > Date.now(),
    );
    const response = await send(url, {
      method,
      headers,
      body: body ? JSON.stringify(body) : undefined,
      redirect: "error",
      signal: AbortSignal.timeout(10000),
      credentials: "omit",
      cache: "no-store",
    });
    if (
      !response.ok ||
      response.redirected ||
      (response.url && response.url !== url)
    ) {
      void response.body?.cancel().catch(() => {});
      throw Error("Provider evidence missing");
    }
    const data = JSON.parse(await boundedWorkflowBody(response.body, 131072));
    workflowCheck(!data.errors);
    if (d.kind === "linear" && !read)
      workflowCheck(data.data.issueCreate.success);
    const obj =
      d.kind === "linear"
        ? read
          ? data.data.issue
          : data.data.issueCreate.issue
        : d.kind === "zendesk"
          ? data.ticket
          : data;
    workflowCheck(typeof obj.id === "string" || Number.isSafeInteger(obj.id));
    const ref = workflowRef(String(obj.id));
    workflowCheck(
      d.kind === "linear"
        ? /^[a-zA-Z0-9-]+$/.test(ref)
        : /^[1-9][0-9]*$/.test(ref),
    );
    if (id) workflowCheck(ref === id);
    if (read) {
      if (d.kind === "linear")
        workflowCheck(
          obj.title === title &&
            obj.description === marker &&
            obj.team.id === d.team,
        );
      else if (d.kind === "hubspot")
        workflowCheck(
          obj.archived === false &&
            obj.properties.hs_task_subject === title &&
            obj.properties.hs_task_body === marker &&
            Date.parse(obj.properties.hs_timestamp) === i.due,
        );
      else
        workflowCheck(
          obj.subject === title &&
            (update
              ? ref === update.ticket &&
                Date.parse(obj.updated_at) > Date.parse(update.stamp)
              : obj.external_id === marker && obj.description === marker),
        );
    }
    return { ref, evidence: workflowHash(account, route, d, a.id, ref, obj) };
  }
  return {
    submit: async (a: WorkflowAttempt, current: () => Promise<void>) =>
      (await request(a, current, false)).ref,
    lookup: async (a: WorkflowAttempt, current: () => Promise<void>) => {
      const { ref, evidence } = await request(a, current, true);
      return { attempt: a.id, providerId: ref, evidence };
    },
  };
}
export function voiceWorkflowVendor(config: WorkflowVendor) {
  return vendor(config, (url, options) => fetch(url, options));
}
export function syntheticWorkflowVendor(
  config: WorkflowVendor,
  send: Transport,
) {
  requireWorkflowFixture();
  return vendor(config, send);
}
