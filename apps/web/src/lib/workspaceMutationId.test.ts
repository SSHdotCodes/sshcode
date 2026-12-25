import type { OrchestrationV2ThreadProjection } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";
import { deriveWorkspaceMutationId as derive } from "./workspaceMutationId";

type Items = OrchestrationV2ThreadProjection["visibleTurnItems"];
const row = (id: string, type: string, status = "completed") => ({ item: { id, type, status } });
const items = (...rows: ReturnType<typeof row>[]) => rows as unknown as Items;
const turn = (minute: number, status: "ready" | "stale" = "ready") => ({
  completedAt: `2026-12-24T20:0${minute}:00.000Z`,
  status,
});

const deriveWorkspaceMutationId = (
  rows: Items,
  turns: ReadonlyArray<ReturnType<typeof turn>>,
  gitChanges = 0,
) => derive(rows, turns, gitChanges);

it("changes with each finished command or edit and with each turn", () => {
  expect(deriveWorkspaceMutationId(items(row("a", "assistant_message")), [])).toBeNull();
  const edited = deriveWorkspaceMutationId(items(row("a", "file_change")), []);
  expect(edited).not.toBeNull();
  const running = items(row("a", "file_change"), row("b", "command_execution", "running"));
  expect(deriveWorkspaceMutationId(running, [])).toBe(edited);
  expect(deriveWorkspaceMutationId(items(row("b", "command_execution")), [])).not.toBe(edited);
  expect(deriveWorkspaceMutationId(items(row("a", "file_change")), [turn(1)])).not.toBe(edited);
});

it("changes with each rewind, also of turns without a command or edit of their own", () => {
  const none = items();
  const seen = [
    deriveWorkspaceMutationId(none, [turn(1), turn(2)]),
    deriveWorkspaceMutationId(none, [turn(1), turn(2, "stale")]),
    deriveWorkspaceMutationId(none, [turn(1, "stale"), turn(2, "stale")]),
  ];
  expect(new Set(seen).size).toBe(3);
  expect(seen).not.toContain(null);
});

it("changes with each commit, pull or branch switch, also before the first turn", () => {
  const seen = [0, 1, 2].map((count) => deriveWorkspaceMutationId(items(), [], count));
  expect(seen[0]).toBeNull();
  expect(new Set(seen).size).toBe(3);
  expect(deriveWorkspaceMutationId(items(), [turn(1)], 1)).not.toBe(
    deriveWorkspaceMutationId(items(), [turn(1)]),
  );
});
