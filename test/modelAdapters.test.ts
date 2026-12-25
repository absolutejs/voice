import { VoiceFetchHeadersTimeoutError } from "../src/core/hardenedFetch";
import { expect, test } from "bun:test";
import {
  createAnthropicVoiceAssistantModel,
  createGeminiVoiceAssistantModel,
  createJSONVoiceAssistantModel,
  createOpenAIVoiceAssistantModel,
  createVoiceProviderOrchestrationProfile,
  createVoiceProviderRouter,
  resolveVoiceProviderRoutingPolicyPreset,
  createVoiceSessionRecord,
  type VoiceAgentModel,
  type VoiceAgentModelInput,
} from "../src";

const createInput = (): VoiceAgentModelInput => ({
  agentId: "support",
  context: {},
  messages: [
    {
      content: "hello",
      role: "user",
    },
  ],
  session: createVoiceSessionRecord("session-model"),
  system: "Be useful.",
  tools: [
    {
      description: "Lookup an order.",
      name: "lookup_order",
      parameters: {
        properties: {
          orderId: {
            type: "string",
          },
        },
        type: "object",
      },
    },
  ],
  turn: {
    committedAt: 100,
    id: "turn-1",
    text: "hello",
    transcripts: [],
  },
});

test("createJSONVoiceAssistantModel maps JSON into route results", async () => {
  const model = createJSONVoiceAssistantModel({
    synthetic: true,
    generate: () => ({
      assistantText: "Done.",
      complete: true,
    }),
  });

  expect(await model.generate(createInput())).toMatchObject({
    assistantText: "Done.",
    complete: true,
  });
});

test("createVoiceProviderRouter uses the selected provider when healthy", async () => {
  const calls: string[] = [];
  const model = createVoiceProviderRouter({
    synthetic: true,
    fallback: ["primary", "backup"],
    providers: {
      backup: {
        generate: async () => {
          calls.push("backup");
          return {
            assistantText: "backup",
          };
        },
      },
      primary: {
        generate: async () => {
          calls.push("primary");
          return {
            assistantText: "primary",
            complete: true,
          };
        },
      },
    } satisfies Record<string, VoiceAgentModel>,
    selectProvider: () => "primary",
  });

  expect(await model.generate(createInput())).toMatchObject({
    assistantText: "primary",
    complete: true,
  });
  expect(calls).toEqual(["primary"]);
});

test("createVoiceProviderRouter falls back on provider errors", async () => {
  const events: Array<Record<string, unknown>> = [];
  const model = createVoiceProviderRouter({
    synthetic: true,
    fallback: ["primary", "backup"],
    onProviderEvent: (event) => {
      events.push(event);
    },
    providers: {
      backup: {
        generate: async () => ({
          assistantText: "backup",
          complete: true,
        }),
      },
      primary: {
        generate: async () => {
          throw new Error("OpenAI voice assistant model failed: HTTP 429");
        },
      },
    } satisfies Record<string, VoiceAgentModel>,
    selectProvider: () => "primary",
  });

  expect(await model.generate(createInput())).toMatchObject({
    assistantText: "backup",
    complete: true,
  });
  expect(events).toMatchObject([
    {
      fallbackProvider: "backup",
      provider: "primary",
      rateLimited: true,
      selectedProvider: "primary",
      status: "error",
    },
    {
      fallbackProvider: "backup",
      provider: "backup",
      recovered: true,
      selectedProvider: "primary",
      status: "fallback",
    },
  ]);
  expect(events[0].totalElapsedMs).toBeNumber();
  expect(events[1].totalElapsedMs).toBeNumber();
  expect(Number(events[1].totalElapsedMs)).toBeGreaterThanOrEqual(
    Number(events[0].totalElapsedMs),
  );
});

test("createVoiceProviderRouter classifies OpenAI SSE inactivity and recovers", async () => {
  const events: Array<Record<string, unknown>> = [];
  const stalledOpenAI = createOpenAIVoiceAssistantModel({
    synthetic: true,
    apiKey: "test-key",
    fetch: async () =>
      new Response(new ReadableStream({ start() {} }), {
        headers: { "content-type": "text/event-stream" },
        status: 200,
      }),
    streamInactivityMs: 5,
  });
  const model = createVoiceProviderRouter({
    synthetic: true,
    fallback: ["openai", "backup"],
    onProviderEvent: (event) => events.push(event),
    providers: {
      backup: {
        generate: async () => ({ assistantText: "recovered" }),
      },
      openai: stalledOpenAI,
    } satisfies Record<string, VoiceAgentModel>,
    selectProvider: () => "openai",
  });

  expect(await model.generate(createInput())).toMatchObject({
    assistantText: "recovered",
  });
  expect(events).toMatchObject([
    {
      fallbackProvider: "backup",
      provider: "openai",
      status: "error",
      timedOut: true,
      timeoutKind: "stream-inactivity",
      timeoutMs: 5,
    },
    {
      provider: "backup",
      recovered: true,
      status: "fallback",
    },
  ]);
});

