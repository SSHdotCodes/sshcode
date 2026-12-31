import { AjvJsonSchemaValidator } from "@modelcontextprotocol/sdk/validation/ajv";
import type { JsonSchemaType } from "@modelcontextprotocol/sdk/validation";
import { ThreadToolkit } from "./toolkits/thread/tools.ts";
import { ProjectToolkit } from "./toolkits/project/tools.ts";
import { OrchestratorToolkit, ScheduleTaskTool } from "./toolkits/orchestrator/tools.ts";
import { expect, it } from "@effect/vitest";
import * as Schema from "effect/Schema";
import { Tool } from "effect/ai";

import {
  advertisedJsonSchema,
  advertisedOutputSchema,
  advertisedToolOutputSchema,
} from "./advertisedJsonSchema.ts";

it("leaves literal data under const, enum, default and examples as written", () => {
  const literal = {
    description: "x",
    allOf: [{ description: "x" }],
    additionalProperties: true,
    maximum: Number.MAX_SAFE_INTEGER,
  };
  const source = {
    type: "object",
    const: literal,
    enum: [literal],
    default: literal,
    examples: [literal],
  };
  const compact = advertisedOutputSchema(source);
  expect(compact).toEqual(source);
  const original = new AjvJsonSchemaValidator().getValidator(source as JsonSchemaType);
  const advertised = new AjvJsonSchemaValidator().getValidator(compact as JsonSchemaType);
  const { allOf: _allOf, ...withoutAllOf } = literal;
  for (const value of [literal, withoutAllOf, {}])
    expect(advertised(value).valid).toBe(original(value).valid);
});

it("removes duplicated allOf annotations while retaining constraints and distinct guidance", () => {
  const source = {
    type: "string",
    description: "Expression.",
    minLength: 1,
    allOf: [
      { description: "Expression." },
      { maxLength: 4, description: "At most four characters." },
    ],
  };
  const compact = advertisedOutputSchema(source);
  expect(compact.allOf).toEqual([{ maxLength: 4, description: "At most four characters." }]);
  const original = new AjvJsonSchemaValidator().getValidator(source as JsonSchemaType);
  const advertised = new AjvJsonSchemaValidator().getValidator(compact as JsonSchemaType);
  for (const value of ["", "ok", "longer", 3, null])
    expect(advertised(value).valid).toBe(original(value).valid);
  expect(
    advertisedOutputSchema({
      type: "string",
      description: "Same.",
      allOf: [{ description: "Same." }],
    }),
  ).toEqual({ type: "string", description: "Same." });
  expect(source.allOf).toHaveLength(2);
});

it("combines literal branches and simple bounds without changing accepted inputs", () => {
  const source = {
    type: "object",
    properties: {
      mode: {
        anyOf: [
          { type: "string", enum: ["fast", "safe"] },
          { type: "string", const: "auto" },
          { type: "null" },
        ],
      },
      count: { type: "integer", allOf: [{ minimum: 1 }, { maximum: 5 }] },
    },
  };
  const compact = advertisedOutputSchema(source);
  expect(compact.properties.mode).toEqual({
    type: ["string", "null"],
    enum: ["fast", "safe", "auto", null],
  });
  expect(compact.properties.count).toEqual({ type: "integer", minimum: 1, maximum: 5 });
  const validator = new AjvJsonSchemaValidator();
  const original = validator.getValidator(source as JsonSchemaType);
  const advertised = validator.getValidator(compact as JsonSchemaType);
  for (const mode of ["fast", "auto", "unknown", null, 1]) {
    for (const count of [0, 1, 5, 6, 3.5])
      expect(advertised({ mode, count }).valid).toBe(original({ mode, count }).valid);
  }
});

it("drops JSON noise, merges tagged unions, and keeps explicit nulls, including optional clear operations", () => {
  const Every = Schema.Struct({ ms: Schema.Int });
  const tool = Tool.make("example", {
    parameters: Schema.Struct({
      threadId: Schema.optional(Schema.NullOr(Schema.String)),
      beforeRunId: Schema.NullOr(Schema.String),
      limit: Schema.optional(Schema.Int),
      every: Schema.Union([Every, Schema.fromJsonString(Every)]),
      target: Schema.optional(
        Schema.NullOr(
          Schema.Union([
            Schema.Struct({ kind: Schema.Literal("url"), url: Schema.String }),
            Schema.Struct({ kind: Schema.Literal("number"), number: Schema.Int }),
          ]),
        ),
      ),
    }),
  });

  expect(advertisedJsonSchema(tool)).toEqual({
    type: "object",
    properties: {
      threadId: { type: ["string", "null"] },
      beforeRunId: { type: ["string", "null"] },
      limit: { type: "integer" },
      every: { type: "object", properties: { ms: { type: "integer" } }, required: ["ms"] },
      target: {
        type: ["object", "null"],
        properties: {
          kind: { type: "string", enum: ["url", "number"] },
          url: { type: "string" },
          number: { type: "integer" },
        },
        required: ["kind"],
      },
    },
    required: ["beforeRunId", "every"],
  });
});

