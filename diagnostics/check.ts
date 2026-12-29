import {
  mkdtempSync,
  mkdirSync,
  symlinkSync,
  writeFileSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import type { DiagnosticsProvider } from "@absolutejs/doctor";
const root = mkdtempSync(join(tmpdir(), "voice-diagnostics-"));
try {
  const meta = await Bun.file(join(process.cwd(), "package.json")).json();
  const pkg = meta.name;
  mkdirSync(join(root, "node_modules/@absolutejs"), { recursive: true });
  symlinkSync(process.cwd(), join(root, "node_modules", pkg));
  const provider: DiagnosticsProvider = (
    await import(Bun.resolveSync(pkg + "/diagnostics", root))
  ).default;
  assert.equal(provider.contract, 1);
  async function verify(code: string, expected: string) {
    writeFileSync(join(root, "app.ts"), code + ";throw Error('NEVER_EXECUTE')");
    const rows = await provider.check({
      root,
      scope: "focused",
      capabilities: ["local"],
      signal: new AbortController().signal,
    });
    const info = JSON.stringify(rows);
    assert(!info.includes("PRIVATE_MARKER"));
    assert.equal(rows.length, 1, info);
    assert.equal(rows[0]?.status, expected, info);
  }
  const grant =
    "{tenant:'t',account:'a',session:'s',actor:'u',revision:'r',grantId:'id',provider:'deepgram',configDigest:'PRIVATE_MARKER',deadline:12345678900000,maxOperations:1000000,enforced:true,cost:{kind:'standalone',budget:'b',period:'p',maximumMicros:1}}";
  const ticket =
    "{tenant:'t',account:'a',session:'s',actor:'u',revision:'r',operation:'o',approval:'a',model:'m',settings:{},timeoutMs:300000,expiresAt:12345678900000}";
  const speech =
    "{grant:" +
    grant +
    ",voice:'a',text:'PRIVATE_MARKER',format:{channels:1,encoding:'pcm_s16le',container:'raw',sampleRateHz:8000}}";
  const model =
    "{grant:{maxRequests:1,maxOutputTokens:32768,expiresAt:12345678900000},gateway:{run(){}},input:'PRIVATE_MARKER'}";
  for (const [method, args, broken] of [
    [
      "bind",
      grant + ",()=>adapter",
      grant.replace("1000000", "1000001") + ",()=>adapter",
    ],
    [
      "render",
      ticket + "," + speech + ",()=>tts,()=>{}",
      ticket + "," + speech.replace("8000", "7999") + ",()=>tts,()=>{}",
    ],
    [
      "transcribe",
      ticket + "," + speech + ",audio,()=>stt",
      ticket +
        "," +
        speech.replace("actor:'u'", "actor:'x'") +
        ",audio,()=>stt",
    ],
    [
      "model",
      ticket + "," + model,
      ticket + "," + model.replace("32768", "32769"),
    ],
  ] as const) {
    const api =
      method === "bind" ? "managedVoiceProviders" : "managedVoiceRouting";
    const prefix =
      "import {" +
      api +
      " as make} from '@absolutejs/voice/spend'; const client=make(host);client." +
      method +
      "(";
    await verify(prefix + args + ")", "ok");
    await verify(prefix + broken + ")", "fail");
    await verify(prefix + "options,plan,cb,cb)", "skip");
  }
  console.log("Voice provider verified");
} finally {
  rmSync(root, { recursive: true, force: true });
}
