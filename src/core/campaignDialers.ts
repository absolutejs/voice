import { assertVoiceEvidence } from "../internal/evidence";
import { Buffer } from "node:buffer";
import {
  applyVoiceCampaignTelephonyOutcome,
  createVoiceCampaign,
  createVoiceMemoryCampaignStore,
  runVoiceCampaignProof,
  VoiceCampaignDialer,
  VoiceCampaignDialerInput,
  VoiceCampaignDialerResult,
  type VoiceCampaignRecord,
  type VoiceCampaignRuntime,
  type VoiceCampaignStore,
  type VoiceCampaignTickResult,
} from "./campaign";

type VoiceCampaignDialerFetch = (
  input: string | URL | Request,
  init?: RequestInit,
) => Promise<Response>;

type VoiceCampaignDialerMetadataInput = VoiceCampaignDialerInput & {
  provider: "plivo" | "telnyx" | "twilio";
};

type VoiceCampaignDialerMetadata =
  | Record<string, string | number | boolean | undefined>
  | ((
      input: VoiceCampaignDialerMetadataInput,
    ) =>
      | Record<string, string | number | boolean | undefined>
      | Promise<Record<string, string | number | boolean | undefined>>);

type VoiceCampaignURLInput = {
  attempt: VoiceCampaignDialerInput["attempt"];
  campaign: VoiceCampaignDialerInput["campaign"];
  recipient: VoiceCampaignDialerInput["recipient"];
};

type VoiceCampaignURLResolver =
  | string
  | ((input: VoiceCampaignURLInput) => string | Promise<string>);

export type VoiceTwilioCampaignDialerOptions = {
  accountSid: string;
  answerMethod?: "GET" | "POST";
  answerUrl: VoiceCampaignURLResolver;
  apiBaseUrl?: string;
  authToken: string;
  synthetic: true;
  fetch: VoiceCampaignDialerFetch;
  from: string;
  machineDetection?: string;
  metadata?: VoiceCampaignDialerMetadata;
  statusCallbackEvents?: string[];
  statusCallbackMethod?: "GET" | "POST";
  statusCallbackUrl?: VoiceCampaignURLResolver;
};

export type VoiceTelnyxCampaignDialerOptions = {
  apiBaseUrl?: string;
  apiKey: string;
  clientState?: VoiceCampaignDialerMetadata;
  connectionId: string;
  synthetic: true;
  fetch: VoiceCampaignDialerFetch;
  from: string;
  webhookUrl?: VoiceCampaignURLResolver;
  webhookUrlMethod?: "GET" | "POST";
};

export type VoicePlivoCampaignDialerOptions = {
  answerMethod?: "GET" | "POST";
  answerUrl: VoiceCampaignURLResolver;
  apiBaseUrl?: string;
  authId: string;
  authToken: string;
  callbackMethod?: "GET" | "POST";
  callbackUrl?: VoiceCampaignURLResolver;
  synthetic: true;
  fetch: VoiceCampaignDialerFetch;
  from: string;
  metadata?: VoiceCampaignDialerMetadata;
};

export type VoiceCampaignDialerProofProvider = "plivo" | "telnyx" | "twilio";

export type VoiceCampaignDialerProofCarrierRequest = {
  body: unknown;
  method: string;
  provider: VoiceCampaignDialerProofProvider;
  url: string;
};

export type VoiceCampaignDialerProofProviderResult = {
  campaignId: string;
  carrierRequests: VoiceCampaignDialerProofCarrierRequest[];
  final?: VoiceCampaignRecord;
  outcomes: Awaited<ReturnType<typeof applyVoiceCampaignTelephonyOutcome>>[];
  provider: VoiceCampaignDialerProofProvider;
  tick: VoiceCampaignTickResult;
};

export type VoiceCampaignDialerProofReport = {
  generatedAt: number;
  mode: "dry-run";
  ok: boolean;
  providers: VoiceCampaignDialerProofProviderResult[];
};

export type VoiceCampaignDialerProofStatus = {
  generatedAt: number;
  mode: "dry-run";
  ok: boolean;
  providers: VoiceCampaignDialerProofProvider[];
  runPath?: string;
  safe: true;
};

export type VoiceCampaignDialerProofOptions = {
  baseUrl?: string;
  from?: string;
  providers?: VoiceCampaignDialerProofProvider[];
  runPath?: string;
  store?: VoiceCampaignStore;
};

