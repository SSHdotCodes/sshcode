import { type PreviewTabId, type PreviewAutomationStatus } from "@t3tools/contracts";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Crypto from "effect/Crypto";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as ProjectService from "../project/ProjectService.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as PreviewAutomationBroker from "../mcp/PreviewAutomationBroker.ts";
import { type McpThreadInvocationScope } from "../mcp/McpInvocationContext.ts";
import * as Host from "./QaSandboxHost.ts";
import * as PreviewBrowser from "./PreviewBrowser.ts";
import * as AnswerSoon from "../utils/answerSoon.ts";

export const QaSandboxInput = Schema.Struct({
  action: Schema.Literals(["start", "stop", "status"]),
  id: Schema.optional(Schema.String),
  repositoryPath: Schema.optional(Schema.String),
  seed: Schema.optional(Schema.Literal("chat")),
});

interface Sandbox {
  readonly owner: string;
  readonly scope: McpThreadInvocationScope;
  readonly files: Host.SandboxFiles;
  tabId?: PreviewTabId;
  usedAt: number;
  seeded: boolean;
  stopping: boolean;
}

/** A start under way, from the call on. */
interface Start {
  readonly id: string;
  readonly owner: string;
  readonly key: string;
  readonly cancelled: Deferred.Deferred<void>;
  readonly ended: Deferred.Deferred<void>;
  stage: string;
}

type Answer = Readonly<Record<string, unknown>>;

const STOPPED: Answer = { error: "Stopped before it was ready." };

const isHostError = Schema.is(Host.QaSandboxHostError);

const ownerKey = (scope: McpThreadInvocationScope) =>
  `${scope.environmentId}:${scope.thread.threadId}`;
/** Words the fake model reacts to anywhere in a prompt (apps/server/scripts/acp-mock-agent.ts). */
const FIXTURE_PROMPTS =
  "qa:fail = provider error; qa:markdown = table + Markdown fence reply; qa:say <text> = replies with that text; qa:wait = 2 min run; qa:tool = 2 min command; qa:stream = 30 s text stream; qa:long = 300 tool calls; qa:secret, qa:ask, qa:delegate = secret card, question card, subagent; qa:secret-parts = two-part secret card; qa:no-route = Auto finds no model; qa:light = Auto picks a light model, which a next plain request outgrows; qa:team:18 = that many subagents with real-looking briefs (some ask, fail or finish; :quick = all finish at once); qa:progress, qa:progress-team, qa:progress-todo = live progress (token use High); bots: qa:watch <chat id>, qa:message-bot <text>, qa:remember <text>";

const summary = (sandbox: Sandbox) => ({
  id: sandbox.files.id,
  url: `http://127.0.0.1:${sandbox.files.serverPort}/`,
  tabId: sandbox.tabId,
});

const startingSummary = ({ id, stage }: Start) => ({ id, starting: stage });

export class QaSandbox extends Context.Service<
  QaSandbox,
  {
    readonly run: (
      scope: McpThreadInvocationScope,
      input: typeof QaSandboxInput.Type,
    ) => Effect.Effect<Readonly<Record<string, unknown>>>;
    readonly touch: (scope: McpThreadInvocationScope) => Effect.Effect<void>;
  }
>()("t3/preview/QaSandbox") {}

const PROMPTED_KNOWN_MS = 60 * 60_000;