test("createVoiceProviderRouter does not fall back on fatal errors", async () => {
  const events: Array<Record<string, unknown>> = [];
  const model = createVoiceProviderRouter({
    synthetic: true,
    fallback: ["primary", "backup"],
    isProviderError: () => false,
    onProviderEvent: (event) => {
      events.push(event);
    },
    providers: {
      backup: {
        generate: async () => ({
          assistantText: "backup",
        }),
      },
      primary: {
        generate: async () => {
          throw new Error("tool serialization bug");
        },
      },
    } satisfies Record<string, VoiceAgentModel>,
    selectProvider: () => "primary",
  });

  await expect(model.generate(createInput())).rejects.toThrow(
    "tool serialization bug",
  );
  expect(events).toMatchObject([
    {
      provider: "primary",
      selectedProvider: "primary",
      status: "error",
    },
  ]);
  expect(events[0].fallbackProvider).toBeUndefined();
});

test("createVoiceProviderRouter can prefer the cheapest allowed provider", async () => {
  const calls: string[] = [];
  const model = createVoiceProviderRouter({
    synthetic: true,
    allowProviders: ["fast", "cheap"],
    policy: "prefer-cheapest",
    providerProfiles: {
      cheap: {
        cost: 1,
        latencyMs: 900,
      },
      fast: {
        cost: 10,
        latencyMs: 100,
      },
    },
    providers: {
      cheap: {
        generate: async () => {
          calls.push("cheap");
          return {
            assistantText: "cheap",
          };
        },
      },
      fast: {
        generate: async () => {
          calls.push("fast");
          return {
            assistantText: "fast",
          };
        },
      },
      premium: {
        generate: async () => {
          calls.push("premium");
          return {
            assistantText: "premium",
          };
        },
      },
    } satisfies Record<string, VoiceAgentModel>,
  });

  expect(await model.generate(createInput())).toMatchObject({
    assistantText: "cheap",
  });
  expect(calls).toEqual(["cheap"]);
});

test("createVoiceProviderRouter can prefer the highest quality provider", async () => {
  const calls: string[] = [];
  const model = createVoiceProviderRouter({
    synthetic: true,
    policy: "quality-first",
    providerProfiles: {
      cheap: {
        cost: 1,
        latencyMs: 90,
        quality: 0.72,
      },
      strong: {
        cost: 8,
        latencyMs: 450,
        quality: 0.96,
      },
    },
    providers: {
      cheap: {
        generate: async () => {
          calls.push("cheap");
          return {
            assistantText: "cheap",
          };
        },
      },
      strong: {
        generate: async () => {
          calls.push("strong");
          return {
            assistantText: "strong",
          };
        },
      },
    } satisfies Record<string, VoiceAgentModel>,
  });

  expect(await model.generate(createInput())).toMatchObject({
    assistantText: "strong",
  });
  expect(calls).toEqual(["strong"]);
});

test("createVoiceProviderRouter applies budget filters before ranking", async () => {
  const calls: string[] = [];
  const model = createVoiceProviderRouter({
    synthetic: true,
    policy: {
      maxCost: 5,
      minQuality: 0.8,
      strategy: "quality-first",
    },
    providerProfiles: {
      cheap: {
        cost: 1,
        quality: 0.65,
      },
      premium: {
        cost: 10,
        quality: 0.98,
      },
      standard: {
        cost: 4,
        quality: 0.86,
      },
    },
    providers: {
      cheap: {
        generate: async () => {
          calls.push("cheap");
          return {
            assistantText: "cheap",
          };
        },
      },
      premium: {
        generate: async () => {
          calls.push("premium");
          return {
            assistantText: "premium",
          };
        },
      },
      standard: {
        generate: async () => {
          calls.push("standard");
          return {
            assistantText: "standard",
          };
        },
      },
    } satisfies Record<string, VoiceAgentModel>,
    selectProvider: () => "premium",
  });

  expect(await model.generate(createInput())).toMatchObject({
    assistantText: "standard",
  });
  expect(calls).toEqual(["standard"]);
});