export type VoiceCampaignDialerProofAssertionInput = {
  maxFailedProviders?: number;
  minCarrierRequests?: number;
  minProviders?: number;
  minSuccessfulOutcomes?: number;
  requiredProviders?: VoiceCampaignDialerProofProvider[];
  requireDryRun?: boolean;
  requireOk?: boolean;
};

export type VoiceCampaignDialerProofAssertionReport = {
  carrierRequests: number;
  failedProviders: number;
  issues: string[];
  mode: VoiceCampaignDialerProofReport["mode"];
  ok: boolean;
  providers: VoiceCampaignDialerProofProvider[];
  successfulOutcomes: number;
  totalProviders: number;
};

const resolveFetch = (options: {
  synthetic: true;
  fetch: VoiceCampaignDialerFetch;
}) => {
  const activeFetch = options.fetch;
  if (
    options.synthetic !== true ||
    typeof activeFetch !== "function" ||
    activeFetch === globalThis.fetch
  ) {
    throw Error("Offline campaign fixture transport required");
  }

  return activeFetch;
};

const resolveURL = async (
  resolver: VoiceCampaignURLResolver | undefined,
  input: VoiceCampaignURLInput,
) => {
  if (!resolver) {
    return undefined;
  }

  return typeof resolver === "function" ? await resolver(input) : resolver;
};

const baseCampaignMetadata = (input: VoiceCampaignDialerInput) => ({
  attemptId: input.attempt.id,
  campaignId: input.campaign.id,
  recipientId: input.recipient.id,
  voiceCampaignAttemptId: input.attempt.id,
  voiceCampaignId: input.campaign.id,
  voiceCampaignRecipientId: input.recipient.id,
});

const resolveMetadata = async (
  metadata: VoiceCampaignDialerMetadata | undefined,
  input: VoiceCampaignDialerMetadataInput,
) => ({
  ...baseCampaignMetadata(input),
  ...(typeof metadata === "function" ? await metadata(input) : metadata),
});

const appendQuery = (
  url: string | undefined,
  params: Record<string, string | number | boolean | undefined>,
) => {
  if (!url) {
    return undefined;
  }
  const parsed = new URL(url);
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined) {
      parsed.searchParams.set(key, String(value));
    }
  }

  return parsed.toString();
};

const readJson = async (response: Response) => {
  const text = await response.text();
  if (!text.trim()) {
    return {};
  }
  try {
    return JSON.parse(text) as Record<string, unknown>;
  } catch {
    return {
      text,
    };
  }
};

const assertOk = async (response: Response, provider: string) => {
  const body = await readJson(response);
  if (!response.ok) {
    throw new Error(
      `${provider} campaign dialer failed with ${response.status}: ${JSON.stringify(body)}`,
    );
  }

  return body;
};

const firstString = (values: unknown[]) => {
  for (const value of values) {
    if (typeof value === "string" && value.trim()) {
      return value.trim();
    }
  }
};

const formBody = (values: Record<string, unknown>) => {
  const body = new URLSearchParams();
  for (const [key, value] of Object.entries(values)) {
    if (Array.isArray(value)) {
      for (const item of value) {
        if (item !== undefined) {
          body.append(key, String(item));
        }
      }
      continue;
    }
    if (value !== undefined) {
      body.set(key, String(value));
    }
  }

  return body;
};

export const createVoicePlivoCampaignDialer =
  (options: VoicePlivoCampaignDialerOptions): VoiceCampaignDialer =>
  async (input) => {
    const fetcher = resolveFetch(options);
    const metadata = await resolveMetadata(options.metadata, {
      ...input,
      provider: "plivo",
    });
    const answerUrl = appendQuery(
      await resolveURL(options.answerUrl, input),
      metadata,
    );
    const callbackUrl = appendQuery(
      await resolveURL(options.callbackUrl, input),
      metadata,
    );
    const response = await fetcher(
      `${options.apiBaseUrl ?? "https://api.plivo.com"}/v1/Account/${encodeURIComponent(options.authId)}/Call/`,
      {
        body: formBody({
          answer_method: options.answerMethod,
          answer_url: answerUrl,
          callback_method: options.callbackMethod,
          callback_url: callbackUrl,
          from: options.from,
          to: input.recipient.phone,
        }),
        headers: {
          authorization: `Basic ${Buffer.from(`${options.authId}:${options.authToken}`).toString("base64")}`,
          "content-type": "application/x-www-form-urlencoded",
        },
        method: "POST",
      },
    );
    const body = await assertOk(response, "Plivo");

    return {
      externalCallId: firstString([
        body.request_uuid,
        body.requestUuid,
        body.call_uuid,
        body.callUuid,
      ]),
      metadata: {
        provider: "plivo",
        response: body,
      },
      status: "running",
    } satisfies VoiceCampaignDialerResult;
  };
