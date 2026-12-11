/**
 * Every entry a browser bundle can reach must be free of server code: no
 * Elysia, and no `require()`. A single `require()` of an ESM package anywhere
 * in a client graph makes Bun wrap that package in lazy `__esm` inits, which
 * code-split chunks can then read before the init runs (Bun 1.4.x).
 */
import { describe, expect, test } from "bun:test";

const BROWSER_ENTRIES = [
  "src/client/index.ts",
  "src/client/htmxBootstrap.ts",
  "src/react/index.ts",
  "src/vue/index.ts",
  "src/svelte/index.ts",
  "src/angular/index.ts",
  "src/embed/index.ts",
];

const FRAMEWORKS = [
  "react",
  "react/*",
  "vue",
  "vue/*",
  "svelte",
  "svelte/*",
  "@angular/core",
  "@angular/core/*",
];

describe("browser entries", () => {
  for (const entry of BROWSER_ENTRIES) {
    test(`${entry} bundles without Elysia or require()`, async () => {
      const result = await Bun.build({
        entrypoints: [entry],
        // Elysia stays external so an import of it survives tree-shaking and
        // shows up below even when every binding is unused.
        external: [...FRAMEWORKS, "elysia", "elysia/*"],
        metafile: true,
        target: "browser",
        throw: false,
      });
      expect(result.logs.map(String)).toEqual([]);
      expect(result.success).toBe(true);
      const [output] = result.outputs;
      if (output === undefined) {
        throw new Error(`${entry} produced no output`);
      }
      const code = await output.text();
      expect(code).not.toContain("elysia");
      expect(code).not.toContain("require(");
      const edges = Object.entries(result.metafile?.inputs ?? {}).flatMap(
        ([from, input]) =>
          input.imports.map((edge) => `${from} -> ${edge.path} (${edge.kind})`),
      );
      expect(
        edges.filter(
          (edge) => edge.includes("elysia") || edge.endsWith("(require-call)"),
        ),
      ).toEqual([]);
    });
  }
});
