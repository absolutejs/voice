import { describe, expect, test } from "bun:test";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { manifest } from "../src/manifest";

describe("manifest schemas are typebox 1.x schemas", () => {
  test("settings are a typebox object", () => {
    expect(Type.IsObject(manifest.settings)).toBe(true);
  });

  test("settings defaults apply", () => {
    expect(Value.Default(manifest.settings, {})).toEqual({
      path: "/voice/realtime",
    });
  });

  test("every implementation's settings are a typebox object", () => {
    for (const implementation of manifest.implements ?? []) {
      if (implementation.settings === undefined) continue;
      expect({
        factory: implementation.factory,
        isObject: Type.IsObject(implementation.settings),
      }).toEqual({ factory: implementation.factory, isObject: true });
    }
  });

  test("every tool input is a typebox object or union", () => {
    for (const [name, tool] of Object.entries(manifest.tools ?? {})) {
      expect({
        isSchema: Type.IsObject(tool.input) || Type.IsUnion(tool.input),
        tool: name,
      }).toEqual({ isSchema: true, tool: name });
    }
  });
});
