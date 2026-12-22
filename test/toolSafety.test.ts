import { test, expect } from "bun:test";
import {
  createVoiceMCPToolset,
  createVoiceAgentTool,
  createVoiceToolRuntime,
  createVoiceSessionRecord,
  createVoiceEndCallTool,
  createVoiceTransferCallTool,
  createVoiceDTMFTool,
  createVoiceVoicemailDetectionTool,
  createVoiceApiRequestTool,
} from "../src";
const input = {
  args: {},
  session: createVoiceSessionRecord("session"),
  turn: { id: "t" },
  context: {},
  api: {},
} as any;
test("reject undeclared built-in actions including direct calls", () => {
  for (const create of [
    () => createVoiceEndCallTool({} as never),
    () =>
      createVoiceTransferCallTool({
        destinations: [{ name: "x", target: "x" }],
      } as never),
    () => createVoiceDTMFTool({ send() {} } as never),
    () => createVoiceVoicemailDetectionTool({} as never),
    () =>
      createVoiceApiRequestTool({
        name: "post",
        url: "https://fixture.invalid",
      } as never),
  ]) {
    expect(create).toThrow();
  }
});
for (const mode of ["lost", "trace", "ok", "timeout"]) {
  test("one MCP admission despite " + mode, async () => {
    let count = 0,
      claims = 0;
    const saved = new Map<string, Promise<string>>();
    const authorize = async () => {
      if (mode === "timeout") await Bun.sleep(40);
      return {
        approval: {
          tenant: "t",
          account: "a",
          authorizationId: "g",
          businessKey: "order",
          expiresAt: Date.now() + 5000,
        },
        ledger: {
          durable: true as const,
          execute: async (_: unknown, run: (k: string) => Promise<string>) => {
            claims++;
            if (!saved.has("order")) saved.set("order", run("order"));
            return saved.get("order")!;
          },
        },
      };
    };
    const [tool] = await createVoiceMCPToolset({
      policies: { send: { execution: "side-effect", authorize } },
      client: {
        listTools: () => ({ tools: [{ name: "send" }, { name: "hidden" }] }),
        callTool: () => {
          count++;
          if (mode === "lost") throw Error("PRIVATE");
          return { content: [{ type: "text", text: "sent" }] };
        },
      },
    });
    const runtime = createVoiceToolRuntime({
      maxRetries: 2,
      timeoutMs: mode === "timeout" ? 5 : 1000,
      trace:
        mode === "trace"
          ? ({
              append: async () => {
                throw Error("PRIVATE");
              },
            } as never)
          : undefined,
    });
    const run = () => runtime.execute({ ...input, tool });
    const result = await run();
    if (mode === "ok") await run();
    if (mode === "timeout") await Bun.sleep(60);
    expect(count).toBe(mode === "timeout" ? 0 : 1);
    expect(result.status).toBe(
      mode === "lost" || mode === "timeout" ? "error" : "ok",
    );
    expect(JSON.stringify(result)).not.toContain("PRIVATE");
    expect(result.attempts).toBe(1);
    if (mode === "trace") expect(claims).toBe(1);
  });
}
test("trace and formatter failures cannot retry completed reads", async () => {
  let calls = 0;
  const tool = createVoiceAgentTool({
    execution: "read-only",
    name: "query",
    execute() {
      calls++;
      return 1;
    },
    resultToMessage() {
      throw Error("PRIVATE");
    },
  });
  const result = await createVoiceToolRuntime({ maxRetries: 2 }).execute({
    ...input,
    tool,
  });
  expect(calls).toBe(1);
  expect(result.error).not.toContain("PRIVATE");
});
