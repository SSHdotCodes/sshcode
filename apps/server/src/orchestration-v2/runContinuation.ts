import type { OrchestrationV2Run, RunId } from "@t3tools/contracts";

const continuedRunId = (run: OrchestrationV2Run) =>
  run.restartContinuationOfRunId ??
  run.providerRetryContinuationOfRunId ??
  run.delegatedLimitContinuationOfRunId;

/** Whether `run` goes on by itself with the work of an earlier run. */
export const continuesAnyRun = (run: OrchestrationV2Run): boolean =>
  continuedRunId(run) !== undefined || /^(?:limit|signin)-resume:/.test(run.userMessageId);

/**
 * Whether `run` goes on by itself with the work of `source`: after a restart, a retry, a usage
 * limit's reset or a new sign-in.
 */
export function continuesRun(run: OrchestrationV2Run, source: OrchestrationV2Run): boolean {
  if (!continuesAnyRun(run)) return false;
  const id = continuedRunId(run);
  if (id !== undefined) return id === source.id;
  const stopped = `${source.threadId}:${source.id}`;
  return (
    run.userMessageId === `signin-resume:${stopped}` ||
    run.userMessageId.startsWith(`limit-resume:${stopped}:`)
  );
}

/** The newest run that carries `run` on by itself, or `run`. */
export function latestContinuation(
  runs: ReadonlyArray<OrchestrationV2Run>,
  run: OrchestrationV2Run,
): OrchestrationV2Run {
  let current = run;
  for (let hops = 0; hops < runs.length; hops++) {
    const next = runs.find((candidate) => continuesRun(candidate, current));
    if (next === undefined) break;
    current = next;
  }
  return current;
}

/** Whether `run` is one of `sources`, or goes on by itself with the work of one. */
export function carriesOn(
  runs: ReadonlyArray<OrchestrationV2Run>,
  run: OrchestrationV2Run,
  sources: ReadonlyArray<RunId>,
): boolean {
  let current: OrchestrationV2Run | undefined = run;
  for (let hops = 0; current !== undefined && hops <= runs.length; hops++) {
    const { id }: OrchestrationV2Run = current;
    if (sources.includes(id)) return true;
    const named: RunId | undefined = continuedRunId(current);
    if (named !== undefined && sources.includes(named)) return true;
    const after: OrchestrationV2Run = current;
    current = runs.find((candidate) => continuesRun(after, candidate));
  }
  return false;
}

/**
 * Whether a chat went on to something asked for since a Stop of `stopped`, which leaves it alone.
 * `targets` is what a Stop would end now, `runs` also has what leads there. What goes on by itself
 * with the stopped work belongs to the Stop, and so does a message that waits behind that work.
 */
export function wentOnSince(
  targets: ReadonlyArray<OrchestrationV2Run>,
  runs: ReadonlyArray<OrchestrationV2Run>,
  stopped: ReadonlyArray<RunId>,
): boolean {
  const own = targets.filter((run) => carriesOn(runs, run, stopped));
  const since = targets.filter((run) => !own.includes(run));
  if (since.length === 0) return false;
  return (
    since.some((run) => run.status !== "queued") ||
    // Nothing of the stopped work is left, so the message in the queue is about to start.
    (own.every((run) => run.status === "completed") &&
      !since.some((run) => run.queueHoldReason?.kind === "background_work"))
  );
}
