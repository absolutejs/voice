import { serverMessageToAction } from "./actions";
import { createVoiceBrowserMediaReporter } from "./browserMedia";
import { createVoiceConnection } from "./connection";
import { createVoiceStreamStore } from "./store";
import type { VoiceConnectionOptions, VoiceStream } from "../core/types";

export const createVoiceStream = <TResult = unknown>(
  path: string,
  options: VoiceConnectionOptions = {},
): VoiceStream<TResult> => {
  const connection = createVoiceConnection(path, options);
  let store = createVoiceStreamStore<TResult>();
  const browserMediaReporter =
    options.browserMedia && typeof window !== "undefined"
      ? createVoiceBrowserMediaReporter({
          ...options.browserMedia,
          getScenarioId: () =>
            options.browserMedia
              ? (options.browserMedia.getScenarioId?.() ??
                connection.getScenarioId())
              : connection.getScenarioId(),
          getSessionId: () =>
            options.browserMedia
              ? (options.browserMedia.getSessionId?.() ??
                connection.getSessionId())
              : connection.getSessionId(),
        })
      : null;
  const subscribers = new Set<() => void>();
  let disposed = false;
  const start = (input?: { scenarioId?: string; sessionId?: string }) =>
    Promise.resolve().then(() => {
      if (disposed) return;
      if (!input?.sessionId && !input?.scenarioId) {
        return;
      }

      connection.start(input);
      browserMediaReporter?.start();
    });

  const notify = () => {
    subscribers.forEach((subscriber) => subscriber());
  };
  const reportReconnect = () => {
    if (!options.reconnectReportPath || typeof fetch === "undefined") {
      return;
    }

    const snapshot = store.getSnapshot();
    const body = JSON.stringify({
      at: Date.now(),
      reconnect: snapshot.reconnect,
      scenarioId: snapshot.scenarioId,
      sessionId: connection.getSessionId(),
      turnIds: snapshot.turns.map((turn) => turn.id),
    });
    void fetch(options.reconnectReportPath, {
      body,
      headers: {
        "Content-Type": "application/json",
      },
      keepalive: true,
      method: "POST",
    }).catch(() => {});
  };

  const unsubscribeConnection = connection.subscribe((message) => {
    const action = serverMessageToAction<TResult>(message as never);
    if (action) {
      if (
        options.synthetic !== true &&
        ((action.type === "error" && action.recoverable === false) ||
          (action.type === "connection" &&
            action.reconnect.status === "reconnecting"))
      )
        store = createVoiceStreamStore<TResult>();
      store.dispatch(action);
      if (message.type === "connection") {
        reportReconnect();
      }
      notify();
    }
  });

  return {
    start,
    get assistantAudio() {
      return store.getSnapshot().assistantAudio;
    },
    get assistantTexts() {
      return store.getSnapshot().assistantTexts;
    },
    get assistantStreamingText() {
      return store.getSnapshot().assistantStreamingText;
    },
    get call() {
      return store.getSnapshot().call;
    },
    callControl(message) {
      return connection.callControl(message);
    },
    close(reason?: string) {
      disposed = true;
      unsubscribeConnection();
      browserMediaReporter?.close();
      connection.close(reason);
      if (options.synthetic !== true) store = createVoiceStreamStore<TResult>();
      store.dispatch({ type: "disconnected" });
      notify();
    },
    disconnect() {
      disposed = true;
      unsubscribeConnection();
      browserMediaReporter?.close();
      connection.disconnect();
      if (options.synthetic !== true) store = createVoiceStreamStore<TResult>();
      store.dispatch({ type: "disconnected" });
      notify();
    },
    beginCapture: connection.beginCapture,
    awaitingTurn: connection.awaitingTurn,
    interruptTurn: connection.interruptTurn,
    endTurn() {
      connection.endTurn();
    },
    get error() {
      return store.getSnapshot().error;
    },
    getServerSnapshot() {
      return store.getServerSnapshot();
    },
    getSnapshot() {
      return store.getSnapshot();
    },
    get isConnected() {
      return store.getSnapshot().isConnected;
    },
    get partial() {
      return store.getSnapshot().partial;
    },
    get playbackRate() {
      return store.getSnapshot().playbackRate;
    },
    get paused() {
      return store.getSnapshot().paused;
    },
    get pauseExpiresAt() {
      return store.getSnapshot().pauseExpiresAt;
    },
    get reconnect() {
      return store.getSnapshot().reconnect;
    },
    get scenarioId() {
      return store.getSnapshot().scenarioId;
    },
    sendAudio(audio: Uint8Array | ArrayBuffer) {
      connection.sendAudio(audio);
    },
    get sessionId() {
      return connection.getSessionId();
    },
    get sessionMetadata() {
      return store.getSnapshot().sessionMetadata;
    },
    simulateDisconnect() {
      connection.simulateDisconnect();
    },
    get status() {
      return store.getSnapshot().status;
    },
    subscribe(subscriber: () => void) {
      subscribers.add(subscriber);

      return () => {
        subscribers.delete(subscriber);
      };
    },
    get turns() {
      return store.getSnapshot().turns;
    },
  };
};
