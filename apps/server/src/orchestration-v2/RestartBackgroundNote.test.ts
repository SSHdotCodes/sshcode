import { assert, it } from "@effect/vitest";
import {
  MessageId,
  ProviderThreadId,
  RunAttemptId,
  RunId,
  type OrchestrationV2Run,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

import {
  cancelledRosterTaskWork,
  cancelledTurnItemWork,
  isAwaitedWork,
  isRestartNoteContinuation,
  mergeRestartCancelledBackgroundWork,
  messageIdsWithoutNotes,
  pendingRestartCancelledBackgroundWork,
  restartCancelledBackgroundWorkNote,
  restartContinuationNote,
  rosterTaskWakesAgent,
  runOutcome,
  withDriverShellWake,
} from "./RestartBackgroundNote.ts";

const claudeThread = ProviderThreadId.make("provider-thread:claude");
const codexThread = ProviderThreadId.make("provider-thread:codex");
const lost = [{ kind: "subagent" as const, label: "Background subagent test" }];

function run(
  ordinal: number,
  providerThreadId: ProviderThreadId,
  extra: Partial<OrchestrationV2Run> = {},
): OrchestrationV2Run {
  return {
    id: RunId.make(`run:${ordinal}`),
    ordinal,
    providerThreadId,
    userMessageId: MessageId.make(`message:${ordinal}`),
    activeAttemptId: RunAttemptId.make(`attempt:${ordinal}`),
    status: "completed",
    ...extra,
  } as OrchestrationV2Run;
}

const turnFor = (source: OrchestrationV2Run) => ({
  runAttemptId: source.activeAttemptId,
  providerThreadId: source.providerThreadId!,
  status: "completed" as const,
});

it("keeps the note for the provider thread that lost the work across a provider switch", () => {
  const root = run(1, claudeThread, { restartCancelledBackgroundWork: lost });
  const onCodex = run(2, codexThread);
  const backOnClaude = run(3, claudeThread);
  const pending = (target: OrchestrationV2Run, runs: ReadonlyArray<OrchestrationV2Run>) =>
    pendingRestartCancelledBackgroundWork({
      runs,
      providerTurns: runs.filter((source) => source.id !== target.id).map(turnFor),
      messageIdsWithoutNotes: new Set(),
      run: target,
      attempts: [{ id: target.activeAttemptId!, runId: target.id }],
    });

  // Codex never lost the work, so it neither receives nor consumes the note.
  assert.deepEqual(pending(onCodex, [root, onCodex]), []);
  assert.deepEqual(pending(backOnClaude, [root, onCodex, backOnClaude]), lost);
  // Once Claude was told, later Claude turns are not.
  const later = run(4, claudeThread);
  assert.deepEqual(pending(later, [root, onCodex, backOnClaude, later]), []);
});

it("delivers a resumed queued run's note even after a higher-ordinal run", () => {
  // Run 3 ran ahead of held run 2; run 2 then resumed, lost background work in
  // a second restart, and its continuation was superseded by a new message.
  const ranFirst = run(3, claudeThread, {
    completedAt: DateTime.makeUnsafe("2026-10-03T10:00:00.000Z"),
  });
  const resumed = run(2, claudeThread, {
    completedAt: DateTime.makeUnsafe("2026-10-03T10:05:00.000Z"),
    restartCancelledBackgroundWork: lost,
  });
  const next = run(4, claudeThread);
  const runs = [resumed, ranFirst, next];
  assert.deepEqual(
    pendingRestartCancelledBackgroundWork({
      runs,
      providerTurns: [resumed, ranFirst].map(turnFor),
      messageIdsWithoutNotes: new Set(),
      run: next,
      attempts: [{ id: next.activeAttemptId!, runId: next.id }],
    }),
    lost,
  );
});

it("preserves the reason on a provider exit note deferred to the next prompt", () => {
  const work = [{ kind: "shell" as const, label: "dev server", providerExited: true as const }];
  assert.include(restartCancelledBackgroundWorkNote(work), "provider exited");
  assert.include(restartCancelledBackgroundWorkNote(work, true), "account changed");
});

it("keeps restart guidance when a note includes earlier provider loss", () => {
  const note = restartCancelledBackgroundWorkNote([
    { kind: "shell", label: "build", providerExited: true },
    { kind: "monitor", label: "CI" },
  ]);
  assert.include(note, "restarted");
  assert.notInclude(note, "The provider exited.");
  assert.include(note, "- shell: build");
  assert.include(note, "- monitor: CI");
});

it("says how long a command had run, and how to protect one that cost ten minutes", () => {
  const shell = (label: string, ranSeconds?: number) => ({
    kind: "shell" as const,
    label,
    ...(ranSeconds === undefined ? {} : { ranSeconds }),
  });
  const advice = "Start a long command again with monitor_start and durable:true";
  const short = restartCancelledBackgroundWorkNote([shell("lint", 40), shell("test", 599)]);
  assert.include(short, "- shell: lint\n- shell: test (ran 9m)");
  assert.notInclude(short, advice);
  const long = restartCancelledBackgroundWorkNote([shell("train", 7_500), shell("crashed")]);
  assert.include(long, "- shell: train (ran 2h 5m)\n- shell: crashed\n");
  assert.include(long, advice);
});

it("lists what still runs apart from what was cut", () => {
  const cut = { kind: "shell" as const, label: "lint" };
  const kept = { kind: "shell" as const, label: "train", monitorId: "monitor:1" };
  const jobs = [
    { monitorId: "monitor:1", description: "train", logPath: "/jobs/1/output.log" },
    { monitorId: "monitor:2", description: "Paid run" },
  ];
  const running =
    "Still running. Don't start these again; each wakes you when it ends:\n" +
    "- train (monitor:1, /jobs/1/output.log)\n- Paid run (monitor:2)";
  assert.equal(restartCancelledBackgroundWorkNote([kept], false, jobs), running);
  const both = restartCancelledBackgroundWorkNote([cut, kept], false, jobs);
  assert.include(both, "- shell: lint\n" + running);
  assert.notInclude(both, "shell: train");
  // It ended meanwhile, and its own message says so.
  assert.equal(restartCancelledBackgroundWorkNote([kept]), "");
  // Its end wakes the agent, so nothing has to continue the chat before.
  assert.isFalse(isAwaitedWork({ ...kept, wakesAgent: true }));
});

it("names a newly kept command even behind ten existing jobs", () => {
  const existing = Array.from({ length: 10 }, (_, i) => ({
    monitorId: `monitor:${i}`,
    description: "Build",
  }));
  const kept = { kind: "shell" as const, label: "Train", monitorId: "monitor:train" };
  const note = restartCancelledBackgroundWorkNote([kept], false, [
    ...existing,
    { monitorId: kept.monitorId, description: "Train" },
  ]);
  assert.include(note, "Train (monitor:train)");
  assert.include(note, "monitor_list");
  assert.include(note, "and 1 more");
});

it("bounds the note so it cannot crowd out the turn's context", () => {
  const work = Array.from({ length: 25 }, (_, index) => ({
    kind: "shell" as const,
    label: `sleep ${index}`,
  }));
  const note = restartCancelledBackgroundWorkNote(work);
  assert.lengthOf(note.split("\n"), 12);
  assert.include(note, "- and 15 more");
  const command = cancelledTurnItemWork({
    type: "command_execution",
    input: "x".repeat(10_000),
    title: null,
  } as never);
  assert.isAtMost(command?.label.length ?? 0, 160);
});

it("trims lost work without splitting the last character", () => {
  const prefix = "a".repeat(158);
  const work = cancelledRosterTaskWork({
    kind: "command",
    taskId: "task-1",
    description: `${prefix}😀 done`,
  });
  assert.equal(work.label, `${prefix}…`);
  const fits = cancelledRosterTaskWork({ kind: "background_task", taskId: `${prefix}😀` });
  assert.equal(fits.label, `${prefix}😀`);
});

it("bounds roster task labels including a long task id", () => {
  const work = cancelledRosterTaskWork({
    kind: "command",
    taskId: "t".repeat(400),
    description: "d".repeat(400),
  });
  assert.equal(work.kind, "shell");
  assert.lengthOf(work.label, 160);
  const idOnly = cancelledRosterTaskWork({ kind: "background_task", taskId: "t".repeat(400) });
  assert.lengthOf(idOnly.label, 160);
});

it("names a lost subagent by the id the agent resumes it with", () => {
  const ownShell = cancelledRosterTaskWork({
    kind: "command",
    taskId: "shell-1",
    description: "sleep 150",
    parentTaskId: "agent-1",
  });
  // The agent waits on the subagent, which waits on its shell.
  assert.deepEqual(ownShell, {
    kind: "subagent",
    label: "sleep 150 (subagent agent-1)",
    id: "agent-1",
  });
  assert.isTrue(isAwaitedWork(ownShell));
  const long = cancelledRosterTaskWork({
    kind: "command",
    taskId: "shell-1",
    description: "d".repeat(400),
    parentTaskId: "agent-1",
  }).label;
  assert.lengthOf(long, 160);
  assert.isTrue(long.endsWith("(subagent agent-1)"));
  const longId = cancelledRosterTaskWork({
    kind: "command",
    taskId: "shell-1",
    parentTaskId: "a".repeat(400),
  }).label;
  assert.lengthOf(longId, 160);
  assert.isFalse(isAwaitedWork(cancelledRosterTaskWork({ kind: "command", taskId: "shell-2" })));
  assert.equal(
    cancelledTurnItemWork({
      id: "item-1",
      type: "subagent",
      origin: "provider_native",
      title: "Review",
      nativeItemRef: { driver: "claudeAgent", nativeId: "agent-1", strength: "strong" },
    } as never)?.label,
    "Review (id agent-1)",
  );
});

it("keeps separate cancelled tasks that share a kind and label", () => {
  const first = { kind: "shell" as const, label: "sleep 20", id: "item-1" };
  const second = { kind: "shell" as const, label: "sleep 20", id: "item-2" };
  const merged = mergeRestartCancelledBackgroundWork([first], [second, first]);
  assert.deepEqual(merged, [first, second]);
  // Rows recorded before ids existed still collapse by kind + label.
  const legacy = { kind: "shell" as const, label: "sleep 20" };
  assert.lengthOf(mergeRestartCancelledBackgroundWork([legacy], [legacy]), 1);
});

it("a command goes without the note, and the next message still brings it", () => {
  const root = run(1, claudeThread, { restartCancelledBackgroundWork: lost });
  const command = run(2, claudeThread);
  const next = run(3, claudeThread);
  const pending = (current: typeof root, commands: ReadonlyArray<typeof root>) =>
    pendingRestartCancelledBackgroundWork({
      runs: [root, command, next],
      providerTurns: [turnFor(root), ...(current === next ? [turnFor(command)] : [])],
      messageIdsWithoutNotes: new Set(commands.map((row) => row.userMessageId)),
      run: current,
      attempts: [],
    });
  assert.deepEqual(pending(command, [command]), []);
  assert.deepEqual(pending(next, [command]), lost);
  assert.deepEqual(pending(next, []), []);
});

it("knows which messages no note goes along with", () => {
  const message = (id: string, text: string, fields: object = {}) =>
    ({ id, text, createdBy: "user", creationSource: "web", ...fields }) as never;
  assert.deepEqual(
    [
      ...messageIdsWithoutNotes([
        message("review", " /review the last commit"),
        message("scoped", "/apps/web:deploy"),
        message("path", "/home/me/app.log:12 is empty"),
        message("words", "please /review"),
        message("other-chat", "/review", { senderLabel: "Release notes" }),
        message("own-turn", "Background task completed.", {
          createdBy: "agent",
          creationSource: "provider",
        }),
      ]),
    ],
    ["review", "scoped", "own-turn"] as never,
  );
});

it("does not repeat the note when a steer restarts the run on a new attempt", () => {
  const root = run(1, claudeThread, { restartCancelledBackgroundWork: lost });
  const steered = run(2, claudeThread, {
    activeAttemptId: RunAttemptId.make("attempt:2b"),
  });
  const firstAttempt = RunAttemptId.make("attempt:2a");
  const pending = (runAttemptIds: ReadonlyArray<RunAttemptId>, delivered: boolean) =>
    pendingRestartCancelledBackgroundWork({
      runs: [root, steered],
      providerTurns: [
        turnFor(root),
        ...(delivered
          ? [
              {
                runAttemptId: firstAttempt,
                providerThreadId: claudeThread,
                status: "completed" as const,
              },
            ]
          : []),
      ],
      messageIdsWithoutNotes: new Set(),
      run: steered,
      attempts: runAttemptIds.map((id) => ({ id, runId: steered.id })),
    });

  // The first attempt reached the provider with the note; its replacement must not repeat it.
  assert.deepEqual(pending([firstAttempt, RunAttemptId.make("attempt:2b")], true), []);
  // A first attempt that never reached the provider did not deliver it.
  assert.deepEqual(pending([firstAttempt, RunAttemptId.make("attempt:2b")], false), lost);
});

it("delivers lost work alongside an original message replayed before provider startup", () => {
  const cut = run(1, claudeThread, {
    status: "cancelled",
    startedAt: null,
    restartCancelledBackgroundWork: lost,
  });
  const retry = run(2, claudeThread, { restartContinuationOfRunId: cut.id });
  const after = run(3, claudeThread);
  const pending = (current: typeof retry) =>
    pendingRestartCancelledBackgroundWork({
      runs: [cut, retry, after],
      providerTurns: current.id === retry.id ? [] : [turnFor(retry)],
      messageIdsWithoutNotes: new Set(),
      run: current,
      attempts: [],
    });
  assert.deepEqual(pending(retry), lost);
  assert.deepEqual(pending(after), []);
});

it("counts a prompted mid-turn or chained continuation as delivering the note", () => {
  const cut = run(1, claudeThread, { status: "cancelled", restartCancelledBackgroundWork: lost });
  const cutTurn = { ...turnFor(cut), status: "cancelled" as const };
  const continuation = run(2, claudeThread, { restartContinuationOfRunId: cut.id });
  // A turn cut mid-way that lost work is prompted with the note, not resumed natively.
  assert.isTrue(isRestartNoteContinuation(continuation, [cut, continuation], [cutTurn], []));
  assert.isFalse(
    isRestartNoteContinuation(
      continuation,
      [{ ...cut, restartCancelledBackgroundWork: [] }, continuation],
      [cutTurn],
      [],
    ),
  );
  const later = run(3, claudeThread);
  const pending = (delivered: boolean) =>
    pendingRestartCancelledBackgroundWork({
      runs: [cut, continuation, later],
      providerTurns: [cutTurn, ...(delivered ? [turnFor(continuation)] : [])],
      messageIdsWithoutNotes: new Set(),
      run: later,
      attempts: [{ id: later.activeAttemptId!, runId: later.id }],
    });
  assert.deepEqual(pending(true), []);
  // A continuation that never reached the provider delivered nothing.
  assert.deepEqual(pending(false), lost);

  // Its own continuation carries the original note forward.
  const unstarted = { ...continuation, status: "cancelled" as const };
  const chained = run(3, claudeThread, { restartContinuationOfRunId: unstarted.id });
  assert.deepEqual(restartContinuationNote(unstarted, [cut, unstarted], [cutTurn], []), {
    work: lost,
    settled: false,
  });
  assert.isTrue(isRestartNoteContinuation(chained, [cut, unstarted, chained], [cutTurn], []));
  // Claude announces running before accepting the prompt. A second restart
  // can cancel that turn without delivering anything to the provider.
  for (const status of ["running", "cancelled"] as const) {
    const turns = [cutTurn, { ...turnFor(unstarted), status }];
    assert.deepEqual(restartContinuationNote(unstarted, [cut, unstarted], turns, []), {
      work: lost,
      settled: false,
    });
    assert.deepEqual(
      pendingRestartCancelledBackgroundWork({
        runs: [cut, unstarted, later],
        providerTurns: turns,
        messageIdsWithoutNotes: new Set(),
        run: later,
        attempts: [{ id: later.activeAttemptId!, runId: later.id }],
      }),
      lost,
    );
  }

  // A steer replaced the attempt after its completed turn delivered the note.
  const steered = { ...unstarted, activeAttemptId: RunAttemptId.make("attempt:replacement") };
  const attempts = [{ id: unstarted.activeAttemptId!, runId: steered.id }];
  const turns = [
    cutTurn,
    turnFor(unstarted),
    { ...turnFor(steered), status: "cancelled" as const },
  ];
  assert.deepEqual(restartContinuationNote(steered, [cut, steered], turns, attempts).work, []);
  assert.isFalse(isRestartNoteContinuation(chained, [cut, steered, chained], turns, attempts));
  assert.deepEqual(
    pendingRestartCancelledBackgroundWork({
      runs: [cut, steered, later],
      providerTurns: turns,
      messageIdsWithoutNotes: new Set(),
      run: later,
      attempts,
    }),
    [],
  );
});

it("treats a cancelled shell as awaited only when its driver wakes the agent on exit", () => {
  const shell = { kind: "shell" as const, label: "until grep -q DONE eval.log; do sleep 30; done" };
  assert.isFalse(isAwaitedWork(withDriverShellWake(shell, "codex")));
  assert.isFalse(isAwaitedWork(withDriverShellWake(shell, undefined)));
  const claude = withDriverShellWake(shell, "claudeAgent");
  assert.deepEqual(claude, { ...shell, wakesAgent: true });
  assert.isTrue(isAwaitedWork(claude));
  // Other kinds are unchanged; they were already awaited.
  const monitor = { kind: "monitor" as const, label: "watch" };
  assert.strictEqual(withDriverShellWake(monitor, "claudeAgent"), monitor);
  // A settled Claude turn that lost its wait reads as interrupted, not done.
  assert.equal(
    runOutcome({ status: "completed", restartCancelledBackgroundWork: [claude] }),
    "interrupted",
  );
  assert.equal(
    runOutcome({ status: "completed", restartCancelledBackgroundWork: [shell] }),
    "completed",
  );
});

it("knows which roster work starts its agent's next turn when it ends", () => {
  const command = { taskId: "bash-1", kind: "command" as const, description: "npm test" };
  // Claude reports every background command's exit; Codex does not resume for one.
  assert.isTrue(rosterTaskWakesAgent(command, "claudeAgent"));
  assert.isFalse(rosterTaskWakesAgent(command, "codex"));
  // An adapter can mark a command that resumes its agent.
  assert.isTrue(rosterTaskWakesAgent({ ...command, wakesAgent: true }, "acpRegistry"));
  for (const kind of ["monitor", "subagent", "background_task"] as const) {
    assert.isTrue(rosterTaskWakesAgent({ taskId: "task-1", kind }, "codex"));
  }
});
