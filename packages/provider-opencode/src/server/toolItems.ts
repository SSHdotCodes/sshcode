/**
 * Turn-item bodies for OpenCode tool calls, shared by the 1.x and 2.x runtimes.
 * Both report a tool as a name, a JSON input, text output, and free-form
 * metadata; only how they deliver those differs.
 */
import { resolveT3McpToolId } from "@t3tools/shared/t3McpToolPresentation";
import type { OrchestrationV2TurnItem } from "@t3tools/contracts";
import {
  formatReadToolLabel,
  formatSearchToolLabel,
  searchResultPreview,
} from "@t3tools/shared/toolActivity";
import { toolOutputImages } from "@t3tools/shared/toolOutput";

type ToolItemBase = Omit<
  Extract<OrchestrationV2TurnItem, { type: "dynamic_tool" }>,
  "type" | "toolName" | "input" | "output"
>;

const NATIVE_TOOL_WITH_UNDERSCORE = /^(?:apply_patch|code_search|lsp_\w+)$/;

export function openCodeToolProjectionKind(
  toolName: string,
): "command_execution" | "file_change" | "file_search" | "web_search" | "dynamic_tool" {
  const normalized = toolName.toLowerCase();
  // The tool of an MCP server is named `<server>_<tool>`, whatever words are in it.
  const fromServer = normalized.includes("_") && !NATIVE_TOOL_WITH_UNDERSCORE.test(normalized);
  if (normalized === "todowrite" || fromServer) {
    return "dynamic_tool";
  }
  if (normalized.includes("bash") || normalized.includes("shell")) {
    return "command_execution";
  }
  if (normalized.includes("edit") || normalized.includes("write") || normalized.includes("patch")) {
    return "file_change";
  }
  if (normalized.includes("web") || normalized === "codesearch" || normalized === "code_search") {
    return "web_search";
  }
  if (normalized === "read") {
    return "dynamic_tool";
  }
  if (
    normalized.includes("glob") ||
    normalized.includes("grep") ||
    normalized.includes("search") ||
    normalized.includes("lsp")
  ) {
    return "file_search";
  }
  return "dynamic_tool";
}

function recordString(input: unknown, ...keys: ReadonlyArray<string>): string | undefined {
  if (typeof input !== "object" || input === null) return undefined;
  for (const key of keys) {
    const value = (input as Record<string, unknown>)[key];
    if (typeof value === "string" && value.trim().length > 0) return value;
  }
  return undefined;
}

function recordNumber(input: unknown, ...keys: ReadonlyArray<string>): number | undefined {
  if (typeof input !== "object" || input === null) return undefined;
  for (const key of keys) {
    const value = (input as Record<string, unknown>)[key];
    if (typeof value === "number" && Number.isFinite(value)) return value;
  }
  return undefined;
}

