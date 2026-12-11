import type { ProviderApprovalOption } from "@t3tools/contracts";
import type { AcpAdapterV2Flavor } from "@t3tools/provider-acp/server/adapter";
import type { AcpToolCallState } from "@t3tools/provider-acp/server/runtimeModel";
import { collectToolFilePaths } from "@t3tools/shared/toolActivity";
import type * as Acp from "effect-acp/compat";
import { isHermesAcpInstance } from "../settings.ts";

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function contentText(content: unknown): string | undefined {
  if (!Array.isArray(content) || content.length !== 1) return undefined;
  const entry = record(content[0]);
  const block = record(entry?.content);
  return entry?.type === "content" && block?.type === "text" && typeof block.text === "string"
    ? block.text
    : undefined;
}

function wireToolName(tool: AcpToolCallState): string | undefined {
  if (typeof tool.data.name === "string") return tool.data.name;
  const title = tool.data.title;
  return typeof title === "string" ? /^([a-z_][a-z_0-9]*)(?::|$)/u.exec(title)?.[1] : undefined;
}

const NON_SHELL_TOOLS = new Set([
  "process",
  "execute_code",
  "delegate_task",
  "image_generate",
  "text_to_speech",
]);
const NON_FILE_READ_TOOLS = new Set(["skill_view", "skills_list", "vision_analyze"]);

/** Older Hermes releases encode shell results as a single ACP text block. */
function hermesTerminalResult(text: string) {
  const header = /^(?:terminal result|✅ terminal completed)\r?\n/u.exec(text);
  if (!header) return undefined;
  const body = text.slice(header[0].length);
  // Only consume the footer at the end. Stdout can itself contain Markdown fields.
  const footer =
    /(?:^|\r?\n)- \*\*(?:exit_code|returncode):\*\* (-?\d+)(?:\r?\n- \*\*(?:approval|session_id|pid):\*\* [^\r\n]*)*\s*$/u.exec(
      body,
    );
  const output = body.slice(0, footer?.index).replace(/^- \*\*output:\*\* ?/u, "");
  if (!body.startsWith("- **output:**") && output.length > 0) return undefined;
  const exitCode = footer ? Number(footer[1]) : undefined;
  return { output, ...(Number.isSafeInteger(exitCode) ? { exitCode } : {}) };
}

function normalizeCommand(tool: AcpToolCallState, text?: string): AcpToolCallState {
  const input = record(tool.data.rawInput);
  const output = record(tool.data.rawOutput);
  const preview =
    (tool.status === "pending" || tool.status === "inProgress") && text?.startsWith("$ ")
      ? text.slice(2).trim()
      : undefined;
  const command =
    (typeof input?.command === "string" ? input.command.trim() : undefined) ||
    preview ||
    tool.command ||
    (typeof output?.command === "string" ? output.command.trim() : undefined);
  const result = text === undefined ? undefined : hermesTerminalResult(text);
  const exitCode = result?.exitCode ?? output?.exit_code ?? output?.exitCode ?? output?.returncode;
  const status =
    tool.status === "completed" && typeof exitCode === "number" && exitCode !== 0
      ? "failed"
      : tool.status;
  return {
    ...tool,
    ...(status === undefined ? {} : { status }),
    title: "Ran command",
    ...(command ? { command } : {}),
    data: {
      ...tool.data,
      // The start block is a command preview. Leave the output empty until Hermes returns it.
      ...(preview ? { rawOutput: undefined, content: undefined } : {}),
      ...(result !== undefined ? { rawOutput: result } : {}),
      ...(typeof exitCode === "number" && Number.isSafeInteger(exitCode) ? { exitCode } : {}),
    },
  };
}

function diffs(content: unknown): ReadonlyArray<unknown> | undefined {
  if (!Array.isArray(content)) return undefined;
  const patches = content.filter((entry) => record(entry)?.type === "diff");
  return patches.length > 0 ? patches : undefined;
}