test("resolveVoiceProviderRoutingPolicyPreset exposes cost cap routing", async () => {
  const calls: string[] = [];
  const model = createVoiceProviderRouter({
    synthetic: true,
    policy: resolveVoiceProviderRoutingPolicyPreset("cost-cap", {
      maxCost: 3,
    }),
    providerProfiles: {
      cheap: {
        cost: 1,
      },
      expensive: {
        cost: 7,
      },
    },
    providers: {
      cheap: {
        generate: async () => {
          calls.push("cheap");
          return {
            assistantText: "cheap",
          };
        },
      },
      expensive: {
        generate: async () => {
          calls.push("expensive");
          return {
            assistantText: "expensive",
          };
        },
      },
    } satisfies Record<string, VoiceAgentModel>,
  });

  expect(await model.generate(createInput())).toMatchObject({
    assistantText: "cheap",
  });
  expect(calls).toEqual(["cheap"]);
});

test("createVoiceProviderOrchestrationProfile resolves surface-specific routing policy", async () => {
  const calls: string[] = [];
  const profile = createVoiceProviderOrchestrationProfile({
    defaultSurface: "live-call",
    id: "support-agent-providers",
    surfaces: {
      "background-summary": {
        fallback: ["cheap", "fast"],
        maxCost: 2,
        minQuality: 0.8,
        policy: "cost-cap",
        providerProfiles: {
          cheap: { cost: 1, latencyMs: 700, quality: 0.84 },
          fast: { cost: 5, latencyMs: 120, quality: 0.9 },
        },
      },
      "live-call": {
        fallback: ["fast", "cheap"],
        maxLatencyMs: 250,
        policy: "latency-first",
        providerHealth: {
          cooldownMs: 30_000,
        },
        providerProfiles: {
          cheap: { cost: 1, latencyMs: 700, quality: 0.84 },
          fast: { cost: 5, latencyMs: 120, quality: 0.9 },
        },
        timeoutMs: 1500,
      },
    },
  });
  const model = createVoiceProviderRouter({
    synthetic: true,
    orchestrationProfile: profile,
    orchestrationSurface: "live-call",
    providers: {
      cheap: {
        generate: async () => {
          calls.push("cheap");
          return {
            assistantText: "cheap",
          };
        },
      },
      fast: {
        generate: async () => {
          calls.push("fast");
          return {
            assistantText: "fast",
          };
        },
      },
    } satisfies Record<string, VoiceAgentModel>,
  });

  expect(await model.generate(createInput())).toMatchObject({
    assistantText: "fast",
  });
  expect(calls).toEqual(["fast"]);
  expect(profile.resolve("background-summary").policy).toMatchObject({
    maxCost: 2,
    minQuality: 0.8,
    strategy: "prefer-cheapest",
  });
});

test("createVoiceProviderOrchestrationProfile composes fallback and circuit breaker settings", async () => {
  let currentTime = 5_000;
  const calls: string[] = [];
  const events: Array<Record<string, unknown>> = [];
  const profile = createVoiceProviderOrchestrationProfile({
    id: "resilient-live-agent",
    surfaces: {
      live: {
        fallback: ["primary", "backup"],
        fallbackMode: "rate-limit",
        policy: "quality-first",
        providerHealth: {
          cooldownMs: 500,
          now: () => currentTime,
          rateLimitCooldownMs: 1_500,
        },
        providerProfiles: {
          backup: { quality: 0.88 },
          primary: { quality: 0.96 },
        },
      },
    },
  });
  const model = createVoiceProviderRouter({
    synthetic: true,
    onProviderEvent: (event) => {
      events.push(event);
    },
    orchestrationProfile: profile,
    providers: {
      backup: {
        generate: async () => {
          calls.push("backup");
          return {
            assistantText: "backup",
          };
        },
      },
      primary: {
        generate: async () => {
          calls.push("primary");
          throw new Error("HTTP 429 rate limit");
        },
      },
    } satisfies Record<string, VoiceAgentModel>,
  });

  expect(await model.generate(createInput())).toMatchObject({
    assistantText: "backup",
  });
  currentTime = 5_100;
  expect(await model.generate(createInput())).toMatchObject({
    assistantText: "backup",
  });
  expect(calls).toEqual(["primary", "backup", "backup"]);
  expect(events[0]).toMatchObject({
    fallbackProvider: "backup",
    provider: "primary",
    providerHealth: {
      status: "suppressed",
      suppressedUntil: 6_500,
    },
    rateLimited: true,
    status: "error",
  });
});

