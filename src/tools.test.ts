import { z } from "zod";
import { describe, expect, test } from "bun:test";
import { toolArgumentSchemas } from "./schemas.js";
import * as tools from "./tools.js";

const allTools = Object.values(tools);

describe("tools", () => {
  test("declares exactly eleven tools", () => {
    expect(allTools).toHaveLength(11);
  });

  test("tool names are unique", () => {
    const names = allTools.map((t) => t.name);
    expect(new Set(names).size).toBe(names.length);
  });

  test("tool names are the documented set", () => {
    expect(allTools.map((t) => t.name).sort()).toEqual([
      "audio-to-markdown",
      "bing-search-to-markdown",
      "docx-to-markdown",
      "get-markdown-file",
      "git-repo-to-markdown",
      "image-to-markdown",
      "pdf-to-markdown",
      "pptx-to-markdown",
      "webpage-to-markdown",
      "xlsx-to-markdown",
      "youtube-to-markdown",
    ]);
  });

  test("every tool is described, read-only and declares its required properties", () => {
    for (const tool of allTools) {
      expect(tool.description?.length, tool.name).toBeGreaterThan(0);
      expect(tool.inputSchema.type, tool.name).toBe("object");
      expect(Array.isArray(tool.inputSchema.required), tool.name).toBe(true);
      expect(tool.annotations?.readOnlyHint, tool.name).toBe(true);
      for (const key of tool.inputSchema.required ?? []) {
        expect(tool.inputSchema.properties, tool.name).toHaveProperty(key);
      }
    }
  });

  describe("argument schemas match the advertised inputSchema", () => {
    test("every tool has a schema and there are no extras", () => {
      expect(Object.keys(toolArgumentSchemas).sort()).toEqual(
        allTools.map((t) => t.name).sort(),
      );
    });

    test("required keys, property keys and types agree for every tool, and unknown keys are rejected", () => {
      for (const tool of allTools) {
        const schema = toolArgumentSchemas[tool.name];
        // The input side: what clients send (schemas may normalise values).
        const generated = z.toJSONSchema(schema, { io: "input" }) as {
          properties: Record<string, { type: string }>;
          required?: string[];
          additionalProperties?: boolean;
        };
        expect([...(generated.required ?? [])].sort(), tool.name).toEqual(
          [...(tool.inputSchema.required ?? [])].sort(),
        );
        expect(Object.keys(generated.properties).sort(), tool.name).toEqual(
          Object.keys(tool.inputSchema.properties ?? {}).sort(),
        );
        for (const [key, prop] of Object.entries(generated.properties)) {
          const advertised = tool.inputSchema.properties?.[key] as { type: string };
          expect(advertised.type, `${tool.name}.${key}`).toBe(prop.type);
        }
        // Strict: unknown keys are rejected.
        expect(generated.additionalProperties, tool.name).toBe(false);
      }
    });
  });
});
