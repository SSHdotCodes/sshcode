import type {
  MonitorInfo,
  OrchestrationV2Subagent,
  ThreadPullRequestLink,
} from "@t3tools/contracts";

/** The managed work that survives Stop reply, named briefly for the stop menu. */
export function describeThreadHelpers(input: {
  readonly subagents: ReadonlyArray<
    Pick<OrchestrationV2Subagent, "origin" | "status" | "childThreadId" | "title" | "prompt">
  >;
  readonly monitors: ReadonlyArray<Pick<MonitorInfo, "description">>;
  readonly pullRequests?: ReadonlyArray<Pick<ThreadPullRequestLink, "number" | "watch">>;
}): string | null {
  const subagents = input.subagents.filter(
    (task) =>
      task.origin === "app_owned" &&
      task.childThreadId !== null &&
      (task.status === "pending" || task.status === "running" || task.status === "waiting"),
  );
  const names = [
    ...subagents.map((task) => task.title || task.prompt || "Subagent"),
    ...input.monitors.map((monitor) => monitor.description),
    ...(input.pullRequests ?? [])
      .filter((pr) => pr.watch !== undefined)
      .map((pr) => `PR #${pr.number}`),
  ];
  if (names.length === 0) return null;
  const brief = names
    .slice(0, 2)
    .map((name) => {
      const text = name.replace(/\s+/g, " ").trim();
      return text.length > 40 ? `${text.slice(0, 39)}…` : text;
    })
    .join(", ");
  // Monitors and pull request watches are no subagents. The phone writes this after "Stop reply ".
  const kind = subagents.length < names.length ? "task" : "subagent";
  const kept = `Keeps ${names.length} ${kind}${names.length === 1 ? "" : "s"} running`;
  return `${kept}: ${brief}${names.length > 2 ? `, +${names.length - 2} more` : ""}`;
}