test("createVoiceProviderRouter can fall back only on rate limits", async () => {
  const calls: string[] = [];
  const model = createVoiceProviderRouter({
    synthetic: true,
    fallback: ["primary", "backup"],
    fallbackMode: "rate-limit",
    providers: {
      backup: {
        generate: async () => {
          calls.push("backup");
          return {
            assistantText: "backup",
          };
        },
      },
      primary: {
        generate: async () => {
          calls.push("primary");
          throw new Error("OpenAI voice assistant model failed: HTTP 500");
        },
      },
    } satisfies Record<string, VoiceAgentModel>,
    selectProvider: () => "primary",
  });

  await expect(model.generate(createInput())).rejects.toThrow("HTTP 500");
  expect(calls).toEqual(["primary"]);
});

test("createVoiceProviderRouter suppresses unhealthy providers until cooldown expires", async () => {
  let currentTime = 1_000;
  const calls: string[] = [];
  const events: Array<Record<string, unknown>> = [];
  const model = createVoiceProviderRouter({
    synthetic: true,
    fallback: ["primary", "backup"],
    onProviderEvent: (event) => {
      events.push(event);
    },
    providerHealth: {
      cooldownMs: 500,
      now: () => currentTime,
      rateLimitCooldownMs: 1_000,
    },
    providers: {
      backup: {
        generate: async () => {
          calls.push("backup");
          return {
            assistantText: "backup",
          };
        },
      },
      primary: {
        generate: async () => {
          calls.push("primary");
          if (calls.filter((call) => call === "primary").length === 1) {
            throw new Error("OpenAI voice assistant model failed: HTTP 429");
          }
          return {
            assistantText: "primary",
          };
        },
      },
    } satisfies Record<string, VoiceAgentModel>,
    selectProvider: () => "primary",
  });

  expect(await model.generate(createInput())).toMatchObject({
    assistantText: "backup",
  });
  expect(await model.generate(createInput())).toMatchObject({
    assistantText: "backup",
  });

  currentTime = 2_001;
  expect(await model.generate(createInput())).toMatchObject({
    assistantText: "primary",
  });
  expect(calls).toEqual(["primary", "backup", "backup", "primary"]);
  expect(events[0]).toMatchObject({
    provider: "primary",
    providerHealth: {
      consecutiveFailures: 1,
      status: "suppressed",
      suppressedUntil: 2_000,
    },
    suppressionRemainingMs: 1_000,
    suppressedUntil: 2_000,
  });
  expect(events.at(-1)).toMatchObject({
    provider: "primary",
    providerHealth: {
      consecutiveFailures: 0,
      status: "healthy",
    },
    status: "success",
  });
});

test("createVoiceProviderRouter falls back when provider exceeds latency budget", async () => {
  const calls: string[] = [];
  const events: Array<Record<string, unknown>> = [];
  const model = createVoiceProviderRouter({
    synthetic: true,
    fallback: ["primary", "backup"],
    onProviderEvent: (event) => {
      events.push(event);
    },
    providerHealth: {
      cooldownMs: 1_000,
      now: () => 10_000,
    },
    providerProfiles: {
      primary: {
        timeoutMs: 5,
      },
    },
    providers: {
      backup: {
        generate: async () => {
          calls.push("backup");
          return {
            assistantText: "backup",
          };
        },
      },
      primary: {
        generate: async () => {
          calls.push("primary");
          await new Promise((resolve) => setTimeout(resolve, 30));
          return {
            assistantText: "too late",
          };
        },
      },
    } satisfies Record<string, VoiceAgentModel>,
    selectProvider: () => "primary",
  });

  expect(await model.generate(createInput())).toMatchObject({
    assistantText: "backup",
  });
  expect(calls).toEqual(["primary", "backup"]);
  expect(events).toMatchObject([
    {
      attempt: 1,
      fallbackProvider: "backup",
      latencyBudgetMs: 5,
      provider: "primary",
      providerHealth: {
        status: "suppressed",
        suppressedUntil: 11_000,
      },
      selectedProvider: "primary",
      status: "error",
      timedOut: true,
    },
    {
      attempt: 2,
      fallbackProvider: "backup",
      provider: "backup",
      selectedProvider: "primary",
      status: "fallback",
    },
  ]);
});

// Build an OpenAI Responses SSE body from a list of events.
const sseResponse = (events: Array<Record<string, unknown>>) =>
  new Response(
    events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""),
    { headers: { "content-type": "text/event-stream" } },
  );

