import { createVoiceSession as runtime } from "./session";
import type { CreateVoiceSessionOptions, VoiceSessionRecord } from "./types";
export function createVoiceSession<
  C = unknown,
  S extends VoiceSessionRecord = VoiceSessionRecord,
  R = unknown,
>(options: CreateVoiceSessionOptions<C, S, R> & { synthetic: true }) {
  if (options.synthetic !== true)
    throw Error("Use managedBrowserVoice.open for live sessions");
  return runtime(options);
}
