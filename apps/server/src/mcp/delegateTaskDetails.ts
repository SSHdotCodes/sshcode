import type { OrchestratorMcpDelegateTaskResult, RunId, ThreadId } from "@t3tools/contracts";

/** Long ids the server needs. MCP handlers strip them and the context transfer ids: no tool takes one. */
export type DelegateTaskDetails = OrchestratorMcpDelegateTaskResult & {
  readonly childThreadId: ThreadId;
  readonly childRunId: RunId | null;
};

/** The key of one try: a caller repeats its key after a failed start and means the next try. */
export const delegateAttemptKey = (key: string, attempt: number): string =>
  attempt === 1 ? key : `${key}#${attempt}`;

/** Why a key that already started a task starts nothing for another brief. */
export const reusedTaskKey = (taskId: string): string =>
  `clientRequestId already started ${taskId} with another brief, so nothing was started. Use a new one.`;

const MAX_SUMMARY_BYTES = 16384;
const encoder = new TextEncoder();

/** One page of a subagent's report; `nextOffset` is where task_status reads on. */
export const clipSummary = (
  summary: string,
  offset = 0,
): { readonly text: string; readonly nextOffset?: number } => {
  const text = summary.slice(offset);
  if (Buffer.byteLength(text) <= MAX_SUMMARY_BYTES) return { text };
  // encodeInto stops at a whole Unicode code point and reports the UTF-16 offset.
  const { read } = encoder.encodeInto(text, new Uint8Array(MAX_SUMMARY_BYTES));
  return { text: text.slice(0, read), nextOffset: offset + read };
};

export const compactDelegateTaskResult = (
  result: OrchestratorMcpDelegateTaskResult &
    Partial<Pick<DelegateTaskDetails, "childThreadId" | "childRunId">>,
  summaryOffset = 0,
): OrchestratorMcpDelegateTaskResult => {
  const {
    childThreadId: _threadId,
    childRunId: _runId,
    resultContextTransferId: _transferId,
    latestTerminalResultContextTransferId: _latestTransferId,
    latestTerminalRunId: _latestRunId,
    latestTerminalStatus,
    ...rest
  } = result;
  const compact = {
    ...rest,
    ...(latestTerminalStatus === undefined || latestTerminalStatus === rest.status
      ? {}
      : { latestTerminalStatus }),
  };
  if (compact.summary === undefined) return compact;
  const { text, nextOffset } = clipSummary(compact.summary, summaryOffset);
  return {
    ...compact,
    summary: text,
    ...(nextOffset === undefined ? {} : { nextSummaryOffset: nextOffset }),
  };
};

/** A worktree was asked for a folder that is not a Git checkout, with no repositoryPath to use instead. */
export const noWorktreeRefusalMessage = (folder: string): string =>
  `No worktree: "${folder}" is not a Git checkout with a commit. Pass repositoryPath, or isolation: "shared" to work in that folder.`;