export const createVoiceTelnyxCampaignDialer =
  (options: VoiceTelnyxCampaignDialerOptions): VoiceCampaignDialer =>
  async (input) => {
    const fetcher = resolveFetch(options);
    const metadata = await resolveMetadata(options.clientState, {
      ...input,
      provider: "telnyx",
    });
    const webhookUrl = appendQuery(
      await resolveURL(options.webhookUrl, input),
      metadata,
    );
    const response = await fetcher(
      `${options.apiBaseUrl ?? "https://api.telnyx.com"}/v2/calls`,
      {
        body: JSON.stringify({
          client_state: Buffer.from(JSON.stringify(metadata)).toString(
            "base64",
          ),
          connection_id: options.connectionId,
          from: options.from,
          to: input.recipient.phone,
          webhook_url: webhookUrl,
          webhook_url_method: options.webhookUrlMethod,
        }),
        headers: {
          authorization: `Bearer ${options.apiKey}`,
          "content-type": "application/json",
        },
        method: "POST",
      },
    );
    const body = await assertOk(response, "Telnyx");
    const data = (
      typeof body.data === "object" && body.data !== null ? body.data : body
    ) as Record<string, unknown>;

    return {
      externalCallId: firstString([
        data.call_control_id,
        data.call_session_id,
        data.call_leg_id,
        body.call_control_id,
        body.call_session_id,
      ]),
      metadata: {
        provider: "telnyx",
        response: body,
      },
      status: "running",
    } satisfies VoiceCampaignDialerResult;
  };
export const createVoiceTwilioCampaignDialer =
  (options: VoiceTwilioCampaignDialerOptions): VoiceCampaignDialer =>
  async (input) => {
    const fetcher = resolveFetch(options);
    const metadata = await resolveMetadata(options.metadata, {
      ...input,
      provider: "twilio",
    });
    const answerUrl = appendQuery(
      await resolveURL(options.answerUrl, input),
      metadata,
    );
    const statusCallbackUrl = appendQuery(
      await resolveURL(options.statusCallbackUrl, input),
      metadata,
    );
    const response = await fetcher(
      `${options.apiBaseUrl ?? "https://api.twilio.com"}/2010-04-01/Accounts/${encodeURIComponent(options.accountSid)}/Calls.json`,
      {
        body: formBody({
          From: options.from,
          MachineDetection: options.machineDetection,
          Method: options.answerMethod,
          StatusCallback: statusCallbackUrl,
          StatusCallbackEvent: options.statusCallbackEvents,
          StatusCallbackMethod: options.statusCallbackMethod,
          To: input.recipient.phone,
          Url: answerUrl,
        }),
        headers: {
          authorization: `Basic ${Buffer.from(`${options.accountSid}:${options.authToken}`).toString("base64")}`,
          "content-type": "application/x-www-form-urlencoded",
        },
        method: "POST",
      },
    );
    const body = await assertOk(response, "Twilio");

    return {
      externalCallId: firstString([body.sid, body.callSid, body.call_sid]),
      metadata: {
        provider: "twilio",
        response: body,
      },
      status: "running",
    } satisfies VoiceCampaignDialerResult;
  };

const campaignDialerProofProviders: VoiceCampaignDialerProofProvider[] = [
  "twilio",
  "telnyx",
  "plivo",
];

const joinUrlPath = (origin: string, path: string) =>
  `${origin.replace(/\/$/, "")}${path.startsWith("/") ? path : `/${path}`}`;

const serializeProofRequestBody = (body: RequestInit["body"]) => {
  if (body instanceof URLSearchParams) {
    return Object.fromEntries(body.entries());
  }
  if (typeof body === "string") {
    try {
      return JSON.parse(body) as unknown;
    } catch {
      return body;
    }
  }

  return body ? String(body) : undefined;
};

