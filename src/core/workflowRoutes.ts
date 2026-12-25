import {
  inboundPermission,
  managedVoiceWorkflows,
  workflowCheck,
  workflowHash,
  workflowRef,
  type WorkflowAuthority,
} from "./workflows";
import type { DiagnosticScope } from "./managedDiagnostics";
import { boundedWorkflowBody } from "./vendors";
import { verifyVoiceOpsWebhookSignature } from "./opsWebhook";

async function read(request: Request) {
  workflowCheck(
    request.headers.get("content-type")?.split(";")[0] === "application/json" &&
      !request.headers.has("content-encoding"),
  );
  const cancel = new AbortController();
  const raw = boundedWorkflowBody(request.body, 16384, cancel.signal);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      raw,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(Error("timeout")), 5000);
      }),
    ]);
  } finally {
    clearTimeout(timer);
    cancel.abort();
  }
}
function response(data: unknown, status = 200) {
  return Response.json(data, {
    status,
    headers: {
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
    },
  });
}
export function managedVoiceWorkflowWebhook<T>(
  host: WorkflowAuthority<T>,
  resolve: (headers: Headers) => Promise<{
    scope: DiagnosticScope;
    source: string;
    secret: string;
    route: string;
  }>,
) {
  const open = managedVoiceWorkflows(host);
  return async (request: Request) => {
    try {
      workflowCheck(request.method === "POST");
      const { scope, source, secret, route } = await resolve(request.headers);
      workflowCheck(typeof secret === "string" && secret.length >= 32);
      const body = await read(request);
      const verified = await verifyVoiceOpsWebhookSignature({
        secret,
        body,
        signature: request.headers.get("x-absolutejs-signature"),
        timestamp: request.headers.get("x-absolutejs-timestamp"),
        toleranceMs: 120000,
      });
      workflowCheck(verified.ok);
      const event = JSON.parse(body);
      workflowCheck(
        event.session === scope.session &&
          event.account === scope.account &&
          event.tenant === scope.tenant &&
          event.source === source &&
          [
            "review.saved",
            "task.created",
            "task.updated",
            "call.completed",
          ].includes(event.type) &&
          Object.keys(event).every((k) =>
            [
              "account",
              "tenant",
              "session",
              "source",
              "id",
              "at",
              "type",
            ].includes(k),
          ),
      );
      workflowCheck(Number.isSafeInteger(event.at) && event.at <= Date.now());
      const state = await open(scope).accept(
        inboundPermission,
        source,
        workflowRef(event.id),
        workflowHash(body),
        { kind: "webhook", route, title: event.type, due: event.at },
      );
      return response({ state, id: event.id });
    } catch {
      return response({ error: "Denied" }, 403);
    }
  };
}