test("createOpenAIVoiceAssistantModel maps tool calls from the responses stream", async () => {
  const requests: Array<Record<string, unknown>> = [];
  const model = createOpenAIVoiceAssistantModel({
    synthetic: true,
    apiKey: "test-key",
    fetch: async (_url, init) => {
      requests.push(JSON.parse(String(init?.body)) as Record<string, unknown>);

      return sseResponse([
        {
          item: {
            call_id: "call-1",
            id: "fc_1",
            name: "lookup_order",
            type: "function_call",
          },
          type: "response.output_item.added",
        },
        {
          delta: '{"orderId":"123"}',
          item_id: "fc_1",
          type: "response.function_call_arguments.delta",
        },
        {
          item: {
            arguments: '{"orderId":"123"}',
            call_id: "call-1",
            id: "fc_1",
            name: "lookup_order",
            type: "function_call",
          },
          type: "response.output_item.done",
        },
      ]);
    },
  });

  const result = await model.generate(createInput());

  expect(requests[0]).toMatchObject({
    model: "gpt-4.1-mini",
    stream: true,
    tool_choice: "auto",
  });
  expect(result.toolCalls).toEqual([
    {
      args: {
        orderId: "123",
      },
      id: "call-1",
      name: "lookup_order",
    },
  ]);
});

test("createOpenAIVoiceAssistantModel streams assistant text via onTextDelta", async () => {
  const usage: Record<string, unknown>[] = [];
  const deltas: string[] = [];
  const model = createOpenAIVoiceAssistantModel({
    synthetic: true,
    apiKey: "test-key",
    fetch: async () =>
      sseResponse([
        { delta: "Hi ", type: "response.output_text.delta" },
        { delta: "there.", type: "response.output_text.delta" },
        {
          response: { usage: { input_tokens: 10, output_tokens: 5 } },
          type: "response.completed",
        },
      ]),
    onUsage: (nextUsage) => {
      usage.push(nextUsage);
    },
  });

  const input = createInput();
  input.onTextDelta = (delta) => deltas.push(delta);
  const result = await model.generate(input);

  expect(deltas).toEqual(["Hi ", "there."]);
  expect(result).toMatchObject({ assistantText: "Hi there." });
  expect(usage).toEqual([
    {
      input_tokens: 10,
      output_tokens: 5,
    },
  ]);
});

test("createOpenAIVoiceAssistantModel sends tool outputs as function call outputs", async () => {
  const requests: Array<Record<string, unknown>> = [];
  const model = createOpenAIVoiceAssistantModel({
    synthetic: true,
    apiKey: "test-key",
    fetch: async (_url, init) => {
      requests.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return new Response(
        JSON.stringify({
          output_text: '{"assistantText":"Order shipped"}',
        }),
      );
    },
  });
  const input = createInput();
  input.messages.push(
    {
      content: "",
      metadata: {
        toolCalls: [
          {
            args: {
              orderId: "123",
            },
            id: "call-1",
            name: "lookup_order",
          },
        ],
      },
      role: "assistant",
    },
    {
      content: '{"status":"shipped"}',
      name: "lookup_order",
      role: "tool",
      toolCallId: "call-1",
    },
  );

  await model.generate(input);

  expect(requests[0].input).toContainEqual({
    arguments: '{"orderId":"123"}',
    call_id: "call-1",
    name: "lookup_order",
    type: "function_call",
  });
  expect(requests[0].input).toContainEqual({
    call_id: "call-1",
    output: '{"status":"shipped"}',
    type: "function_call_output",
  });
});

test("createAnthropicVoiceAssistantModel maps tool calls from content blocks", async () => {
  const requests: Array<Record<string, unknown>> = [];
  const model = createAnthropicVoiceAssistantModel({
    synthetic: true,
    apiKey: "test-key",
    fetch: async (_url, init) => {
      requests.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return sseResponse([
        { message: { usage: { input_tokens: 8 } }, type: "message_start" },
        {
          content_block: {
            id: "toolu-1",
            name: "lookup_order",
            type: "tool_use",
          },
          index: 0,
          type: "content_block_start",
        },
        {
          delta: {
            partial_json: '{"orderId":"123"}',
            type: "input_json_delta",
          },
          index: 0,
          type: "content_block_delta",
        },
        { index: 0, type: "content_block_stop" },
        { type: "message_delta", usage: { output_tokens: 4 } },
      ]);
    },
  });

  const result = await model.generate(createInput());

  expect(requests[0]).toMatchObject({
    max_tokens: 1024,
    model: "claude-sonnet-4-5",
    stream: true,
    tool_choice: {
      type: "auto",
    },
  });
  expect(requests[0].tools).toEqual([
    {
      description: "Lookup an order.",
      input_schema: {
        properties: {
          orderId: {
            type: "string",
          },
        },
        type: "object",
      },
      name: "lookup_order",
    },
  ]);
  expect(result.toolCalls).toEqual([
    {
      args: {
        orderId: "123",
      },
      id: "toolu-1",
      name: "lookup_order",
    },
  ]);
});

