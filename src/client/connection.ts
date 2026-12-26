import { captureClient } from "./captureClient";
import type { BeginCapture } from "../core/captureProtocol";
import type {
  VoiceClientMessage,
  VoiceConnectionOptions,
  VoiceServerMessage,
} from "../core/types";

const WS_OPEN = 1;

const WS_CLOSED = 3;
const WS_NORMAL_CLOSURE = 1000;
const WS_UNAUTHORIZED = 4401;
const WS_FORBIDDEN = 4403;
const WS_INITIALIZATION_FAILED = 4500;
// 15 attempts of exponential backoff capped at 8s ≈ a 95s retry window — long
// enough to ride out a server redeploy (build + drain + restart) so a caller
// mid-intake reconnects to their resumed session instead of losing the call.
const DEFAULT_MAX_RECONNECT_ATTEMPTS = 15;
const DEFAULT_PING_INTERVAL = 30_000;
const DEFAULT_RECONNECT_RESET_AFTER_MS = 30_000;
const DEFAULT_CALL_CONTROL_ACK_TIMEOUT_MS = 5_000;
const DEFAULT_PREPARE_RECONNECT_TIMEOUT_MS = 10_000;
const MAX_PENDING_CONTROL_MESSAGES = 100;
const RECONNECT_BASE_DELAY_MS = 500;
const DEFAULT_RECONNECT_MAX_DELAY_MS = 8_000;

const isArrayBufferBacked = (
  value: Uint8Array,
): value is Uint8Array<ArrayBuffer> => value.buffer instanceof ArrayBuffer;

/* WebSocket.send takes bytes backed by an ArrayBuffer; a view over a
 * SharedArrayBuffer is copied into one first. */
const toSendable = (value: string | Uint8Array | ArrayBuffer) => {
  if (typeof value === "string" || value instanceof ArrayBuffer) return value;
  if (isArrayBufferBacked(value)) return value;

  return new Uint8Array(value);
};

/** Exponential reconnect backoff for attempt N (1-based): baseMs doubles each
 *  attempt, capped at maxDelayMs. Exported so the backoff window is unit-tested
 *  without a DOM/WebSocket harness. */
export const computeVoiceReconnectDelayMs = (
  attempt: number,
  baseMs: number,
  maxDelayMs: number,
) => Math.min(maxDelayMs, baseMs * 2 ** (Math.max(1, attempt) - 1));

const DEFAULT_SCENARIO_QUERY_PARAM = "scenarioId";

type VoiceConnectionState = {
  isConnected: boolean;
  pendingMessages: string[];
  pingInterval: ReturnType<typeof setInterval> | null;
  scenarioId: string | null;
  reconnectAttempts: number;
  reconnectResetTimeout: ReturnType<typeof setTimeout> | null;
  reconnectTimeout: ReturnType<typeof setTimeout> | null;
  sessionId: string;
  ws: WebSocket | null;
};

type VoiceConnectionHandle = {
  beginCapture: BeginCapture;
  callControl: (
    message: Omit<
      VoiceClientMessage & { type: "call_control" },
      "requestId" | "type"
    >,
  ) => Promise<void>;
  start: (input?: { sessionId?: string; scenarioId?: string }) => void;
  close: (reason?: string) => void;
  disconnect: () => void;
  awaitingTurn: () => boolean;
  interruptTurn: () => Promise<void>;
  endTurn: () => void;
  getReadyState: () => number;
  getScenarioId: () => string;
  getSessionId: () => string;
  send: (message: VoiceClientMessage) => void;
  sendAudio: (audio: Uint8Array | ArrayBuffer) => void;
  simulateDisconnect: () => void;
  subscribe: (callback: (message: VoiceServerMessage) => void) => () => void;
};

export class VoiceReconnectRejectedError extends Error {
  constructor(message = "Voice authorization could not be renewed.") {
    super(message);
    this.name = "VoiceReconnectRejectedError";
  }
}

const noop = () => {};
const noopAsync = () => Promise.resolve();
const noopUnsubscribe = () => noop;

const NOOP_CONNECTION: VoiceConnectionHandle = {
  beginCapture: async () => {
    throw Error("Unavailable");
  },
  callControl: noopAsync,
  close: noop,
  disconnect: noop,
  awaitingTurn: () => false,
  interruptTurn: noopAsync,
  endTurn: noop,
  send: noop,
  sendAudio: noop,
  simulateDisconnect: noop,
  subscribe: noopUnsubscribe,
  getReadyState: () => WS_CLOSED,
  getScenarioId: () => "",
  getSessionId: () => "",
  start: () => {},
};

