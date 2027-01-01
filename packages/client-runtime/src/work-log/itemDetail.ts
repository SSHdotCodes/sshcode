import type { AssetResource, OrchestrationV2TurnItem } from "@t3tools/contracts";
import { resolveT3McpToolId } from "@t3tools/shared/t3McpToolPresentation";
import { readToolOutputImage, toolOutputImages } from "@t3tools/shared/toolOutput";
import * as DateTime from "effect/DateTime";

const MAX_TEXT_BLOCK_DEPTH = 4;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Wire projection replaces a large dynamic input with `{ summary, truncated: true }`. */
function isSummarizedValue(value: unknown): boolean {
  return isRecord(value) && value.truncated === true && typeof value.summary === "string";
}

function textFromBlocks(value: unknown, depth: number): string | null {
  if (depth > MAX_TEXT_BLOCK_DEPTH) return null;
  if (typeof value === "string") return value;
  if (Array.isArray(value)) {
    const parts = value.map((block) => textFromBlocks(block, depth + 1));
    return parts.every((part) => part !== null)
      ? parts.filter((part) => part !== "").join("\n")
      : null;
  }
  if (!isRecord(value)) return null;
  if ((value.type === "text" || value.type === "inputText") && typeof value.text === "string") {
    return value.text;
  }
  if (value.type === "content" && isRecord(value.content)) {
    return textFromBlocks(value.content, depth + 1);
  }
  // Images clients can show render on their own (see turnItemOutputImages).
  if (value.type === "image") {
    const image = readToolOutputImage(value);
    return image?.unavailable ? "[image too large to preview]" : image ? "" : "[image]";
  }
  if (value.type === "resource_link" && typeof value.uri === "string") return value.uri;
  if (value.type === "resource" && isRecord(value.resource)) {
    const resource = value.resource;
    if (typeof resource.text === "string") return resource.text;
    if (typeof resource.uri === "string") return resource.uri;
  }
  const keys = Object.keys(value).filter(
    (key) => key !== "isError" && key !== "is_error" && key !== "_meta",
  );
  // MCP results and provider tool results wrap their text in `content`.
  // `structuredContent` usually repeats it as data, so it only shows when the
  // text is empty.
  if (keys.length === 1 && keys[0] === "content") return textFromBlocks(value.content, depth + 1);
  if (keys.length === 2 && keys.includes("content") && keys.includes("structuredContent")) {
    const text = textFromBlocks(value.content, depth + 1);
    return text?.trim() ? text : null;
  }
  return null;
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** MCP tools often return JSON as minified text, one document per line. Indent each. */
// Strings match whole so numbers inside them are skipped. Scan only parsed JSON: every string closes.
const JSON_STRING_OR_NUMBER = /"(?:[^"\\]|\\.)*"|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/g;

/** JSON.parse rounds integers beyond 2^53 and overflows to Infinity, so reformatting would change the value. */
function hasLossyJsonNumber(json: string): boolean {
  for (const [token] of json.matchAll(JSON_STRING_OR_NUMBER)) {
    if (token.startsWith('"')) continue;
    const value = Number(token);
    if (!Number.isFinite(value) || (Number.isInteger(value) && !Number.isSafeInteger(value))) {
      return true;
    }
  }
  return false;
}