it("collapses Effect non-finite number sentinels beside number schemas while keeping literal enums", () => {
  const tool = Tool.make("numeric", {
    parameters: Schema.Struct({
      timeoutMs: Schema.Number,
      ratio: Schema.NullOr(Schema.Number),
      sentinelOnly: Schema.Literals(["Infinity", "-Infinity", "NaN"]),
    }),
    success: Schema.Struct({
      usedPercent: Schema.Number,
      runOutInMinutes: Schema.NullOr(Schema.Number),
    }),
  });

  expect(advertisedJsonSchema(tool)).toEqual({
    type: "object",
    properties: {
      timeoutMs: { type: "number" },
      ratio: { type: ["number", "null"] },
      sentinelOnly: { type: "string", enum: ["Infinity", "-Infinity", "NaN"] },
    },
    required: ["timeoutMs", "ratio", "sentinelOnly"],
  });
  expect(
    advertisedOutputSchema({
      type: "object",
      properties: {
        timeoutMs: {
          description: "Milliseconds.",
          anyOf: [{ type: "number" }, { type: "string", enum: ["Infinity", "-Infinity", "NaN"] }],
        },
      },
    }),
  ).toEqual({
    type: "object",
    properties: {
      timeoutMs: { type: "number", description: "Milliseconds." },
    },
  });
  const output = advertisedOutputSchema(Tool.getJsonSchemaFromSchema(tool.successSchema));
  expect(output).toEqual({
    type: "object",
    properties: {
      usedPercent: { type: "number" },
      runOutInMinutes: { type: ["number", "null"] },
    },
    required: ["usedPercent", "runOutInMinutes"],
  });
  const validator = new AjvJsonSchemaValidator().getValidator(output as JsonSchemaType);
  expect(validator({ usedPercent: 42.5, runOutInMinutes: null }).valid).toBe(true);
  expect(validator({ usedPercent: 100, runOutInMinutes: 12 }).valid).toBe(true);
  expect(validator({ usedPercent: "NaN", runOutInMinutes: null }).valid).toBe(false);
});

it("preserves strict object boundaries when flattening an action union", () => {
  const tool = Tool.make("strict", {
    parameters: Schema.Union([
      Schema.Struct({ action: Schema.Literal("read"), id: Schema.String }),
      Schema.Struct({ action: Schema.Literal("write"), id: Schema.String, text: Schema.String }),
    ]),
  }).annotate(Tool.Strict, true);
  expect(advertisedJsonSchema(tool)).toMatchObject({
    type: "object",
    additionalProperties: false,
    required: ["action", "id"],
  });
});

it("keeps numeric discriminators valid instead of merging them into a string tag", () => {
  const tool = Tool.make("numeric", {
    parameters: Schema.Union([
      Schema.Struct({ kind: Schema.Literal(1), text: Schema.String }),
      Schema.Struct({ kind: Schema.Literal(2), count: Schema.Int }),
    ]),
  });
  const validate = new AjvJsonSchemaValidator().getValidator(
    advertisedJsonSchema(tool) as JsonSchemaType,
  );
  expect(validate({ kind: 1, text: "value" }).valid).toBe(true);
  expect(validate({ kind: 2, count: 3 }).valid).toBe(true);
});

it("advertises explicit nulls used to clear settings, signatures and reorder destinations", () => {
  for (const [tool, input] of [
    [ThreadToolkit.tools.t3_queue, { action: "reorder", queuedRunId: "queued", beforeRunId: null }],
    [
      ProjectToolkit.tools.t3_project_update,
      { projectId: "project", defaultModelSelection: null, faviconPath: null },
    ],
    [
      ScheduleTaskTool,
      { scheduledTaskId: "schedule", schedule: { type: "webhook", signature: null } },
    ],
  ] as const) {
    const validate = new AjvJsonSchemaValidator().getValidator(
      advertisedJsonSchema(tool) as JsonSchemaType,
    );
    expect(validate(input).valid, tool.name).toBe(true);
  }
});