export const make = Effect.gen(function* () {
  const host = yield* Host.QaSandboxHost;
  const previewBrowser = Option.getOrUndefined(
    yield* Effect.serviceOption(PreviewBrowser.PreviewBrowser),
  );
  const broker = yield* PreviewAutomationBroker.PreviewAutomationBroker;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const projects = yield* ProjectService.ProjectService;
  const fs = yield* FileSystem.FileSystem;
  const crypto = yield* Crypto.Crypto;
  const sandboxes = new Map<string, Sandbox>();
  const starts = new Set<Start>();
  /** When each chat last received the fake model's words. */
  const promptedAt = new Map<string, number>();
  // One start at a time per chat: the next finds the sandbox the first one made.
  const startLocks = yield* KeyedLock.make<string>();
  const stopLocks = yield* KeyedLock.make<string>();
  const startSoon = yield* AnswerSoon.make<Answer, never>({
    keep: (exit) => Exit.isSuccess(exit) && "error" in exit.value && exit.value !== STOPPED,
    keepFor: "5 minutes",
  });

  const dispose = Effect.fn("QaSandbox.stop")(function* (sandbox: Sandbox, keepLog: boolean) {
    yield* host.dispose(sandbox.files, keepLog);
    if (sandbox.tabId !== undefined) {
      yield* broker
        .invoke({
          scope: sandbox.scope,
          serverOnly: true,
          operation: "close",
          input: {},
          tabId: sandbox.tabId,
          timeoutMs: 2_000,
          updateCurrentTab: false,
        })
        .pipe(Effect.ignore);
    }
    sandboxes.delete(sandbox.files.id);
  }, Effect.uninterruptible);
  const stop = (sandbox: Sandbox, keepLog = false) =>
    stopLocks.withLock(
      sandbox.files.id,
      Effect.suspend(() => {
        if (!sandboxes.has(sandbox.files.id)) return Effect.void;
        sandbox.stopping = true;
        return dispose(sandbox, keepLog);
      }),
    );
  yield* Effect.addFinalizer(() =>
    Effect.forEach([...sandboxes.values()], (sandbox) => stop(sandbox).pipe(Effect.ignore), {
      discard: true,
    }),
  );
  yield* Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    for (const sandbox of sandboxes.values()) {
      if (now - sandbox.usedAt >= 30 * 60_000) yield* stop(sandbox).pipe(Effect.ignore);
    }
  }).pipe(Effect.repeat(Schedule.spaced("1 minute")), Effect.forkScoped);

  const touch = (scope: McpThreadInvocationScope) =>
    Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      for (const sandbox of sandboxes.values())
        if (sandbox.owner === ownerKey(scope)) sandbox.usedAt = now;
    });

  const ownedBy = (owner: string) =>
    [...sandboxes.values()].filter((sandbox) => sandbox.owner === owner);

  const status = (owner: string) => {
    const starting = [...starts].filter((start) => start.owner === owner);
    const isStarting = (sandbox: Sandbox) => starting.some(({ id }) => id === sandbox.files.id);
    return {
      sandboxes: [
        ...ownedBy(owner)
          .filter((sandbox) => !isStarting(sandbox))
          .map(summary),
        ...starting.map(startingSummary),
      ],
    };
  };

  const stopOwned = Effect.fnUntraced(function* (owner: string, id: string | undefined) {
    const wanted = (candidate: string) => id === undefined || candidate === id;
    const cancelled = [...starts].filter((start) => start.owner === owner && wanted(start.id));
    for (const start of cancelled) yield* Deferred.succeed(start.cancelled, undefined);
    for (const start of cancelled) yield* Deferred.await(start.ended);
    const targets = ownedBy(owner).filter((sandbox) => wanted(sandbox.files.id));
    for (const sandbox of targets) yield* stop(sandbox);
    const stopped = new Set(
      [...cancelled, ...targets.map(({ files }) => files)].map(({ id }) => id),
    );
    return { stopped: [...stopped] };
  });

  const startSandbox = (
    scope: McpThreadInvocationScope,
    input: typeof QaSandboxInput.Type,
    current: Start,
  ) =>
    Effect.gen(function* () {
      const { id, owner } = current;
      const owned = ownedBy(owner).filter((sandbox) => !sandbox.stopping);
      if (previewBrowser?.systemChrome && Option.isNone(yield* previewBrowser.systemChrome))
        return { error: PreviewBrowser.MISSING_SYSTEM_CHROME };
      const startedAt = yield* Clock.currentTimeMillis;
      const logPath = `${Host.sandboxDirectory(id)}.log`;
      current.stage = "checkout";
      const start = Effect.gen(function* () {
        let repositoryPath = input.repositoryPath;
        if (repositoryPath === undefined) {
          const thread = yield* threads.getThreadShell(scope.thread.threadId);
          if (thread === null)
            return yield* Effect.fail(
              new Host.QaSandboxHostError({
                stage: "checkout",
                cause: "Calling thread is missing.",
              }),
            );
          const project = yield* projects.getById(thread.projectId);
          if (Option.isNone(project))
            return yield* Effect.fail(
              new Host.QaSandboxHostError({
                stage: "checkout",
                cause: "Calling project is missing.",
              }),
            );
          repositoryPath = thread.worktreePath ?? project.value.workspaceRoot;
        }
        // A running sandbox for this checkout already serves its current code (Vite rebuilds
        // on change): hand it back instead of paying a cold start again.
        const resolved = yield* fs
          .realPath(repositoryPath)
          .pipe(Effect.orElseSucceed(() => repositoryPath));
        const running = owned.find(
          (sandbox) => sandbox.files.repositoryPath === resolved && sandbox.tabId !== undefined,
        );
        if (running) {
          current.stage = "seed";
          if (input.seed === "chat" && !running.seeded) {
            yield* host.seed(running.files);
            running.seeded = true;
          }
          running.usedAt = yield* Clock.currentTimeMillis;
          return { ...summary(running), reused: true };
        }
        const first = owned[0];
        if (owned.length >= 2 && first) {
          yield* fs
            .writeFileString(first.files.logPath, "QA sandbox limit reached.\n", { flag: "a" })
            .pipe(Effect.ignore);
          return {
            error: "Stop an existing QA sandbox before starting another.",
            logPath: first.files.logPath,
          };
        }
        current.stage = "prepare";
        const checkout = repositoryPath;
        const sandbox = yield* Effect.gen(function* () {
          const files = yield* host.prepare(id, checkout);
          const sandbox: Sandbox = {
            owner,
            scope,
            files,
            usedAt: startedAt,
            seeded: false,
            stopping: false,
          };
          sandboxes.set(id, sandbox);
          current.stage = "launch";
          yield* host.launch(files);
          return sandbox;
        }).pipe(Effect.uninterruptible);
        const files = sandbox.files;
        current.stage = "readiness";
        yield* host.ready(files);
        current.stage = "pairing";
        const url = yield* host.pair(files);
        current.stage = "preview";
        const tab = yield* broker.invoke<PreviewAutomationStatus>({
          scope,
          serverOnly: true,
          operation: "open",
          input: { url, open: false, show: false, reuseExistingTab: false, profileId: "incognito" },
          timeoutMs: 60_000,
        });
        if (!tab.tabId)
          return yield* Effect.fail(
            new Host.QaSandboxHostError({
              stage: "preview",
              cause: "Preview did not return a tab.",
            }),
          );
        sandbox.tabId = tab.tabId;
        current.stage = "seed";
        if (input.seed === "chat") {
          yield* host.seed(files);
          sandbox.seeded = true;
        }
        current.stage = "preview";
        // Pairing must finish before callers inspect the picker. Never return the credential.
        yield* broker.invoke({
          scope,
          serverOnly: true,
          operation: "waitFor",
          tabId: tab.tabId,
          input: { selector: "[data-sidebar]", timeoutMs: 60_000 },
          timeoutMs: 60_000,
        });
        sandbox.usedAt = yield* Clock.currentTimeMillis;
        return summary(sandbox);
      });
      return yield* start.pipe(
        Effect.onInterrupt(() => {
          const sandbox = sandboxes.get(id);
          return sandbox ? stop(sandbox).pipe(Effect.ignore) : Effect.void;
        }),
        Effect.catchCause((cause) =>
          Effect.gen(function* () {
            yield* fs.writeFileString(logPath, String(cause), { flag: "a" }).pipe(Effect.ignore);
            const sandbox = sandboxes.get(id);
            if (sandbox) yield* stop(sandbox, true).pipe(Effect.ignore);
            const failure = Option.getOrUndefined(Cause.findErrorOption(cause));
            return {
              error:
                isHostError(failure) && failure.stopped !== undefined
                  ? failure.message
                  : `QA sandbox ${current.stage} failed.`,
              logPath,
            };
          }),
        ),
      );
    });

  const start = (scope: McpThreadInvocationScope, input: typeof QaSandboxInput.Type, key: string) =>
    Effect.gen(function* () {
      const owner = ownerKey(scope);
      const current: Start = {
        id: yield* crypto.randomUUIDv4(),
        owner,
        key,
        cancelled: yield* Deferred.make<void>(),
        ended: yield* Deferred.make<void>(),
        stage: "queue",
      };
      return yield* Effect.acquireUseRelease(
        Effect.sync(() => starts.add(current)),
        () =>
          startLocks
            .withLock(owner, startSandbox(scope, input, current))
            .pipe(Effect.raceFirst(Deferred.await(current.cancelled).pipe(Effect.as(STOPPED)))),
        () =>
          Effect.suspend(() => {
            starts.delete(current);
            return Deferred.succeed(current.ended, undefined);
          }),
      );
    });

  const cleanupFailed =
    (owner: string) =>
    (cause: Cause.Cause<unknown>): Effect.Effect<Answer> =>
      Effect.gen(function* () {
        const logPath =
          ownedBy(owner)[0]?.files.logPath ?? `${Host.sandboxDirectory("cleanup")}.log`;
        yield* fs.writeFileString(logPath, String(cause), { flag: "a" }).pipe(Effect.ignore);
        return { error: "QA sandbox cleanup failed; retry stop.", logPath };
      });

  const run = (scope: McpThreadInvocationScope, input: typeof QaSandboxInput.Type) =>
    Effect.gen(function* () {
      const owner = ownerKey(scope);
      if (input.action === "status") {
        yield* touch(scope);
        const listed = status(owner);
        // The words again each time: compaction may have dropped them from the agent's memory.
        return listed.sandboxes.some((sandbox) => "tabId" in sandbox)
          ? { ...listed, fixturePrompts: FIXTURE_PROMPTS }
          : listed;
      }
      if (input.action === "stop") return yield* stopOwned(owner, input.id);
      const key = [owner, input.repositoryPath ?? "", input.seed ?? ""].join("\n");
      const answer = yield* startSoon({
        key,
        work: start(scope, input, key).pipe(Effect.catchCause(cleanupFailed(owner))),
        still: (ranMs) =>
          Effect.sync(() => ({
            ...[...starts].filter((starting) => starting.key === key).map(startingSummary)[0],
            note: `Still starting after ${Math.round(ranMs / 1_000)} s; it goes on. Call start again to wait for it.`,
          })),
      });
      // Told here and not in the start itself, whose first caller may have stopped waiting.
      if (!("tabId" in answer)) return answer;
      const now = yield* Clock.currentTimeMillis;
      const told = promptedAt.get(owner);
      if (told !== undefined && now - told < PROMPTED_KNOWN_MS) {
        return { ...answer, fixturePrompts: "As before; status lists them." };
      }
      promptedAt.set(owner, now);
      return { ...answer, fixturePrompts: FIXTURE_PROMPTS };
    }).pipe(Effect.catchCause(cleanupFailed(ownerKey(scope))));

  return QaSandbox.of({ run, touch });
});

export const layer = Layer.effect(QaSandbox, make).pipe(Layer.provide(Host.layer));