test("createAnthropicVoiceAssistantModel sends tool results as tool_result blocks", async () => {
  const requests: Array<Record<string, unknown>> = [];
  const model = createAnthropicVoiceAssistantModel({
    synthetic: true,
    apiKey: "test-key",
    fetch: async (_url, init) => {
      requests.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return new Response(
        JSON.stringify({
          content: [
            {
              text: '{"assistantText":"Order shipped"}',
              type: "text",
            },
          ],
        }),
      );
    },
  });
  const input = createInput();
  input.messages.push(
    {
      content: "",
      metadata: {
        toolCalls: [
          {
            args: {
              orderId: "123",
            },
            id: "toolu-1",
            name: "lookup_order",
          },
        ],
      },
      role: "assistant",
    },
    {
      content: '{"status":"shipped"}',
      name: "lookup_order",
      role: "tool",
      toolCallId: "toolu-1",
    },
  );

  await model.generate(input);

  expect(requests[0].messages).toContainEqual({
    content: [
      {
        id: "toolu-1",
        input: {
          orderId: "123",
        },
        name: "lookup_order",
        type: "tool_use",
      },
    ],
    role: "assistant",
  });
  expect(requests[0].messages).toContainEqual({
    content: [
      {
        content: '{"status":"shipped"}',
        tool_use_id: "toolu-1",
        type: "tool_result",
      },
    ],
    role: "user",
  });
});

test("createAnthropicVoiceAssistantModel streams assistant text via onTextDelta", async () => {
  const deltas: string[] = [];
  const model = createAnthropicVoiceAssistantModel({
    synthetic: true,
    apiKey: "test-key",
    fetch: async () =>
      sseResponse([
        {
          content_block: { type: "text" },
          index: 0,
          type: "content_block_start",
        },
        {
          delta: { text: "Done", type: "text_delta" },
          index: 0,
          type: "content_block_delta",
        },
        {
          delta: { text: " now.", type: "text_delta" },
          index: 0,
          type: "content_block_delta",
        },
        { index: 0, type: "content_block_stop" },
      ]),
  });

  const input = createInput();
  input.onTextDelta = (delta) => deltas.push(delta);
  const result = await model.generate(input);

  expect(deltas).toEqual(["Done", " now."]);
  expect(result).toMatchObject({ assistantText: "Done now." });
});

test("createGeminiVoiceAssistantModel maps function calls from candidate parts", async () => {
  const requests: Array<Record<string, unknown>> = [];
  const model = createGeminiVoiceAssistantModel({
    synthetic: true,
    apiKey: "test-key",
    fetch: async (_url, init) => {
      requests.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return sseResponse([
        {
          candidates: [
            {
              content: {
                parts: [
                  {
                    functionCall: {
                      args: { orderId: "123" },
                      id: "fn-1",
                      name: "lookup_order",
                    },
                  },
                ],
              },
            },
          ],
        },
        { usageMetadata: { promptTokenCount: 8 } },
      ]);
    },
  });

  const result = await model.generate(createInput());

  expect(requests[0]).toMatchObject({
    generationConfig: {},
    tools: [
      {
        functionDeclarations: [
          {
            description: "Lookup an order.",
            name: "lookup_order",
            parameters: {
              properties: {
                orderId: {
                  type: "STRING",
                },
              },
              type: "OBJECT",
            },
          },
        ],
      },
    ],
  });
  expect(result.toolCalls).toEqual([
    {
      args: {
        orderId: "123",
      },
      id: "fn-1",
      name: "lookup_order",
    },
  ]);
});

