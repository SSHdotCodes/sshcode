import { vi } from "vite-plus/test";
import {
  EnvironmentId,
  AuthSourceControlWriteScope,
  ThreadId,
  ProjectId,
  WS_METHODS,
  type GitActionProgressEvent,
  GitRunStackedActionInput,
  type GitRunStackedActionResult,
  GitCommandError,
  SourceControlProviderKind,
  SourceControlRepositoryError,
  TextGenerationError,
} from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { RpcClientError } from "effect/rpc";
import * as TestClock from "effect/testing/TestClock";

import {
  AVAILABLE_CONNECTION_STATE,
  PrimaryConnectionTarget,
  type PreparedConnection,
  type SupervisorConnectionState,
} from "../connection/model.ts";
import * as EnvironmentRegistry from "../connection/registry.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import * as Persistence from "../platform/persistence.ts";
import { RpcPermissionGuard, runGitActionGuarded } from "../rpc/client.ts";
import type { WsRpcProtocolClient } from "../rpc/protocol.ts";
import type { RpcSession } from "../rpc/session.ts";
import type { AtomCommandResult } from "./runtime.ts";
import {
  applyVcsActionProgressEvent,
  beginVcsActionState,
  consumeVcsActionProgress,
  createVcsActionManager,
  createVcsActionTransportId,
  EMPTY_VCS_ACTION_STATE,
  getVcsActionTargetKey,
  normalizeVcsActionProgressEvent,
  parseVcsActionTargetKey,
  VcsActionMissingTerminalEventError,
  VcsActionRemoteFailureError,
  VcsActionTargetKeyParseError,
  VcsActionUnavailableError,
  gitFailureDescription,
  trackHookOutput,
} from "./vcsAction.ts";
import { vcsGitChangesAtom, vcsRefsCacheStateAtom } from "./vcsRefInvalidation.ts";

const encodeGitAction = Schema.encodeSync(GitRunStackedActionInput);
const actionId = "action-123";
const action = "commit_push" as const;
const cwd = "/repo";
const environmentId = EnvironmentId.make("environment-1");
const isVcsActionUnavailableError = Schema.is(VcsActionUnavailableError);
const result: GitRunStackedActionResult = {
  action,
  branch: {
    status: "skipped_not_requested",
  },
  commit: {
    status: "created",
    commitSha: "abc123",
    subject: "Test commit",
  },
  push: {
    status: "pushed",
    branch: "feature",
  },
  pr: {
    status: "skipped_not_requested",
  },
  toast: {
    title: "Changes pushed",
    cta: {
      kind: "none",
    },
  },
};

const target = new PrimaryConnectionTarget({
  environmentId,
  label: "Test environment",
  httpBaseUrl: "https://environment.example.test",
  wsBaseUrl: "wss://environment.example.test",
});

function session(client: WsRpcProtocolClient): RpcSession {
  return {
    client,
    initialConfig: Effect.succeed({
      environment: { capabilities: { gitReviewedPaths: true } },
    } as never),
    subscribeServerConfig: (input) => client.subscribeServerConfig(input),
    ready: Effect.void,
    probe: Effect.void,
    closed: Effect.never,
  };
}

function progress<T extends GitActionProgressEvent>(event: T): T {
  return event;
}

function cacheStore(onClearVcsRefs: (environmentId: EnvironmentId) => void) {
  return Persistence.EnvironmentCacheStore.of({
    loadShell: () => Effect.succeedNone,
    saveShell: () => Effect.void,
    loadThread: () => Effect.succeedNone,
    saveThread: () => Effect.void,
    removeThread: () => Effect.void,
    loadServerConfig: () => Effect.succeedNone,
    saveServerConfig: () => Effect.void,
    loadVcsRefs: () => Effect.succeedNone,
    saveVcsRefs: () => Effect.void,
    removeVcsRefs: () => Effect.void,
    clearVcsRefs: (environmentId) => Effect.sync(() => onClearVcsRefs(environmentId)),
    clear: () => Effect.void,
  });
}

