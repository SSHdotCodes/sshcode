/**
 * What a person sees, and what a waiting lead is told, when the program behind an agent has its
 * worst moment. One table for all programs: each driver starts a fake of its program that dies,
 * goes quiet or writes garbage (`testkit/worstMoments`), and nobody gets a worse answer. The
 * same programs lose the internet, wait for it and go on.
 */
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it as one } from "@effect/vitest";
import { providerQuietFailure, UNREADABLE_OUTPUT } from "@t3tools/provider-core/server/failure";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import { vi } from "vite-plus/test";

import * as InternetReach from "../provider/internetReach.ts";
import {
  layerWorstMoments,
  makeSkippingClock,
  type Moment,
  MOMENTS,
  type Outcome,
  playMoment,
  playOutage,
  PROGRAMS,
  startWorstMoments,
} from "./testkit/worstMoments.ts";
import { sideBySide } from "../testUtils/sideBySide.ts";

const it = sideBySide(one);

// Side by side one takes up to 30 s, and 100 s on a very busy computer.
const HANGS_AFTER_MS = 300_000;

vi.mock("../../../../packages/provider-cursor/src/server/sdk.ts", () =>
  vi.importActual("./testkit/fixtures/worst_moments/cursor.mjs"),
);

/** One program for each way to talk to an agent. */
const ADAPTERS = [
  "Claude",
  "Codex",
  "OpenCode 2",
  "OpenCode 1",
  "Muse",
  "Pi",
  "Kimi",
  "Cursor",
  "Grok",
  "Gemini",
];
/** Programs that may think for minutes without a word. The others tell of the silence. */
const QUIET_IS_NORMAL = new Set([
  "Claude",
  "Codex",
  "OpenCode 2",
  "OpenCode 1",
  "Pi",
  "Gemini",
  "Cursor",
]);

const PART_ONE = "Part one.";
const BOTH_PARTS = "Part one. Part two.";
/** Programs whose turn goes on after a broken message. */
const SKIPS_BROKEN_MESSAGE = new Set(["OpenCode 2", "OpenCode 1"]);
/** Cursor's SDK is a library in our own process: nobody can kill it or write into its output. */
const WITHOUT_PROGRAM: ReadonlyArray<Moment> = [
  "huge-line",
  "ends-twice",
  "answer-after-stop",
  "signed-out",
  "disk-full",
  "silent",
];

/** What the person reads as the reason, whichever program it was. */
const REASONS: Partial<Record<Moment, RegExp>> = {
  "killed-answering": /signal (?:SIGKILL|9)\b|server stopped/u,
  "killed-asking": /signal (?:SIGKILL|9)\b|server stopped/u,
  "exit-zero": /(?:exited|stopped) unexpectedly|server stopped/u,
  "signed-out": /\b401\b|authenticat|sign/iu,
  "disk-full": /no space left|disk/iu,
};

function check(program: string, moment: Moment, { waiting, person, banner, next, lead }: Outcome) {
  const said = person.said.replaceAll(/[\s|]+/gu, " ").trim();
  const told = lead.replaceAll(/\s+/gu, " ");
  // Whatever happened: nothing still looks alive, and the next message is answered.
  assert.deepEqual([person.open, next.open], [[], []]);
  assert.deepEqual([next.run, next.said, next.failure], ["completed", "All good.", null]);
  // The banner and the lists never give another reason than the turn does.
  assert.deepEqual(
    banner.filter((reason) => reason !== person.failure),
    [],
  );
  switch (moment) {
    case "garbage":
    case "huge-line":
      assert.deepEqual([person.run, said, person.failure], ["completed", BOTH_PARTS, null]);
      assert.match(told, /^completed: .*Part two\.$/u);
      return;
    case "broken-message":
      if (SKIPS_BROKEN_MESSAGE.has(program))
        return assert.deepEqual([person.run, said], ["completed", BOTH_PARTS]);
      // The others stop, say why, and lose no text.
      assert.deepEqual([person.run, person.failure], ["failed", UNREADABLE_OUTPUT]);
      // Claude's SDK may hand on what came in the same piece as the broken message.
      if (program !== "Claude") assert.equal(said, PART_ONE);
      assert.match(said, /^Part one\.(?: Part two\.)?$/u);
      assert.match(told, /Part (?:one|two)\./u);
      return;
    case "ends-twice":
      assert.deepEqual([person.run, said, person.failure], ["completed", PART_ONE, null]);
      assert.equal(told.trim(), `completed: ${PART_ONE}`);
      return;
    case "answer-after-stop":
      assert.equal(person.run, "interrupted");
      assert.match(said, /^Part one\.(?: Too late\.)?$/u);
      assert.match(told, /^interrupted: Part one\./u);
      return;
    case "silent":
      assert.equal(waiting?.run, "running");
      assert.equal(
        waiting?.failure ?? null,
        QUIET_IS_NORMAL.has(program) ? null : providerQuietFailure().message,
      );
      assert.deepEqual([person.run, said], ["interrupted", PART_ONE]);
      assert.match(told, /^interrupted: Part one\./u);
      return;
    default: {
      assert.deepEqual([person.run, said], ["failed", PART_ONE]);
      assert.match(person.failure ?? "", REASONS[moment]!);
      // Retrying by itself is for outages; none of these is one.
      assert.notEqual(person.retryable, true);
      assert.equal(person.failureClass === "authentication_error", moment === "signed-out");
      // The lead gets the same reason, and the last words before it.
      assert.isTrue(lead.startsWith(`failed: ${person.failure}`), lead);
      assert.include(told, PART_ONE);
    }
  }
}

