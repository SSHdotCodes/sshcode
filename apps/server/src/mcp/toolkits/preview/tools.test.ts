import { expect, it } from "@effect/vitest";
import { Tool } from "effect/ai";

import { PreviewToolkit } from "./tools.ts";

const schemaHasDescription = (schema: unknown): boolean => {
  if (!schema || typeof schema !== "object") return false;
  const record = schema as Record<string, unknown>;
  if (typeof record.description === "string" && record.description.length > 0) return true;
  return [record.anyOf, record.oneOf, record.allOf]
    .filter(Array.isArray)
    .some((members) => members.some(schemaHasDescription));
};

const schemaHasMultipleAllOfDescriptions = (schema: unknown): boolean => {
  if (!schema || typeof schema !== "object") return false;
  const record = schema as Record<string, unknown>;
  const allOf = Array.isArray(record.allOf) ? record.allOf : [];
  const descriptionCount = allOf.filter(
    (member) =>
      member !== null &&
      typeof member === "object" &&
      typeof (member as Record<string, unknown>).description === "string",
  ).length;
  return descriptionCount > 1 || Object.values(record).some(schemaHasMultipleAllOfDescriptions);
};

it("exports provider-compatible object schemas with described parameters", () => {
  for (const tool of Object.values(PreviewToolkit.tools)) {
    const schema = Tool.getJsonSchema(tool) as {
      readonly type?: unknown;
      readonly properties?: Readonly<Record<string, unknown>>;
      readonly anyOf?: unknown;
      readonly oneOf?: unknown;
    };
    expect(
      tool.description?.length ?? 0,
      `${tool.name} should have a useful description`,
    ).toBeGreaterThan(40);
    expect(schema.type, `${tool.name} must export a top-level object schema`).toBe("object");
    expect(schema.anyOf, `${tool.name} must not export a root anyOf`).toBeUndefined();
    expect(schema.oneOf, `${tool.name} must not export a root oneOf`).toBeUndefined();
    if (tool.name === "preview_navigate") {
      expect(schemaHasMultipleAllOfDescriptions(schema)).toBe(false);
    }
    // qa_sandbox starts and stops a sandbox; it acts on no existing tab.
    if (tool.name === "qa_sandbox") continue;
    expect(
      schema.properties?.tabId,
      `${tool.name} must allow an explicit collaborative browser tab target`,
    ).toBeDefined();
    if (tool.name === "preview_act") continue; // Action-specific fields are explained together in its description.
    for (const [field, fieldSchema] of Object.entries(schema.properties ?? {})) {
      expect(
        schemaHasDescription(fieldSchema),
        `${tool.name}.${field} should explain what data the agent must pass`,
      ).toBe(true);
    }
  }
});

it("exports exact object result schemas for preview actions", () => {
  const tool = PreviewToolkit.tools.preview_wait_for;
  // A wait the user steered past returns only its notice; completed waits carry the page url.
  expect(Tool.getJsonSchemaFromSchema(tool.successSchema)).toEqual({
    type: "object",
    properties: { ok: expect.any(Object), url: expect.any(Object), notice: expect.any(Object) },
    additionalProperties: true,
  });
  const actionSchema = Tool.getJsonSchemaFromSchema(PreviewToolkit.tools.preview_act.successSchema);
  expect(actionSchema).toHaveProperty("anyOf");
  for (const previewTool of Object.values(PreviewToolkit.tools)) {
    const out = JSON.stringify(Tool.getJsonSchemaFromSchema(previewTool.successSchema));
    expect(out, `${previewTool.name} should not advertise dead toolIcon`).not.toContain("toolIcon");
  }
});
