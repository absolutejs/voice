import { expect, test } from "bun:test";
import { createVoicePostgresSessionStore } from "../src/core/postgresStore";
import { createVoiceSessionRecord } from "../src/core/store";
import { createVoicePostgresPlivoWebhookNonceStore } from "../src/telephony/plivo";
import { createVoicePostgresTelnyxWebhookEventStore } from "../src/telephony/telnyx";
import { withTenantDatabase } from "./tenantDatabase";

const databaseUrl = process.env.VOICE_TEST_DATABASE_URL;

test.skipIf(!databaseUrl)(
  "an app that may not create schemas keeps its calls in its own",
  () =>
    withTenantDatabase(databaseUrl!, async (sql, own) => {
      const client = { unsafe: sql.unsafe.bind(sql) };
      for (const schemaName of [null, own]) {
        const sessions = createVoicePostgresSessionStore({
          schemaName,
          sql: client,
          synthetic: true,
        });
        await sessions.set("call", createVoiceSessionRecord("call"));
        expect((await sessions.get("call"))?.id).toBe("call");
        // As versions before 0.17.1 saved it: text inside the JSON column.
        await sql`update voice_sessions set payload = to_jsonb(payload::text)`;
        expect((await sessions.get("call"))?.id).toBe("call");
        await sessions.remove("call");
        const nonces = createVoicePostgresPlivoWebhookNonceStore({
          schemaName,
          sql: client,
        });
        const nonce = String(schemaName);
        expect(await nonces.claim(nonce)).toBe(true);
        expect(await nonces.claim(nonce)).toBe(false);
        createVoicePostgresTelnyxWebhookEventStore({ schemaName, sql: client });
      }
      const made =
        await sql`select table_name from information_schema.tables where table_schema = ${own}`;
      expect(made.length).toBeGreaterThan(1);
    }),
);
