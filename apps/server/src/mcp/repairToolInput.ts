/**
 * Reads tool input the way its author meant it, before the schema decodes it.
 *
 * Models of every vendor call these tools, and some send numbers and booleans
 * as text, a whole object as JSON text, `thread_id` for `threadId`, or null for
 * an argument they leave out. A value changes only when its schema would reject
 * it as sent and exactly one reading fits; anything else goes to the decoder
 * unchanged, so its error still names what is wrong.
 */
import * as Predicate from "effect/Predicate";
import { Tool } from "effect/ai";

type Schema = { readonly [key: string]: unknown };

const nameKey = (value: unknown): string | undefined =>
  typeof value === "string" || typeof value === "number" || typeof value === "boolean"
    ? String(value)
        .toLowerCase()
        .replace(/[\s_-]+/gu, "")
    : undefined;

/** Words models use for a choice; the meaning is certain, the spelling is not ours. */
const SYNONYMS: Readonly<
  Record<string, Readonly<Record<string, Readonly<Record<string, string>>>>>
> = {
  delegate_task: {
    isolation: {
      none: "shared",
      same: "shared",
      inherit: "shared",
      isolated: "worktree",
      gitworktree: "worktree",
    },
    mode: { background: "async", parallel: "async", sync: "wait", blocking: "wait" },
    role: {
      implement: "implementation",
      implementer: "implementation",
      coding: "implementation",
      coder: "implementation",
      fix: "implementation",
      debug: "implementation",
      reviewer: "review",
      audit: "review",
      researcher: "research",
      explore: "research",
      investigate: "research",
      investigation: "research",
      analysis: "research",
      designer: "design",
      testing: "test",
      tester: "test",
      qa: "test",
    },
  },
};

/** What other browser tools call these arguments; ours has no argument by that name. */
const ARGUMENT_NAMES: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  preview_act: { ref: "locator" },
  preview_wait_for: { ref: "locator" },
  preview_evaluate: {
    code: "expression",
    function: "expression",
    javascript: "expression",
    js: "expression",
    script: "expression",
  },
};

const isJsonText = (schema: Schema) =>
  schema.type === "string" && schema.contentMediaType === "application/json";

/** The ways a value may be written. JSON text is left out: its object form sits beside it. */
const branches = (schema: unknown): ReadonlyArray<Schema> => {
  if (!Predicate.isObject(schema)) return [];
  const node = schema as Schema;
  if (Array.isArray(node.anyOf)) return node.anyOf.flatMap(branches);
  return isJsonText(node) ? [] : [node];
};

const hasType = (schema: Schema, value: unknown): boolean => {
  if (Array.isArray(schema.enum)) return schema.enum.includes(value);
  switch (schema.type) {
    case "string":
    case "boolean":
      return typeof value === schema.type;
    case "number":
      return typeof value === "number";
    case "integer":
      return Number.isInteger(value);
    case "null":
      return value === null;
    case "array":
      return Array.isArray(value);
    case "object":
      return Predicate.isObject(value) && !Array.isArray(value);
    default:
      return true;
  }
};

const parseJson = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
};

/** How much to return or how long to wait: asking for more than the most means the most. */
const CAPPED_FIELDS = new Set([
  "limit",
  "runLimit",
  "maxChars",
  "maxCharsPerItem",
  "timeoutMs",
  "waitForChangeMs",
]);

interface Options {
  readonly synonyms?: Readonly<Record<string, Readonly<Record<string, string>>>> | undefined;
  readonly names?: Readonly<Record<string, string>> | undefined;
  /** Off where `timeoutMs` ends the work instead of the wait. */
  readonly cap: boolean;
}