it("compacts nullable enums without changing bounds, required fields or descriptive guidance", () => {
  const tool = Tool.make("nullable", {
    parameters: Schema.Struct({
      mode: Schema.NullOr(Schema.Literals(["fast", "safe"])),
      count: Schema.NullOr(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 10 }))),
      name: Schema.NullOr(Schema.String.check(Schema.isMinLength(2))),
      detail: Schema.NullOr(Schema.Struct({ id: Schema.String })),
      timeout: Schema.optional(
        Schema.Int.annotate({ description: "Milliseconds; default 1000." }),
      ).annotate({ description: "Maximum wait." }),
    }),
  });
  const validate = new AjvJsonSchemaValidator().getValidator(
    advertisedJsonSchema(tool) as JsonSchemaType,
  );
  const valid = { mode: "safe", count: 1, name: "ok", detail: { id: "a" } };
  expect(validate(valid).valid).toBe(true);
  expect(validate({ mode: null, count: null, name: null, detail: null }).valid).toBe(true);
  for (const invalid of [
    { ...valid, mode: "other" },
    { ...valid, count: 0 },
    { ...valid, count: 11 },
    { ...valid, count: 1.5 },
    { ...valid, name: "" },
    { ...valid, detail: {} },
    { mode: null },
  ])
    expect(validate(invalid).valid).toBe(false);
  const json = JSON.stringify(advertisedJsonSchema(tool));
  expect(json).toContain("Milliseconds; default 1000.");
  expect(json).toContain("Maximum wait.");
  expect(json.length).toBeLessThan(JSON.stringify(Tool.getJsonSchema(tool)).length);
});

it("compacts output noise while preserving discriminated branch requirements and constraints", () => {
  const source = {
    type: "object",
    properties: {
      result: {
        anyOf: [
          {
            type: "object",
            properties: {
              kind: { type: "string", enum: ["ok"] },
              count: { type: "integer", minimum: 1, maximum: Number.MAX_SAFE_INTEGER },
            },
            required: ["kind", "count"],
            additionalProperties: true,
          },
          {
            type: "object",
            properties: {
              kind: { type: "string", enum: ["error"] },
              message: { type: "string", minLength: 1 },
            },
            required: ["kind", "message"],
            additionalProperties: true,
          },
          { type: "null" },
        ],
      },
    },
    required: ["result"],
    additionalProperties: true,
  };
  const compact = advertisedOutputSchema(source);
  expect(JSON.stringify(compact).length).toBeLessThan(JSON.stringify(source).length);
  const validate = new AjvJsonSchemaValidator().getValidator(compact as JsonSchemaType);
  for (const result of [{ kind: "ok", count: 1 }, { kind: "error", message: "failed" }, null])
    expect(validate({ result }).valid).toBe(true);
  for (const result of [
    { kind: "ok" },
    { kind: "error" },
    { kind: "ok", message: "wrong branch" },
    { kind: "error", count: 1 },
    { kind: "ok", count: 0 },
    { kind: "error", message: "" },
  ])
    expect(validate({ result }).valid).toBe(false);
  expect(source.additionalProperties).toBe(true);
});

it("advertises an object root for a union of object results", () => {
  const schema = advertisedOutputSchema({
    anyOf: [
      { type: "object", properties: { count: { type: "number" } }, required: ["count"] },
      { type: "object", properties: { error: { type: "string" } }, required: ["error"] },
    ],
  });
  expect(schema).toHaveProperty("type", "object");
  const validate = new AjvJsonSchemaValidator().getValidator(schema as JsonSchemaType);
  expect(validate({ count: 0 }).valid).toBe(true);
  expect(validate({ error: "unknown" }).valid).toBe(true);
  expect(validate({}).valid).toBe(false);
});

const decodeThreadList = Schema.decodeUnknownResult(
  OrchestratorToolkit.tools.t3_thread_list.parametersSchema,
);

