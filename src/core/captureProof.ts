import { createHash } from "node:crypto";
import { verifyAssertion, verifyAttestation } from "node-app-attest";
import type { CaptureClaim, CaptureGrant } from "./captureProtocol";
import type { BrowserVoiceScope } from "./browser";

type AppleApp = { bundleIdentifier: string; teamIdentifier: string };
export async function enrollVoiceAppAttest(
  input: AppleApp & { keyId: string; challenge: string; attestation: string },
) {
  if (
    !input.challenge ||
    input.challenge.length < 32 ||
    input.attestation.length > 65536
  )
    throw Error("Invalid enrollment");
  const { keyId, publicKey, environment, receipt } = await verifyAttestation({
    ...input,
    attestation: Buffer.from(input.attestation, "base64"),
    allowDevelopmentEnvironment: false,
  });
  if (environment !== "production" || keyId !== input.keyId)
    throw Error("Invalid application");
  return { keyId, publicKey, signCount: 0, receipt };
}
type AndroidPolicy = {
  platform: "android";
  packageName: string;
  certificate: string;
  version: string;
  credential: () => Promise<string>;
};
export type CapturePolicy =
  | AndroidPolicy
  | ({ platform: "ios"; publicKey: string; signCount: number } & AppleApp)
  | { platform: "browser" };
export type CaptureAuthority<T> = {
  // Resolve from the authenticated route and enrolled device, never a client platform flag.
  policy(
    tx: T,
    who: BrowserVoiceScope,
    claim: CaptureClaim,
  ): Promise<CapturePolicy>;
  // Consume a one-time registration proof or advance the enrolled Apple key counter in this transaction.
  consume(
    tx: T,
    who: BrowserVoiceScope,
    input: {
      claim: CaptureClaim;
      challenge: string;
      platform: CapturePolicy["platform"];
      browserProof?: string;
      signCount?: number;
    },
  ): Promise<{ expiresAt: number }>;
  overlap(
    tx: T,
    who: BrowserVoiceScope,
    previous: CaptureGrant,
    next: CaptureGrant,
  ): Promise<{ id: string; expiresAt: number }>;
};
function requireProof(ok: unknown): asserts ok {
  if (!ok) throw Error("Capture proof denied");
}
export function checkPlayVerdict(
  policy: AndroidPolicy,
  challenge: string,
  payload: any,
) {
  const {
    requestDetails: r,
    appIntegrity: a,
    deviceIntegrity: d,
    accountDetails: l,
  } = payload;
  const time = Number(r.timestampMillis),
    now = Date.now();
  requireProof(
    Number.isSafeInteger(time) &&
      time <= now &&
      now - time <= 60000 &&
      r.requestPackageName === policy.packageName &&
      r.requestHash ===
        createHash("sha256").update(challenge).digest("base64url") &&
      a.appRecognitionVerdict === "PLAY_RECOGNIZED" &&
      a.packageName === policy.packageName &&
      a.versionCode === policy.version &&
      Array.isArray(a.certificateSha256Digest) &&
      a.certificateSha256Digest.length === 1 &&
      a.certificateSha256Digest[0] === policy.certificate &&
      Array.isArray(d.deviceRecognitionVerdict) &&
      d.deviceRecognitionVerdict.includes("MEETS_DEVICE_INTEGRITY") &&
      l.appLicensingVerdict === "LICENSED",
  );
}
export async function verifyCaptureProof(
  policy: CapturePolicy,
  challenge: string,
  proof: string,
) {
  requireProof(
    typeof proof === "string" && proof.length > 0 && proof.length <= 24000,
  );
  if (policy.platform === "browser") return { browserProof: proof };
  if (policy.platform === "ios")
    return verifyAssertion({
      payload: challenge,
      assertion: Buffer.from(proof, "base64"),
      publicKey: policy.publicKey,
      signCount: policy.signCount,
      bundleIdentifier: policy.bundleIdentifier,
      teamIdentifier: policy.teamIdentifier,
    });
  requireProof(
    policy.platform === "android" &&
      /^[A-Za-z][\w.]{1,199}$/.test(policy.packageName) &&
      !!policy.certificate &&
      !!policy.version,
  );
  const access = await policy.credential();
  requireProof(!!access);
  const response = await fetch(
    "https://playintegrity.googleapis.com/v1/" +
      policy.packageName +
      ":decodeIntegrityToken",
    {
      method: "POST",
      signal: AbortSignal.timeout(5000),
      redirect: "error",
      headers: {
        authorization: "Bearer " + access,
        "content-type": "application/json",
      },
      body: JSON.stringify({ integrity_token: proof }),
    },
  );
  if (response.status !== 200) {
    await response.body?.cancel();
    throw Error("Integrity unavailable");
  }
  const reader = response.body!.getReader(),
    chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.length;
      requireProof(size <= 65536);
      chunks.push(value);
    }
  } finally {
    await reader.cancel();
  }
  checkPlayVerdict(
    policy,
    challenge,
    JSON.parse(Buffer.concat(chunks).toString()).tokenPayloadExternal,
  );
  return {};
}