const createSessionId = () => crypto.randomUUID();

const buildWsUrl = (
  path: string,
  sessionId: string,
  scenarioId: string | null,
  query: Record<string, string>,
) => {
  const { hostname, port, protocol } = window.location;
  const wsProtocol = protocol === "https:" ? "wss:" : "ws:";
  const portSuffix = port ? `:${port}` : "";
  const url = new URL(`${wsProtocol}//${hostname}${portSuffix}${path}`);
  url.searchParams.set("sessionId", sessionId);

  if (scenarioId) {
    url.searchParams.set(DEFAULT_SCENARIO_QUERY_PARAM, scenarioId);
  }
  for (const [key, value] of Object.entries(query)) {
    if (key !== "sessionId" && key !== DEFAULT_SCENARIO_QUERY_PARAM && value) {
      url.searchParams.set(key, value);
    }
  }

  return url.toString();
};

const isVoiceServerMessage = (value: unknown): value is VoiceServerMessage => {
  if (!value || typeof value !== "object" || !("type" in value)) {
    return false;
  }

  switch (value.type) {
    case "audio":
    case "assistant":
    case "call_lifecycle":
    case "call_control_ack":
    case "complete":
    case "connection":
    case "error":
    case "final":
    case "partial":
    case "playback_rate":
    case "pong":
    case "replay":
    case "session":
    case "turn":
      return true;
    default:
      return false;
  }
};

const parseServerMessage = (event: MessageEvent) => {
  if (typeof event.data !== "string") {
    return null;
  }

  try {
    const parsed = JSON.parse(event.data) as unknown;

    return isVoiceServerMessage(parsed) ? parsed : null;
  } catch {
    return null;
  }
};