it("does not advertise null for optional parameters that reject null at decode time", () => {
  const threadList = OrchestratorToolkit.tools.t3_thread_list;
  const schema = advertisedJsonSchema(threadList) as JsonSchemaType;
  const validate = new AjvJsonSchemaValidator().getValidator(schema);
  const withNullProjectId = {
    titleContains: "Tune Sparrow 2 Mini",
    includeDetails: true,
    limit: 3,
    projectId: null,
  };
  expect(decodeThreadList(withNullProjectId)._tag).toBe("Failure");
  expect(validate(withNullProjectId).valid).toBe(false);
  expect(
    validate({
      titleContains: "Tune Sparrow 2 Mini",
      includeDetails: true,
      limit: 3,
    }).valid,
  ).toBe(true);

  const createThreads = OrchestratorToolkit.tools.create_threads;
  const createValidate = new AjvJsonSchemaValidator().getValidator(
    advertisedJsonSchema(createThreads) as JsonSchemaType,
  );
  expect(createValidate({ threads: [{ runtimeMode: null }] }).valid).toBe(false);
  expect(createValidate({ threads: [{ runtimeMode: "full-access" }] }).valid).toBe(true);

  interface Node {
    readonly name: string;
    readonly note?: string | undefined;
    readonly child?: Node | undefined;
  }
  const NodeSchema: Schema.Schema<Node> = Schema.Struct({
    name: Schema.String,
    note: Schema.optional(Schema.String),
    child: Schema.optional(Schema.suspend(() => NodeSchema)),
  });
  const recursiveTool = Tool.make("recursive", {
    parameters: Schema.Struct({
      root: NodeSchema,
      tags: Schema.optional(Schema.Record(Schema.String, Schema.optional(Schema.String))),
      entries: Schema.optional(
        Schema.Record(Schema.String, Schema.Struct({ label: Schema.optional(Schema.String) })),
      ),
    }),
  });
  const recursiveValidate = new AjvJsonSchemaValidator().getValidator(
    advertisedJsonSchema(recursiveTool) as JsonSchemaType,
  );
  expect(recursiveValidate({ root: { name: "a", note: "ok" } }).valid).toBe(true);
  expect(recursiveValidate({ root: { name: "a", note: null } }).valid).toBe(false);
  expect(recursiveValidate({ root: { name: "a", child: null } }).valid).toBe(false);
  expect(recursiveValidate({ root: { name: "a" }, tags: null }).valid).toBe(false);
  expect(recursiveValidate({ root: { name: "a" }, entries: { k: { label: null } } }).valid).toBe(
    false,
  );
  expect(recursiveValidate({ root: { name: "a" }, entries: { k: { label: "ok" } } }).valid).toBe(
    true,
  );
});

it("strips optional nulls and prose annotations from tool output schemas while keeping nullable fields and property names", () => {
  const tool = Tool.make("output-compact", {
    parameters: Tool.EmptyParams,
    success: Schema.Struct({
      title: Schema.String.annotate({ description: "Human title." }),
      description: Schema.optional(Schema.String.annotate({ description: "Optional note." })),
      clearedAt: Schema.NullOr(Schema.String.annotate({ description: "Nullable timestamp." })),
    }),
  });
  const schema = advertisedToolOutputSchema(tool);
  expect(schema).toEqual({
    type: "object",
    properties: {
      title: { type: "string" },
      description: { type: "string" },
      clearedAt: { type: ["string", "null"] },
    },
    required: ["title", "clearedAt"],
  });
  const validate = new AjvJsonSchemaValidator().getValidator(schema as JsonSchemaType);
  expect(validate({ title: "ok", clearedAt: null }).valid).toBe(true);
  expect(validate({ title: "ok", description: "fine", clearedAt: "2026-12-19" }).valid).toBe(true);
  expect(validate({ title: "ok", description: null, clearedAt: null }).valid).toBe(false);
});

it("keeps one-value output flags exact without advertising their type twice", () => {
  const tool = Tool.make("task-delivery", {
    parameters: Tool.EmptyParams,
    success: Schema.Struct({
      heldByBot: Schema.optionalKey(Schema.Literal(true)),
      sent: Schema.Literal(false),
      enabled: Schema.Boolean,
    }),
  });
  const schema = advertisedToolOutputSchema(tool);
  expect(schema.properties).toEqual({
    heldByBot: { enum: [true] },
    sent: { enum: [false] },
    enabled: { type: "boolean" },
  });
  const validate = new AjvJsonSchemaValidator().getValidator(schema as JsonSchemaType);
  for (const heldByBot of [true, false, 1, "true", null, undefined]) {
    expect(validate({ heldByBot, sent: false, enabled: true }).valid).toBe(
      heldByBot === true || heldByBot === undefined,
    );
  }
  expect(validate({ sent: true, enabled: false }).valid).toBe(false);
});
