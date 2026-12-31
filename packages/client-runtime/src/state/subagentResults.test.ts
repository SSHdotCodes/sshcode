import {
  EnvironmentId,
  ThreadId,
  type OrchestrationV2Subagent,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";
import { resultAt, resultsAt, stepResult, afterDeletedResult } from "./subagentResults.ts";

const desk = EnvironmentId.make("desk");
const tower = EnvironmentId.make("tower");
const finished = (id: string, extra: Partial<OrchestrationV2Subagent> = {}) =>
  ({
    childThreadId: ThreadId.make(id),
    title: id,
    status: "completed",
    ...extra,
  }) as OrchestrationV2Subagent;
const earlier = (id: string, status: string) =>
  ({
    id,
    title: id,
    status,
    pendingRuntimeRequest: null,
  }) as OrchestrationV2ThreadShell;

it("takes earlier matches too, and never wraps or retains a report", () => {
  const child = finished("one", { result: "private report" });
  const roster = [child, finished("two", { status: "waiting" }), child];
  const visit = resultsAt(desk, child, roster, new Set(), {
    query: "",
    earlier: [
      earlier("old", "running"),
      earlier("older", "failed"),
      earlier("oldest", "completed"),
    ],
  })!;
  expect(visit.rows.map((row) => row.threadId)).toEqual(["one", "older", "oldest"]);
  expect(JSON.stringify(visit)).not.toContain("private report");
  roster.unshift(finished("new"));
  const start = { ...visit, from: "lead" };
  expect(resultAt(start, -1)).toBeUndefined();
  const next = resultAt(start, 1)!;
  expect(next.threadId).toBe("older");
  expect(resultAt(next.results, 0)?.threadId).toBe("one");
  expect(resultAt(next.results, 2)?.threadId).toBe("oldest");
  expect(resultAt(next.results, 3)).toBeUndefined();
});

it("keeps computers distinct and only steps from one of several results", () => {
  const local = finished("same");
  const remote = finished("same", {
    remote: { environmentId: tower },
  });
  const working = finished("active", { status: "running" });
  expect(resultsAt(desk, local, [working, local], new Set())).toBeUndefined();
  expect(resultsAt(desk, working, [working, local, remote], new Set())).toBeUndefined();
  const reading = resultsAt(desk, remote, [working, local, remote], new Set());
  expect(reading?.index).toBe(1);
  expect(reading?.rows.map((r) => r.environmentId)).toEqual([desk, tower]);
  expect(reading?.query).toBeUndefined();
});

it("skips a deleted result in either direction and keeps an away computer in place", () => {
  const one = finished("one");
  const visit = {
    ...resultsAt(
      desk,
      one,
      [
        one,
        finished("gone"),
        finished("away", {
          remote: { environmentId: tower },
        }),
        finished("four"),
      ],
      new Set(),
    )!,
    from: "lead",
  };
  const opened = resultAt(visit, 1)!;
  const next = afterDeletedResult(opened.results)!;
  expect(next.threadId).toBe("away");
  expect(next.environmentId).toBe(tower);
  expect(next.results.rows.map((row) => row.threadId)).toEqual(["one", "away", "four"]);
  const back = afterDeletedResult(resultAt({ ...visit, index: 2 }, 1)!.results);
  expect(back?.threadId).toBe("one");
});

it("successive taps use the latest position, and finishing the last result goes back", () => {
  const rows = ["a", "b", "c"].map((id) => finished(id));
  const visit = { ...resultsAt(desk, rows[0]!, rows, new Set())!, from: "lead" };
  const one = stepResult(visit, 1)!;
  const two = stepResult(one.results, 1)!;
  expect(two.threadId).toBe("c");
  expect(stepResult(two.results, 1)).toBeUndefined();
  expect(stepResult(visit, "archive")?.threadId).toBe("b");
  expect(stepResult(one.results, "settle")?.threadId).toBe("c");
  expect(stepResult(two.results, "settle")).toBeNull();
  expect(stepResult(two.results, "archive")).toBeNull();
});
