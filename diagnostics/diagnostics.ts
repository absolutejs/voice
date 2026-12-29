import { absent, unknown, type ImportedCall } from "@absolutejs/doctor/source";
import { scan } from "./scan";
const pkg = "@absolutejs/voice";
export default scan(
  pkg,
  pkg + "/spend",
  (call) => {
    if (call.name === "managedVoiceProviders" && call.method === "bind")
      return inspectGrant(call);
    if (
      call.name === "managedVoiceRouting" &&
      call.method &&
      ["render", "model", "transcribe"].includes(call.method)
    )
      return inspectRoute(call);
  },
  ["bind", "render", "model", "transcribe"],
);

function review(call: ImportedCall) {
  const errors = new Set<string>(),
    pending = new Set<string>();
  const get = call.literal;
  function object(key: string) {
    if (call.objectLiteral?.(key)) return true;
    if (
      get(key) === unknown &&
      !call.isArray?.(key) &&
      call.callback?.(key) !== true
    )
      pending.add(key);
    else errors.add("Use an object for " + key);
    return false;
  }
  function finish() {
    if (errors.size)
      return {
        status: "fail" as const,
        detail: [...errors].join(". ").slice(0, 1000),
      };
    if (pending.size)
      return {
        status: "skip" as const,
        detail: "Dynamic grant or route fields require runtime validation.",
      };
    return {
      status: "ok" as const,
      detail:
        "Static fields checked. Verify approval, deadlines and ledger state at runtime.",
    };
  }
  return { errors, pending, get, object, finish };
}
function inspectGrant(call: ImportedCall) {
  const { errors, pending, get, object, finish } = review(call);
  function identifier(key: string) {
    const value = get(key);
    if (value === unknown) pending.add(key);
    else if (typeof value !== "string" || !value.trim() || value.length > 256)
      errors.add("Supply 1–256 characters for " + key);
  }
  function amount(key: string, max = Number.MAX_SAFE_INTEGER) {
    const v = get(key);
    if (v === unknown) pending.add(key);
    else if (
      typeof v !== "number" ||
      !Number.isSafeInteger(v) ||
      v <= 0 ||
      v > max
    )
      errors.add(
        "Supply a positive safe integer for " +
          key +
          (max === 1000000 ? " up to 1000000" : ""),
      );
  }
  if (object("$self")) {
    for (const k of [
      "tenant",
      "account",
      "actor",
      "session",
      "revision",
      "provider",
      "grantId",
      "configDigest",
    ])
      identifier(k);
    if (get("enforced") === unknown) pending.add("enforcement");
    else if (get("enforced") !== true)
      errors.add("Require an enforced provider grant");
    amount("deadline");
    amount("maxOperations", 1000000);
    if (object("cost")) {
      const kind = get("cost.kind");
      if (kind === "standalone") {
        identifier("cost.budget");
        identifier("cost.period");
        amount("cost.maximumMicros");
      } else if (kind === "outer") {
        if (object("cost.request")) {
          for (const key of ["scope", "period", "id", "requestDigest"])
            identifier("cost.request." + key);
          amount("cost.request.maximumMicros");
        }
      } else if (kind === unknown) pending.add("cost kind");
      else errors.add("Use standalone or outer grant cost");
    }
  }
  const make = call.argumentCallback?.(1);
  if (make === unknown) pending.add("adapter factory");
  else if (make !== true)
    errors.add("Pass an adapter factory callback to bind");
  return finish();
}
function inspectRoute(call: ImportedCall) {
  const { errors, pending, get, object, finish } = review(call);
  const plan = (key: string) => call.argumentLiteral?.(1, key) ?? null;
  type Value = ReturnType<typeof get>;
  const scope = ["tenant", "account", "actor", "session", "revision"];
  function check(key: string, v: Value, valid: (v: Value) => boolean) {
    if (v === unknown) pending.add(key);
    else if (!valid(v)) errors.add("Check " + key);
  }
  const text = (max: number) => (v: Value) =>
    typeof v === "string" && !!v.trim() && v.length <= max;
  const number =
    (max: number, min = 1) =>
    (v: Value) =>
      typeof v === "number" && Number.isSafeInteger(v) && v >= min && v <= max;
  if (object("$self")) {
    for (const key of [...scope, "model", "approval", "operation"])
      check("ticket " + key, get(key), text(512));
    check("timeoutMs (1–300000)", get("timeoutMs"), number(300000));
    check(
      "ticket expiry in milliseconds",
      get("expiresAt"),
      number(Number.MAX_SAFE_INTEGER),
    );
    const prompt = get("fixedPrompt");
    if (prompt === unknown) pending.add("fixed prompt");
    else if (
      prompt !== absent &&
      (call.method !== "render" || !text(512)(prompt))
    )
      errors.add(
        "Only render may share a nonblank fixedPrompt of at most 512 characters",
      );
  }
  if (call.method === "model") {
    check("a single model request", plan("grant.maxRequests"), (v) => v === 1);
    check(
      "maxOutputTokens (1–32768)",
      plan("grant.maxOutputTokens"),
      number(32768),
    );
    const expiry = get("expiresAt");
    check(
      "model grant covering ticket expiry",
      plan("grant.expiresAt"),
      (v) =>
        typeof v === "number" &&
        Number.isSafeInteger(v) &&
        (typeof expiry !== "number" || v >= expiry),
    );
    if (plan("gateway") !== absent) {
      const run = call.argumentField?.(1, "gateway.run")?.callback;
      if (run === unknown) pending.add("gateway.run");
      else if (run !== true) errors.add("Provide a model gateway run callback");
      check(
        "gateway input",
        plan("input"),
        (v) => typeof v === "string" && v.length > 0 && v.length <= 65536,
      );
    } else {
      for (const key of [
        "scope",
        "period",
        "authorizationId",
        "runId",
        "maxMicros",
        "maxRequests",
      ]) {
        const policy = plan("policy." + key),
          grant = plan("grant." + key);
        if (policy === unknown || grant === unknown)
          pending.add("model policy " + key);
        else if (policy === absent || policy !== grant)
          errors.add("Match model policy " + key + " to the grant");
      }
    }
  } else {
    for (const key of scope) {
      const a = get(key),
        b = plan("grant." + key);
      if (b === unknown) pending.add("grant " + key);
      else if (a !== unknown && b !== a)
        errors.add("Match grant " + key + " to the route ticket");
    }
    check("raw audio container", plan("format.container"), (v) => v === "raw");
    check(
      "alaw, mulaw or pcm_s16le encoding",
      plan("format.encoding"),
      (v) => v === "alaw" || v === "mulaw" || v === "pcm_s16le",
    );
    check("one or two channels", plan("format.channels"), number(2));
    check(
      "sampleRateHz (8000–96000)",
      plan("format.sampleRateHz"),
      number(96000, 8000),
    );
    const render = call.method === "render";
    if (render) {
      check("render voice", plan("voice"), text(512));
      check("render text (1–16384 characters)", plan("text"), text(16384));
    }
    for (const i of render ? [2, 3] : [3]) {
      const cb = call.argumentCallback?.(i);
      if (cb === unknown) pending.add("route callback");
      else if (cb !== true)
        errors.add("Supply a function at argument " + (i + 1));
    }
  }
  return finish();
}
