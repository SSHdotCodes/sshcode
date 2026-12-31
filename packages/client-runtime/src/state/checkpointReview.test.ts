import { CheckpointScopeId, RunId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";
import { checkpointReview, reviewActionTitle } from "./checkpointReview.ts";

const mark = (turnCount: number) => ({ runId: RunId.make("run-" + turnCount), turnCount });
const turn = (ordinal: number, folder = "a") => ({
  runId: mark(ordinal).runId,
  checkpointTurnCount: ordinal,
  scopeId: CheckpointScopeId.make(folder),
  status: "ready" as const,
});

describe("changes since a marked turn", () => {
  it("reviews one folder at a time, oldest first, even on a move back to the original folder", () => {
    const turns = [turn(7), turn(5, "b"), turn(6, "b"), turn(3), turn(4), turn(2)];
    expect(checkpointReview(mark(2), turns)).toMatchObject({
      title: "Turns 3–4 of 7",
      end: mark(4),
    });
    expect(checkpointReview(mark(4), turns)).toMatchObject({
      title: "Turns 5–6 of 7",
      end: mark(6),
    });
    expect(checkpointReview(mark(6), turns)).toMatchObject({ title: "Since turn 6", end: mark(7) });
    expect(checkpointReview(mark(7), turns).message).toBe("Reviewed through turn 7.");
  });
  it("stays where reading began and never moves a saved draft across a folder boundary", () => {
    const turns = [turn(3), turn(4), turn(5), turn(6)];
    expect(checkpointReview(mark(2), turns, mark(5))).toMatchObject({
      title: "Turns 3–5 of 6",
      end: mark(5),
    });
    expect(checkpointReview(mark(2), turns)).toMatchObject({ title: "Turns 3–6", end: mark(6) });
    expect(checkpointReview(mark(2), [turn(3), turn(4, "b")], mark(4)).end).toEqual(mark(3));
  });
  it("keeps a pinned end even when a sparse page contains only the mark and the newest turn", () => {
    expect(checkpointReview(mark(2), [turn(2), turn(6)], mark(5))).toMatchObject({
      title: "Turns 3–5 of 6",
      end: mark(5),
    });
    expect(checkpointReview(undefined, [turn(1), turn(2), turn(3, "b")]).title).toBe(
      "Turns 1–2 of 3",
    );
  });
  it("recognizes a rewind by the last surviving number or the identity at the mark", () => {
    const gone = "Turn 5 is no longer available.";
    expect(checkpointReview(mark(5), [turn(4)]).message).toBe(gone);
    expect(checkpointReview(mark(5), [turn(9), { ...turn(5), status: "stale" }]).message).toBe(
      gone,
    );
    expect(
      checkpointReview(mark(5), [turn(9), { ...turn(5), runId: RunId.make("new") }]).message,
    ).toBe(gone);
    expect(
      checkpointReview(mark(5), [
        turn(9),
        turn(5),
        { ...turn(5), status: "stale", runId: RunId.make("old") },
      ]).message,
    ).toBeNull();
    expect(checkpointReview(mark(5), [turn(6), turn(7), turn(8)]).title).toBe("Turns 6–8");
  });
  it("makes it explicit when a single turn marks earlier work too", () => {
    expect(reviewActionTitle(5, 2, false)).toBe("Mark reviewed up to here");
    expect(reviewActionTitle(5, 4, false)).toBe("Mark reviewed through turn 5");
    expect(reviewActionTitle(5, 2, true)).toBe("Mark reviewed through turn 5");
  });
});

it("a rewound mark is gone although the new turn with its number failed", () => {
  expect(
    checkpointReview(mark(5), [
      turn(3),
      { ...turn(5), status: "stale" },
      { ...turn(5), runId: RunId.make("new-5"), status: "error" },
      turn(6),
    ]).message,
  ).toMatch(/no longer/);
});
it("a rewound mark is gone in a partial history too, when only the failed replacement is known", () => {
  expect(
    checkpointReview(mark(5), [
      { ...turn(5), runId: RunId.make("new-5"), status: "error" },
      turn(6),
    ]).message,
  ).toMatch(/no longer/);
});
it("one turn that saved two folders", () => {
  const turns = [turn(2), turn(3, "desk"), turn(3, "woods"), turn(4)];
  const first = checkpointReview(mark(2), turns);
  expect(first.end).toEqual(mark(3));
  expect(checkpointReview(first.end!, turns).end).toEqual(mark(4));
});

it("leaves undone turns out of the title without guessing about unloaded history", () => {
  const undone = { ...turn(6), status: "stale" as const };
  expect(checkpointReview(mark(5), [turn(5), undone, turn(7)]).title).toBe("Turn 7");
  expect(checkpointReview(mark(5), [turn(5), undone, turn(7), turn(8)]).title).toBe("Turns 7–8");
  expect(checkpointReview(mark(4), [turn(5), undone, turn(7)]).title).toBe("Turns 5, 7");
  expect(checkpointReview(mark(5), [undone, turn(6), turn(7)]).title).toBe("Turns 6–7");
  expect(checkpointReview(mark(5), [turn(7)]).title).toBe("Turns 6–7");
});

it("includes unloaded turns in a range that also contains a rewind", () => {
  // Compared from turn 3; turns 4-7 are on an older page, 9 was undone.
  const undone = { ...turn(9), status: "stale" as const };
  expect(checkpointReview(mark(3), [turn(8), undone, turn(10)]).title).toBe("Turns 4–8, 10");
});

it("keeps turns without file snapshots and replacements beside an undone turn", () => {
  const turns = [
    { ...turn(4), status: "stale" as const },
    { ...turn(5), status: "missing" as const },
    { ...turn(6), status: "error" as const },
    { ...turn(7), status: "stale" as const },
    { ...turn(7), status: "error" as const, runId: RunId.make("replacement") },
    turn(8),
  ];
  expect(checkpointReview(mark(3), turns).title).toBe("Turns 5–8");
});

it("leaves out the baseline after a rewind without dropping an earlier page", () => {
  const turns = [turn(8), { ...turn(10), followsBaseline: true }, turn(11)];
  expect(checkpointReview(mark(3), turns, mark(10)).title).toBe("Turns 4–8, 10 of 11");
});
