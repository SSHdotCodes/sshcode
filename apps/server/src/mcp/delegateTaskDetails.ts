import type { OrchestratorMcpDelegateTaskResult, RunId, ThreadId } from "@t3tools/contracts";

/** Long ids the server needs. MCP handlers strip them and the context transfer ids: no tool takes one. */
export type DelegateTaskDetails = OrchestratorMcpDelegateTaskResult & {
  readonly childThreadId: ThreadId;
  readonly childRunId: RunId | null;
};

/** The key of one try: a caller repeats its key after a failed start and means the next try. */
export const delegateAttemptKey = (key: string, attempt: number): string =>
  attempt === 1 ? key : `${key}#${attempt}`;

const MAX_SUMMARY_BYTES = 16384;
const encoder = new TextEncoder();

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
  const summary = compact.summary.slice(summaryOffset);
  if (Buffer.byteLength(summary) <= MAX_SUMMARY_BYTES) return { ...compact, summary };
  // encodeInto stops at a whole Unicode code point and reports the UTF-16 offset.
  const { read } = encoder.encodeInto(summary, new Uint8Array(MAX_SUMMARY_BYTES));
  return {
    ...compact,
    summary: summary.slice(0, read),
    nextSummaryOffset: summaryOffset + read,
  };
};

/** A worktree was asked for a folder that is not a Git checkout, with no repositoryPath to use instead. */
export const noWorktreeRefusalMessage = (folder: string): string =>
  `No worktree: "${folder}" is not a Git checkout with a commit. Pass repositoryPath, or isolation: "shared" to work in that folder.`;
