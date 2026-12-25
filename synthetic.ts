import { installSyntheticSpendForTests } from "@absolutejs/billing/spend";
await installSyntheticSpendForTests({
  kind: "synthetic",
  maxMicros: 0,
  allow: () => true,
});

import { installVoiceWorkflowFixtures } from "./src/core/workflowFixtures";
installVoiceWorkflowFixtures({ synthetic: true });
