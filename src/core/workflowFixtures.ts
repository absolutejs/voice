import { env } from "node:process";
let fixtures = false;
/** Enables the raw 0.12 helpers only in a dedicated offline test process. */
export function installVoiceWorkflowFixtures(options: { synthetic: true }) {
  if (options.synthetic !== true || env.NODE_ENV === "production")
    throw Error("Isolated fixtures required");
  fixtures = true;
}
export function requireWorkflowFixture() {
  if (!fixtures || env.NODE_ENV === "production")
    throw Error("Use managedVoiceWorkflows");
}