export const createVoiceConnection = (
  path: string,
  options: VoiceConnectionOptions = {},
) => {
  if (typeof window === "undefined") {
    return NOOP_CONNECTION;
  }

  const listeners = new Set<(message: VoiceServerMessage) => void>();
  const pendingCallControls = new Map<
    string,
    {
      reject: (error: Error) => void;
      resolve: () => void;
      timeout: ReturnType<typeof setTimeout>;
    }
  >();
  let identity:
    | { connectionId: string; sessionId: string; turnId: string | null }
    | undefined;
  let waiting = false;
  let stopping = false;
  let stopAck:
    | {
        key: string;
        resolve: () => void;
        reject: (reason: Error) => void;
        timer: ReturnType<typeof setTimeout>;
      }
    | undefined;
  function finishStop(ok = false) {
    if (!stopAck) return;
    clearTimeout(stopAck.timer);
    const pending = stopAck;
    stopAck = undefined;
    if (ok) pending.resolve();
    else pending.reject(Error("Interruption unconfirmed"));
  }
  function interruptTurn() {
    if (options.synthetic === true) return Promise.resolve();
    const ws = state.ws;
    if (!ws || ws.readyState !== WS_OPEN || stopping || !identity?.turnId) {
      if (!stopping) disconnect();
      return Promise.reject(Error("No current Voice turn"));
    }
    stopping = true;
    captures.clear();
    const key = crypto.randomUUID();
    const { promise, resolve, reject } = Promise.withResolvers<void>();
    stopAck = {
      key,
      resolve,
      reject,
      timer: setTimeout(() => {
        finishStop();
        disconnect();
      }, 3000),
    };
    try {
      ws.send(
        JSON.stringify({ ...identity, type: "interrupt", requestId: key }),
      );
    } catch {
      finishStop();
      disconnect();
    }
    return promise;
  }
  const shouldReconnect = options.reconnect !== false;
  const maxReconnectAttempts =
    options.maxReconnectAttempts ?? DEFAULT_MAX_RECONNECT_ATTEMPTS;
  const reconnectMaxDelayMs =
    options.reconnectMaxDelayMs ?? DEFAULT_RECONNECT_MAX_DELAY_MS;
  const pingInterval = options.pingInterval ?? DEFAULT_PING_INTERVAL;
  const reconnectResetAfterMs =
    options.reconnectResetAfterMs ?? DEFAULT_RECONNECT_RESET_AFTER_MS;
  let lifecycleGeneration = 0;
  let disposed = false;
  let reconnectPreparationAbort: AbortController | null = null;

  // Exponential backoff: 500ms, 1s, 2s, 4s, 8s, 8s… capped at reconnectMaxDelayMs.
  // A short first retry recovers instantly from a blip; the cap keeps later
  // retries spanning a long outage (a deploy) without hammering the server.
  const computeReconnectDelayMs = (attempt: number) =>
    computeVoiceReconnectDelayMs(
      attempt,
      RECONNECT_BASE_DELAY_MS,
      reconnectMaxDelayMs,
    );

  const state: VoiceConnectionState = {
    isConnected: false,
    pendingMessages: [],
    scenarioId: options.scenarioId ?? null,
    pingInterval: null,
    reconnectAttempts: 0,
    reconnectResetTimeout: null,
    reconnectTimeout: null,
    sessionId: options.sessionId ?? createSessionId(),
    ws: null,
  };

  const captures = captureClient(options.proveCapture, () =>
    !stopping && !disposed && identity && state.ws?.readyState === 1
      ? { ...identity, ws: state.ws }
      : undefined,
  );
  const emitConnection = (
    reconnect: VoiceServerMessage & { type: "connection" },
  ) => {
    listeners.forEach((listener) => listener(reconnect));
  };
  const emitTerminalFailure = (message: string) => {
    listeners.forEach((listener) =>
      listener({
        message,
        recoverable: false,
        type: "error",
      }),
    );
    emitConnection({
      reconnect: {
        attempts: state.reconnectAttempts,
        maxAttempts: maxReconnectAttempts,
        status: "exhausted",
      },
      type: "connection",
    });
  };

  const clearTimers = () => {
    if (state.pingInterval) {
      clearInterval(state.pingInterval);
      state.pingInterval = null;
    }

    if (state.reconnectTimeout) {
      clearTimeout(state.reconnectTimeout);
      state.reconnectTimeout = null;
    }

    if (state.reconnectResetTimeout) {
      clearTimeout(state.reconnectResetTimeout);
      state.reconnectResetTimeout = null;
    }
  };

  const flushPendingMessages = () => {
    if (state.ws?.readyState !== WS_OPEN) {
      return;
    }

    while (state.pendingMessages.length > 0) {
      const next = state.pendingMessages.shift();

      if (next !== undefined) {
        state.ws.send(next);
      }
    }
  };

  const rejectPendingCallControls = (message: string) => {
    for (const pending of pendingCallControls.values()) {
      clearTimeout(pending.timeout);
      pending.reject(new Error(message));
    }
    pendingCallControls.clear();
  };

  const scheduleReconnect = () => {
    if (disposed) return;
    const scheduledGeneration = lifecycleGeneration;
    state.reconnectAttempts += 1;
    const delayMs = computeReconnectDelayMs(state.reconnectAttempts);
    const nextAttemptAt = Date.now() + delayMs;
    emitConnection({
      reconnect: {
        attempts: state.reconnectAttempts,
        lastDisconnectAt: Date.now(),
        maxAttempts: maxReconnectAttempts,
        nextAttemptAt,
        status: "reconnecting",
      },
      type: "connection",
    });
    state.reconnectTimeout = setTimeout(async () => {
      if (disposed || lifecycleGeneration !== scheduledGeneration) return;
      if (state.reconnectAttempts > maxReconnectAttempts) {
        emitTerminalFailure("Voice connection could not be restored.");

        return;
      }

      try {
        if (options.prepareReconnect) {
          const preparationAbort = new AbortController();
          reconnectPreparationAbort = preparationAbort;
          const timeout = setTimeout(
            () =>
              preparationAbort.abort("Voice reconnect preparation timed out"),
            options.prepareReconnectTimeoutMs ??
              DEFAULT_PREPARE_RECONNECT_TIMEOUT_MS,
          );
          try {
            await Promise.race([
              options.prepareReconnect({
                attempt: state.reconnectAttempts,
                path,
                scenarioId: state.scenarioId,
                sessionId: state.sessionId,
                signal: preparationAbort.signal,
              }),
              new Promise<never>((_, reject) => {
                preparationAbort.signal.addEventListener(
                  "abort",
                  () =>
                    reject(new Error("Voice reconnect preparation timed out.")),
                  { once: true },
                );
              }),
            ]);
          } finally {
            clearTimeout(timeout);
            if (reconnectPreparationAbort === preparationAbort) {
              reconnectPreparationAbort = null;
            }
          }
        }
      } catch (error) {
        if (disposed || lifecycleGeneration !== scheduledGeneration) return;
        if (error instanceof VoiceReconnectRejectedError) {
          emitTerminalFailure(error.message);

          return;
        }
        if (state.reconnectAttempts < maxReconnectAttempts) {
          scheduleReconnect();
        } else {
          emitTerminalFailure(
            "Voice authorization could not be renewed for reconnect.",
          );
        }

        return;
      }

      if (disposed || lifecycleGeneration !== scheduledGeneration) return;
      connect();
    }, delayMs);
  };

  const connect = () => {
    if (options.synthetic === true) {
      dial();
      return;
    }
    if (
      path.includes("//") ||
      !options.authorizeSocket ||
      options.query ||
      options.scenarioId ||
      !/^\/[a-zA-Z0-9_/-]+$/.test(path) ||
      window.location.protocol !== "https:"
    )
      throw Error("Secure Voice grant hook required");
    const gen = lifecycleGeneration,
      controller = new AbortController();
    reconnectPreparationAbort = controller;
    const timer = setTimeout(() => controller.abort(), 10000);
    void Promise.race([
      Promise.resolve().then(() => {
        controller.signal.throwIfAborted();
        return options.authorizeSocket!({
          path,
          sessionId: state.sessionId,
          attempt: state.reconnectAttempts,
          signal: controller.signal,
        });
      }),
      new Promise<never>((_, reject) =>
        controller.signal.addEventListener(
          "abort",
          () => reject(Error("Expired")),
          { once: true },
        ),
      ),
    ])
      .then(() => {
        if (
          !disposed &&
          gen === lifecycleGeneration &&
          !controller.signal.aborted
        )
          dial();
      })
      .catch(() => {
        if (!disposed && gen === lifecycleGeneration)
          emitTerminalFailure("Voice admission failed.");
      })
      .finally(() => {
        clearTimeout(timer);
        if (reconnectPreparationAbort === controller)
          reconnectPreparationAbort = null;
      });
  };
  const dial = () => {
    if (disposed) return;
    const ws = new WebSocket(
      buildWsUrl(path, state.sessionId, state.scenarioId, options.query ?? {}),
    );
    ws.binaryType = "arraybuffer";

    ws.onopen = () => {
      if (state.ws !== ws) {
        ws.close(WS_NORMAL_CLOSURE);

        return;
      }
      const wasReconnecting = state.reconnectAttempts > 0;
      state.isConnected = true;
      flushPendingMessages();

      if (wasReconnecting) {
        emitConnection({
          reconnect: {
            attempts: state.reconnectAttempts,
            lastResumedAt: Date.now(),
            maxAttempts: maxReconnectAttempts,
            status: "resumed",
          },
          type: "connection",
        });
        state.reconnectResetTimeout = setTimeout(() => {
          if (state.ws === ws && ws.readyState === WS_OPEN) {
            state.reconnectAttempts = 0;
          }
          state.reconnectResetTimeout = null;
        }, reconnectResetAfterMs);
      }

      state.pingInterval = setInterval(() => {
        if (ws.readyState === WS_OPEN) {
          ws.send(JSON.stringify({ type: "ping" }));
        }
      }, pingInterval);
    };

    ws.onmessage = (event) => {
      if (state.ws !== ws) return;
      if (options.synthetic !== true) {
        let frame;
        try {
          frame = JSON.parse(event.data);
        } catch {
          return;
        }
        if (!frame || typeof frame !== "object") return;
        if (stopping) {
          if (
            frame.type === "voice_stop_ack" &&
            frame.action === "interrupt" &&
            stopAck &&
            frame.requestId === stopAck.key &&
            frame.sessionId === identity?.sessionId &&
            frame.connectionId === identity?.connectionId &&
            frame.turnId === identity?.turnId
          )
            finishStop(true);
          return;
        }
        if (frame.type === "capture_grant" || frame.type === "capture_active") {
          captures.message(frame);
          return;
        }
        if (frame.type === "voice_state") {
          const { sessionId, connectionId, turnId } = frame;
          if (
            sessionId !== state.sessionId ||
            typeof connectionId !== "string" ||
            !/^[a-f0-9]{64}$/.test(connectionId) ||
            (identity && identity.connectionId !== connectionId) ||
            (turnId !== null &&
              (typeof turnId !== "string" ||
                !/^[A-Za-z0-9_.:@-]{1,192}$/.test(turnId)))
          )
            return disconnect();
          waiting = turnId !== null;
          identity = { connectionId, sessionId, turnId };
          return;
        }
        if (
          frame.type === "audio" &&
          (!identity?.turnId ||
            frame.turnId !== identity.turnId ||
            frame.sessionId !== identity.sessionId ||
            frame.connectionId !== identity.connectionId)
        )
          return;
      }
      const parsed = parseServerMessage(event);
      if (parsed?.type === "audio" || parsed?.type === "assistant")
        waiting = false;
      if (!parsed) {
        return;
      }

      if (parsed.type === "session") {
        state.sessionId = parsed.sessionId;
        state.scenarioId = parsed.scenarioId ?? state.scenarioId;
      }

      if (parsed.type === "call_control_ack") {
        const pending = pendingCallControls.get(parsed.requestId);
        if (pending) {
          clearTimeout(pending.timeout);
          pendingCallControls.delete(parsed.requestId);
          if (parsed.ok) {
            pending.resolve();
          } else {
            pending.reject(
              new Error(parsed.message ?? `${parsed.action} was not applied`),
            );
          }
        }
      }

      listeners.forEach((listener) => listener(parsed));
    };

    ws.onclose = (event) => {
      if (state.ws !== ws) return;
      finishStop();
      waiting = false;
      identity = undefined;
      captures.clear();
      state.ws = null;
      state.isConnected = false;
      clearTimers();
      rejectPendingCallControls("Voice connection interrupted");

      const reconnectable =
        !stopping &&
        shouldReconnect &&
        event.code !== WS_NORMAL_CLOSURE &&
        event.code !== WS_UNAUTHORIZED &&
        event.code !== WS_FORBIDDEN &&
        event.code !== WS_INITIALIZATION_FAILED &&
        state.reconnectAttempts < maxReconnectAttempts;
      const authorizationFailure =
        event.code === WS_UNAUTHORIZED || event.code === WS_FORBIDDEN;
      const initializationFailure = event.code === WS_INITIALIZATION_FAILED;
      if (authorizationFailure) {
        listeners.forEach((listener) =>
          listener({
            message:
              event.code === WS_UNAUTHORIZED
                ? "Voice authorization expired or was rejected."
                : "Voice authorization was forbidden.",
            recoverable: false,
            type: "error",
          }),
        );
      }
      if (initializationFailure) {
        listeners.forEach((listener) =>
          listener({
            message: "Voice provider initialization failed.",
            recoverable: false,
            type: "error",
          }),
        );
      }

      if (
        options.synthetic !== true &&
        (stopping || !shouldReconnect || event.code === WS_NORMAL_CLOSURE)
      ) {
        emitTerminalFailure("Voice session stopped");
        return;
      }
      if (reconnectable) {
        scheduleReconnect();
      } else if (shouldReconnect && event.code !== WS_NORMAL_CLOSURE) {
        if (authorizationFailure) {
          emitConnection({
            reconnect: {
              attempts: state.reconnectAttempts,
              lastDisconnectAt: Date.now(),
              maxAttempts: maxReconnectAttempts,
              status: "exhausted",
            },
            type: "connection",
          });
        } else if (!initializationFailure) {
          emitTerminalFailure("Voice connection could not be restored.");
        }
      }
    };

    state.ws = ws;
  };

  const sendSerialized = (value: string | Uint8Array | ArrayBuffer) => {
    if (disposed || stopping) return;
    if (state.ws?.readyState === WS_OPEN) {
      state.ws.send(toSendable(value));

      return;
    }

    if (typeof value !== "string" || options.synthetic !== true) {
      return;
    }
    if (state.pendingMessages.length >= MAX_PENDING_CONTROL_MESSAGES) {
      state.pendingMessages.shift();
    }
    state.pendingMessages.push(value);
  };

  const send = (message: VoiceClientMessage) => {
    sendSerialized(JSON.stringify(message));
  };

  const start = (input: { sessionId?: string; scenarioId?: string } = {}) => {
    if (input.sessionId && input.sessionId !== state.sessionId) {
      throw new Error(
        "Voice session switching requires a new connection instance.",
      );
    }
    if (input.sessionId) {
      state.sessionId = input.sessionId;
    }

    if (input.scenarioId) {
      state.scenarioId = input.scenarioId;
    }

    send({
      scenarioId: state.scenarioId ?? undefined,
      sessionId: state.sessionId,
      type: "start",
    });
  };

  const sendAudio = (audio: Uint8Array | ArrayBuffer) => {
    if (options.synthetic !== true) throw Error("Use a capture lease");
    sendSerialized(audio);
  };

  const endTurn = () => {
    send({ type: "end_turn" });
  };

  const callControl = (
    message: Omit<
      VoiceClientMessage & { type: "call_control" },
      "requestId" | "type"
    >,
  ) => {
    if (state.ws?.readyState !== WS_OPEN) {
      return Promise.reject(
        new Error(`${message.action} is unavailable while disconnected`),
      );
    }
    const requestId = crypto.randomUUID();
    const { promise, reject, resolve } = Promise.withResolvers<void>();
    const timeout = setTimeout(() => {
      pendingCallControls.delete(requestId);
      reject(new Error(`${message.action} acknowledgement timed out`));
    }, DEFAULT_CALL_CONTROL_ACK_TIMEOUT_MS);
    pendingCallControls.set(requestId, { reject, resolve, timeout });
    state.ws.send(
      JSON.stringify({
        ...message,
        requestId,
        type: "call_control",
      }),
    );

    return promise;
  };

  const close = (reason = "client-close") => {
    finishStop();
    disposed = true;
    captures.clear();
    reconnectPreparationAbort?.abort();
    reconnectPreparationAbort = null;
    lifecycleGeneration += 1;
    clearTimers();
    rejectPendingCallControls("Voice connection closed");
    state.pendingMessages.length = 0;

    if (state.ws) {
      const ws = state.ws;
      state.ws = null;
      if (ws.readyState === WS_OPEN) {
        ws.send(JSON.stringify({ reason, type: "close" }));
      }
      ws.close(WS_NORMAL_CLOSURE);
    }

    state.isConnected = false;
    listeners.clear();
  };

  const disconnect = () => {
    finishStop();
    disposed = true;
    captures.clear();
    reconnectPreparationAbort?.abort();
    reconnectPreparationAbort = null;
    lifecycleGeneration += 1;
    clearTimers();
    rejectPendingCallControls("Voice connection disconnected");
    state.pendingMessages.length = 0;
    if (state.ws) {
      const ws = state.ws;
      state.ws = null;
      ws.close(WS_NORMAL_CLOSURE);
    }
    state.isConnected = false;
    listeners.clear();
  };

  const simulateDisconnect = () => {
    if (state.ws?.readyState === WS_OPEN) {
      state.ws.close(4000, "absolutejs-voice-reconnect-proof");
    }
  };

  const subscribe = (callback: (message: VoiceServerMessage) => void) => {
    listeners.add(callback);

    return () => {
      listeners.delete(callback);
    };
  };

  connect();

  return {
    callControl,
    close,
    disconnect,
    endTurn,
    send,
    sendAudio,
    simulateDisconnect,
    start,
    subscribe,
    getReadyState: () => state.ws?.readyState ?? WS_CLOSED,
    getScenarioId: () => state.scenarioId ?? "",
    awaitingTurn: () => waiting && !stopping,
    interruptTurn,
    beginCapture: captures.begin,
    getSessionId: () => state.sessionId,
  };
};

export async function authorizeVoiceSocket({
  resume,
  path,
  sessionId,
  signal,
}: {
  path: string;
  sessionId: string;
  resume?: string;
  signal: AbortSignal;
}) {
  if (
    window.location.protocol !== "https:" ||
    path.includes("//") ||
    !/^\/[\w/-]+$/.test(path)
  )
    throw Error("Invalid Voice path");
  const response = await fetch(
    path +
      "/grant?sessionId=" +
      encodeURIComponent(sessionId) +
      (resume ? "&resume=" + encodeURIComponent(resume) : ""),
    {
      signal,
      credentials: "same-origin",
      method: "POST",
      redirect: "error",
      cache: "no-store",
      mode: "same-origin",
    },
  );
  if (response.status !== 204) throw Error("Voice grant denied");
}
