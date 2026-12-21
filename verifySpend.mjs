import { guardVoiceAdapter } from "./dist/spend.js";
import { withZeroCostSpend } from "@absolutejs/billing/spend";
import assert from "node:assert/strict";
let opened = 0,
  closed = 0,
  admitted = 0;
const raw = {
  kind: "tts",
  open() {
    opened++;
    return {
      async close() {
        closed++;
      },
    };
  },
};
const adapter = guardVoiceAdapter(guardVoiceAdapter(raw, "inner"), "outer");
await assert.rejects(async () => adapter.open({}), /policy/);
assert.equal(opened, 0);
await withZeroCostSpend(
  {
    kind: "local",
    maxMicros: 0,
    allow: (a) => {
      admitted++;
      return a.route === "inner/tts";
    },
  },
  async () => {
    const session = await adapter.open({});
    await session.close();
  },
);
assert.deepEqual([admitted, opened, closed], [1, 1, 1]);