test("createGeminiVoiceAssistantModel sends function responses", async () => {
  const requests: Array<Record<string, unknown>> = [];
  const model = createGeminiVoiceAssistantModel({
    synthetic: true,
    apiKey: "test-key",
    fetch: async (_url, init) => {
      requests.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return new Response(
        JSON.stringify({
          candidates: [
            {
              content: {
                parts: [
                  {
                    text: '{"assistantText":"Order shipped"}',
                  },
                ],
              },
            },
          ],
        }),
      );
    },
  });
  const input = createInput();
  input.messages.push(
    {
      content: "",
      metadata: {
        toolCalls: [
          {
            args: {
              orderId: "123",
            },
            id: "fn-1",
            name: "lookup_order",
          },
        ],
      },
      role: "assistant",
    },
    {
      content: '{"status":"shipped"}',
      name: "lookup_order",
      role: "tool",
      toolCallId: "fn-1",
    },
  );

  await model.generate(input);

  expect(requests[0].contents).toContainEqual({
    parts: [
      {
        functionCall: {
          args: {
            orderId: "123",
          },
          id: "fn-1",
          name: "lookup_order",
        },
      },
    ],
    role: "model",
  });
  expect(requests[0].contents).toContainEqual({
    parts: [
      {
        functionResponse: {
          id: "fn-1",
          name: "lookup_order",
          response: {
            result: {
              status: "shipped",
            },
          },
        },
      },
    ],
    role: "user",
  });
});

test.each(["server_error", "rate_limit_exceeded"])(
  "failed Responses streams fall back instead of succeeding with an empty reply: %s",
  async (code) => {
    let primaryCalls = 0;
    let backupCalls = 0;
    const usage: Record<string, unknown>[] = [];
    const events: string[] = [];
    const primary = createOpenAIVoiceAssistantModel({
      synthetic: true,
      apiKey: "test-key",
      fetch: async () => {
        primaryCalls += 1;
        return sseResponse([
          {
            type: "response.failed",
            response: {
              status: "failed",
              error: { code, message: "Generation failed" },
              usage: { input_tokens: 12, output_tokens: 0 },
            },
          },
        ]);
      },
      onUsage: (value) => {
        usage.push(value);
      },
    });
    const router = createVoiceProviderRouter({
      synthetic: true,
      selectProvider: () => "openai",
      fallback: ["backup"],
      fallbackMode:
        code === "rate_limit_exceeded" ? "rate-limit" : "provider-error",
      providers: {
        openai: primary,
        backup: {
          generate: async () => {
            backupCalls += 1;
            return { assistantText: "We can continue." };
          },
        },
      },
      onProviderEvent: (event) => {
        events.push(event.status);
      },
    });
    expect(await router.generate(createInput())).toMatchObject({
      assistantText: "We can continue.",
    });
    expect(primaryCalls).toBe(1);
    expect(backupCalls).toBe(1);
    expect(events).toEqual(["error", "fallback"]);
    expect(usage).toEqual([{ input_tokens: 12, output_tokens: 0 }]);
  },
);

test.each([
  {
    type: "error",
    error: { code: "rate_limit_exceeded", message: "Token quota exceeded" },
  },
  {
    type: "error",
    code: "rate_limit_exceeded",
    message: "Rate limit exceeded",
  },
  { type: "response.failed", response: { error: { code: "server_error" } } },
  {
    type: "response.incomplete",
    response: { incomplete_details: { reason: "max_output_tokens" } },
  },
])(
  "Responses stream failures do not return partial tool calls: %j",
  async (terminal) => {
    const model = createOpenAIVoiceAssistantModel({
      synthetic: true,
      apiKey: "test-key",
      fetch: async () =>
        sseResponse([
          {
            type: "response.output_item.added",
            item: {
              type: "function_call",
              id: "fc_1",
              call_id: "call_1",
              name: "lookup_order",
              arguments: '{"orderId":"123"}',
            },
          },
          terminal,
        ]),
    });
    await expect(model.generate(createInput())).rejects.toThrow(
      "OpenAI voice assistant model",
    );
  },
);

