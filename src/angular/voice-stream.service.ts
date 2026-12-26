import { computed, Injectable, signal } from "@angular/core";
import { createVoiceStream } from "../client/createVoiceStream";
import type { VoiceConnectionOptions, VoiceTurnRecord } from "../core/types";

@Injectable({ providedIn: "root" })
export class VoiceStreamService {
  connect<TResult = unknown>(
    path: string,
    options: VoiceConnectionOptions = {},
  ) {
    const stream = createVoiceStream<TResult>(path, options);
    const assistantAudioSignal = signal<typeof stream.assistantAudio>([]);
    const assistantStreamingTextSignal = signal("");
    const assistantTextsSignal = signal<string[]>([]);
    const callSignal = signal<typeof stream.call>(null);
    const errorSignal = signal<string | null>(null);
    const isConnectedSignal = signal(false);
    const partialSignal = signal("");
    const reconnectSignal = signal(stream.reconnect);
    const sessionIdSignal = signal(stream.sessionId);
    const sessionMetadataSignal = signal(stream.sessionMetadata);
    const statusSignal = signal(stream.status);
    const turnsSignal = signal<VoiceTurnRecord<TResult>[]>([]);

    const sync = () => {
      assistantAudioSignal.set([...stream.assistantAudio]);
      assistantStreamingTextSignal.set(stream.assistantStreamingText);
      assistantTextsSignal.set([...stream.assistantTexts]);
      callSignal.set(stream.call);
      errorSignal.set(stream.error);
      isConnectedSignal.set(stream.isConnected);
      partialSignal.set(stream.partial);
      reconnectSignal.set(stream.reconnect);
      sessionIdSignal.set(stream.sessionId);
      sessionMetadataSignal.set(stream.sessionMetadata);
      statusSignal.set(stream.status);
      turnsSignal.set([...stream.turns]);
    };

    const unsubscribe = stream.subscribe(sync);
    sync();

    return {
      assistantAudio: computed(() => assistantAudioSignal()),
      assistantStreamingText: computed(() => assistantStreamingTextSignal()),
      assistantTexts: computed(() => assistantTextsSignal()),
      call: computed(() => callSignal()),
      callControl: (message: Parameters<typeof stream.callControl>[0]) =>
        stream.callControl(message),
      close: () => {
        unsubscribe();
        stream.close();
      },
      interruptTurn: stream.interruptTurn,
      awaitingTurn: stream.awaitingTurn,
      beginCapture: stream.beginCapture,
      endTurn: () => stream.endTurn(),
      error: computed(() => errorSignal()),
      isConnected: computed(() => isConnectedSignal()),
      partial: computed(() => partialSignal()),
      reconnect: computed(() => reconnectSignal()),
      sendAudio: (audio: Uint8Array | ArrayBuffer) => stream.sendAudio(audio),
      simulateDisconnect: () => stream.simulateDisconnect(),
      sessionId: computed(() => sessionIdSignal()),
      sessionMetadata: computed(() => sessionMetadataSignal()),
      status: computed(() => statusSignal()),
      turns: computed(() => turnsSignal()),
    };
  }
}
