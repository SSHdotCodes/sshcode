import type { OrchestrationV2ThreadProjection } from "@t3tools/contracts";

type History = Pick<OrchestrationV2ThreadProjection, "runs" | "attempts" | "providerTurns">;

/**
 * Every run of the chat as of a turn start that read only some of them. What it read wins,
 * and runs added since are left out, so the start keeps deciding by one moment.
 */
export function wholeTurnStartHistory(context: History, stored: History): History {
  const asRead = <Row extends { readonly id: string }>(rows: ReadonlyArray<Row>) => {
    const byId = new Map<string, Row>(rows.map((row) => [row.id, row]));
    return (row: Row) => byId.get(row.id) ?? row;
  };
  // The start always reads the newest run.
  const last = context.runs.at(-1)?.ordinal ?? 0;
  const runs = stored.runs
    .map(asRead(context.runs))
    .filter((run) => run.ordinal <= last)
    .toSorted((left, right) => left.ordinal - right.ordinal);
  const kept = new Set(runs.map((run) => run.id));
  const later = new Set(
    stored.attempts.filter((row) => !kept.has(row.runId)).map((row) => row.id as string | null),
  );
  return {
    runs,
    attempts: stored.attempts
      .map(asRead(context.attempts))
      .filter((attempt) => kept.has(attempt.runId)),
    providerTurns: stored.providerTurns
      .map(asRead(context.providerTurns))
      .filter((turn) => !later.has(turn.runAttemptId)),
  };
}
