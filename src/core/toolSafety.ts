import type { ToolApproval, ToolLedger } from "@absolutejs/reliability";
import type { VoiceSessionRecord } from "./types";

export type VoiceAuthorization = (request: {
  name: string;
  args: unknown;
  session: VoiceSessionRecord;
  signal?: AbortSignal;
}) => Promise<{ approval: ToolApproval; ledger: ToolLedger<string> }>;
export type VoiceExecution =
  | { execution: "read-only" }
  | { execution: "side-effect"; authorize: VoiceAuthorization };

const protectedTools = new WeakSet<object>();
export function protectVoiceTool<
  T extends VoiceExecution & { name: string; execute: (input: any) => any },
>(tool: T): T {
  if (protectedTools.has(tool)) return tool;
  const { name, execute } = tool;
  if (typeof execute !== "function" || !name.trim())
    throw Error("Invalid voice tool");
  if (tool.execution === "read-only") return tool;
  if (tool.execution !== "side-effect" || typeof tool.authorize !== "function")
    throw Error("Voice tools require an explicit execution policy");
  const authorize = tool.authorize;
  const wrapped = {
    ...tool,
    async execute(input: Parameters<T["execute"]>[0]) {
      const signal: AbortSignal | undefined = input.signal;
      signal?.throwIfAborted();
      const args = structuredClone(input.args ?? {});
      const fingerprint = JSON.stringify(
        [name, input.session.id, args],
        (_, value) => {
          if (
            value === undefined ||
            typeof value === "function" ||
            typeof value === "symbol" ||
            (typeof value === "number" && !Number.isFinite(value))
          )
            throw Error("Invalid voice tool arguments");
          return value;
        },
      );
      if (new TextEncoder().encode(fingerprint).length > 1048576)
        throw Error("Voice input too large");
      const { ledger, approval } = await authorize({
        name,
        args: structuredClone(args),
        session: input.session,
        signal,
      });
      signal?.throwIfAborted();
      if (
        ledger?.durable !== true ||
        !Number.isSafeInteger(approval.expiresAt) ||
        approval.expiresAt <= Date.now()
      )
        throw Error("Invalid voice tool grant");
      const encoded = await ledger.execute(
        { approval, name, signal, fingerprint },
        async (idempotencyKey) => {
          signal?.throwIfAborted();
          const result = await execute({ ...input, args, idempotencyKey });
          return JSON.stringify({ result });
        },
      );
      return JSON.parse(encoded).result;
    },
  };
  protectedTools.add(wrapped);
  return Object.freeze(wrapped) as T;
}

// Internal wrappers delegate to protectVoiceTool themselves. Avoid nesting two
// claims around the same operation when they are registered with an agent.
export function delegatesToProtectedTool<T extends object>(wrapper: T): T {
  protectedTools.add(wrapper);
  return Object.freeze(wrapper);
}