describe("vcsActionState", () => {
  it("preserves malformed target key diagnostics and the native cause without copying the key", () => {
    const key = "not-json-with-credential=do-not-log";
    let error: unknown;

    try {
      parseVcsActionTargetKey(key);
    } catch (cause) {
      error = cause;
    }

    expect(error).toBeInstanceOf(VcsActionTargetKeyParseError);
    expect(error).toMatchObject({ keyLength: key.length, cause: expect.any(SyntaxError) });
    expect(error).not.toHaveProperty("key");
    expect((error as Error).message).not.toContain(key);
  });

  it("rejects invalid target key shapes", () => {
    const key = JSON.stringify([environmentId]);

    expect(() => parseVcsActionTargetKey(key)).toThrowError(VcsActionTargetKeyParseError);
  });

  it("projects phase and hook progress without owning the async operation", () => {
    const initial = beginVcsActionState({
      operation: "run_change_request",
      label: "Running source control action",
      actionId,
    });
    const phase = applyVcsActionProgressEvent(
      initial,
      progress({
        actionId,
        action,
        cwd,
        kind: "phase_started",
        phase: "commit",
        label: "Committing...",
      }),
    );
    const hook = applyVcsActionProgressEvent(
      phase,
      progress({
        actionId,
        action,
        cwd,
        kind: "hook_started",
        hookName: "post-commit",
      }),
    );
    const output = applyVcsActionProgressEvent(
      hook,
      progress({
        actionId,
        action,
        cwd,
        kind: "hook_output",
        hookName: "post-commit",
        stream: "stdout",
        text: "hook output",
      }),
    );
    const finished = applyVcsActionProgressEvent(
      output,
      progress({
        actionId,
        action,
        cwd,
        kind: "hook_finished",
        hookName: "post-commit",
        exitCode: 0,
        durationMs: 12,
      }),
    );

    expect(phase).toMatchObject({
      isRunning: true,
      currentLabel: "Committing...",
      currentPhaseLabel: "Committing...",
    });
    expect(output).toMatchObject({
      currentLabel: "Running post-commit...",
      hookName: "post-commit",
      lastOutputLine: "hook output",
    });
    expect(finished).toMatchObject({
      currentLabel: "Committing...",
      hookName: null,
      lastOutputLine: null,
    });
  });

  it("keeps running presentation state until the finished action settles", () => {
    const initial = beginVcsActionState({
      operation: "run_change_request",
      label: "Running source control action",
      actionId,
    });
    const pushing = applyVcsActionProgressEvent(
      initial,
      progress({
        actionId,
        action,
        cwd,
        kind: "phase_started",
        phase: "push",
        label: "Pushing...",
      }),
    );
    const finished = applyVcsActionProgressEvent(
      pushing,
      progress({
        actionId,
        action,
        cwd,
        kind: "action_finished",
        result,
      }),
    );

    expect(finished).toMatchObject({
      isRunning: true,
      operation: "run_change_request",
      actionId,
      action,
      currentLabel: "Pushing...",
      currentPhaseLabel: "Pushing...",
      lastOutputLine: null,
      error: null,
    });
  });

  it("keeps running presentation state and retains a terminal action error until settle", () => {
    const initial = beginVcsActionState({
      operation: "run_change_request",
      label: "Running source control action",
      actionId,
    });
    const failed = applyVcsActionProgressEvent(
      initial,
      progress({
        actionId,
        action,
        cwd,
        kind: "action_failed",
        phase: null,
        message: "Push failed.",
      }),
    );

    expect(failed).toMatchObject({
      isRunning: true,
      operation: "run_change_request",
      actionId,
      action,
      error: "Push failed.",
    });
  });

  it("ignores progress after a newer action owns the target", () => {
    const current = beginVcsActionState({
      operation: "pull",
      label: "Pulling latest changes",
      actionId: "newer-action",
    });

    expect(
      applyVcsActionProgressEvent(
        current,
        progress({
          actionId,
          action,
          cwd,
          kind: "phase_started",
          phase: "push",
          label: "Pushing...",
        }),
      ),
    ).toBe(current);
  });

  it("keys presentation state only when the environment and repository are known", () => {
    expect(
      getVcsActionTargetKey({
        environmentId,
        cwd,
      }),
    ).toBe(JSON.stringify([environmentId, cwd]));
    expect(getVcsActionTargetKey({ environmentId: null, cwd })).toBeNull();
    expect(
      getVcsActionTargetKey({
        environmentId,
        cwd: null,
      }),
    ).toBeNull();
  });

  it("normalizes progress only for the matching environment-scoped action", () => {
    const target = { environmentId, cwd };
    const otherTarget = {
      environmentId: EnvironmentId.make("environment-2"),
      cwd,
    };
    const transportActionId = createVcsActionTransportId(target, actionId);
    const event = progress({
      actionId: createVcsActionTransportId(otherTarget, actionId),
      action,
      cwd,
      kind: "phase_started",
      phase: "push",
      label: "Pushing...",
    });

    expect(normalizeVcsActionProgressEvent(target, transportActionId, actionId, event)).toBeNull();
    expect(
      normalizeVcsActionProgressEvent(target, transportActionId, actionId, {
        ...event,
        actionId: transportActionId,
      }),
    ).toEqual({
      ...event,
      actionId,
    });
  });

  it.effect("consumes progress through the terminal event and returns its result", () =>
    Effect.gen(function* () {
      const target = { environmentId, cwd };
      const transportActionId = createVcsActionTransportId(target, actionId);
      const observed: GitActionProgressEvent[] = [];
      const events: GitActionProgressEvent[] = [
        {
          actionId: "unrelated-action",
          action,
          cwd,
          kind: "phase_started",
          phase: "commit",
          label: "Ignored",
        },
        {
          actionId: transportActionId,
          action,
          cwd,
          kind: "phase_started",
          phase: "push",
          label: "Pushing...",
        },
        {
          actionId: transportActionId,
          action,
          cwd,
          kind: "action_finished",
          result,
        },
      ];

      let drainedAfterTerminal = false;
      const actual = yield* consumeVcsActionProgress(
        Stream.fromIterable(events).pipe(
          Stream.concat(
            Stream.fromEffect(
              Effect.sync(() => {
                drainedAfterTerminal = true;
              }),
            ).pipe(Stream.drain),
          ),
          Stream.concat(Stream.fail("connection lost")),
        ),
        {
          target,
          transportActionId,
          actionId,
          action,
          onProgress: (event) =>
            Effect.sync(() => {
              observed.push(event);
            }),
        },
      );

      expect(actual).toEqual(result);
      expect(drainedAfterTerminal).toBe(true);
      expect(observed.map((event) => event.actionId)).toEqual([actionId, actionId]);
      expect(observed.map((event) => event.kind)).toEqual(["phase_started", "action_finished"]);
    }),
  );

  it.effect("retains structural remote failure context without copying the remote payload", () =>
    Effect.gen(function* () {
      const target = { environmentId, cwd };
      const transportActionId = createVcsActionTransportId(target, actionId);
      const remoteMessage = "The remote rejected the push with credential=do-not-log.";
      const error = yield* consumeVcsActionProgress(
        Stream.fromIterable<GitActionProgressEvent>([
          {
            actionId: transportActionId,
            action,
            cwd,
            kind: "action_failed",
            phase: "push",
            message: remoteMessage,
          },
        ]),
        {
          target,
          transportActionId,
          actionId,
          action,
          onProgress: () => Effect.void,
        },
      ).pipe(Effect.flip);

      expect(error).toBeInstanceOf(VcsActionRemoteFailureError);
      expect(error).toMatchObject({
        actionId,
        transportActionId,
        action,
        environmentId,
        cwd,
        phase: "push",
        remoteMessageLength: remoteMessage.length,
      });
      expect(error).not.toHaveProperty("detail");
      expect(error.message).toBe("The push did not go through. Try again.");
      expect(error.message).not.toContain(remoteMessage);
    }),
  );

  it.effect("keeps the server's error when it follows a failed action", () =>
    Effect.gen(function* () {
      const target = { environmentId, cwd };
      const transportActionId = createVcsActionTransportId(target, actionId);
      const error = yield* consumeVcsActionProgress(
        Stream.concat(
          Stream.fromIterable<GitActionProgressEvent>([
            {
              actionId: transportActionId,
              action,
              cwd,
              kind: "action_failed",
              phase: "push",
              message: "main is no longer checked out",
            },
          ]),
          Stream.fail("main is no longer checked out"),
        ),
        {
          target,
          transportActionId,
          actionId,
          action,
          onProgress: () => Effect.void,
        },
      ).pipe(Effect.flip);

      expect(error).toBe("main is no longer checked out");
    }),
  );

  it.effect("reports a missing terminal event as a protocol failure", () =>
    Effect.gen(function* () {
      const target = { environmentId, cwd };
      const transportActionId = createVcsActionTransportId(target, actionId);
      const error = yield* consumeVcsActionProgress(
        Stream.fromIterable<GitActionProgressEvent>([
          {
            actionId: transportActionId,
            action,
            cwd,
            kind: "phase_started",
            phase: "commit",
            label: "Committing...",
          },
        ]),
        {
          target,
          transportActionId,
          actionId,
          action,
          onProgress: () => Effect.void,
        },
      ).pipe(Effect.flip);

      expect(error).toBeInstanceOf(VcsActionMissingTerminalEventError);
      expect(error).toMatchObject({
        actionId,
        transportActionId,
        action,
        environmentId,
        cwd,
      });
      expect(error.message).toBe(
        "No answer came from Git. Check whether it worked, then try again.",
      );
    }),
  );

  it("keys mutation ownership by environment and cwd", () => {
    const runtime = Atom.runtime(Layer.empty) as unknown as Atom.AtomRuntime<
      EnvironmentRegistry.EnvironmentRegistry | Persistence.EnvironmentCacheStore,
      never
    >;
    const manager = createVcsActionManager(runtime);
    const registry = AtomRegistry.make();
    const target = { environmentId, cwd };
    const otherTarget = {
      environmentId: EnvironmentId.make("environment-2"),
      cwd,
    };

    expect(manager.runStackedAction(target)).toBe(manager.runStackedAction({ ...target }));
    expect(manager.runStackedAction(target)).not.toBe(manager.runStackedAction(otherTarget));
    expect(registry.get(manager.stateAtom(target))).toEqual(EMPTY_VCS_ACTION_STATE);

    registry.dispose();
  });

  it("retains the incomplete target and operation when tracking is unavailable", async () => {
    const runtime = Atom.runtime(Layer.empty) as unknown as Atom.AtomRuntime<
      EnvironmentRegistry.EnvironmentRegistry | Persistence.EnvironmentCacheStore,
      never
    >;
    const manager = createVcsActionManager(runtime);
    const registry = AtomRegistry.make();
    const result = await manager.track(
      registry,
      { environmentId, cwd: null },
      { operation: "pull", label: "Pulling latest changes" },
      async () => AsyncResult.success(undefined),
    );

    expect(AsyncResult.isFailure(result)).toBe(true);
    if (AsyncResult.isFailure(result)) {
      const error = Cause.squash(result.cause);
      expect(error).toBeInstanceOf(VcsActionUnavailableError);
      if (!isVcsActionUnavailableError(error)) {
        throw error;
      }
      expect(error).toMatchObject({
        operation: "pull",
        environmentId,
        cwd: null,
      });
      expect(error.message).toBe("This chat has no project folder, so Git cannot be used here.");
    }

    registry.dispose();
  });

  it("tracks finite mutations without letting an older completion or a refresh clear newer state", async () => {
    const runtime = Atom.runtime(Layer.empty) as unknown as Atom.AtomRuntime<
      EnvironmentRegistry.EnvironmentRegistry | Persistence.EnvironmentCacheStore,
      never
    >;
    const manager = createVcsActionManager(runtime);
    const registry = AtomRegistry.make();
    const target = { environmentId, cwd };
    let finishFirst!: () => void;
    let failSecond!: (error: Error) => void;
    const firstAction = new Promise<AtomCommandResult<void, never>>((resolve) => {
      finishFirst = () => resolve(AsyncResult.success(undefined));
    });
    const secondAction = new Promise<AtomCommandResult<void, Error>>((resolve) => {
      failSecond = (error) => resolve(AsyncResult.failure(Cause.fail(error)));
    });

    const first = manager.track(
      registry,
      target,
      { operation: "pull", label: "Pulling latest changes" },
      () => firstAction,
    );
    const firstActionId = registry.get(manager.stateAtom(target)).actionId;
    const second = manager.track(
      registry,
      target,
      { operation: "switch_ref", label: "Switching branch" },
      () => secondAction,
    );
    const secondActionId = registry.get(manager.stateAtom(target)).actionId;

    let finishRefresh!: () => void;
    const refresh = manager.track(
      registry,
      target,
      { operation: "refresh_status", label: "Refreshing source control status" },
      () =>
        new Promise<AtomCommandResult<string, never>>((resolve) => {
          finishRefresh = () => resolve(AsyncResult.success("refreshed"));
        }),
    );
    expect(registry.get(manager.stateAtom(target)).operation).toBe("switch_ref");
    finishRefresh();
    expect(await refresh).toMatchObject({ _tag: "Success", value: "refreshed" });

    finishFirst();
    await first;
    expect(registry.get(manager.stateAtom(target))).toMatchObject({
      actionId: secondActionId,
      isRunning: true,
      operation: "switch_ref",
    });
    expect(secondActionId).not.toBe(firstActionId);

    failSecond(new Error("switch failed"));
    const secondFailure = await second;
    expect(AsyncResult.isFailure(secondFailure)).toBe(true);
    expect(registry.get(manager.stateAtom(target))).toMatchObject({
      actionId: secondActionId,
      error: "switch failed",
      isRunning: false,
      operation: "switch_ref",
    });

    registry.dispose();
  });

  it("settles rejected actions into a clearable failure state", async () => {
    const runtime = Atom.runtime(Layer.empty) as unknown as Atom.AtomRuntime<
      EnvironmentRegistry.EnvironmentRegistry | Persistence.EnvironmentCacheStore,
      never
    >;
    const manager = createVcsActionManager(runtime);
    const registry = AtomRegistry.make();
    const target = { environmentId, cwd };
    const defect = new Error("post-processing failed");

    const result = await manager.track(
      registry,
      target,
      { operation: "pull", label: "Pulling latest changes" },
      () => Promise.reject(defect),
    );

    expect(AsyncResult.isFailure(result)).toBe(true);
    if (!AsyncResult.isFailure(result)) throw new Error("Expected the rejected action to fail");
    expect(Cause.squash(result.cause)).toBe(defect);
    expect(registry.get(manager.stateAtom(target))).toMatchObject({
      error: "post-processing failed",
      isRunning: false,
      operation: "pull",
    });

    manager.resetError(registry, target, "pull");
    expect(registry.get(manager.stateAtom(target))).toEqual(EMPTY_VCS_ACTION_STATE);
    registry.dispose();
  });

  it.effect("invalidates persisted refs after successful and failed stacked actions", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const connectionState: SupervisorConnectionState = {
          ...AVAILABLE_CONNECTION_STATE,
          desired: true,
          network: "online",
          phase: "connected",
          attempt: 1,
          generation: 1,
        };
        const targetKey = { environmentId, cwd };
        const successfulActionId = "invalidate-success";
        const failedActionId = "invalidate-failure";
        const interruptedActionId = "invalidate-interrupted";
        const successfulTransportActionId = createVcsActionTransportId(
          targetKey,
          successfulActionId,
        );
        const failedTransportActionId = createVcsActionTransportId(targetKey, failedActionId);
        const interruptedTransportActionId = createVcsActionTransportId(
          targetKey,
          interruptedActionId,
        );
        const rpcInputs = new Array<typeof GitRunStackedActionInput.Encoded>();
        const client = {
          [WS_METHODS.gitRunStackedAction]: (input: GitRunStackedActionInput) => {
            rpcInputs.push(encodeGitAction(input));
            return input.actionId === successfulTransportActionId
              ? Stream.make(
                  progress({
                    kind: "action_finished",
                    actionId: successfulTransportActionId,
                    cwd,
                    action,
                    result,
                  }),
                )
              : input.actionId === interruptedTransportActionId
                ? Stream.fromEffect(Effect.interrupt)
                : Stream.make(
                    progress({
                      kind: "action_failed",
                      actionId: failedTransportActionId,
                      cwd,
                      action,
                      phase: "push",
                      message: "push failed after creating the branch",
                    }),
                  );
          },
        } as unknown as WsRpcProtocolClient;
        const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
          target,
          state: yield* SubscriptionRef.make(connectionState),
          session: yield* SubscriptionRef.make(Option.some(session(client))),
          prepared: yield* SubscriptionRef.make(Option.none<PreparedConnection>()),
          connect: Effect.void,
          disconnect: Effect.void,
          retryNow: Effect.void,
        } satisfies EnvironmentSupervisor.EnvironmentSupervisor["Service"]);
        const run: EnvironmentRegistry.EnvironmentRegistry["Service"]["run"] = (
          _environmentId,
          effect,
        ) => Effect.provideService(effect, EnvironmentSupervisor.EnvironmentSupervisor, supervisor);
        const runStream: EnvironmentRegistry.EnvironmentRegistry["Service"]["runStream"] = (
          _environmentId,
          stream,
        ) => Stream.provideService(stream, EnvironmentSupervisor.EnvironmentSupervisor, supervisor);
        const environmentRegistry = EnvironmentRegistry.EnvironmentRegistry.of({
          run,
          runStream,
        } as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"]);
        const removed = new Array<string>();
        const runtime = Atom.runtime(
          Layer.merge(
            Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, environmentRegistry),
            Layer.succeed(
              Persistence.EnvironmentCacheStore,
              cacheStore((removedEnvironmentId) => {
                removed.push(`${removedEnvironmentId}:*`);
              }),
            ),
          ),
        );
        const manager = createVcsActionManager(runtime);
        const registry = yield* Effect.acquireRelease(Effect.sync(AtomRegistry.make), (registry) =>
          Effect.sync(() => registry.dispose()),
        );
        const state = vcsRefsCacheStateAtom({ environmentId });

        expect(registry.get(state).revision).toBe(0);
        const threadId = ThreadId.make("thread-stacked-action");
        const projectId = ProjectId.make("project-stacked-action");
        const successfulResult = yield* Effect.promise(() =>
          manager.runStackedAction(targetKey).run(registry, {
            actionId: successfulActionId,
            action,
            expectedBranch: "topic",
            reviewedPaths: ["main.ts", "new/"],
            threadId,
            projectId,
          }),
        );

        expect(AsyncResult.isSuccess(successfulResult)).toBe(true);
        expect(registry.get(manager.stateAtom(targetKey))).toEqual(EMPTY_VCS_ACTION_STATE);
        expect(registry.get(state).revision).toBe(1);
        expect(registry.get(vcsGitChangesAtom({ environmentId, cwd }))).toBe(1);
        expect(removed).toEqual([`${environmentId}:*`]);
        // The server links a created pull request to this thread, so the id must ride along.
        expect(rpcInputs).toEqual([
          {
            actionId: successfulTransportActionId,
            cwd,
            action,
            expectedBranch: "topic",
            reviewedPaths: ["main.ts", "new/"],
            threadId,
            projectId,
          },
        ]);

        const failedResult = yield* Effect.promise(() =>
          manager.runStackedAction(targetKey).run(registry, {
            actionId: failedActionId,
            action,
            expectedBranch: null,
          }),
        );

        expect(AsyncResult.isFailure(failedResult)).toBe(true);
        expect(rpcInputs.at(-1)).toMatchObject({ expectedBranch: null });
        expect(registry.get(manager.stateAtom(targetKey))).toMatchObject({
          isRunning: false,
          operation: "run_change_request",
          actionId: failedActionId,
          error: "The push did not go through. Try again.",
        });
        expect(registry.get(state).revision).toBe(2);
        expect(removed).toEqual([`${environmentId}:*`, `${environmentId}:*`]);

        const interruptedResult = yield* Effect.promise(() =>
          manager.runStackedAction(targetKey).run(registry, {
            actionId: interruptedActionId,
            action,
          }),
        );

        expect(AsyncResult.isFailure(interruptedResult)).toBe(true);
        if (AsyncResult.isFailure(interruptedResult)) {
          expect(Cause.hasInterruptsOnly(interruptedResult.cause)).toBe(true);
        }
        expect(registry.get(manager.stateAtom(targetKey))).toEqual(EMPTY_VCS_ACTION_STATE);
        expect(registry.get(state).revision).toBe(3);
        expect(removed).toEqual([`${environmentId}:*`, `${environmentId}:*`, `${environmentId}:*`]);

        // An RPC encoding defect (for example, a very long commit message) can
        // end the stream before Git has a chance to report a failure.
        const rejected = yield* Effect.promise(() =>
          manager.runStackedAction(targetKey).run(registry, {
            actionId: "cannot-encode",
            action: "commit",
            commitMessage: "x".repeat(10_001),
          }),
        );
        expect(AsyncResult.isFailure(rejected)).toBe(true);
        expect(registry.get(manager.stateAtom(targetKey)).isRunning).toBe(false);
      }),
    ),
  );

  it("shows a person the reason of a failure, not where in the code it happened", () => {
    const refused = new GitCommandError({
      operation: "GitVcsDriver.commit.commit",
      command: "git",
      cwd: "/home/me/web",
      detail: "The pre-commit hook stopped the commit.",
    });
    const output = trackHookOutput();
    const hook = (text: string) =>
      output.onProgress(
        progress({
          kind: "hook_output",
          actionId: "a",
          cwd,
          action,
          hookName: "pre-commit",
          stream: "stderr",
          text,
        }),
      );
    for (const line of ["checking", "one", "two", "3 problems"]) hook(line);
    expect(gitFailureDescription(refused, output.text())).toBe(
      "The pre-commit hook stopped the commit:\none\ntwo\n3 problems",
    );
    expect(gitFailureDescription(refused)).toBe("The pre-commit hook stopped the commit.");
    const diverged = new GitCommandError({ ...refused, detail: "Merge or rebase first." });
    expect(gitFailureDescription(diverged, output.text())).toBe("Merge or rebase first.");
    const unpublished = new SourceControlRepositoryError({
      provider: SourceControlProviderKind.make("github"),
      operation: "createRepository",
      detail: "A repository with this name already exists.",
    });
    expect(gitFailureDescription(unpublished)).toBe("A repository with this name already exists.");
    const unwritten = new TextGenerationError({
      operation: "generateCommitMessage",
      detail: "Codex took too long to answer. Try again.",
    });
    expect(gitFailureDescription(unwritten)).toBe(
      "No commit message could be written: Codex took too long to answer. Type one in the commit dialog, or choose another model in Settings.",
    );
    expect(gitFailureDescription(new Error("Offline."))).toBe("Offline.");
  });

  describe("when the connection drops during a git action", () => {
    const transportId = createVcsActionTransportId({ environmentId, cwd }, "dropped");
    const started = progress({
      kind: "phase_started",
      actionId: transportId,
      cwd,
      action,
      phase: "push",
      label: "Pushing...",
    });
    const finished = progress({
      kind: "action_finished",
      actionId: transportId,
      cwd,
      action,
      result,
    });
    const lost = new RpcClientError.RpcClientError({
      reason: new RpcClientError.RpcClientDefect({ message: "socket closed", cause: null }),
    });

    /** Runs the action on a connection that ends with `ending`, then puts another one in place. */
    const runThroughDrop = (input: {
      readonly closes: boolean;
      readonly resumes: boolean;
      readonly reviewedPaths?: readonly string[];
      readonly status?: "drop" | "slow";
      readonly ending: Stream.Stream<never, RpcClientError.RpcClientError>;
    }) =>
      Effect.gen(function* () {
        const calls = new Array<GitRunStackedActionInput>();
        let reads = 0;
        const connection = (
          stream: Stream.Stream<GitActionProgressEvent, RpcClientError.RpcClientError>,
          closed: boolean,
        ): RpcSession => ({
          ...session({
            [WS_METHODS.vcsRefreshStatus]: () =>
              Effect.gen(function* () {
                reads++;
                if (input.status === "drop" && closed) return yield* Effect.fail(lost);
                if (input.status === "slow") yield* Effect.sleep("12 seconds");
                return { workingTree: { files: [{ path: reads === 1 ? "shown" : "late" }] } };
              }),
            [WS_METHODS.gitRunStackedAction]: (sent: GitRunStackedActionInput) => {
              calls.push(sent);
              return stream;
            },
          } as unknown as WsRpcProtocolClient),
          initialConfig: Effect.succeed({
            environment: { capabilities: input.resumes ? { gitActionResume: true } : {} },
          } as never),
          closed: closed ? Effect.fail("closed" as never) : Effect.never,
        });
        const sessions = yield* SubscriptionRef.make(
          Option.some(connection(Stream.concat(Stream.make(started), input.ending), input.closes)),
        );
        const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
          target,
          state: yield* SubscriptionRef.make({ ...AVAILABLE_CONNECTION_STATE }),
          session: sessions,
          prepared: yield* SubscriptionRef.make(Option.none<PreparedConnection>()),
          connect: Effect.void,
          disconnect: Effect.void,
          retryNow: Effect.void,
        } satisfies EnvironmentSupervisor.EnvironmentSupervisor["Service"]);
        const run = yield* runGitActionGuarded({
          actionId: transportId,
          cwd,
          action,
          ...(input.reviewedPaths ? { reviewedPaths: input.reviewedPaths } : {}),
        }).pipe(
          Stream.runCollect,
          Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
          Effect.provideService(RpcPermissionGuard, { authorize: () => Effect.void }),
          Effect.exit,
          Effect.forkChild,
        );
        yield* TestClock.adjust(input.status === "slow" ? "13 seconds" : "1 second");
        yield* SubscriptionRef.set(sessions, Option.none());
        yield* SubscriptionRef.set(
          sessions,
          Option.some(connection(Stream.make(started, finished), false)),
        );
        return { exit: yield* Fiber.join(run), calls, reads };
      });

    it.effect("waits for slow status on an older computer", () =>
      Effect.gen(function* () {
        const { exit, calls } = yield* runThroughDrop({
          closes: false,
          resumes: false,
          status: "slow",
          reviewedPaths: ["shown"],
          ending: Stream.empty,
        });
        expect(exit).toEqual(Exit.succeed([started]));
        expect(calls).toHaveLength(1);
      }),
    );

    it.effect.each([true, false])(
      "checks again on the new connection before sending (still reviewed: %s)",
      (reviewed) =>
        Effect.gen(function* () {
          const { exit, calls, reads } = yield* runThroughDrop({
            closes: true,
            resumes: false,
            status: "drop",
            reviewedPaths: reviewed ? ["late"] : ["shown"],
            ending: Stream.empty,
          });
          expect(reads).toBe(2);
          if (reviewed) {
            expect(exit).toEqual(Exit.succeed([started, finished]));
            expect(calls).toEqual([
              { actionId: transportId, cwd, action, reviewedPaths: ["late"] },
            ]);
          } else {
            expect(Exit.isFailure(exit)).toBe(true);
            expect(calls).toEqual([]);
          }
        }),
    );

    it.effect("asks the next connection for the same action and gets its result", () =>
      Effect.gen(function* () {
        for (const ending of [Stream.fail(lost), Stream.fromEffect(Effect.interrupt)]) {
          const { exit, calls } = yield* runThroughDrop({ closes: true, resumes: true, ending });
          expect(exit).toEqual(Exit.succeed([started, started, finished]));
          expect(calls).toEqual([
            { actionId: transportId, cwd, action },
            { actionId: transportId, cwd, action, resume: true },
          ]);
        }
      }),
    );

    it.effect(
      "after a drop only follows the started commit, even when new files have arrived",
      () =>
        Effect.gen(function* () {
          const { exit, calls, reads } = yield* runThroughDrop({
            closes: true,
            resumes: true,
            ending: Stream.fail(lost),
            reviewedPaths: ["shown"],
          });
          expect(exit).toEqual(Exit.succeed([started, started, finished]));
          expect(reads).toBe(1);
          expect(calls).toMatchObject([
            { actionId: transportId },
            { actionId: transportId, resume: true },
          ]);
        }),
    );

    it.effect("never sends it again to a server that would run it twice", () =>
      Effect.gen(function* () {
        const { exit, calls } = yield* runThroughDrop({
          closes: true,
          resumes: false,
          ending: Stream.fail(lost),
        });
        expect(exit).toEqual(Exit.fail(lost));
        expect(calls).toHaveLength(1);
      }),
    );

    it.effect("reports an action that ended on a live connection at once", () =>
      Effect.gen(function* () {
        const { exit, calls } = yield* runThroughDrop({
          closes: false,
          resumes: true,
          ending: Stream.fail(lost),
        });
        expect(exit).toEqual(Exit.fail(lost));
        expect(calls).toHaveLength(1);
      }),
    );
  });
});

// Transport fixtures have a source-control-only session; authorization edge cases
// are exercised by commandPermissions.test.ts.
vi.mock("./session.ts", () => ({
  createEnvironmentSessionAtoms: () => ({ sessionStateAtom: grantedSessions }),
}));
const grantedSessions = Atom.family((_id: EnvironmentId) =>
  Atom.make(
    AsyncResult.success({
      authenticated: true,
      auth: {
        policy: "remote-reachable",
        bootstrapMethods: [],
        sessionMethods: [],
        sessionCookieName: "test",
      },
      scopes: [AuthSourceControlWriteScope],
    }),
  ),
);