const createProofFetch = (
  provider: VoiceCampaignDialerProofProvider,
  requests: VoiceCampaignDialerProofCarrierRequest[],
) => {
  let sequence = 0;

  return async (url: string | URL | Request, init?: RequestInit) => {
    sequence += 1;
    requests.push({
      body: serializeProofRequestBody(init?.body),
      method: init?.method ?? "GET",
      provider,
      url: String(url),
    });

    const externalCallId = `dry-run-${provider}-${sequence}`;
    const payload =
      provider === "twilio"
        ? { sid: externalCallId }
        : provider === "telnyx"
          ? { data: { call_control_id: externalCallId } }
          : { request_uuid: externalCallId };

    return Response.json(payload);
  };
};

const createProofDialer = (input: {
  baseUrl: string;
  from: string;
  provider: VoiceCampaignDialerProofProvider;
  requests: VoiceCampaignDialerProofCarrierRequest[];
}): VoiceCampaignDialer => {
  const fetch = createProofFetch(input.provider, input.requests);

  if (input.provider === "twilio") {
    return createVoiceTwilioCampaignDialer({
      synthetic: true,
      accountSid: "AC_dry_run",
      answerUrl: joinUrlPath(input.baseUrl, "/api/twilio/voice"),
      apiBaseUrl: "https://twilio.dry-run.absolutejs.local",
      authToken: "dry-run-token",
      fetch,
      from: input.from,
      statusCallbackEvents: ["answered", "completed"],
      statusCallbackUrl: joinUrlPath(input.baseUrl, "/api/telephony-webhook"),
    });
  }

  if (input.provider === "telnyx") {
    return createVoiceTelnyxCampaignDialer({
      synthetic: true,
      apiBaseUrl: "https://telnyx.dry-run.absolutejs.local",
      apiKey: "dry-run-token",
      connectionId: "dry-run-connection",
      fetch,
      from: input.from,
      webhookUrl: joinUrlPath(input.baseUrl, "/api/telnyx/webhook"),
    });
  }

  return createVoicePlivoCampaignDialer({
    synthetic: true,
    answerUrl: joinUrlPath(input.baseUrl, "/api/plivo/voice"),
    apiBaseUrl: "https://plivo.dry-run.absolutejs.local",
    authId: "dry-run-auth-id",
    authToken: "dry-run-token",
    callbackUrl: joinUrlPath(input.baseUrl, "/api/plivo/webhook"),
    fetch,
    from: input.from,
  });
};

const runCampaignDialerProofForProvider = async (input: {
  baseUrl: string;
  from: string;
  provider: VoiceCampaignDialerProofProvider;
  store: VoiceCampaignStore;
}): Promise<VoiceCampaignDialerProofProviderResult> => {
  const carrierRequests: VoiceCampaignDialerProofCarrierRequest[] = [];
  const runtime: VoiceCampaignRuntime = createVoiceCampaign({
    synthetic: true,
    dialer: createProofDialer({
      baseUrl: input.baseUrl,
      from: input.from,
      provider: input.provider,
      requests: carrierRequests,
    }),
    store: input.store,
  });
  const proof = await runVoiceCampaignProof({
    campaign: {
      description:
        "Dry-run carrier dialer proof with campaign metadata and webhook outcome resolution.",
      id: `campaign-dialer-proof-${input.provider}-${crypto.randomUUID()}`,
      metadata: {
        mode: "dry-run",
        provider: input.provider,
      },
      name: `AbsoluteJS Voice ${input.provider} Campaign Dialer Proof`,
    },
    completeAttempts: false,
    recipients: [
      {
        id: `dialer-proof-${input.provider}-recipient`,
        metadata: {
          provider: input.provider,
          source: "campaign-dialer-proof",
        },
        name: `${input.provider} dry-run recipient`,
        phone: "+15550001001",
      },
    ],
    runtime,
  });
  const outcomes = await Promise.all(
    proof.tick.started.map((attempt) =>
      applyVoiceCampaignTelephonyOutcome(
        {
          decision: {
            action: "complete",
            confidence: "high",
            disposition: "completed",
            source: "status",
          },
          event: {
            metadata: {
              attemptId: attempt.id,
              campaignId: attempt.campaignId,
              externalCallId: attempt.externalCallId,
              voiceCampaignAttemptId: attempt.id,
              voiceCampaignId: attempt.campaignId,
            },
            provider: input.provider,
            status: "completed",
          },
        },
        {
          runtime,
        },
      ),
    ),
  );

  return {
    campaignId: proof.campaign.campaign.id,
    carrierRequests,
    final: await runtime.get(proof.campaign.campaign.id),
    outcomes,
    provider: input.provider,
    tick: proof.tick,
  };
};