function editConfirmation(text: string | undefined): boolean {
  return text !== undefined && /^✅ (?:write_file|patch) completed\b/u.test(text);
}

function normalizeEdit(tool: AcpToolCallState, text?: string): AcpToolCallState {
  const reportedDiffs = diffs(tool.data.content);
  if (
    tool.status === "completed" &&
    reportedDiffs === undefined &&
    (editConfirmation(text) || (text === undefined && tool.data.rawOutput === undefined))
  ) {
    return {
      ...tool,
      data: { ...tool.data, content: tool.data.hermesProposedDiff, rawOutput: undefined },
    };
  }
  if (tool.status === "pending" || tool.status === "inProgress") {
    return {
      ...tool,
      data: {
        ...tool.data,
        ...(reportedDiffs === undefined
          ? { content: undefined }
          : { hermesProposedDiff: reportedDiffs }),
      },
    };
  }
  return tool;
}

function captureEditProposal(
  request: Acp.RequestPermissionRequest,
  tools: ReadonlyMap<string, AcpToolCallState>,
): AcpToolCallState | undefined {
  const proposal = request.toolCall;
  if (!/^edit-approval-\d+$/u.test(proposal.toolCallId) || proposal.kind !== "edit")
    return undefined;
  const args = record(record(proposal.rawInput)?.arguments);
  // Hermes uses the newText slot for the patch instructions in this mode.
  // A completed call can still report the actual applied diff.
  if (args?.mode === "patch") return undefined;
  const content = diffs(proposal.content);
  const path = args?.path ?? record(content?.[0])?.path;
  if (typeof path !== "string" || content === undefined) return undefined;
  let match: AcpToolCallState | undefined;
  for (const tool of tools.values()) {
    if (tool.kind !== "edit" || (tool.status !== "pending" && tool.status !== "inProgress"))
      continue;
    const locations = tool.data.locations;
    if (
      record(tool.data.rawInput)?.path !== path &&
      !(Array.isArray(locations) && locations.some((location) => record(location)?.path === path))
    )
      continue;
    // Parallel edits to the same file cannot be correlated from the permission id.
    if (match !== undefined) return undefined;
    match = tool;
  }
  return match === undefined
    ? undefined
    : {
        ...match,
        data: { ...match.data, hermesProposedDiff: content },
      };
}

function stripReadLineNumbers(text: string): string {
  const prefix = /^[ \t]*\d+\|/u;
  const lines = text.split("\n");
  if (
    !lines.every((line, index) => prefix.test(line) || (index === lines.length - 1 && line === ""))
  ) {
    return text;
  }
  return lines.map((line) => line.replace(prefix, "")).join("\n");
}

