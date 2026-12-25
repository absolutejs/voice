import { expect, test } from "bun:test";
import { SQL } from "bun";
import {
  managedVoiceRecordings,
  recordingDDL,
  takeRecordingPermit,
  type RecordingHost,
  type RecordingPlan,
} from "../src/core/managedRecordings";
import { createVoiceMemoryRecordingStore } from "../src/core/recordingStore";
import { createVoiceFileRecordingStore } from "../src/core/fileStore";
import { createVoiceS3RecordingStore } from "../src/core/s3Store";
const pg = process.env.RECORD_TEST_URL ? test : test.skip;
const format = {
  container: "raw",
  encoding: "pcm_s16le",
  sampleRateHz: 16000,
  channels: 1,
} as const;
const review = {
  operator: "other",
  evidence: "review-1",
  reason: "offline review",
};
const track = {
  channel: "user" as const,
  format,
  pcm: new Uint8Array(200).fill(9),
};
test("raw stores require explicit fixtures", () => {
  for (const f of [
    createVoiceMemoryRecordingStore,
    createVoiceFileRecordingStore,
    createVoiceS3RecordingStore,
  ])
    expect(() => f({} as never)).toThrow();
});
async function fixture() {
  const db = new SQL(process.env.RECORD_TEST_URL!);
  await db.unsafe(recordingDDL);
  const s = {
    tenant: crypto.randomUUID(),
    actor: "actor",
    session: crypto.randomUUID(),
    consent: "grant",
    purpose: "support",
    expires: Date.now() + 60000,
  };
  const key = await crypto.subtle.generateKey(
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
  const host: RecordingHost = {
    db,
    maxRetentionMs: 120000,
    identity: async () => s,
    authorize: async () => true,
    review: async () => true,
    verifyCoverage: async () => true,
    captureAllowed: () => true,
    codec: {
      seal: async (ctx, b) => {
        const iv = crypto.getRandomValues(new Uint8Array(12));
        return Buffer.concat([
          iv,
          new Uint8Array(
            await crypto.subtle.encrypt(
              { name: "AES-GCM", iv, additionalData: Buffer.from(ctx) },
              key,
              b,
            ),
          ),
        ]).toString("base64");
      },
      open: async (ctx, c) => {
        const b = Buffer.from(c, "base64");
        return new Uint8Array(
          await crypto.subtle.decrypt(
            {
              name: "AES-GCM",
              iv: b.subarray(0, 12),
              additionalData: Buffer.from(ctx),
            },
            key,
            b.subarray(12),
          ),
        );
      },
    },
  };
  return { s, db, host, api: managedVoiceRecordings(host) };
}
pg(
  "reviewed migration, coverage failures, cross-segment redaction, denial on final gate and purge",
  async () => {
    const { s, db, host, api } = await fixture();
    try {
      host.review = async () => false;
      await expect(api.adopt([track], Date.now(), review)).rejects.toThrow();
      host.review = async () => true;
      await api.adopt([track], Date.now(), review);
      await expect(api.adopt([track], Date.now(), review)).rejects.toThrow();
      const [t] = await api.inspect();
      const plan: RecordingPlan = {
        channel: "user",
        digest: t!.digest,
        mask: [{ start: 60, end: 70 }],
        coverage: [
          { kind: "speech", text: "a@", start: 0, end: 20 },
          { kind: "speech", text: "example.org", start: 20, end: 40 },
          { kind: "speech", text: "! ok", start: 40, end: 90 },
          { kind: "silence", start: 90, end: 100 },
        ],
      };
      for (const bad of [
        { digest: "wrong" },
        { channel: "assistant" as const },
        { coverage: plan.coverage.slice(1) },
        { mask: [{ start: 1, end: 101 }] },
      ])
        await expect(
          api.exportRedacted({ ...plan, ...bad }, review),
        ).rejects.toThrow();
      const result = await api.exportRedacted(plan, review);
      expect([...result.bytes]).toEqual(
        [...track.pcm].map((b, i) =>
          i < 80 || i >= 180 || (i >= 120 && i < 140) ? 0 : b,
        ),
      );
      host.verifyCoverage = async () => false;
      await expect(api.exportRedacted(plan, review)).rejects.toThrow();
      host.verifyCoverage = async () => true;
      host.review = async () => false;
      await expect(api.exportRedacted(plan, review)).rejects.toThrow();
      host.review = async () => {
        host.authorize = async () => false;
        return true;
      };
      await expect(api.exportRedacted(plan, review)).rejects.toThrow();
      host.authorize = async () => true;
      for (const k of [
        "tenant",
        "session",
        "purpose",
        "actor",
        "consent",
      ] as const) {
        const before = s[k];
        s[k] = "wrong";
        await expect(api.inspect()).rejects.toThrow();
        s[k] = before;
      }
      await api.withdraw();
      await expect(api.inspect()).rejects.toThrow();
      expect(
        (await db`select * from voice_captures_v1 where tracks is not null`)
          .length,
      ).toBe(0);
      expect(
        (await db`select * from voice_capture_audit_v1 where action='export'`)
          .length,
      ).toBe(1);
    } finally {
      await db.close();
    }
  },
);
pg(
  "concurrent grants, one-use session, expired and quarantined fences",
  async () => {
    const { api, db, s } = await fixture();
    try {
      const control = new AbortController();
      const attempts = await Promise.allSettled([
        api.begin(["user"], control.signal),
        api.begin(["user"], control.signal),
      ]);
      const winner = attempts.filter((v) => v.status === "fulfilled");
      expect(winner.length).toBe(1);
      const permit = winner[0]!.value;
      expect(() => takeRecordingPermit(permit, "other")).toThrow();
      const capture = takeRecordingPermit(permit, s.session);
      expect(() => takeRecordingPermit(permit, s.session)).toThrow();
      control.abort();
      expect(capture.check("user")).toBe(false);
      await expect(capture.finish([track])).rejects.toThrow();
      await capture.fail();
      await expect(api.inspect()).rejects.toThrow();
      s.session = crypto.randomUUID();
      await api.quarantine(review);
      await expect(api.adopt([track], Date.now(), review)).rejects.toThrow();
      await expect(api.inspect()).rejects.toThrow();
      s.session = crypto.randomUUID();
      s.expires = Date.now() + 300;
      await api.adopt([track], Date.now(), review);
      await Bun.sleep(350);
      await expect(api.inspect()).rejects.toThrow();
      expect(await api.expire()).toBe(1);
      expect(await api.expire()).toBe(0);
    } finally {
      await db.close();
    }
  },
);

import { createVoiceMemoryStore } from "../src/core/memoryStore";
import { createVoiceMemoryRecordingStore } from "../src/core/recordingStore";
import { createVoiceSession } from "../src/core/session";
import { createVoiceMemoryTraceEventStore } from "../src/core/trace";
import type {
  AudioFormat,
  STTAdapter,
  TTSAdapter,
  TTSSessionEventMap,
  VoiceSocket,
} from "../src/core/types";

const AUDIO_CHUNK_BYTES = 20;
const STREAM_GAP_MS = 80;
const timelineFormat: AudioFormat = {
  channels: 1,
  container: "raw",
  encoding: "pcm_s16le",
  sampleRateHz: 1000,
};

for (const scenario of ["normal", "revoke", "deny", "limit", "drift"])
  pg("live session " + scenario, async () => {
    const { api, db, s, host } = await fixture();
    const ctrl = new AbortController();
    try {
      const permit = await api.begin(["user", "assistant"], ctrl.signal);
      const traces = createVoiceMemoryTraceEventStore();
      const handlers = new Map<
        keyof TTSSessionEventMap,
        (payload: never) => void | Promise<void>
      >();
      const chunk = new Uint8Array(AUDIO_CHUNK_BYTES);
      const tts: TTSAdapter = {
        kind: "tts",
        open: async () => ({
          close: () => Promise.resolve(),
          on: <K extends keyof TTSSessionEventMap>(
            event: K,
            handler: (payload: TTSSessionEventMap[K]) => void | Promise<void>,
          ) => {
            handlers.set(event, handler);
            return () => handlers.delete(event);
          },
          send: async () => {
            const emitAudio = handlers.get("audio");
            await emitAudio?.({
              chunk,
              format: timelineFormat,
              receivedAt: Date.now(),
              type: "audio",
            } as never);
            await Bun.sleep(STREAM_GAP_MS);
            await emitAudio?.({
              chunk,
              format:
                scenario === "drift"
                  ? { ...timelineFormat, sampleRateHz: 2000 }
                  : timelineFormat,
              receivedAt: Date.now(),
              type: "audio",
            } as never);
          },
        }),
      };
      const socket: VoiceSocket = {
        close: () => Promise.resolve(),
        send: () => Promise.resolve(),
      };
      const stt: STTAdapter = {
        kind: "stt",
        open: async () => ({
          close: () => Promise.resolve(),
          on: () => () => undefined,
          send: () => Promise.resolve(),
        }),
      };
      const session = createVoiceSession({
        synthetic: true,
        context: undefined,
        greeting: "Hello",
        id: s.session,
        reconnect: { maxAttempts: 0, strategy: "restart", timeout: 1000 },
        recording: {
          permit,
          maxBytesPerChannel: scenario === "limit" ? 8 : 65536,
          userInputFormat: timelineFormat,
        },
        route: {
          onComplete: () => Promise.resolve(),
          onTurn: () => Promise.resolve(),
        },
        socket,
        store: createVoiceMemoryStore({ synthetic: true }),
        stt,
        sttLifecycle: "continuous",
        trace: traces,
        tts,
        turnDetection: {
          minSilenceMs: 100,
          profile: "balanced",
          qualityProfile: "general",
          silenceMs: 300,
          speechThreshold: 0.01,
          transcriptStabilityMs: 100,
        },
      });

      await session.connect(socket);
      await session.receiveAudio(chunk);
      if (scenario === "revoke") ctrl.abort();
      if (scenario === "deny") host.captureAllowed = () => false;
      await session.complete();

      if (scenario === "normal") {
        expect(await api.inspect()).toHaveLength(2);
        ctrl.abort();
        await expect(api.inspect()).rejects.toThrow();
        expect(
          JSON.stringify(await traces.list({ sessionId: s.session })),
        ).not.toContain("recordingUrl");
        await api.withdraw();
      } else {
        await expect(api.inspect()).rejects.toThrow();
        for (let i = 0; i < 20; i++) {
          const rows =
            await db`select state from voice_captures_v1 where binding is not null order by ctid desc limit 1`;
          if (rows[0]?.state === "purged") break;
          await Bun.sleep(10);
        }
        expect(
          (
            await db`select count(*) as n from voice_captures_v1 where state='capturing' or tracks is not null`
          )[0].n.toString(),
        ).toBe("0");
      }
    } finally {
      await db.close();
    }
  });