/** The one value of this type that `value` can mean, or undefined. */
const coerce = (schema: Schema, value: unknown, options: Options): unknown => {
  if (Array.isArray(schema.enum)) {
    const target = nameKey(value);
    if (target === undefined) return undefined;
    const matches = schema.enum.filter((choice) => nameKey(choice) === target);
    return matches.length === 1 ? matches[0] : undefined;
  }
  const text = typeof value === "string" ? value.trim() : undefined;
  switch (schema.type) {
    case "string":
      return typeof value === "number" ? String(value) : undefined;
    case "boolean":
      return text !== undefined && /^(?:true|false)$/iu.test(text)
        ? text.toLowerCase() === "true"
        : undefined;
    case "integer":
    case "number": {
      const number =
        text !== undefined && /^-?\d+(?:\.\d+)?$/u.test(text) ? Number(text) : undefined;
      return number !== undefined && hasType(schema, number) ? number : undefined;
    }
    case "object":
    case "array": {
      const parsed = text !== undefined && /^[[{]/u.test(text) ? parseJson(text) : undefined;
      if (parsed !== undefined && hasType(schema, parsed)) return repair(schema, parsed, options);
      if (schema.type === "object" || parsed !== undefined || value === null) return undefined;
      // One entry sent without its list. Text with a separator could be several, so it stays.
      if (text !== undefined && (text === "" || /[,\n]/u.test(text))) return undefined;
      const entry = repair(schema.items, value, options);
      return branches(schema.items).some((item) => hasType(item, entry)) ? [entry] : undefined;
    }
    default:
      return undefined;
  }
};

const repairFields = (schema: Schema, input: object, options: Options): unknown => {
  const properties = (Predicate.isObject(schema.properties) ? schema.properties : {}) as Schema;
  const required = Array.isArray(schema.required) ? schema.required : [];
  const seen = new Set(Object.keys(input));
  const nestedOptions: Options = { cap: options.cap };
  const fields = Object.entries(input).flatMap(([sent, value]): Array<[string, unknown]> => {
    let name = sent;
    if (!Object.hasOwn(properties, sent)) {
      const sentKey = nameKey(sent);
      const known =
        sentKey === undefined
          ? undefined
          : Object.keys(properties).find(
              (key) =>
                (nameKey(key) === sentKey ||
                  (options.names !== undefined &&
                    Object.hasOwn(options.names, sentKey) &&
                    options.names[sentKey] === key)) &&
                !seen.has(key),
            );
      if (known === undefined) return [[sent, value]];
      name = known;
      seen.add(known);
    }
    const property = properties[name];
    const forms = branches(property);
    // An optional argument sent as null, or as "" where no text belongs, was left out.
    if (
      !required.includes(name) &&
      forms.length > 0 &&
      (value === null || value === "") &&
      !forms.some((form) => hasType(form, value))
    )
      return [];
    const synonymTable =
      options.synonyms !== undefined && Object.hasOwn(options.synonyms, name)
        ? options.synonyms[name]
        : undefined;
    const valueKey = typeof value === "string" ? nameKey(value) : undefined;
    const word =
      synonymTable !== undefined && valueKey !== undefined && Object.hasOwn(synonymTable, valueKey)
        ? synonymTable[valueKey]
        : undefined;
    const read = repair(property, word ?? value, nestedOptions);
    const most = forms.find((form) => typeof form.maximum === "number")?.maximum;
    return [
      [
        name,
        options.cap && CAPPED_FIELDS.has(name) && typeof read === "number"
          ? Math.min(read, (most as number | undefined) ?? read)
          : read,
      ],
    ];
  });
  return Object.fromEntries(fields);
};

const repair = (schema: unknown, value: unknown, options: Options): unknown => {
  const forms = branches(schema);
  const fitting = forms.filter((form) => hasType(form, value));
  if (fitting.length === 0) {
    const readings = new Map(
      forms.flatMap((form) => {
        const reading = coerce(form, value, options);
        return reading === undefined ? [] : [[JSON.stringify(reading), reading] as const];
      }),
    );
    return readings.size === 1 ? [...readings.values()][0] : value;
  }
  const [form] = fitting;
  if (form === undefined || fitting.length > 1) return value;
  // Space around text that may have none, such as a script on its own lines.
  if (typeof value === "string" && typeof form.pattern === "string") {
    const trimmed = value.trim();
    const pattern = new RegExp(form.pattern, "u");
    return trimmed !== "" && !pattern.test(value) && pattern.test(trimmed) ? trimmed : value;
  }
  if (Array.isArray(value)) return value.map((item) => repair(form.items, item, options));
  return Predicate.isObject(value) ? repairFields(form, value, options) : value;
};

/** Reads a tool's schema once; the result repairs each call's input. */
export const toolInputRepairer = (tool: Tool.Any): ((input: unknown) => unknown) => {
  const schema = Tool.getJsonSchema(tool);
  const options: Options = {
    synonyms: Object.hasOwn(SYNONYMS, tool.name) ? SYNONYMS[tool.name] : undefined,
    names: Object.hasOwn(ARGUMENT_NAMES, tool.name) ? ARGUMENT_NAMES[tool.name] : undefined,
    cap: tool.name !== "monitor_start",
  };
  return (input) => repair(schema, input, options);
};
