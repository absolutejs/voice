// Browser-safe: the proof-trends widget renders ages with this, so it lives
// apart from ./proofTrends (Elysia routes and bun:sqlite storage).
export const formatVoiceProofTrendAge = (ageMs: unknown) => {
  if (typeof ageMs !== "number" || !Number.isFinite(ageMs)) {
    return "unknown";
  }

  const minutes = Math.floor(ageMs / 60_000);
  if (minutes < 1) {
    return "less than 1m";
  }
  if (minutes < 60) {
    return `${minutes}m`;
  }

  const hours = Math.floor(minutes / 60);
  if (hours < 48) {
    return `${hours}h ${minutes % 60}m`;
  }

  const days = Math.floor(hours / 24);

  return `${days}d ${hours % 24}h`;
};
