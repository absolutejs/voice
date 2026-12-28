type SchemaClient = {
  unsafe: (query: string, parameters?: unknown[]) => Promise<unknown[]>;
};

const quoted = (name: string) => `"${name.replace(/"/g, '""')}"`;

/** Makes a schema that is missing. Asking for one that is there already still
 *  needs the right to create schemas, and a shared database's users don't have
 *  it. `null` is the connection's own schema. */
export const ensureVoicePostgresSchema = async (
  client: SchemaClient,
  schema: string | null,
) => {
  if (schema === null) return;
  const made = await client.unsafe(
    "SELECT 1 FROM pg_namespace WHERE nspname = $1",
    [schema],
  );
  if (made.length === 0)
    await client.unsafe(`CREATE SCHEMA IF NOT EXISTS ${quoted(schema)}`);
};

/** The schema an option names: `public` unless told, `null` for the
 *  connection's own. */
export const voicePostgresSchemaOf = (
  schemaName: string | null | undefined,
  normalize: (name: string) => string,
) => (schemaName === null ? null : normalize(schemaName ?? "public"));

export const voicePostgresTableOf = (schema: string | null, table: string) =>
  schema === null ? quoted(table) : `${quoted(schema)}.${quoted(table)}`;