test("nested Responses token limits retain their reason and activate rate-limit-only fallback", async () => {
  const events: Array<{
    status: string;
    error?: string;
    rateLimited?: boolean;
  }> = [];
  const router = createVoiceProviderRouter({
    synthetic: true,
    selectProvider: () => "openai",
    fallback: ["backup"],
    fallbackMode: "rate-limit",
    providerHealth: true,
    providers: {
      openai: createOpenAIVoiceAssistantModel({
        synthetic: true,
        apiKey: "test-key",
        fetch: async () =>
          sseResponse([
            {
              type: "error",
              error: {
                type: "tokens",
                code: "rate_limit_exceeded",
                message: "Token quota exceeded: limit 30000 TPM",
              },
            },
            {
              type: "response.failed",
              response: {
                status: "failed",
                error: {
                  code: "rate_limit_exceeded",
                  message: "Token quota exceeded: limit 30000 TPM",
                },
              },
            },
          ]),
      }),
      backup: { generate: async () => ({ assistantText: "We can continue." }) },
    },
    onProviderEvent: (event) => {
      events.push(event);
    },
  });
  expect(await router.generate(createInput())).toMatchObject({
    assistantText: "We can continue.",
  });
  expect(events[0]).toMatchObject({
    status: "error",
    rateLimited: true,
    error:
      "OpenAI voice assistant model failed: rate_limit_exceeded: Token quota exceeded: limit 30000 TPM",
  });
  expect(events[1]).toMatchObject({ status: "fallback" });
});

test("primary rate limit then backup header timeout remains a classified terminal failure", async () => {
  const events: Array<Record<string, unknown>> = [];
  const terminal = new VoiceFetchHeadersTimeoutError(6000, 2);
  const model = createVoiceProviderRouter({
    synthetic: true,
    fallback: ["anthropic"],
    fallbackMode: "provider-error",
    onProviderEvent: (event) => events.push(event),
    providers: {
      openai: {
        generate: async () => {
          throw new Error("HTTP 429 rate limit exceeded");
        },
      },
      anthropic: {
        generate: async () => {
          throw terminal;
        },
      },
    } satisfies Record<string, VoiceAgentModel>,
    selectProvider: () => "openai",
  });
  await expect(model.generate(createInput())).rejects.toBe(terminal);
  expect(events).toMatchObject([
    { provider: "openai", rateLimited: true, fallbackProvider: "anthropic" },
    {
      provider: "anthropic",
      timedOut: true,
      timeoutKind: "response-headers",
      timeoutMs: 6000,
      fetchAttempt: 2,
    },
  ]);
});

const anthropicRequestFor = async (
  model: string,
  extra: { temperature?: number; thinking?: "off" | "model-default" } = {},
) => {
  const requests: Array<Record<string, unknown>> = [];
  const voiceModel = createAnthropicVoiceAssistantModel({
    synthetic: true,
    apiKey: "test-key",
    fetch: async (_url, init) => {
      requests.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return sseResponse([
        { message: { usage: { input_tokens: 1 } }, type: "message_start" },
        { type: "message_delta", usage: { output_tokens: 1 } },
      ]);
    },
    model,
    ...extra,
  });
  await voiceModel.generate(createInput());
  const body = requests[0] ?? {};

  return {
    effort: body.output_config,
    temperature: body.temperature,
    thinking: body.thinking,
  };
};

test("createAnthropicVoiceAssistantModel never sends settings the newest Claude models refuse", async () => {
  for (const model of [
    "claude-haiku-5-5",
    "claude-sonnet-5-5",
    "claude-opus-5-5",
    "claude-fable-5-2",
    "claude-opus-4-8",
  ])
    expect(
      (await anthropicRequestFor(model, { temperature: 0.7 })).temperature,
    ).toBeUndefined();
  expect(
    (await anthropicRequestFor("claude-sonnet-4-6", { temperature: 0.7 }))
      .temperature,
  ).toBe(0.7);
  expect(
    (await anthropicRequestFor("claude-haiku-4-5", { temperature: 0.7 }))
      .temperature,
  ).toBe(0.7);
});

test("createAnthropicVoiceAssistantModel keeps spoken turns fast on models that think unasked", async () => {
  expect(await anthropicRequestFor("claude-haiku-5-5")).toEqual({
    effort: undefined,
    temperature: undefined,
    thinking: { type: "disabled" },
  });
  expect(await anthropicRequestFor("claude-sonnet-5-5")).toEqual({
    effort: undefined,
    temperature: undefined,
    thinking: { type: "between_tools" },
  });
  expect(await anthropicRequestFor("claude-opus-5-5")).toEqual({
    effort: { effort: "low" },
    temperature: undefined,
    thinking: undefined,
  });
  expect(await anthropicRequestFor("claude-fable-5-2")).toEqual({
    effort: { effort: "low" },
    temperature: undefined,
    thinking: undefined,
  });
  expect(
    (await anthropicRequestFor("claude-sonnet-4-6")).thinking,
  ).toBeUndefined();
  expect(
    await anthropicRequestFor("claude-haiku-5-5", {
      thinking: "model-default",
    }),
  ).toEqual({ effort: undefined, temperature: undefined, thinking: undefined });
});
