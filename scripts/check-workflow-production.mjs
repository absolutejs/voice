import assert from "node:assert/strict";
import * as voice from "../dist/index.js";
assert.equal(process.env.NODE_ENV, "production");
for (const name of [
  "createVoiceTwilioRedirectHandoffAdapter",
  "createVoiceWebhookHandoffAdapter",
  "createVoiceHandoffDeliveryWorker",
  "createVoiceOpsRuntime",
  "createVoiceOpsWebhookReceiverRoutes",
  "createVoiceOpsTaskWorker",
  "createVoiceHubSpotTaskSink",
  "createVoiceLinearIssueSink",
  "createVoiceZendeskTicketSink",
  "installVoiceWorkflowFixtures",
]) {
  assert.throws(
    () => voice[name]({ synthetic: true }),
    /managedVoiceWorkflows|Isolated fixtures/,
    name,
  );
}
console.log("Production workflow fixture guards verified");
