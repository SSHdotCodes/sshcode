import type { OrchestrationV2TurnItem } from "@t3tools/contracts";

/** What a one-line work label says, which decides the part it keeps when it does not fit. */
export type WorkLabelKind = "streaming-thought" | "prose" | "command" | "tool";

const PATH_SEPARATOR = /[\\/]/u;

/**
 * A streaming thought keeps its newest words and a command keeps its program.
 * A tool label naming a path gives way in the middle, so both its action and
 * the file name at the end stay readable.
 */
export function workLabelEllipsizeMode(
  label: string,
  kind: WorkLabelKind,
): "head" | "middle" | "tail" {
  if (kind === "streaming-thought") return "head";
  if (kind === "tool" && PATH_SEPARATOR.test(label)) return "middle";
  return "tail";
}

/** A finished command's non-zero exit status, the result its compact row keeps in view. */
export function failedCommandExitCode(item: OrchestrationV2TurnItem): number | null {
  return item.type === "command_execution" && item.exitCode !== undefined && item.exitCode !== 0
    ? item.exitCode
    : null;
}