export const assertVoiceCampaignDialerProofEvidence = (
  report: VoiceCampaignDialerProofReport,
  input: VoiceCampaignDialerProofAssertionInput = {},
): VoiceCampaignDialerProofAssertionReport =>
  assertVoiceEvidence(
    "Voice campaign dialer proof evidence assertion failed",
    evaluateVoiceCampaignDialerProofEvidence(report, input),
  );
export const evaluateVoiceCampaignDialerProofEvidence = (
  report: VoiceCampaignDialerProofReport,
  input: VoiceCampaignDialerProofAssertionInput = {},
): VoiceCampaignDialerProofAssertionReport => {
  const issues: string[] = [];
  const maxFailedProviders = input.maxFailedProviders ?? 0;
  const requireOk = input.requireOk ?? true;
  const requireDryRun = input.requireDryRun ?? true;
  const providers = report.providers
    .map((provider) => provider.provider)
    .sort();
  const carrierRequests = report.providers.reduce(
    (total, provider) => total + provider.carrierRequests.length,
    0,
  );
  const successfulOutcomes = report.providers.reduce(
    (total, provider) =>
      total + provider.outcomes.filter((outcome) => outcome.applied).length,
    0,
  );
  const failedProviders = report.providers.filter(
    (provider) =>
      provider.carrierRequests.length === 0 ||
      provider.outcomes.some((outcome) => !outcome.applied),
  ).length;

  if (requireOk && !report.ok) {
    issues.push("Expected campaign dialer proof to pass.");
  }
  if (requireDryRun && report.mode !== "dry-run") {
    issues.push(
      `Expected campaign dialer proof mode dry-run, found ${report.mode}.`,
    );
  }
  if (failedProviders > maxFailedProviders) {
    issues.push(
      `Expected at most ${String(maxFailedProviders)} failing campaign dialer provider(s), found ${String(failedProviders)}.`,
    );
  }
  if (
    input.minProviders !== undefined &&
    report.providers.length < input.minProviders
  ) {
    issues.push(
      `Expected at least ${String(input.minProviders)} campaign dialer provider(s), found ${String(report.providers.length)}.`,
    );
  }
  if (
    input.minCarrierRequests !== undefined &&
    carrierRequests < input.minCarrierRequests
  ) {
    issues.push(
      `Expected at least ${String(input.minCarrierRequests)} campaign dialer carrier request(s), found ${String(carrierRequests)}.`,
    );
  }
  if (
    input.minSuccessfulOutcomes !== undefined &&
    successfulOutcomes < input.minSuccessfulOutcomes
  ) {
    issues.push(
      `Expected at least ${String(input.minSuccessfulOutcomes)} applied campaign dialer outcome(s), found ${String(successfulOutcomes)}.`,
    );
  }
  for (const provider of input.requiredProviders ?? []) {
    if (!providers.includes(provider)) {
      issues.push(`Missing campaign dialer provider: ${provider}.`);
    }
  }

  return {
    carrierRequests,
    failedProviders,
    issues,
    mode: report.mode,
    ok: issues.length === 0,
    providers,
    successfulOutcomes,
    totalProviders: report.providers.length,
  };
};
export const getVoiceCampaignDialerProofStatus = (
  options: Pick<VoiceCampaignDialerProofOptions, "providers" | "runPath"> = {},
): VoiceCampaignDialerProofStatus => ({
  generatedAt: Date.now(),
  mode: "dry-run",
  ok: true,
  providers: options.providers ?? campaignDialerProofProviders,
  runPath: options.runPath,
  safe: true,
});
export const runVoiceCampaignDialerProof = async (
  options: VoiceCampaignDialerProofOptions = {},
): Promise<VoiceCampaignDialerProofReport> => {
  const providers = options.providers ?? campaignDialerProofProviders;
  const store = options.store ?? createVoiceMemoryCampaignStore();
  const results = await Promise.all(
    providers.map((provider) =>
      runCampaignDialerProofForProvider({
        baseUrl: options.baseUrl ?? "http://localhost",
        from: options.from ?? "+15550009999",
        provider,
        store,
      }),
    ),
  );

  return {
    generatedAt: Date.now(),
    mode: "dry-run",
    ok: results.every(
      (result) =>
        result.carrierRequests.length > 0 &&
        result.outcomes.every((outcome) => outcome.applied),
    ),
    providers: results,
  };
};
