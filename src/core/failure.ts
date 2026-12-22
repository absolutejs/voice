// What a speech provider's failure means, for `@absolutejs/voice/health`.
// Adapters call these where a request or stream fails, so a refused key or
// used-up credit fails the speech check at once, and a busy or unreachable
// provider counts in a row. The kind rides on the error as `voiceFailure`.

/** What is known about a failure besides the error itself. */
export type VoiceFailureFacts = {
  /** The HTTP status the provider answered with. */
  status?: number;
  /** The WebSocket close code. */
  closeCode?: number;
  /** The provider's own words: a response body, close reason or error code. */
  text?: string;
};

const HTTP_CLIENT_ERROR = 400;
const HTTP_UNAUTHORIZED = 401;
const HTTP_PAYMENT_REQUIRED = 402;
const HTTP_FORBIDDEN = 403;
const HTTP_REQUEST_TIMEOUT = 408;
const HTTP_TOO_MANY_REQUESTS = 429;
const HTTP_SERVER_ERROR = 500;
const HTTP_GATEWAY_TIMEOUT = 504;
const MAX_BODY_IN_MESSAGE = 200;

/* Close codes every WebSocket server shares. Providers' own 4xxx codes are
 * read from their reasons, which name what went wrong. */
const CLOSE_ABNORMAL = 1006;
const CLOSE_INTERNAL_ERROR = 1011;
const CLOSE_SERVICE_RESTART = 1012;
const CLOSE_TRY_AGAIN_LATER = 1013;

const ALLOWANCE =
  /insufficient[ _](?:credits?|balance|funds|quota)|quota[ _](?:exceeded|exhausted)|exceeded your (?:current )?quota|out of (?:credits?|characters)|credit limit|payment required|usage limit|character limit|billing (?:hard )?limit|subscription (?:has )?(?:expired|inactive)/iu;
const CREDENTIALS =
  /invalid[ _](?:api[ _]?)?key|api[ _]?key (?:is )?(?:invalid|missing|not valid)|unauthori[sz]ed|authentication (?:failed|error|required)|invalid[ _](?:token|credentials|subscription key)|not authori[sz]ed|permission[ _]denied|access denied|forbidden/iu;
const BUSY =
  /rate[ _]?limit|too many requests|concurren(?:t|cy) (?:limit|requests)|overloaded|server is busy|capacity/iu;
const TIMEOUT = /timed? ?out|timeout|deadline exceeded/iu;
const DOWN =
  /ECONNREFUSED|ECONNRESET|ENOTFOUND|EAI_AGAIN|EPIPE|fetch failed|socket hang up|network error|connection (?:closed|reset|refused)|service unavailable/iu;

/* A WebSocket whose upgrade the provider refused says the HTTP status only in
 * its message: Bun's "Expected 101 status code: 401", the ws library's
 * "Unexpected server response: 401". */
const UPGRADE_STATUS =
  /(?:Expected 101 status code|Unexpected server response):? (\d{3})/u;

const upgradeStatus = (text: string) => {
  const match = UPGRADE_STATUS.exec(text);

  return match?.[1] === undefined ? undefined : Number(match[1]);
};

/** The kind of failure the facts describe. */
export const classifyVoiceFailure = (facts: VoiceFailureFacts) => {
  const text = facts.text ?? "";
  const { closeCode } = facts;
  const status = facts.status ?? upgradeStatus(text);
  // Words beat statuses: providers answer used-up credit with 429 or 403.
  if (ALLOWANCE.test(text)) return "allowance";
  if (status === HTTP_UNAUTHORIZED || status === HTTP_FORBIDDEN)
    return "credentials";
  if (status === HTTP_PAYMENT_REQUIRED) return "allowance";
  if (status === HTTP_TOO_MANY_REQUESTS) return "busy";
  if (status === HTTP_REQUEST_TIMEOUT || status === HTTP_GATEWAY_TIMEOUT)
    return "timeout";
  if (status !== undefined && status >= HTTP_SERVER_ERROR) return "down";
  if (CREDENTIALS.test(text)) return "credentials";
  if (BUSY.test(text) || closeCode === CLOSE_TRY_AGAIN_LATER) return "busy";
  if (TIMEOUT.test(text)) return "timeout";
  if (status !== undefined && status >= HTTP_CLIENT_ERROR) return "refused";
  if (
    DOWN.test(text) ||
    closeCode === CLOSE_ABNORMAL ||
    closeCode === CLOSE_INTERNAL_ERROR ||
    closeCode === CLOSE_SERVICE_RESTART
  )
    return "down";

  return "error";
};

const errorWords = (error: unknown) => {
  if (!(error instanceof Object)) return typeof error === "string" ? error : "";
  const words = ["name", "code", "message"]
    .map((key) => Reflect.get(error, key))
    .filter((value) => typeof value === "string" || typeof value === "number");

  return words.join(" ");
};

/**
 * Says what an error means by setting `voiceFailure` on it (not enumerable,
 * and only when it has none), and returns it. Anything that isn't an Error is
 * wrapped in one first. The kind is read from the facts and the error's own
 * name, code and message.
 */
export const markVoiceFailure = (
  error: unknown,
  facts: VoiceFailureFacts = {},
) => {
  const marked =
    error instanceof Error ? error : new Error(errorWords(error) || "unknown");
  if (Reflect.get(marked, "voiceFailure") !== undefined) return marked;
  const failure = classifyVoiceFailure({
    ...facts,
    text: [facts.text, errorWords(marked)].filter(Boolean).join(" "),
  });
  Object.defineProperty(marked, "voiceFailure", {
    configurable: true,
    value: failure,
  });

  return marked;
};

/** An error for a provider's failed HTTP response, its body (shortened) in the
 *  message, with `status` and `voiceFailure` set. */
export const voiceHttpError = (
  provider: string,
  response: Pick<Response, "status" | "statusText">,
  body = "",
) => {
  const error = Object.assign(
    new Error(
      `${provider} returned ${String(response.status)} ${response.statusText}${
        body ? `: ${body.slice(0, MAX_BODY_IN_MESSAGE)}` : ""
      }`,
    ),
    { status: response.status },
  );

  return markVoiceFailure(error, { status: response.status, text: body });
};
