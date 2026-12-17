import type { StoredVoiceTraceEvent } from "./trace";
// Legacy routers reported every attempt as session.error. Current routers
// reserve that event for failures. Decisions also include non-router events.
export const isRoutingTrace = (event: StoredVoiceTraceEvent) =>
  event.type === "session.error" ||
  (event.type === "provider.decision" &&
    (event.payload.providerStatus === "success" ||
      event.payload.providerStatus === "fallback" ||
      event.payload.providerStatus === "error"));
