// Browser-safe: the live-ops widget lists these actions, so they live apart
// from ./liveOps (Elysia routes).
export const VOICE_LIVE_OPS_ACTIONS = [
  "assign",
  "create-task",
  "escalate",
  "force-handoff",
  "inject-instruction",
  "operator-takeover",
  "pause-assistant",
  "resume-assistant",
  "tag",
] as const;

export type VoiceLiveOpsAction = (typeof VOICE_LIVE_OPS_ACTIONS)[number];