const page = (
  nonce: string,
) => `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Voice operations</title><style nonce="${nonce}">body{background:#f3f5f9;color:#192641;font:16px system-ui;margin:4vh auto;max-width:58rem;padding:0 1rem}article{background:white;padding:1rem;border-radius:.6rem;margin:1rem 0;overflow-wrap:anywhere}button{padding:.6rem .8rem;background:#203e71;color:white;border:0;border-radius:.4rem;cursor:pointer;margin:.25rem}button:focus-visible{outline:3px solid orange}p{white-space:pre-wrap}small{color:#486282}</style>
<main><small>VOICE / OPERATIONS</small><h1>Post-call review</h1><button id="reload">Refresh</button><span role="status" id="status"></span><section id="panel"></section></main>
<script nonce="${nonce}">
const panel=document.querySelector('#panel'),statusLine=document.querySelector('#status')
let generation=0,timer
function clear(){generation++;panel.replaceChildren();clearTimeout(timer)}
function node(parent,tag,text){const el=document.createElement(tag);el.textContent=text;parent.append(el);return el}
async function load(action){
clear();const g=generation;statusLine.textContent='Checking access…'
try{
const r=await fetch(location.pathname,{method:action?'POST':'GET',headers:{'x-voice-console':'1','content-type':'application/json'},body:action?JSON.stringify(action):undefined,cache:'no-store',redirect:'error',signal:AbortSignal.timeout(8000)})
if(!r.ok)throw Error()
if(action){if(g===generation)await load();return}
const v=await r.json();if(g!==generation)return
statusLine.textContent='Revision '+v.version
const header=node(panel,'article','')
node(header,'h2',v.outcome||'Waiting for review')
node(header,'p',v.summary||'')
function button(parent,label,action,id,inputs=[]){
node(parent,'button',label).onclick=()=>{
if(g!==generation)return
const data={version:v.version,action,id}
for(const field of inputs){const value=prompt(field);if(!value)return;data[field]=value}
if(g===generation&&confirm(label+' at revision '+v.version+'?'))load(data)
}}
if(v.outcome&&!v.decision){button(header,'Approve','approved');button(header,'Reject','rejected')}
else node(header,'p',v.decision||'')
for(const job of v.jobs){
const box=node(panel,'article','');node(box,'h3',job.kind+' · '+job.state);node(box,'small',job.id)
node(box,'p',job.title+' · '+job.route+' · '+new Date(job.due).toISOString()+' · '+(job.assignee||'Unassigned'))
if(job.state==='pending'){button(box,'Assign','assign',job.id,['value']);button(box,'Cancel','cancel',job.id)
if(job.kind==='task'&&!job.escalated&&job.due<=Date.now())button(box,'Escalate','escalate',job.id,['value'])}
if(job.state==='started'||job.state==='held'){
if(job.state==='started')button(box,'Verify receipt','lookup',job.id)
button(box,'Confirm effect','confirm',job.id,['providerId','evidence','reason'])
button(box,'Verify no effect','no-effect',job.id,['evidence','reason'])}
}
timer=setTimeout(()=>{clear();statusLine.textContent='Refresh to verify access'},30000)
}catch{if(g===generation)statusLine.textContent='Unable to verify. Refresh before taking action.'}
}
document.querySelector('#reload').onclick=()=>load()
document.addEventListener('visibilitychange',()=>{if(document.hidden)clear()});window.addEventListener('pagehide',clear);load()
</script></html>`;

export function managedVoiceWorkflowConsole<T>(
  host: WorkflowAuthority<T>,
  options: {
    origin: string;
    verify: (request: Request) => Promise<DiagnosticScope>;
  },
) {
  const open = managedVoiceWorkflows(host),
    origin = options.origin;
  workflowCheck(
    new URL(origin).origin === origin && origin.startsWith("https://"),
  );
  return async (request: Request) => {
    try {
      const url = new URL(request.url);
      workflowCheck(
        url.origin === origin &&
          !url.search &&
          ["GET", "POST"].includes(request.method),
      );
      const api = open(await options.verify(request));
      if (request.method === "GET") {
        const view = await api.view();
        if (request.headers.get("x-voice-console") === "1") {
          const record = await api.review();
          const after = await api.view();
          workflowCheck(after.version === view.version);
          return response({ ...view, summary: record?.summary });
        }
        const nonce = crypto.randomUUID();
        return new Response(page(nonce), {
          headers: {
            "content-type": "text/html;charset=utf-8",
            "cache-control": "no-store",
            "referrer-policy": "no-referrer",
            "content-security-policy":
              "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; connect-src 'self'; script-src 'nonce-" +
              nonce +
              "'; style-src 'nonce-" +
              nonce +
              "'",
          },
        });
      }
      workflowCheck(
        request.headers.get("origin") === origin &&
          request.headers.get("x-voice-console") === "1",
      );
      const { version, action, id, value, evidence, reason, providerId } =
        JSON.parse(await read(request));
      if (action === "approved" || action === "rejected")
        await api.decide(version, action);
      else if (["assign", "cancel", "escalate"].includes(action))
        await api.change(version, id, action, value);
      else if (action === "lookup") await api.reconcile(id);
      else if (action === "confirm" || action === "no-effect")
        await api.resolve(
          version,
          id,
          action,
          { evidence, reason },
          providerId,
        );
      else throw Error();
      return response({ ok: true });
    } catch {
      return response({ error: "Denied or stale" }, 403);
    }
  };
}