function normalizeRead(tool: AcpToolCallState, text: string | undefined): AcpToolCallState {
  const input = record(tool.data.rawInput);
  const [filePath] = collectToolFilePaths({ locations: tool.data.locations });
  const output = record(tool.data.rawOutput);
  const fenced = text?.match(/^Read [^\r\n]+\r?\n\r?\n(`{3,})\r?\n([\s\S]*?)\r?\n\1(?=\r?\n|$)/u);
  const plain =
    typeof output?.content === "string"
      ? stripReadLineNumbers(output.content)
      : fenced?.[2] !== undefined
        ? stripReadLineNumbers(fenced[2]) + (text?.slice(fenced[0].length) ?? "")
        : text;
  return {
    ...tool,
    data: {
      ...tool.data,
      ...(filePath !== undefined && collectToolFilePaths(input).length === 0
        ? { rawInput: { ...input, file_path: filePath } }
        : {}),
      ...(plain === undefined || typeof tool.data.rawOutput === "string"
        ? {}
        : { rawOutput: plain }),
    },
  };
}

function normalizeHermesToolCall(tool: AcpToolCallState): AcpToolCallState {
  const text = contentText(tool.data.content);
  const name = wireToolName(tool);
  if (name?.startsWith("browser_")) {
    return {
      ...tool,
      kind: "other",
      toolSurface: "browser",
      title: typeof tool.data.title === "string" ? tool.data.title : name,
      data: { ...tool.data, name },
    };
  }
  if (name && (NON_SHELL_TOOLS.has(name) || NON_FILE_READ_TOOLS.has(name))) {
    return { ...tool, kind: "other", data: { ...tool.data, name } };
  }
  if (tool.kind === "execute") {
    return normalizeCommand(tool, text);
  }
  if (tool.kind === "read") {
    return normalizeRead(tool, text);
  }
  if (tool.kind === "edit" && name !== "skill_manage") return normalizeEdit(tool, text);
  if (name === "search_files") {
    const input = record(tool.data.rawInput);
    const pattern =
      typeof input?.pattern === "string"
        ? input.pattern
        : text?.match(/^Searching for '([\s\S]+)' \((?:content|files)\)/u)?.[1];
    const [path] = collectToolFilePaths(tool.data);
    return pattern === undefined
      ? tool
      : {
          ...tool,
          searchPattern: pattern,
          data: {
            ...tool.data,
            rawInput: { ...input, pattern, ...(path === undefined ? {} : { path }) },
          },
        };
  }
  if (name === "web_search") {
    const query = text?.match(/^Searching the web for: (.+)$/u)?.[1];
    const input = record(tool.data.rawInput);
    return {
      ...tool,
      kind: "search",
      data: {
        ...tool.data,
        name,
        title: "Web search",
        rawInput: { ...input, variant: "web_search", ...(query === undefined ? {} : { query }) },
      },
    };
  }
  if (name === "web_extract") {
    const input = record(tool.data.rawInput);
    const url =
      input?.url ??
      (Array.isArray(input?.urls) ? input.urls[0] : undefined) ??
      (typeof tool.data.title === "string"
        ? tool.data.title.slice("web_extract: ".length)
        : undefined);
    return {
      ...tool,
      kind: "fetch",
      title: "Web fetch",
      data: {
        ...tool.data,
        ...(typeof url === "string" && /^https?:\/\/[^\s…]+$/u.test(url)
          ? { rawInput: { ...input, url } }
          : {}),
      },
    };
  }
  return tool;
}

function approvalOptions(
  request: Acp.RequestPermissionRequest,
): ReadonlyArray<ProviderApprovalOption> {
  const has = (id: string, kind: Acp.PermissionOption["kind"]) =>
    request.options.some((option) => option.optionId === id && option.kind === kind);
  return [
    { decision: "cancel", label: "Cancel" },
    ...(has("deny", "reject_once") ? [{ decision: "decline", label: "Decline" } as const] : []),
    ...(has("allow_session", "allow_always")
      ? [{ decision: "acceptForSession", label: "Allow for session" } as const]
      : []),
    ...(has("allow_once", "allow_once") ? [{ decision: "accept", label: "Approve" } as const] : []),
  ];
}

export function hermesAcpPresentation(
  settings: Parameters<typeof isHermesAcpInstance>[0],
) {
  if (!isHermesAcpInstance(settings)) return {};
  return {
    normalizeToolCall: normalizeHermesToolCall,
    captureToolPermissionDetails: captureEditProposal,
    approvalOptions,
    approvalPrompt: ({ toolCall }) =>
      toolCall.kind === "edit" ? toolCall.title?.trim() || undefined : undefined,
    omitToolCall: (tool) =>
      /^(?:edit-approval|perm-check)-\d+$/u.test(tool.toolCallId) ||
      (wireToolName(tool) === "todo" && tool.status !== "failed"),
    trimAssistantLeadingBlankLines: true,
    toolAbandonedOnCancel: (tool) =>
      tool.status === "failed" &&
      contentText(tool.data.content) ===
        "This tool call ended without a result (blocked, denied, or interrupted).",
  } satisfies Partial<AcpAdapterV2Flavor>;
}
