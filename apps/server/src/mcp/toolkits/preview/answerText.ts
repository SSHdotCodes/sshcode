import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import { McpSchema } from "effect/ai";

const encode = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

/** `key: value` lines, with the one long text last, written as it is. */
const asLines = (answer: Readonly<Record<string, unknown>>, longKey: string) =>
  [
    ...Object.entries(answer)
      .filter(([key]) => key !== longKey)
      .map(([key, value]) => `${key}: ${typeof value === "string" ? value : encode(value)}`),
    `${longKey}:\n${String(answer[longKey])}`,
  ].join("\n");

const escapes = (text: string) => encode(text).length > text.length + 2;

/** The browser's long answers as plain text; undefined for one that is as short in JSON. */
export const browserAnswerText = (answer: unknown): string | undefined => {
  if (!Predicate.isObject(answer)) return undefined;
  const { page, ...rest } = answer as Readonly<Record<string, unknown>>;
  // What an action changed on the page reads like a snapshot of it.
  const flat: Readonly<Record<string, unknown>> = Predicate.isObject(page)
    ? { ...rest, ...page }
    : (answer as Readonly<Record<string, unknown>>);
  const long = ["tree", "changes", "value"].find((key) => {
    const text = flat[key];
    return typeof text === "string" && escapes(text);
  });
  return long === undefined ? undefined : asLines(flat, long);
};

/**
 * For a program that shows its model `structuredContent` in place of the text. In JSON every
 * quote and line break of a page is escaped, about 8% of a snapshot, and a value that is JSON
 * itself is escaped twice, so such an answer goes out as text alone.
 */
export const presentBrowserAnswer = (
  result: McpSchema.CallToolResult,
): McpSchema.CallToolResult | undefined => {
  const text = browserAnswerText(result.structuredContent);
  return text === undefined
    ? undefined
    : new McpSchema.CallToolResult({
        isError: false,
        content: [{ type: "text", text }, ...result.content.filter(({ type }) => type !== "text")],
      });
};
