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
      const where = { tool: tool.name };
      expect({ ...where, described: (tool.description?.length ?? 0) > 0 }).toEqual({ ...where, described: true });
      expect({ ...where, type: tool.inputSchema.type }).toEqual({ ...where, type: "object" });
      expect({ ...where, required: Array.isArray(tool.inputSchema.required) }).toEqual({ ...where, required: true });
      expect({ ...where, readOnly: tool.annotations?.readOnlyHint }).toEqual({ ...where, readOnly: true });
      const declared = Object.keys(tool.inputSchema.properties ?? {});
      expect({ ...where, missing: (tool.inputSchema.required ?? []).filter((key) => !declared.includes(key)) })
        .toEqual({ ...where, missing: [] });
    }
  });

  describe("argument schemas match the advertised inputSchema", () => {
    test("every tool has a schema and there are no extras", () => {
      expect(Object.keys(toolArgumentSchemas).sort()).toEqual(
        allTools.map((t) => t.name).sort(),
      );
    });

    for (const tool of allTools) {
      test(`${tool.name}: required and property keys agree`, () => {
        const schema = toolArgumentSchemas[tool.name];
        // The input side: what clients send (schemas may normalise values).
        const generated = z.toJSONSchema(schema, { io: "input" }) as {
          properties: Record<string, { type: string }>;
          required?: string[];
          additionalProperties?: boolean;
        };
        expect([...(generated.required ?? [])].sort()).toEqual(
          [...(tool.inputSchema.required ?? [])].sort(),
        );
        expect(Object.keys(generated.properties).sort()).toEqual(
          Object.keys(tool.inputSchema.properties ?? {}).sort(),
        );
        for (const [key, prop] of Object.entries(generated.properties)) {
          const advertised = tool.inputSchema.properties?.[key] as { type: string };
          expect(advertised.type).toBe(prop.type);
        }
        // Strict: unknown keys are rejected.
        expect(generated.additionalProperties).toBe(false);
      });
    }
  });
});