function stableJson(value: unknown): string {
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

/** OpenCode reports the calls inside execute as ordered metadata with their original input. */
export function openCodeCodeModeToolCalls(metadata: unknown, server: string) {
  if (
    typeof metadata !== "object" ||
    metadata === null ||
    !("toolCalls" in metadata) ||
    !Array.isArray(metadata.toolCalls)
  )
    return [];
  const prefix = `${server}.`;
  return metadata.toolCalls.flatMap((call: unknown, index) => {
    if (typeof call !== "object" || call === null) return [];
    const { tool, input, status } = call as Record<string, unknown>;
    if (
      status !== "completed" ||
      typeof tool !== "string" ||
      !tool.startsWith(prefix) ||
      typeof input !== "object" ||
      input === null ||
      Array.isArray(input)
    )
      return [];
    const name = tool.slice(prefix.length);
    if (resolveT3McpToolId(`t3-code.${name}`) !== name) return [];
    return [{ index, name, input: input as Record<string, unknown> }];
  });
}

/** A file a tool returned. Files that are no picture in a data URL are not shown. */
export type OpenCodeToolFile = { readonly uri: string; readonly mime: string };

/** A tool's text, with the pictures it returned beside it in the shape of an MCP result. */
export function openCodeToolOutput(
  output: string | undefined,
  files: ReadonlyArray<OpenCodeToolFile> = [],
): unknown {
  const images = toolOutputImages(
    files.flatMap(({ uri, mime }) => {
      const comma = uri.indexOf(",");
      return uri.startsWith("data:") && uri.slice(0, comma).endsWith(";base64")
        ? [{ type: "image", mimeType: mime, data: uri.slice(comma + 1) }]
        : [];
    }),
  );
  if (images.length === 0) return output;
  return {
    content: [
      ...(output ? [{ type: "text", text: output }] : []),
      ...images.map((image) => ({ type: "image", ...image })),
    ],
  };
}

/**
 * The turn item for one tool call. `completedMetadata` is the tool's metadata
 * once it succeeded: exit codes and diffs are only trusted from a finished call.
 */
export function openCodeToolTurnItem(
  base: ToolItemBase,
  tool: {
    readonly name: string;
    readonly input: Record<string, unknown>;
    readonly output: string | undefined;
    readonly completedMetadata: unknown;
    readonly files?: ReadonlyArray<OpenCodeToolFile> | undefined;
  },
): OrchestrationV2TurnItem {
  const { input, output } = tool;
  switch (openCodeToolProjectionKind(tool.name)) {
    case "command_execution": {
      const metadata = tool.completedMetadata;
      const exitCode = recordNumber(metadata, "exit", "exitCode");
      // OpenCode 2 can send tool.success for a timeout without an exit code.
      const timedOut =
        typeof metadata === "object" &&
        metadata !== null &&
        "timeout" in metadata &&
        metadata.timeout === true;
      return {
        ...base,
        type: "command_execution",
        status:
          base.status === "completed" && (timedOut || (exitCode !== undefined && exitCode !== 0))
            ? "failed"
            : base.status,
        input: recordString(input, "command", "cmd") ?? stableJson(input),
        ...(output === undefined ? {} : { output }),
        ...(exitCode === undefined ? {} : { exitCode }),
      };
    }
    case "file_change": {
      const oldStr = recordString(input, "oldString", "oldText");
      const newStr = recordString(input, "newString", "content", "newText");
      // A failed edit has no diff; keep its error where the diff would be.
      const diffStr =
        recordString(tool.completedMetadata, "diff", "patch") ??
        (base.status === "failed" && output?.trim() ? output : undefined);
      return {
        ...base,
        type: "file_change",
        fileName: recordString(input, "filePath", "path", "file") ?? tool.name,
        ...(oldStr === undefined ? {} : { oldStr }),
        ...(newStr === undefined ? {} : { newStr }),
        ...(diffStr === undefined ? {} : { diffStr }),
      };
    }
    case "file_search": {
      const pattern = recordString(input, "pattern", "query", "path", "filePath");
      // OpenCode reports matches as plain text, so keep it as one result row
      // under the searched path, like the ACP search projection.
      const searchRoot = (recordString(input, "path", "filePath") ?? pattern)?.trim();
      return {
        ...base,
        title:
          formatSearchToolLabel({ input, ...(pattern === undefined ? {} : { pattern }) }) ??
          base.title,
        type: "file_search",
        ...(pattern === undefined ? {} : { pattern }),
        ...(!output?.trim() || searchRoot === undefined
          ? {}
          : {
              results: [{ fileName: searchRoot, preview: searchResultPreview(output) }],
            }),
      };
    }
    case "web_search": {
      const pattern = recordString(input, "query", "url", "pattern");
      const url = recordString(input, "url")?.trim();
      return {
        ...base,
        type: "web_search",
        ...(pattern === undefined ? {} : { patterns: [pattern] }),
        ...(!output?.trim()
          ? {}
          : {
              results: [
                {
                  ...(url === undefined ? {} : { url }),
                  snippet: searchResultPreview(output),
                },
              ],
            }),
      };
    }
    case "dynamic_tool": {
      const readPath = recordString(input, "filePath", "path", "file");
      const shown = openCodeToolOutput(output, tool.files);
      return {
        ...base,
        title:
          tool.name.toLowerCase() === "read" && readPath !== undefined
            ? formatReadToolLabel(readPath)
            : base.title,
        type: "dynamic_tool",
        toolName: tool.name,
        input,
        ...(shown === undefined ? {} : { output: shown }),
      };
    }
  }
}