function prettyJsonText(text: string): string {
  const trimmed = text.trim();
  if (!/^[[{]/.test(trimmed)) return text;
  const whole = parseJson(trimmed);
  if (whole !== undefined) {
    return hasLossyJsonNumber(trimmed) ? text : JSON.stringify(whole, null, 2);
  }
  const lines = trimmed.split("\n").filter((line) => line.trim());
  const documents = lines.map((line) => parseJson(line.trim()));
  if (documents.some((document) => document === undefined) || hasLossyJsonNumber(trimmed)) {
    return text;
  }
  return documents.map((document) => JSON.stringify(document, null, 2)).join("\n\n");
}

/** Formats a tool input or output for display: text blocks as text, the rest as JSON. */
function formatToolValue(value: unknown, hasImagePreview = false): string | null {
  if (value === undefined || value === null) return null;
  // Claude Read returns one structured image; lists may contain other images.
  if (hasImagePreview && isRecord(value) && value.type === "image") return null;
  const text = textFromBlocks(value, 0);
  if (text !== null) return text.trim() ? prettyJsonText(text) : null;
  let json: string | undefined;
  try {
    json = JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
  if (json === undefined || json === "{}" || json === "[]") return null;
  return json;
}

/**
 * The call a tool row's body shows above its result: the full command, the
 * arguments as `key value` pairs, or formatted text when they are not flat.
 */
export function toolCallLines(input: {
  readonly command?: string | undefined;
  readonly args?: unknown;
}): {
  readonly command: string | null;
  readonly args: ReadonlyArray<readonly [string, string]> | null;
  readonly argsText: string | null;
} {
  if (input.command !== undefined) {
    // The row title truncates to its width, so the body always has the full command.
    const command = input.command.trim();
    return { command: command || null, args: null, argsText: null };
  }
  const args = input.args;
  if (isRecord(args) && !isSummarizedValue(args)) {
    const entries = Object.entries(args).flatMap(
      ([key, value]): Array<readonly [string, string]> => {
        if (value === undefined) return [];
        // An empty string or null can be the point of a call (a clear or reset), so show it.
        return [
          [
            key,
            typeof value === "string" && value !== ""
              ? value
              : (JSON.stringify(value) ?? String(value)),
          ],
        ];
      },
    );
    return { command: null, args: entries.length > 0 ? entries : null, argsText: null };
  }
  return { command: null, args: null, argsText: formatToolValue(args) };
}

function toolCallHasLines(lines: ReturnType<typeof toolCallLines>): boolean {
  return lines.command !== null || lines.args !== null || lines.argsText !== null;
}

const LIVE_TURN_ITEM_STATUSES: ReadonlySet<OrchestrationV2TurnItem["status"]> = new Set([
  "idle",
  "pending",
  "running",
  "waiting",
]);

/**
 * Cache key for a fetched item. A running item keeps one key, so an open row
 * fetches once while it streams and again when it finishes, not on every update.
 */
export function turnItemDetailRevision(item: OrchestrationV2TurnItem): string {
  return LIVE_TURN_ITEM_STATUSES.has(item.status) ? "live" : DateTime.formatIso(item.updatedAt);
}

/** True when the timeline item withholds content that `getTurnItem` returns. */
export function turnItemNeedsDetailFetch(item: OrchestrationV2TurnItem): boolean {
  switch (item.type) {
    case "command_execution":
      return item.outputOmitted === true;
    case "dynamic_tool":
      return item.outputOmitted === true || isSummarizedValue(item.input);
    case "file_change":
      return item.diffOmitted === true;
    default:
      return false;
  }
}

/** Older Claude bash rows stored the raw `{ stdout, stderr, interrupted, ... }` result. */
function commandOutputText(output: string): string {
  if (!output.trimStart().startsWith('{"stdout"')) return output;
  const parsed = parseJson(output.trim());
  if (
    !isRecord(parsed) ||
    typeof parsed.stdout !== "string" ||
    typeof parsed.stderr !== "string" ||
    typeof parsed.interrupted !== "boolean"
  ) {
    return output;
  }
  return [parsed.stdout, parsed.stderr]
    .filter((part): part is string => typeof part === "string" && part.trim().length > 0)
    .join("\n");
}

const MAX_FILE_READ_OUTPUT_LINES = 100_000;

function splitFileReadLines(text: string, expectedCount?: number): Array<string> | null {
  const lines = text.split(/\r?\n/, MAX_FILE_READ_OUTPUT_LINES + 2);
  if (lines.at(-1) === "" && lines.length !== expectedCount) lines.pop();
  if (
    lines.length > MAX_FILE_READ_OUTPUT_LINES ||
    (expectedCount !== undefined && lines.length !== expectedCount)
  ) {
    return null;
  }
  return lines;
}

/** Recognized provider results can carry plain text even without MCP content blocks. */
function structuredToolOutputText({
  output,
  toolName,
  status,
}: Extract<OrchestrationV2TurnItem, { type: "dynamic_tool" }>): string | null | undefined {
  if (!isRecord(output)) return undefined;
  // Codex keeps the error beside any partial result, and prefers structuredContent on success.
  if (
    status === "failed" &&
    typeof output.error === "string" &&
    output.error.trim() &&
    Object.keys(output).every((key) => key === "error" || key === "result")
  ) {
    const result = formatToolValue(output.result);
    return result ? `${output.error}\n\n${result}` : output.error;
  }
  if (
    typeof output.posts === "string" &&
    Object.keys(output).length === 1 &&
    resolveT3McpToolId(toolName) === "search_x"
  ) {
    return output.posts || null;
  }
  if (
    typeof output.post === "string" &&
    typeof output.url === "string" &&
    Object.keys(output).length === 2 &&
    resolveT3McpToolId(toolName) === "read_x_post"
  ) {
    return output.post.includes(output.url) ? output.post : `${output.post}\n\n${output.url}`;
  }
  const file = isRecord(output.file) ? output.file : undefined;
  if (
    file &&
    typeof file.absolute_path === "string" &&
    file.absolute_path.length > 0 &&
    typeof file.raw_output === "string"
  ) {
    const lines = splitFileReadLines(file.raw_output);
    return lines ? lines.join("\n") || null : undefined;
  }
  if (
    output.type === "text" &&
    file &&
    typeof file.filePath === "string" &&
    file.filePath.length > 0 &&
    typeof file.content === "string"
  ) {
    const count = typeof file.numLines === "number" ? file.numLines : undefined;
    const lines = splitFileReadLines(file.content, count);
    return lines ? lines.join("\n") || null : undefined;
  }
  if (
    typeof output.content === "string" &&
    ((typeof output.totalLines === "number" && typeof output.fileSize === "number") ||
      (typeof output.filePath === "string" &&
        output.filePath.length > 0 &&
        typeof output.numLines === "number"))
  ) {
    const count = typeof output.numLines === "number" ? output.numLines : undefined;
    const lines = splitFileReadLines(output.content, count);
    return lines ? lines.join("\n") || null : undefined;
  }
  return undefined;
}

/** The tool output carried by a fetched item, formatted for display. */
export function turnItemOutputText(item: OrchestrationV2TurnItem): string | null {
  switch (item.type) {
    case "command_execution":
      return item.output?.trim() ? commandOutputText(item.output) || null : null;
    case "file_change":
      return item.diffStr?.trim() ? item.diffStr : null;
    case "dynamic_tool":
      if (item.outputOmitted === true) return null;
      if (textFromBlocks(item.output, 0) === null) {
        const text = structuredToolOutputText(item);
        if (text !== undefined) return text;
      }
      return formatToolValue(item.output, item.viewedImagePath !== undefined);
    case "file_search":
      return item.results?.length
        ? item.results
            .map((result) =>
              [
                `${result.fileName}${result.line === undefined ? "" : `:${result.line}`}`,
                result.preview?.trim(),
              ]
                .filter(Boolean)
                .join("\n"),
            )
            .join("\n")
        : null;
    case "web_search":
      return item.results?.length
        ? item.results
            .map((result) =>
              [
                result.title?.trim() || result.url,
                result.title ? result.url : undefined,
                result.snippet?.trim(),
              ]
                .filter(Boolean)
                .join("\n"),
            )
            .join("\n\n")
        : null;
    default:
      return null;
  }
}

/** Image metadata available without fetching a tool's detail. */
export function turnItemOutputImageMetadata(
  item: Pick<OrchestrationV2TurnItem, "id" | "threadId" | "type"> &
    Partial<
      Pick<
        Extract<OrchestrationV2TurnItem, { type: "dynamic_tool" }>,
        "output" | "outputImages" | "outputOmitted"
      >
    >,
): ReadonlyArray<{
  readonly resource: Extract<AssetResource, { readonly _tag: "tool-output-image" }>;
  readonly mimeType: string;
  readonly unavailable?: boolean;
}> {
  if (item.type !== "dynamic_tool") return [];
  const images = item.outputImages ?? (item.outputOmitted ? [] : toolOutputImages(item.output));
  return images.map(({ mimeType, unavailable }, index) => ({
    resource: { _tag: "tool-output-image", threadId: item.threadId, itemId: item.id, index },
    mimeType,
    ...(unavailable ? { unavailable: true } : {}),
  }));
}

/**
 * Images in a fetched item's tool output, as assets. The detail read leaves
 * the bytes out, so each loads over HTTP by its index.
 */
export function turnItemOutputImages(
  item: OrchestrationV2TurnItem,
): ReadonlyArray<Extract<AssetResource, { readonly _tag: "tool-output-image" }>> {
  if (item.type !== "dynamic_tool" || item.outputOmitted === true) return [];
  return toolOutputImages(item.output).flatMap((image, index) =>
    image.unavailable
      ? []
      : [
          {
            _tag: "tool-output-image",
            threadId: item.threadId,
            itemId: item.id,
            index,
          },
        ],
  );
}

/**
 * Whether expanding the item shows anything. Rows without content must not
 * offer a disclosure, otherwise they open to an empty panel.
 */
export function turnItemHasDetail(item: OrchestrationV2TurnItem): boolean {
  switch (item.type) {
    case "reasoning":
      return item.text.trim().length > 0;
    case "command_execution":
      return (
        toolCallLines({ command: item.input }).command !== null ||
        item.outputOmitted === true ||
        Boolean(item.output?.trim()) ||
        (item.exitCode !== undefined && item.exitCode !== 0)
      );
    case "file_change":
    case "checkpoint":
    case "fork":
    case "handoff":
      return true;
    case "file_search":
      return (item.results?.length ?? 0) > 0 || Boolean(item.pattern?.trim());
    case "web_search":
      return (item.results?.length ?? 0) > 0 || (item.patterns?.length ?? 0) > 0;
    case "dynamic_tool":
      return item.outputOmitted === true || toolCallHasLines(toolCallLines({ args: item.input }));
    case "approval_request":
      return Boolean(item.prompt?.trim());
    case "user_input_request":
      return item.questions.length > 0;
    case "notification":
      return Boolean(item.detail?.trim());
    case "system_notice":
      return item.message.trim().length > 0;
    case "error":
      return item.failure.message.trim().length > 0;
    case "proposed_plan":
      return item.markdown.trim().length > 0;
    case "todo_list":
      return item.steps.length > 0;
    case "subagent":
      return item.childThreadId !== null;
    default:
      return false;
  }
}
