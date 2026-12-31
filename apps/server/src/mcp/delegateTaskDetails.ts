import {
  OrchestratorMcpFailure,
  type OrchestrationV2ProviderFailure,
  type OrchestratorMcpDelegateTaskResult,
  type RunId,
  type ThreadId,
} from "@t3tools/contracts";

/** Long ids the server needs. MCP handlers strip them and the context transfer ids: no tool takes one. */
export type DelegateTaskDetails = Omit<OrchestratorMcpDelegateTaskResult, "failure"> & {
  /** Whole here and between computers; an agent's answer leaves out what its text says. */
  readonly failure?: OrchestrationV2ProviderFailure | undefined;
  readonly childThreadId: ThreadId;
  readonly childRunId: RunId | null;
};

/** The key of one try: a caller repeats its key after a failed start and means the next try. */
export const delegateAttemptKey = (key: string, attempt: number): string =>
  attempt === 1 ? key : `${key}#${attempt}`;

/** Why a key that already started a task starts nothing for another brief. */
export const reusedTaskKey = (taskId: string): string =>
  `clientRequestId already started ${taskId} with another brief, so nothing was started. Use a new one.`;

export const changedTaskWorkspace = (taskId: string) =>
  new OrchestratorMcpFailure({
    code: "invalid_request",
    message: `${taskId} used another workspace. Use a new clientRequestId.`,
  });

export const MAX_SUMMARY_BYTES = 16384;
const encoder = new TextEncoder();

/** One page of a subagent's report; `nextOffset` is where task_status reads on. */
export const clipSummary = (
  summary: string,
  offset = 0,
): { readonly text: string; readonly nextOffset?: number } => {
  // Match t3_thread_read when a supplied offset lands inside a surrogate pair.
  const start = (summary.codePointAt(offset - 1) ?? 0) > 0xffff ? offset - 1 : offset;
  const text = summary.slice(start);
  if (Buffer.byteLength(text) <= MAX_SUMMARY_BYTES) return { text };
  // encodeInto stops at a whole Unicode code point and reports the UTF-16 offset.
  const { read } = encoder.encodeInto(text, new Uint8Array(MAX_SUMMARY_BYTES));
  return { text: text.slice(0, read), nextOffset: start + read };
};

type TaskFailure = NonNullable<OrchestratorMcpDelegateTaskResult["failure"]>;

/** The failure without what `text` beside it already says, and without a bare protocol number. */
function agentFailure(
  { message, summary, code, retryable, ...failure }: TaskFailure,
  text: string,
): TaskFailure {
  const said = (words: string | undefined) => words === undefined || text.includes(words);
  return {
    ...failure,
    ...(said(message) ? {} : { message }),
    // The report words the next step for an agent; `summary` words it for the person.
    ...(said(message) || said(summary) ? {} : { summary }),
    ...(code == null || /^-?\d+$/u.test(code) || said(code) ? {} : { code }),
    ...(retryable == null ? {} : { retryable }),
  } as TaskFailure;
}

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
    latestTerminalSummary,
    ...rest
  } = result;
  const compact = {
    ...rest,
    ...(latestTerminalSummary === undefined || (summaryOffset > 0 && rest.summary !== undefined)
      ? {}
      : { latestTerminalSummary }),
    ...(latestTerminalStatus === undefined || latestTerminalStatus === rest.status
      ? {}
      : { latestTerminalStatus }),
  };
  if (compact.summary === undefined) return compact;
  const { text, nextOffset } = clipSummary(compact.summary, summaryOffset);
  return {
    ...compact,
    summary: text,
    ...(compact.failure === undefined ? {} : { failure: agentFailure(compact.failure, text) }),
    ...(nextOffset === undefined ? {} : { nextSummaryOffset: nextOffset }),
  };
};

/** A worktree needs a commit to start from. */
export const noWorktreeRefusalMessage = (folder: string): string =>
  `No Git commit in "${folder}". Set repositoryPath to a checkout with a commit or isolation: "shared" to work there directly.`;