/** Plays the moments of these programs on one server and compares each with the table. */
const play = (programs: ReadonlyArray<string>, moments: ReadonlyArray<Moment>) =>
  Effect.gen(function* () {
    const folder = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped({
      prefix: "worst-moments-",
    });
    const { clock, skip } = makeSkippingClock();
    const cells = programs.flatMap((program) => moments.map((moment) => ({ program, moment })));
    const playCell = Effect.fnUntraced(function* ({ program, moment }: (typeof cells)[number]) {
      const outcome = yield* playMoment(folder, program, moment, skip("10 minutes"));
      yield* Effect.sync(() => check(program, moment, outcome)).pipe(
        Effect.onError(() => Effect.logError(`${program}, ${moment}`, outcome)),
      );
    });
    yield* Effect.gen(function* () {
      yield* startWorstMoments;
      yield* Effect.forEach(
        cells.filter(({ moment }) => moment !== "silent"),
        playCell,
        { concurrency: 8, discard: true },
      );
      // The clock is everybody's, so the ten minutes pass once the others are done.
      yield* Effect.forEach(
        cells.filter(({ moment }) => moment === "silent"),
        playCell,
        { discard: true },
      );
    }).pipe(
      Effect.scoped,
      Effect.provide(layerWorstMoments(folder, programs, moments)),
      Effect.provideService(Clock.Clock, clock),
    );
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));

it.live.each(ADAPTERS)(
  "%s: every bad moment ends in words, and the chat goes on",
  (program) => play([program], program === "Cursor" ? WITHOUT_PROGRAM : MOMENTS),
  HANGS_AFTER_MS,
);

it.live(
  "programs that share an adapter end a killed turn the same way",
  () =>
    play(
      Object.keys(PROGRAMS).filter((program) => !ADAPTERS.includes(program)),
      ["killed-answering"],
    ),
  HANGS_AFTER_MS,
);

it.live.each(ADAPTERS)(
  "%s: waits while the internet is gone and then goes on by itself",
  (program) =>
    Effect.gen(function* () {
      const folder = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped({
        prefix: "outage-",
      });
      const { clock, skip, jump } = makeSkippingClock();
      const network = { up: true };
      const { chats, failure, open, heard, lead, completedCommands } =
        yield* startWorstMoments.pipe(
          Effect.andThen(playOutage(folder, program, network, { skip, jump })),
          Effect.scoped,
          Effect.provide(layerWorstMoments(folder, [program], ["offline"])),
          Effect.provideService(InternetReach.PlayedNetwork, () => Effect.sync(() => network.up)),
          Effect.provideService(Clock.Clock, clock),
        );
      const recovered = {
        waiting: ["failed scheduled"],
        after: ["failed started", "completed started All good."],
      };
      assert.deepEqual(chats, {
        atOnce: recovered,
        midway: {
          waiting: ["failed scheduled Part one."],
          after: ["failed started Part one.", "completed started All good."],
        },
        // The person pressed Stop while it waited, so it stays where it was.
        stopped: { waiting: ["failed cancelled"], after: ["failed cancelled"] },
        subagent: recovered,
      });
      assert.match(failure ?? "", /connect|fetch failed|error sending request/iu);
      if (program === "Gemini") assert.equal(completedCommands, 1);
      assert.deepEqual(open, []);
      // Without a network each message is tried once. After it, only the three that still wait
      // go on, in the conversation that has the message already.
      const before = heard.filter(({ offline }) => offline);
      assert.lengthOf(before, 4);
      assert.sameMembers(
        heard.flatMap((prompt) => (prompt.offline ? [] : [prompt.session])),
        before.flatMap(({ text, session }) => (text.includes("(stopped)") ? [] : [session])),
      );
      assert.equal(lead.trim(), "completed: All good.");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  60_000,
);
