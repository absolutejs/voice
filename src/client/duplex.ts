import { createVoiceAudioPlayer } from "./audioPlayer";
import { createVoiceController } from "./controller";
import type {
  VoiceAudioPlayer,
  VoiceBargeInBinding,
  VoiceBargeInOptions,
  VoiceController,
  VoiceDuplexController,
  VoiceDuplexControllerOptions,
} from "../core/types";

const DEFAULT_INTERRUPT_THRESHOLD = 0.08;

const shouldInterruptForLevel = (
  level: number,
  options: VoiceBargeInOptions = {},
) =>
  (options.enabled ?? true) &&
  level >= (options.interruptThreshold ?? DEFAULT_INTERRUPT_THRESHOLD);

export const bindVoiceBargeIn = <TResult = unknown>(
  controller: Pick<
    VoiceController<TResult>,
    | "awaitingTurn"
    | "interruptTurn"
    | "partial"
    | "sendAudio"
    | "sessionId"
    | "subscribe"
  >,
  player: Pick<
    VoiceAudioPlayer,
    | "interrupt"
    | "isPlaying"
    | "lastInterruptLatencyMs"
    | "lastPlaybackStopLatencyMs"
  >,
  options: VoiceBargeInOptions = {},
): VoiceBargeInBinding => {
  let lastPartial = controller.partial;

  const interruptIfPlaying = (
    reason: Parameters<
      NonNullable<VoiceBargeInOptions["monitor"]>["recordRequested"]
    >[0]["reason"],
  ) => {
    if (
      (!player.isPlaying && !controller.awaitingTurn?.()) ||
      options.enabled === false
    ) {
      options.monitor?.recordSkipped({
        reason,
        sessionId: controller.sessionId,
      });

      return;
    }

    options.monitor?.recordRequested({
      reason,
      sessionId: controller.sessionId,
    });
    void Promise.all([player.interrupt(), controller.interruptTurn?.()])
      .then(() => {
        options.monitor?.recordStopped({
          latencyMs: player.lastInterruptLatencyMs,
          playbackStopLatencyMs: player.lastPlaybackStopLatencyMs,
          reason,
          sessionId: controller.sessionId,
        });
      })
      .catch(() => {});
  };

  const unsubscribe = controller.subscribe(() => {
    if (options.interruptOnPartial === false) {
      lastPartial = controller.partial;

      return;
    }

    if (!lastPartial && controller.partial) {
      lastPartial = controller.partial;
      interruptIfPlaying("partial-transcript");
    }

    lastPartial = controller.partial;
  });

  return {
    close: () => {
      unsubscribe();
    },
    handleLevel: (level) => {
      if (shouldInterruptForLevel(level, options)) {
        interruptIfPlaying("input-level");
      }
    },
    sendAudio: (audio) => {
      interruptIfPlaying("manual-audio");
      controller.sendAudio(audio);
    },
  };
};

export const createVoiceDuplexController = <TResult = unknown>(
  path: string,
  options: VoiceDuplexControllerOptions = {},
): VoiceDuplexController<TResult> => {
  let bargeInBinding: VoiceBargeInBinding | null = null;

  const controller = createVoiceController<TResult>(path, {
    ...options,
    capture: {
      ...options.capture,
      onLevel: (level) => {
        bargeInBinding?.handleLevel(level);
        options.capture?.onLevel?.(level);
      },
    },
  });
  const audioPlayer = createVoiceAudioPlayer(controller, options.audioPlayer);
  let appliedPlaybackRate = controller.playbackRate;
  const unsubscribePlaybackRate = controller.subscribe(() => {
    if (!controller.isConnected && audioPlayer.isPlaying)
      void audioPlayer.interrupt().catch(() => {});

    if (
      controller.playbackRate !== null &&
      controller.playbackRate !== appliedPlaybackRate
    ) {
      appliedPlaybackRate = controller.playbackRate;
      audioPlayer.setPlaybackRate(controller.playbackRate);
    }
  });
  bargeInBinding = bindVoiceBargeIn(controller, audioPlayer, options.bargeIn);

  const close = () => {
    bargeInBinding?.close();
    bargeInBinding = null;
    unsubscribePlaybackRate();
    void audioPlayer.close();
    controller.close();
  };

  return {
    ...controller,
    audioPlayer,
    close,
    interruptAssistant: async () => {
      options.bargeIn?.monitor?.recordRequested({
        reason: "manual-interrupt",
        sessionId: controller.sessionId,
      });
      await Promise.all([audioPlayer.interrupt(), controller.interruptTurn()]);
      options.bargeIn?.monitor?.recordStopped({
        latencyMs: audioPlayer.lastInterruptLatencyMs,
        playbackStopLatencyMs: audioPlayer.lastPlaybackStopLatencyMs,
        reason: "manual-interrupt",
        sessionId: controller.sessionId,
      });
    },
    sendAudio: (audio) => {
      bargeInBinding?.sendAudio(audio);
    },
  };
};
