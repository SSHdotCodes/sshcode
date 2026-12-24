// @effect-diagnostics nodeBuiltinImport:off -- Tests exercise the Node server with local fixtures.
import {
  extractCopilotSubagentUpdate,
  makeCopilotSubagentRouting,
  normalizeDevinSessionUpdate,
  normalizeDevinToolCall,
  devinAnswerablePermissionOptions,
  extractDevinSubagentUpdate,
} from "@t3tools/provider-acp-registry/testing";
import * as NodeChildProcess from "node:child_process";
import * as NodeHttp from "node:http";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  CheckpointId,
  EnvironmentId,
  MessageId,
  type ModelSelection,
  NodeId,
  ProjectId,
  ProviderDriverKind,
  type OrchestrationV2TurnItem,
  ProviderInstanceId,
  ProviderSessionId,
  type ProviderTurnId,
  ProviderThreadId,
  RunAttemptId,
  RunId,
  ThreadId,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2UserInputQuestion,
  type ProviderOptionDescriptor,
  type ProviderUserInputAnswers,
} from "@t3tools/contracts";
import { GrokSettings } from "@t3tools/provider-grok/settings";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveSelfInvocation } from "@t3tools/shared/nodeRuntime";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Cause from "effect/Cause";
import * as Crypto from "effect/Crypto";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Fiber from "effect/Fiber";
import * as Latch from "effect/Latch";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as Scope from "effect/Scope";
import * as TestClock from "effect/testing/TestClock";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as EffectAcpErrors from "effect-acp/errors";
import type * as EffectAcpProtocol from "effect-acp/protocol";
import type * as EffectAcpSchema from "effect-acp/compat";

import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import * as TestProviderHost from "@t3tools/provider-testing/TestProviderHost";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as AcpSessionRuntime from "@t3tools/provider-acp/server/AcpSessionRuntime";
import {
  ACP_EMPTY_OPTION_VALUE,
  ACP_SESSION_MODE_OPTION_ID,
  acpProviderOptionDescriptors,
} from "@t3tools/provider-acp/server/sessionConfig";
import {
  extractXAiAcpSubagentEndNotice,
  extractXAiAcpSubagentUpdate,
  makeXAiPromptCompletionRuntime,
  normalizeXAiAcpToolCallState,
  registerXAiBackgroundTaskTracking,
} from "@t3tools/provider-grok/testing";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import { makeProviderFailure } from "@t3tools/provider-core/server/failure";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import type * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import {
  AcpProviderCapabilitiesV2,
  acpPerTurnPromptUsage,
  acpProviderItemNativeId,
  acpScopedNativeId,
  acpCarryoverTerminalShouldClearContinuation,
  acpPostSettleContinuationOfferEvidence,
  acpIsAppOwnedWakeTurn,
  acpPostSettleMonitorPromptShouldSuppress,
  acpPostSettleWakeEvidence,
  acpBufferWake,
  acpPostSettleWakeShouldBuffer,
  acpProjectedCommandExitCode,
  acpToolCallDiffPatch,
  acpTurnStartShouldPreserveContinuation,
  makeAcpAdapterV2,
  type AcpAdapterV2ExtensionContext,
  type AcpAdapterV2Flavor,
  type AcpAdapterV2RuntimeInput,
  type AcpAdapterV2SubagentUpdate,
} from "@t3tools/provider-acp/server/adapter";

import { makeGrokAdapterV2, makeGrokAcpAdapterFlavor } from "@t3tools/provider-grok/testing";
import {
  acpRegistryPromptFailure,
  registerMistralVibeAcpExtensions,
} from "@t3tools/provider-acp-registry/testing";
import { makeAntigravityAdapterV2 } from "./AntigravityAdapterV2.ts";
import { makeAntigravityAcpRuntime } from "../../provider/acp/AntigravityAcpSupport.ts";

const DEFAULT_GROK_SETTINGS = Schema.decodeSync(GrokSettings)({});

const layerHost = TestProviderHost.layer().pipe(Layer.provide(NodeServices.layer));

const layerTest = Layer.mergeAll(
  NodeServices.layer,
  IdAllocator.layer,
  McpProviderSessions.layer,
  layerHost,
);
const ACP_TEST_DRIVER = ProviderDriverKind.make("acp-test");
const decodeUnknownJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));

describe("acpPerTurnPromptUsage", () => {
  it("maps a per-turn sample straight onto TurnTokenUsage", () => {
    assert.deepEqual(
      acpPerTurnPromptUsage(
        {
          inputTokens: 2453,
          outputTokens: 4,
          totalTokens: 2457,
          cachedReadTokens: 512,
          cachedWriteTokens: 32,
          thoughtTokens: 3,
        },
        false,
        "completed",
      ),
      {
        usageScope: "main_agent",
        usageStatus: "complete",
        hasSubagents: false,
        inputTokens: 2453,
        outputTokens: 4,
        cachedInputTokens: 512,
        cacheCreationTokens: 32,
        reasoningTokens: 3,
      },
    );
  });

  it("clamps subsets that exceed their parents and drops unset counters", () => {
    assert.deepEqual(
      acpPerTurnPromptUsage(
        {
          inputTokens: 100,
          outputTokens: 10,
          totalTokens: 110,
          cachedReadTokens: 150,
          cachedWriteTokens: 120,
          thoughtTokens: 30,
        },
        false,
        "completed",
      ),
      {
        usageScope: "main_agent",
        usageStatus: "complete",
        hasSubagents: false,
        inputTokens: 100,
        outputTokens: 10,
        cachedInputTokens: 100,
        cacheCreationTokens: 0,
        reasoningTokens: 10,
      },
    );
    assert.deepEqual(
      acpPerTurnPromptUsage(
        { inputTokens: 100, outputTokens: 10, totalTokens: 110 },
        false,
        "completed",
      ),
      {
        usageScope: "main_agent",
        usageStatus: "complete",
        hasSubagents: false,
        inputTokens: 100,
        outputTokens: 10,
      },
    );
  });

  it("caps cache writes at the input left over after cache reads", () => {
    // Each counter fits under input alone, but together they exceed it.
    assert.deepEqual(
      acpPerTurnPromptUsage(
        {
          inputTokens: 100,
          outputTokens: 10,
          totalTokens: 110,
          cachedReadTokens: 80,
          cachedWriteTokens: 80,
        },
        false,
        "completed",
      ),
      {
        usageScope: "main_agent",
        usageStatus: "complete",
        hasSubagents: false,
        inputTokens: 100,
        outputTokens: 10,
        cachedInputTokens: 80,
        cacheCreationTokens: 20,
      },
    );
  });

  it("marks present usage partial on a non-completed terminal and missing usage unavailable", () => {
    assert.deepEqual(
      acpPerTurnPromptUsage(
        { inputTokens: 100, outputTokens: 10, totalTokens: 110 },
        true,
        "interrupted",
      ),
      {
        usageScope: "main_agent",
        usageStatus: "partial",
        hasSubagents: true,
        inputTokens: 100,
        outputTokens: 10,
      },
    );
    assert.deepEqual(acpPerTurnPromptUsage(undefined, false, "completed"), {
      usageScope: "main_agent",
      usageStatus: "unavailable",
      hasSubagents: false,
    });
  });
});

describe("acpProjectedCommandExitCode", () => {
  const successOutput = { type: "Bash", exit_code: 0 };
  const failedOutput = { type: "Bash", exit_code: 1 };

  it("omits exit codes for non-terminal and interrupted tool statuses", () => {
    assert.equal(acpProjectedCommandExitCode("pending", successOutput), undefined);
    assert.equal(acpProjectedCommandExitCode("running", successOutput), undefined);
    assert.equal(acpProjectedCommandExitCode("interrupted", successOutput), undefined);
  });

  it("projects real exit codes only for completed and failed tools", () => {
    assert.equal(acpProjectedCommandExitCode("completed", successOutput), 0);
    assert.equal(acpProjectedCommandExitCode("completed", failedOutput), 1);
    assert.equal(acpProjectedCommandExitCode("failed", failedOutput), 1);
    assert.equal(acpProjectedCommandExitCode("completed", {}), undefined);
  });
});

describe("acpToolCallDiffPatch", () => {
  it("builds a patch per file from ACP v1 oldText/newText, with /dev/null for a new file", () => {
    assert.equal(
      acpToolCallDiffPatch([
        { type: "diff", path: "/repo/new.txt", oldText: null, newText: "hello\n" },
        { type: "diff", path: "/repo/a.ts", oldText: "a\nb\nc\n", newText: "a\nB\nc\n" },
        { type: "diff", path: "/repo/same.ts", oldText: "x\n", newText: "x\n" },
      ]),
      [
        "--- /dev/null",
        "+++ /repo/new.txt",
        "@@ -0,0 +1,1 @@",
        "+hello",
        "",
        "--- /repo/a.ts",
        "+++ /repo/a.ts",
        "@@ -1,3 +1,3 @@",
        " a",
        "-b",
        "+B",
        " c",
        "",
      ].join("\n"),
    );
  });

  it("keeps the ACP v2 patch text as sent", () => {
    const text = "diff --git a/repo/a.ts b/repo/a.ts\n";
    assert.equal(
      acpToolCallDiffPatch([
        {
          type: "diff",
          changes: [{ operation: "modify", path: "/repo/a.ts" }],
          patch: { format: "git_patch", text },
        },
      ]),
      text,
    );
  });

  it("joins every diff in a tool call, including a v1 section beside git patches", () => {
    assert.equal(
      acpToolCallDiffPatch([
        {
          type: "diff",
          changes: [{ operation: "modify", path: "/repo/a.ts" }],
          patch: {
            format: "git_patch",
            text: "diff --git a/repo/a.ts b/repo/a.ts\n@@ -1 +1 @@\n-a\n+A\n",
          },
        },
        {
          type: "diff",
          changes: [{ operation: "modify", path: "/repo/b.ts" }],
          patch: {
            format: "git_patch",
            text: "diff --git a/repo/b.ts b/repo/b.ts\n@@ -1 +1 @@\n-b\n+B\n",
          },
        },
        { type: "diff", path: "/repo/c.ts", oldText: "c\n", newText: "C\n" },
      ]),
      [
        "diff --git a/repo/a.ts b/repo/a.ts",
        "@@ -1 +1 @@",
        "-a",
        "+A",
        "",
        "diff --git a/repo/b.ts b/repo/b.ts",
        "@@ -1 +1 @@",
        "-b",
        "+B",
        "",
        'diff --git "a//repo/c.ts" "b//repo/c.ts"',
        "--- /repo/c.ts",
        "+++ /repo/c.ts",
        "@@ -1,1 +1,1 @@",
        "-c",
        "+C",
        "",
      ].join("\n"),
    );
    assert.equal(
      acpToolCallDiffPatch([
        { type: "diff", path: "/repo/new.txt", oldText: null, newText: "hello\n" },
        {
          type: "diff",
          changes: [{ operation: "modify", path: "/repo/a.ts" }],
          patch: { format: "git_patch", text: "@@ -1 +1 @@\n-a\n+A\n" },
        },
      ]),
      [
        'diff --git "a//repo/new.txt" "b//repo/new.txt"',
        "--- /dev/null",
        "+++ /repo/new.txt",
        "@@ -0,0 +1,1 @@",
        "+hello",
        "",
        'diff --git "a//repo/a.ts" "b//repo/a.ts"',
        '--- "a//repo/a.ts"',
        '+++ "b//repo/a.ts"',
        "@@ -1 +1 @@",
        "-a",
        "+A",
        "",
      ].join("\n"),
    );
  });

  it("drops the patch for a rewrite too large to diff cheaply", () => {
    const lines = (prefix: string) =>
      Array.from({ length: 2_000 }, (_, index) => `${prefix} ${index}`).join("\n");
    assert.isUndefined(
      acpToolCallDiffPatch([
        { type: "diff", path: "/repo/big.ts", oldText: lines("old"), newText: lines("new") },
      ]),
    );
  });
});

describe("ACP continuation ownership", () => {
  it("preserves a continuation offered during non-buffered carryover handling", () => {
    assert.isFalse(
      acpCarryoverTerminalShouldClearContinuation({
        continuationOffered: true,
        wakeBufferLength: 0,
      }),
    );
    assert.isFalse(
      acpCarryoverTerminalShouldClearContinuation({
        continuationOffered: false,
        wakeBufferLength: 1,
      }),
    );
    assert.isTrue(
      acpCarryoverTerminalShouldClearContinuation({
        continuationOffered: false,
        wakeBufferLength: 0,
      }),
    );
  });

  it("preserves only user-raced offers that still own buffered wake traffic", () => {
    assert.isTrue(
      acpTurnStartShouldPreserveContinuation({
        continuationRequested: true,
        isContinuationTurn: false,
        wakeBufferLength: 1,
      }),
    );
    assert.isFalse(
      acpTurnStartShouldPreserveContinuation({
        continuationRequested: true,
        isContinuationTurn: false,
        wakeBufferLength: 0,
      }),
    );
    assert.isFalse(
      acpTurnStartShouldPreserveContinuation({
        continuationRequested: true,
        isContinuationTurn: true,
        wakeBufferLength: 1,
      }),
    );
  });
});

const taskkillPlatformError = (method: string) =>
  PlatformError.systemError({ _tag: "Unknown", module: "taskkill-test", method });

function makeTaskkillSpawner(input: {
  readonly exitCode?: number;
  readonly exitFailure?: boolean;
  readonly output?: string;
  readonly outputFailure?: boolean;
  readonly spawnFailure?: boolean;
  readonly commands?: Array<{ readonly command: string; readonly args: ReadonlyArray<string> }>;
}) {
  return ChildProcessSpawner.make((command) => {
    const value = command as unknown as {
      readonly command: string;
      readonly args: ReadonlyArray<string>;
    };
    input.commands?.push({ command: value.command, args: value.args });
    if (input.spawnFailure === true) return Effect.fail(taskkillPlatformError("spawn"));
    const output = input.outputFailure
      ? Stream.fail(taskkillPlatformError("output"))
      : Stream.encodeText(Stream.make(input.output ?? ""));
    return Effect.succeed(
      ChildProcessSpawner.makeHandle({
        pid: ChildProcessSpawner.ProcessId(1234),
        exitCode: input.exitFailure
          ? Effect.fail(taskkillPlatformError("exitCode"))
          : Effect.succeed(ChildProcessSpawner.ExitCode(input.exitCode ?? 0)),
        isRunning: Effect.succeed(false),
        kill: () => Effect.void,
        unref: Effect.succeed(Effect.void),
        stdin: Sink.drain,
        stdout: Stream.empty,
        stderr: Stream.empty,
        all: output,
        getInputFd: () => Sink.drain,
        getOutputFd: () => Stream.empty,
      }),
    );
  });
}

function processExists(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

const waitForProcesses = (pids: ReadonlyArray<number>) =>
  Effect.gen(function* () {
    while (!pids.every(processExists)) {
      yield* Effect.sleep("10 millis");
    }
  }).pipe(Effect.timeoutOption("2 seconds"));

const waitForProcessesToExit = (pids: ReadonlyArray<number>) =>
  Effect.gen(function* () {
    while (pids.some(processExists)) {
      yield* Effect.sleep("10 millis");
    }
  }).pipe(Effect.timeoutOption("2 seconds"));

function linuxProcessStart(pid: number): string | undefined {
  try {
    const stat = NodeFS.readFileSync(`/proc/${pid}/stat`, "utf8");
    const commandEnd = stat.lastIndexOf(")");
    return commandEnd < 0
      ? undefined
      : stat
          .slice(commandEnd + 2)
          .trim()
          .split(/\s+/)[19];
  } catch {
    return undefined;
  }
}

function cleanupPublishedDetachedFixture(path: string): void {
  let published: Array<number>;
  try {
    published = NodeFS.readFileSync(path, "utf8")
      .trim()
      .split(/\s+/)
      .map(Number)
      .filter((pid) => Number.isSafeInteger(pid) && pid > 1);
  } catch {
    return;
  }
  const roots = published.filter((pid) => {
    try {
      return NodeFS.readFileSync(`/proc/${pid}/cmdline`, "utf8").includes(path);
    } catch {
      return false;
    }
  });
  const owned = new Map<number, string>();
  const pending = [...roots];
  while (pending.length > 0) {
    const pid = pending.shift();
    if (pid === undefined || owned.has(pid)) continue;
    const start = linuxProcessStart(pid);
    if (start === undefined) continue;
    owned.set(pid, start);
    try {
      pending.push(
        ...NodeFS.readFileSync(`/proc/${pid}/task/${pid}/children`, "utf8")
          .trim()
          .split(/\s+/)
          .filter(Boolean)
          .map(Number),
      );
    } catch {
      // The process already exited.
    }
  }
  for (const [pid, start] of [...owned.entries()].toReversed()) {
    if (linuxProcessStart(pid) !== start) continue;
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // The exact fixture process already exited.
    }
  }
}

const waitForPublishedProcessIds = (
  fileSystem: FileSystem.FileSystem,
  path: string,
  count: number,
) =>
  Effect.gen(function* () {
    while (true) {
      const ids = (yield* fileSystem.readFileString(path))
        .trim()
        .split(/\s+/)
        .filter(Boolean)
        .map(Number);
      if (ids.length === count && ids.every((pid) => Number.isSafeInteger(pid) && pid > 1)) {
        return ids;
      }
      yield* Effect.sleep("10 millis");
    }
  }).pipe(Effect.timeoutOption("2 seconds"));

function makeMockRuntime(input: {
  readonly childProcessSpawner: ChildProcessSpawner.ChildProcessSpawner["Service"];
  readonly mockAgentPath: string;
  readonly environment?:
    | Readonly<Record<string, string>>
    | ((runtimeOrdinal: number) => Readonly<Record<string, string>>);
  readonly protocolEvents?: Queue.Queue<EffectAcpProtocol.AcpProtocolLogEvent>;
  readonly cancelBehavior?: AcpSessionRuntime.AcpSessionRuntimeOptions["cancelBehavior"];
  readonly ownDescendantProcessGroups?: boolean;
  readonly ownDetachedProcessGroup?: boolean;
  readonly processGroupPlatform?: NodeJS.Platform;
  readonly processGroupTerminationGrace?: Duration.Input;
  readonly linuxCgroupController?: AcpSessionRuntime.AcpSessionRuntimeOptions["linuxCgroupController"];
  readonly posixProcessTreeController?: AcpSessionRuntime.AcpSessionRuntimeOptions["posixProcessTreeController"];
  readonly windowsProcessTreeTerminator?: AcpSessionRuntime.AcpSessionRuntimeOptions["windowsProcessTreeTerminator"];
  readonly captureInput?: (input: AcpAdapterV2RuntimeInput) => void;
  readonly wrapCancel?: (
    cancel: AcpSessionRuntime.AcpSessionRuntime["Service"]["cancel"],
  ) => AcpSessionRuntime.AcpSessionRuntime["Service"]["cancel"];
  readonly wrapOutgoingResponse?: (
    onOutgoingResponse: NonNullable<AcpAdapterV2RuntimeInput["onOutgoingResponse"]>,
  ) => NonNullable<AcpAdapterV2RuntimeInput["onOutgoingResponse"]>;
  readonly wrapRuntime?: (
    runtime: AcpSessionRuntime.AcpSessionRuntime["Service"],
    runtimeOrdinal: number,
  ) => AcpSessionRuntime.AcpSessionRuntime["Service"];
}): AcpAdapterV2Flavor["makeRuntime"] {
  let runtimeOrdinal = 0;
  return (runtimeInput) =>
    Effect.gen(function* () {
      runtimeOrdinal += 1;
      input.captureInput?.(runtimeInput);
      const protocolEvents = input.protocolEvents;
      const protocolLogging =
        protocolEvents === undefined
          ? runtimeInput.protocolLogging
          : {
              ...runtimeInput.protocolLogging,
              logIncoming: true,
              logOutgoing: true,
              logger: (event: EffectAcpProtocol.AcpProtocolLogEvent) =>
                Queue.offer(protocolEvents, event).pipe(
                  Effect.andThen(runtimeInput.protocolLogging.logger?.(event) ?? Effect.void),
                  Effect.asVoid,
                ),
            };
      const context = yield* Layer.build(
        AcpSessionRuntime.layer({
          ...runtimeInput,
          ...(input.cancelBehavior === undefined ? {} : { cancelBehavior: input.cancelBehavior }),
          ...(input.ownDetachedProcessGroup === undefined
            ? {}
            : { ownDetachedProcessGroup: input.ownDetachedProcessGroup }),
          ...(input.ownDescendantProcessGroups === undefined
            ? {}
            : { ownDescendantProcessGroups: input.ownDescendantProcessGroups }),
          ...(input.ownDetachedProcessGroup === true
            ? { processGroupPlatform: input.processGroupPlatform ?? "linux" }
            : {}),
          ...(input.processGroupTerminationGrace === undefined
            ? {}
            : { processGroupTerminationGrace: input.processGroupTerminationGrace }),
          ...(input.linuxCgroupController === undefined
            ? {}
            : { linuxCgroupController: input.linuxCgroupController }),
          ...(input.posixProcessTreeController === undefined
            ? {}
            : { posixProcessTreeController: input.posixProcessTreeController }),
          ...(input.windowsProcessTreeTerminator === undefined
            ? {}
            : { windowsProcessTreeTerminator: input.windowsProcessTreeTerminator }),
          protocolLogging,
          spawn: {
            command: process.execPath,
            args: [input.mockAgentPath],
            cwd: runtimeInput.cwd,
            env: {
              T3_ACP_SESSION_LIFECYCLE: "1",
              // Mirrors the registry adapter, which merges the scoped process
              // environment over the resolved spawn environment.
              ...runtimeInput.processEnvironment,
              ...(typeof input.environment === "function"
                ? input.environment(runtimeOrdinal)
                : input.environment),
            },
          },
          authMethodId: "test",
          ...(input.wrapOutgoingResponse === undefined ||
          runtimeInput.onOutgoingResponse === undefined
            ? {}
            : {
                onOutgoingResponse: input.wrapOutgoingResponse(runtimeInput.onOutgoingResponse),
              }),
        }).pipe(
          Layer.provide(
            Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, input.childProcessSpawner),
          ),
        ),
      );
      const runtime = yield* Effect.service(AcpSessionRuntime.AcpSessionRuntime).pipe(
        Effect.provide(context),
      );
      const wrapped = {
        ...runtime,
        ...(input.wrapCancel === undefined ? {} : { cancel: input.wrapCancel(runtime.cancel) }),
      };
      return input.wrapRuntime?.(wrapped, runtimeOrdinal) ?? wrapped;
    });
}

const isTurnStartError = Schema.is(ProviderAdapter.ProviderAdapterTurnStartError);
const isProviderAdapterProtocolError = Schema.is(ProviderAdapter.ProviderAdapterProtocolError);

const makePromptInactivityHarness = Effect.fnUntraced(function* (input: {
  readonly environment: (runtimeOrdinal: number) => Readonly<Record<string, string>>;
  readonly runtimeMode?: "full-access" | "approval-required";
}) {
  const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const path = yield* Path.Path;
  const natives: Array<AcpSessionRuntime.AcpSessionRuntime["Service"]> = [];
  const instanceId = ProviderInstanceId.make("acp-prompt-inactivity");
  const adapter = yield* makeAcpAdapterV2({
    instanceId,
    flavor: {
      driver: ACP_TEST_DRIVER,
      capabilities: AcpProviderCapabilitiesV2,
      promptInactivityTimeout: "15 minutes",
      makeRuntime: makeMockRuntime({
        childProcessSpawner,
        mockAgentPath: yield* path.fromFileUrl(
          new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
        ),
        environment: input.environment,
        wrapRuntime: (runtime) => {
          natives.push(runtime);
          return runtime;
        },
      }),
    },
    selfInvocation: yield* resolveSelfInvocation(),
  });
  const threadId = ThreadId.make("thread-acp-prompt-inactivity");
  const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
    runtimeMode: input.runtimeMode ?? "full-access",
    interactionMode: "default",
    cwd: process.cwd(),
  });
  const modelSelection = { instanceId, model: "default" } as const;
  const runtime = yield* adapter.openSession({
    threadId,
    providerSessionId: ProviderSessionId.make("provider-session-acp-prompt-inactivity"),
    modelSelection,
    runtimePolicy,
  });
  const providerThread = yield* runtime.ensureThread({ threadId, modelSelection, runtimePolicy });
  const startTurn = (ordinal: number) =>
    DateTime.now.pipe(
      Effect.flatMap((now) =>
        runtime.startTurn(
          makeTurnInput({ threadId, providerThread, instanceId, runtimePolicy, now, ordinal }),
        ),
      ),
    );
  return {
    runtime,
    natives,
    startTurn,
    /** A turn still running makes the next start fail, without waiting on time. */
    nextTurnRejected: (ordinal: number) =>
      startTurn(ordinal).pipe(
        Effect.flip,
        Effect.map(
          (error) =>
            isProviderAdapterProtocolError(error.cause) &&
            error.cause.detail.endsWith("is still active"),
        ),
        Effect.catchCause(() => Effect.succeed(false)),
      ),
    emitUpdate: (notification: EffectAcpSchema.SessionNotification) =>
      natives.at(-1)!.request("_test/emit-update", notification),
    terminals: (count: number) =>
      runtime.events.pipe(
        Stream.filter((event) => event.type === "turn.terminal"),
        Stream.take(count),
        Stream.runCollect,
        Effect.map((events) =>
          Array.from(events, (event) => {
            if (event.type !== "turn.terminal") throw new Error("Expected a turn terminal");
            return event;
          }),
        ),
      ),
  };
});

function rawProtocolMethod(event: EffectAcpProtocol.AcpProtocolLogEvent): string | undefined {
  if (event.stage !== "raw" || typeof event.payload !== "string") return undefined;
  for (const line of event.payload.split("\n")) {
    const trimmed = line.trim();
    if (trimmed.length === 0) continue;
    const decoded = Option.getOrUndefined(decodeUnknownJson(trimmed));
    if (typeof decoded === "object" && decoded !== null && "method" in decoded) {
      const method = (decoded as { readonly method?: unknown }).method;
      if (typeof method === "string") return method;
    }
  }
  return undefined;
}

function rawProtocolRequest(
  event: EffectAcpProtocol.AcpProtocolLogEvent,
): { readonly method?: unknown; readonly params?: unknown } | undefined {
  if (event.stage !== "raw" || typeof event.payload !== "string") return undefined;
  for (const line of event.payload.split("\n")) {
    const trimmed = line.trim();
    if (trimmed.length === 0) continue;
    const decoded = Option.getOrUndefined(decodeUnknownJson(trimmed));
    if (typeof decoded === "object" && decoded !== null && "method" in decoded) {
      return decoded;
    }
  }
  return undefined;
}

function rawProtocolRequestParam(
  event: EffectAcpProtocol.AcpProtocolLogEvent,
  key: string,
): unknown {
  const params = rawProtocolRequest(event)?.params;
  return typeof params === "object" && params !== null ? Reflect.get(params, key) : undefined;
}

function rawProtocolPromptText(event: EffectAcpProtocol.AcpProtocolLogEvent): string {
  const prompt = rawProtocolRequestParam(event, "prompt");
  if (!Array.isArray(prompt)) return "";
  return prompt
    .flatMap((block) =>
      typeof block === "object" &&
      block !== null &&
      Reflect.get(block, "type") === "text" &&
      typeof Reflect.get(block, "text") === "string"
        ? [Reflect.get(block, "text") as string]
        : [],
    )
    .join("\n");
}

const pollProtocolMethods = (events: Queue.Queue<EffectAcpProtocol.AcpProtocolLogEvent>) =>
  Effect.gen(function* () {
    const methods: string[] = [];
    let polled = 0;
    let event = yield* Queue.poll(events);
    while (Option.isSome(event) && polled < 256) {
      polled += 1;
      const method = rawProtocolMethod(event.value);
      if (method !== undefined) methods.push(method);
      event = yield* Queue.poll(events);
    }
    return methods;
  });

function makeTurnInput(input: {
  readonly threadId: ThreadId;
  readonly providerThread: OrchestrationV2ProviderThread;
  readonly instanceId: ProviderInstanceId;
  readonly runtimePolicy: ProviderAdapter.ProviderAdapterV2RuntimePolicy;
  readonly now: DateTime.Utc;
  readonly ordinal?: number;
  readonly modelSelection?: ModelSelection;
  /** agent+provider marks a post-settle continuation attach (drains wakeBuffer). */
  readonly messageCreatedBy?: "user" | "agent";
  readonly messageCreationSource?: "web" | "mobile" | "mcp" | "provider" | "server";
  readonly messageText?: string;
}): ProviderAdapter.ProviderAdapterV2TurnInput {
  const ordinal = input.ordinal ?? 1;
  const suffix = `${input.threadId}:${ordinal}`;
  const modelSelection =
    input.modelSelection ?? ({ instanceId: input.instanceId, model: "default" } as const);
  return {
    appThread: {
      createdBy: "user",
      creationSource: "web",
      id: input.threadId,
      projectId: ProjectId.make(`project:${input.threadId}`),
      title: "ACP adapter test",
      providerInstanceId: input.instanceId,
      modelSelection,
      runtimeMode: "approval-required",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      activeProviderThreadId: input.providerThread.id,
      lineage: {
        parentThreadId: null,
        relationshipToParent: null,
        rootThreadId: input.threadId,
      },
      forkedFrom: null,
      createdAt: input.now,
      updatedAt: input.now,
      archivedAt: null,
      settledOverride: null,
      settledAt: null,
      lastVisitedAt: null,
      deletedAt: null,
    },
    threadId: input.threadId,
    runId: RunId.make(`run:${suffix}`),
    runOrdinal: ordinal,
    providerTurnOrdinal: ordinal,
    attemptId: RunAttemptId.make(`attempt:${suffix}`),
    rootNodeId: NodeId.make(`node:${suffix}`),
    providerThread: input.providerThread,
    message: {
      createdBy: input.messageCreatedBy ?? "user",
      creationSource: input.messageCreationSource ?? "web",
      messageId: MessageId.make(`message:${suffix}`),
      text: input.messageText ?? "test prompt",
      attachments: [],
    },
    modelSelection,
    runtimePolicy: input.runtimePolicy,
  };
}

const makeInstructionCompactionHarness = Effect.fnUntraced(function* (
  environment: Readonly<Record<string, string>>,
) {
  const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const path = yield* Path.Path;
  const selfInvocation = yield* resolveSelfInvocation();
  const mockAgentPath = yield* path.fromFileUrl(
    new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
  );
  const protocolEvents = yield* Queue.unbounded<EffectAcpProtocol.AcpProtocolLogEvent>();
  const instanceId = ProviderInstanceId.make("acp-test-instruction-compaction");
  const threadId = ThreadId.make("thread-acp-instruction-compaction");
  yield* (yield* McpProviderSessions.McpProviderSessions).set({
    environmentId: EnvironmentId.make("environment-acp-instruction-compaction"),
    threadId,
    providerSessionId: "mcp-session-acp-instruction-compaction",
    providerInstanceId: instanceId,
    endpoint: "http://127.0.0.1:43123/mcp",
    authorizationHeader: "Bearer instruction-compaction-token",
    browserToolsAvailable: true,
  });
  const adapter = yield* makeAcpAdapterV2({
    instanceId,
    flavor: {
      driver: ACP_TEST_DRIVER,
      capabilities: AcpProviderCapabilitiesV2,
      supportsCompaction: true,
      makeRuntime: makeMockRuntime({
        childProcessSpawner,
        mockAgentPath,
        protocolEvents,
        environment,
        wrapRuntime: (runtime) => ({
          ...runtime,
          // Make compaction during prompt completion deterministic at the adapter boundary.
          prompt: (payload, options) =>
            runtime.prompt(payload, options).pipe(Effect.tap(() => runtime.drainEvents)),
        }),
      }),
    },
    selfInvocation,
  });
  const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
    runtimeMode: "full-access",
    interactionMode: "default",
    cwd: process.cwd(),
  });
  const modelSelection = { instanceId, model: "default" } as const;
  const runtime = yield* adapter.openSession({
    threadId,
    providerSessionId: ProviderSessionId.make("provider-session-acp-instruction-compaction"),
    modelSelection,
    runtimePolicy,
  });
  const providerThread = yield* runtime.ensureThread({ threadId, modelSelection, runtimePolicy });
  const now = yield* DateTime.now;
  let ordinal = 0;
  return Effect.fnUntraced(function* (messageText: string, expectedStatus = "completed") {
    yield* runtime.startTurn(
      makeTurnInput({
        threadId,
        providerThread,
        instanceId,
        runtimePolicy,
        now,
        ordinal: ++ordinal,
        messageText,
      }),
    );
    const terminal = yield* runtime.events.pipe(
      Stream.filter((event) => event.type === "turn.terminal"),
      Stream.runHead,
    );
    assert.equal(Option.getOrThrow(terminal).status, expectedStatus);
    while (true) {
      const event = yield* Queue.take(protocolEvents);
      if (event.direction === "outgoing" && rawProtocolMethod(event) === "session/prompt") {
        const prompt = rawProtocolRequestParam(event, "prompt");
        const first = Array.isArray(prompt) ? prompt[0] : undefined;
        return typeof first === "object" &&
          first !== null &&
          typeof Reflect.get(first, "text") === "string"
          ? String(Reflect.get(first, "text"))
          : "";
      }
    }
  });
});

function assertReinjectedInstructions(text: string, request: string) {
  assert.include(text, "SSHCode interaction mode: Default");
  assert.include(text, "SSHCode orchestration");
  assert.include(text, `<user_request>\n${request}\n</user_request>`);
}

const runLinkedTerminal = (listed: boolean) =>
  Effect.gen(function* () {
    const path = yield* Path.Path;
    const instanceId = ProviderInstanceId.make("acp-test-terminal-linked-tool");
    const threadId = ThreadId.make("thread-acp-terminal-linked-tool");
    let notify: Parameters<
      AcpSessionRuntime.AcpSessionRuntime["Service"]["handleSessionUpdate"]
    >[0];
    let onTermination: AcpAdapterV2RuntimeInput["onTermination"];
    const adapter = yield* makeAcpAdapterV2({
      instanceId,
      selfInvocation: yield* resolveSelfInvocation(),
      flavor: {
        driver: ACP_TEST_DRIVER,
        capabilities: AcpProviderCapabilitiesV2,
        makeRuntime: makeMockRuntime({
          captureInput: (input) => {
            onTermination = input.onTermination;
          },
          childProcessSpawner: yield* ChildProcessSpawner.ChildProcessSpawner,
          mockAgentPath: yield* path.fromFileUrl(
            new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
          ),
          wrapRuntime: (runtime) => ({
            ...runtime,
            handleSessionUpdate: (handler) =>
              Effect.sync(() => {
                notify = handler;
              }).pipe(Effect.andThen(runtime.handleSessionUpdate(handler))),
            prompt: () =>
              Effect.gen(function* () {
                const send = (update: EffectAcpSchema.SessionUpdate) =>
                  notify({ sessionId: "mock-session-1", update });
                yield* send({ sessionUpdate: "state_update", state: "running" });
                yield* send({
                  sessionUpdate: "terminal_update",
                  terminalId: "term",
                  command: "npm run dev",
                });
                yield* send({
                  sessionUpdate: "tool_call_update",
                  toolCallId: "linked",
                  kind: "execute",
                  title: "Start dev server",
                  status: "completed",
                  content: [{ type: "terminal", terminalId: "term" }],
                });
                yield* send({
                  sessionUpdate: "terminal_output_chunk",
                  terminalId: "term",
                  data: Buffer.from("still running").toString("base64"),
                });
                yield* send({
                  sessionUpdate: "state_update",
                  state: "idle",
                  ...(listed ? { background: [{ type: "terminal", terminalId: "term" }] } : {}),
                  stopReason: "end_turn",
                });
                return { stopReason: "end_turn" as const };
              }),
          }),
        }),
      },
      clientTerminals: {},
    });
    const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
      runtimeMode: "full-access",
      interactionMode: "default",
      cwd: process.cwd(),
    });
    const modelSelection = { instanceId, model: "default" } as const;
    const runtime = yield* adapter.openSession({
      threadId,
      providerSessionId: ProviderSessionId.make("provider-session-acp-terminal-linked-tool"),
      modelSelection,
      runtimePolicy,
    });
    const providerThread = yield* runtime.ensureThread({
      threadId,
      modelSelection,
      runtimePolicy,
    });
    yield* runtime.startTurn(
      makeTurnInput({
        threadId,
        providerThread,
        instanceId,
        runtimePolicy,
        now: yield* DateTime.now,
        ordinal: 1,
      }),
    );
    const events = Array.from(
      yield* runtime.events.pipe(
        Stream.takeUntil((event) => event.type === "turn.terminal"),
        Stream.runCollect,
      ),
    );
    return {
      events,
      runtime,
      terminate: () => onTermination(new EffectAcpErrors.AcpProcessExitedError({ code: 19 })),
      replay: (update: EffectAcpSchema.SessionUpdate) =>
        notify({ sessionId: "mock-session-1", _meta: { isReplay: true }, update }),
      send: (update: EffectAcpSchema.SessionUpdate, sessionId = "mock-session-1") =>
        notify({ sessionId, update }),
    };
  });

/** A turn whose agent says what the test tells it to, until `finish` or `die`. */
const openScriptedTurn = Effect.gen(function* () {
  const path = yield* Path.Path;
  const instanceId = ProviderInstanceId.make("acp-test-scripted-turn");
  const threadId = ThreadId.make("thread-acp-scripted-turn");
  const promptEnds = yield* Deferred.make<EffectAcpSchema.PromptResponse>();
  const prompted = yield* Deferred.make<void>();
  let notify: Parameters<AcpSessionRuntime.AcpSessionRuntime["Service"]["handleSessionUpdate"]>[0];
  let onTermination: AcpAdapterV2RuntimeInput["onTermination"] | undefined;
  let extension: AcpAdapterV2ExtensionContext | undefined;
  const adapter = yield* makeAcpAdapterV2({
    instanceId,
    selfInvocation: yield* resolveSelfInvocation(),
    flavor: {
      driver: ACP_TEST_DRIVER,
      capabilities: AcpProviderCapabilitiesV2,
      steer: () => Effect.void,
      steerWaitsForNextReply: true,
      registerExtensions: (context) =>
        Effect.sync(() => {
          extension = context;
        }),
      makeRuntime: makeMockRuntime({
        captureInput: (input) => {
          onTermination = input.onTermination;
        },
        childProcessSpawner: yield* ChildProcessSpawner.ChildProcessSpawner,
        mockAgentPath: yield* path.fromFileUrl(
          new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
        ),
        wrapRuntime: (runtime) => ({
          ...runtime,
          handleSessionUpdate: (handler) =>
            Effect.sync(() => {
              notify = handler;
            }).pipe(Effect.andThen(runtime.handleSessionUpdate(handler))),
          prompt: () =>
            Deferred.succeed(prompted, undefined).pipe(Effect.andThen(Deferred.await(promptEnds))),
        }),
      }),
    },
  });
  const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
    runtimeMode: "full-access",
    interactionMode: "default",
    cwd: process.cwd(),
  });
  const modelSelection = { instanceId, model: "default" } as const;
  const runtime = yield* adapter.openSession({
    threadId,
    providerSessionId: ProviderSessionId.make("provider-session-acp-scripted-turn"),
    modelSelection,
    runtimePolicy,
  });
  const providerThread = yield* runtime.ensureThread({ threadId, modelSelection, runtimePolicy });
  const input = makeTurnInput({
    threadId,
    providerThread,
    instanceId,
    runtimePolicy,
    now: yield* DateTime.now,
    ordinal: 1,
  });
  const started = yield* Deferred.make<ProviderTurnId>();
  const collected = yield* runtime.events.pipe(
    Stream.tap((event) =>
      event.type === "provider_turn.updated"
        ? Deferred.succeed(started, event.providerTurn.id)
        : Effect.void,
    ),
    Stream.takeUntil((event) => event.type === "turn.terminal"),
    Stream.runCollect,
    Effect.forkScoped,
  );
  yield* runtime.startTurn(input);
  yield* Deferred.await(prompted);
  const sessionId = "mock-session-1";
  return {
    say: (text: string) =>
      notify({
        sessionId,
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } },
      }),
    steer: Effect.gen(function* () {
      yield* runtime.steerTurn({
        threadId,
        runId: input.runId,
        providerThread,
        providerTurnId: yield* Deferred.await(started),
        message: { ...input.message, messageId: MessageId.make("scripted-steer"), text: "Also." },
      });
    }),
    endReply: Effect.suspend(() => extension!.endReply({ sessionId })),
    retry: Effect.suspend(() =>
      extension!.reportProviderRetry({
        sessionId,
        failure: makeProviderFailure({ message: "Overloaded", class: "provider_error" }),
        attempt: 1,
      }),
    ),
    finish: Deferred.succeed(promptEnds, { stopReason: "end_turn" }),
    die: Effect.suspend(() =>
      onTermination!(new EffectAcpErrors.AcpProcessExitedError({ code: 19 })),
    ),
    /** The chat's steers, finished messages and ending, in order. */
    outline: Effect.map(Fiber.join(collected), (events) =>
      Array.from(events).flatMap((event) =>
        event.type === "steer.updated"
          ? [`steer ${event.status}${event.atPromptStart ? ", moved here" : ""}`]
          : event.type === "turn_item.updated" &&
              event.turnItem.type === "assistant_message" &&
              !event.turnItem.streaming
            ? [`message ${event.turnItem.text}`]
            : event.type === "turn.terminal"
              ? [`turn ${event.status}`]
              : [],
      ),
    ),
  };
});

it.live("reads a steer with the reply after the one it came in during, as a new message", () =>
  Effect.gen(function* () {
    const turn = yield* openScriptedTurn;
    yield* turn.say("First ");
    yield* turn.steer;
    yield* turn.say("reply.");
    yield* turn.endReply;
    yield* turn.say("Second reply.");
    yield* turn.endReply;
    yield* turn.finish;
    assert.deepEqual(yield* turn.outline, [
      "steer pending",
      "message First reply.",
      "steer completed, moved here",
      "message Second reply.",
      "turn completed",
    ]);
  }).pipe(Effect.provide(layerTest), Effect.scoped),
);

it.live("leaves a steer unread when the agent dies holding it, so the chat queues it again", () =>
  Effect.gen(function* () {
    const turn = yield* openScriptedTurn;
    yield* turn.say("First reply.");
    yield* turn.steer;
    yield* turn.die;
    assert.deepEqual(yield* turn.outline, ["steer pending", "message First reply.", "turn failed"]);
  }).pipe(Effect.provide(layerTest), Effect.scoped),
);

it.live("keeps a retried reply apart from the half written before it", () =>
  Effect.gen(function* () {
    const turn = yield* openScriptedTurn;
    yield* turn.say("Half a re");
    yield* turn.retry;
    yield* turn.say("The whole reply.");
    yield* turn.finish;
    assert.deepEqual(yield* turn.outline, [
      "message Half a re",
      "message The whole reply.",
      "turn completed",
    ]);
  }).pipe(Effect.provide(layerTest), Effect.scoped),
);

it.live("keeps a completed tool's status when its linked ACP terminal streams output", () =>
  Effect.gen(function* () {
    const { events, runtime } = yield* runLinkedTerminal(false);
    assert.isFalse(yield* runtime.hasPendingBackgroundWork!);
    const items = events.flatMap((event) =>
      event.type === "turn_item.updated" && event.turnItem.nativeItemRef?.nativeId === "linked"
        ? [event.turnItem]
        : [],
    );
    const last = items.at(-1);
    assert.equal(last?.type === "command_execution" ? last.output : null, "still running");
    assert.deepEqual(
      items.map((item) => item.status),
      items.map(() => "completed"),
      "terminal output must not reopen a tool the agent completed",
    );
  }).pipe(Effect.provide(layerTest), Effect.scoped),
);

it.live.each(["exit", "dropped", "stop", "process exit"] as const)(
  "keeps a listed ACP terminal pending beyond idle and clears it on %s",
  (end) =>
    Effect.gen(function* () {
      const { events, send, replay, runtime, terminate } = yield* runLinkedTerminal(true);
      const closing = events.findLast((event) => event.type === "provider_thread.updated");
      const terminal = events.at(-1);
      if (closing?.type !== "provider_thread.updated" || terminal?.type !== "turn.terminal")
        throw new Error("The terminal must follow the settling thread update.");
      assert.equal(terminal.status, "completed");
      assert.deepEqual(closing.providerThread.pendingBackgroundTasks, [
        { taskId: "term", kind: "command", description: "npm run dev" },
      ]);
      assert.isTrue(yield* runtime.hasPendingBackgroundWork!);
      const empty = { sessionUpdate: "state_update", state: "idle", background: [] } as const;
      yield* send(empty, "a-child");
      yield* replay(empty);
      assert.isTrue(yield* runtime.hasPendingBackgroundWork!);
      if (end === "exit") {
        yield* send({
          sessionUpdate: "terminal_update",
          terminalId: "term",
          exitStatus: { exitCode: 0 },
        });
      } else if (end === "stop") {
        yield* runtime.interruptTurn({
          providerThread: closing.providerThread,
          providerTurnId: terminal.providerTurnId,
          requestRuntimeRestart: true,
        });
        yield* send({ ...empty, background: [{ type: "terminal", terminalId: "late" }] });
      } else if (end === "process exit") yield* terminate();
      else yield* send(empty);
      // Even if the process finished before the terminal was ingested, keep the
      // owner subscribed until it has seen the empty update.
      assert.isTrue(yield* runtime.hasPendingBackgroundWorkForThread!(closing.providerThread));
      assert.isFalse(
        yield* runtime.hasPendingBackgroundWorkForThread!({
          ...closing.providerThread,
          id: ProviderThreadId.make("another-thread"),
        }),
      );
      const cleared = Option.getOrThrow(
        yield* runtime.events.pipe(
          Stream.filter((event) => event.type === "provider_thread.updated"),
          Stream.runHead,
        ),
      );
      if (cleared.type !== "provider_thread.updated") throw new Error("Missing final roster.");
      assert.isUndefined(cleared.sessionScoped);
      assert.equal(cleared.providerThread.status, "idle");
      assert.deepEqual(cleared.providerThread.pendingBackgroundTasks, []);
      assert.isFalse(yield* runtime.hasPendingBackgroundWorkForThread!(cleared.providerThread));
      assert.isFalse(yield* runtime.hasPendingBackgroundWork!);
    }).pipe(Effect.provide(layerTest), Effect.scoped),
);

const makeAdvertisedCompactionHarness = Effect.fnUntraced(function* (
  environment: Readonly<Record<string, string>>,
) {
  const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const path = yield* Path.Path;
  const selfInvocation = yield* resolveSelfInvocation();
  const mockAgentPath = yield* path.fromFileUrl(
    new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
  );
  const protocolEvents = yield* Queue.unbounded<EffectAcpProtocol.AcpProtocolLogEvent>();
  // Resolves after the adapter records what the agent advertised, so the refusal is deterministic.
  const commandsPublished = yield* Deferred.make<void>();
  const instanceId = ProviderInstanceId.make("acp-test-advertised-compaction");
  const threadId = ThreadId.make("thread-acp-advertised-compaction");
  const adapter = yield* makeAcpAdapterV2({
    instanceId,
    flavor: {
      driver: ACP_TEST_DRIVER,
      capabilities: AcpProviderCapabilitiesV2,
      compactViaAdvertisedCommand: true,
      onAvailableCommandsUpdate: () =>
        Deferred.succeed(commandsPublished, undefined).pipe(Effect.asVoid),
      makeRuntime: makeMockRuntime({
        childProcessSpawner,
        mockAgentPath,
        protocolEvents,
        environment,
      }),
    },
    selfInvocation,
  });
  const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
    runtimeMode: "full-access",
    interactionMode: "default",
    cwd: process.cwd(),
  });
  const modelSelection = { instanceId, model: "default" } as const;
  const runtime = yield* adapter.openSession({
    threadId,
    providerSessionId: ProviderSessionId.make("provider-session-acp-advertised-compaction"),
    modelSelection,
    runtimePolicy,
  });
  const providerThread = yield* runtime.ensureThread({ threadId, modelSelection, runtimePolicy });
  yield* Deferred.await(commandsPublished);
  const now = yield* DateTime.now;
  let ordinal = 0;
  const nextPromptTexts = () =>
    Effect.gen(function* () {
      while (true) {
        const event = yield* Queue.take(protocolEvents);
        if (event.direction === "outgoing" && rawProtocolMethod(event) === "session/prompt") {
          return rawProtocolRequestParam(event, "prompt");
        }
      }
    });
  return {
    runtime,
    compact: (otherSession = false) =>
      Effect.gen(function* () {
        const compactThread = runtime.compactThread;
        assert.isDefined(compactThread, "compactThread must be wired for compactCommand");
        return yield* Effect.exit(
          compactThread!(
            makeTurnInput({
              threadId,
              providerThread: otherSession
                ? {
                    ...providerThread,
                    nativeThreadRef: {
                      driver: ACP_TEST_DRIVER,
                      nativeId: "other-session",
                      strength: "strong",
                    },
                  }
                : { ...providerThread, contextUsage: { usedTokens: 1234 } },
              instanceId,
              runtimePolicy,
              now,
              ordinal: ++ordinal,
              messageText: "Compact the conversation.",
            }),
          ),
        );
      }),
    nextPromptTexts,
  };
});

describe("AcpAdapterV2", () => {
  it.live("reports per-turn usage unavailable on a continuation turn that never prompts", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const instanceId = ProviderInstanceId.make("acp-test-usage-continuation");
      const threadId = ThreadId.make("thread-acp-usage-continuation");
      let promptOrdinal = 0;
      const promptUsages = [
        { inputTokens: 60, outputTokens: 15, totalTokens: 75 },
        { inputTokens: 130, outputTokens: 30, totalTokens: 160 },
      ];
      const adapter = yield* makeAcpAdapterV2({
        instanceId,
        selfInvocation: yield* resolveSelfInvocation(),
        continuationRequests: { offer: () => Effect.void },
        flavor: {
          driver: ACP_TEST_DRIVER,
          capabilities: AcpProviderCapabilitiesV2,
          reportsPerTurnPromptUsage: true,
          enablePostSettleContinuation: true,
          makeRuntime: makeMockRuntime({
            childProcessSpawner: yield* ChildProcessSpawner.ChildProcessSpawner,
            mockAgentPath: yield* path.fromFileUrl(
              new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
            ),
            wrapRuntime: (runtime) => ({
              ...runtime,
              prompt: (input) => {
                promptOrdinal += 1;
                const usage = promptUsages[promptOrdinal - 1];
                if (usage === undefined) return Effect.die("Unexpected prompt");
                return runtime
                  .prompt(input)
                  .pipe(Effect.as({ stopReason: "end_turn" as const, usage }));
              },
            }),
          }),
        },
      });
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const modelSelection = { instanceId, model: "default" } as const;
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-acp-usage-continuation"),
        modelSelection,
        runtimePolicy,
      });
      const providerThread = yield* runtime.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy,
      });
      const now = yield* DateTime.now;
      const completedUsage = (ordinal: number) =>
        Effect.gen(function* () {
          yield* runtime.startTurn(
            makeTurnInput({ threadId, providerThread, instanceId, runtimePolicy, now, ordinal }),
          );
          const events = Array.from(
            yield* runtime.events.pipe(
              Stream.takeUntil((event) => event.type === "turn.terminal"),
              Stream.runCollect,
            ),
          );
          const completed = events.find(
            (event) =>
              event.type === "provider_turn.updated" && event.providerTurn.status === "completed",
          );
          return completed?.type === "provider_turn.updated"
            ? completed.providerTurn.turnTokenUsage
            : null;
        });
      assert.deepEqual(yield* completedUsage(1), {
        usageScope: "main_agent",
        usageStatus: "complete",
        hasSubagents: false,
        inputTokens: 60,
        outputTokens: 15,
      });
      // Continuation attach: drains wake traffic and finalizes without ever
      // dispatching session/prompt, so it must report unavailable usage.
      yield* runtime.startTurn(
        makeTurnInput({
          threadId,
          providerThread,
          instanceId,
          runtimePolicy,
          now,
          ordinal: 2,
          messageCreatedBy: "agent",
          messageCreationSource: "provider",
          messageText: "Background task completed.",
        }),
      );
      const continuationEvents = Array.from(
        yield* runtime.events.pipe(
          Stream.takeUntil((event) => event.type === "turn.terminal"),
          Stream.runCollect,
        ),
      );
      const continuation = continuationEvents.find(
        (event) =>
          event.type === "provider_turn.updated" && event.providerTurn.status === "completed",
      );
      assert.deepEqual(
        continuation?.type === "provider_turn.updated"
          ? continuation.providerTurn.turnTokenUsage
          : null,
        { usageScope: "main_agent", usageStatus: "unavailable", hasSubagents: false },
      );
      // The continuation must not disturb the next real prompt's sample.
      assert.deepEqual(yield* completedUsage(3), {
        usageScope: "main_agent",
        usageStatus: "complete",
        hasSubagents: false,
        inputTokens: 130,
        outputTokens: 30,
      });
      assert.equal(promptOrdinal, 2, "continuation turn must not dispatch session/prompt");
    }).pipe(Effect.provide(layerTest), Effect.scoped),
  );
  it.live("retains returned usage when Stop finalizes before the prompt callback", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const instanceId = ProviderInstanceId.make("acp-test-prompt-usage-stop");
      const threadId = ThreadId.make("thread-acp-prompt-usage-stop");
      const wireSettled = yield* Deferred.make<void>();
      const releaseCompletion = yield* Deferred.make<void>();
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const adapter = yield* makeAcpAdapterV2({
        instanceId,
        selfInvocation: yield* resolveSelfInvocation(),
        testHooks: {
          afterPromptWireSettled: () =>
            Deferred.succeed(wireSettled, undefined).pipe(
              Effect.andThen(Deferred.await(releaseCompletion)),
            ),
        },
        flavor: {
          driver: ACP_TEST_DRIVER,
          capabilities: AcpProviderCapabilitiesV2,
          reportsPerTurnPromptUsage: true,
          preserveRuntimeOnSettledInterrupt: true,
          makeRuntime: makeMockRuntime({
            childProcessSpawner: yield* ChildProcessSpawner.ChildProcessSpawner,
            mockAgentPath: yield* path.fromFileUrl(
              new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
            ),
            wrapRuntime: (runtime) => ({
              ...runtime,
              prompt: (input) =>
                runtime.prompt(input).pipe(
                  Effect.as({
                    stopReason: "end_turn" as const,
                    usage: { inputTokens: 60, outputTokens: 15, totalTokens: 75 },
                  }),
                ),
            }),
          }),
        },
      });
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const modelSelection = { instanceId, model: "default" } as const;
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-acp-prompt-usage-stop"),
        modelSelection,
        runtimePolicy,
      });
      const providerThread = yield* runtime.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy,
      });
      yield* runtime.startTurn(
        makeTurnInput({
          threadId,
          providerThread,
          instanceId,
          runtimePolicy,
          now: yield* DateTime.now,
        }),
      );
      yield* Deferred.await(wireSettled);
      const providerTurnId = idAllocator.derive.providerTurn({
        driver: ACP_TEST_DRIVER,
        nativeTurnId: acpScopedNativeId(instanceId, "mock-session-1:turn:1"),
      });
      yield* runtime.interruptTurn({ providerThread, providerTurnId });
      const completed = Array.from(
        yield* runtime.events.pipe(
          Stream.takeUntil((event) => event.type === "turn.terminal"),
          Stream.runCollect,
        ),
      ).find(
        (event) =>
          event.type === "provider_turn.updated" && event.providerTurn.status === "interrupted",
      );
      assert.deepEqual(
        completed?.type === "provider_turn.updated" ? completed.providerTurn.turnTokenUsage : null,
        {
          usageScope: "main_agent",
          usageStatus: "partial",
          hasSubagents: false,
          inputTokens: 60,
          outputTokens: 15,
        },
      );
      yield* Deferred.succeed(releaseCompletion, undefined);
    }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  it.live("drops a late prompt response that lands after the turn finalized", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const instanceId = ProviderInstanceId.make("acp-test-prompt-usage-late");
      const threadId = ThreadId.make("thread-acp-prompt-usage-late");
      const dispatched = yield* Deferred.make<void>();
      const gate = yield* Deferred.make<void>();
      const wireSettled = yield* Deferred.make<void>();
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const adapter = yield* makeAcpAdapterV2({
        instanceId,
        selfInvocation: yield* resolveSelfInvocation(),
        testHooks: {
          afterPromptWireSettled: () =>
            Deferred.succeed(wireSettled, undefined).pipe(Effect.asVoid),
        },
        flavor: {
          driver: ACP_TEST_DRIVER,
          capabilities: AcpProviderCapabilitiesV2,
          reportsPerTurnPromptUsage: true,
          terminateRuntimeProcessGroupOnInterrupt: true,
          makeRuntime: makeMockRuntime({
            childProcessSpawner: yield* ChildProcessSpawner.ChildProcessSpawner,
            mockAgentPath: yield* path.fromFileUrl(
              new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
            ),
            ownDetachedProcessGroup: true,
            processGroupTerminationGrace: 0,
            wrapRuntime: (runtime) => ({
              ...runtime,
              // The response only leaves the agent after the turn has been
              // force stopped and finalized: teardown does not interrupt this fiber.
              prompt: () =>
                Deferred.succeed(dispatched, undefined).pipe(
                  Effect.andThen(Deferred.await(gate)),
                  Effect.andThen(
                    Effect.succeed({
                      stopReason: "cancelled" as const,
                      usage: { inputTokens: 60, outputTokens: 15, totalTokens: 75 },
                    }),
                  ),
                ),
            }),
          }),
        },
      });
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const modelSelection = { instanceId, model: "default" } as const;
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-acp-prompt-usage-late"),
        modelSelection,
        runtimePolicy,
      });
      const providerThread = yield* runtime.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy,
      });
      let stopCollector = false;
      const events: Array<Record<string, unknown>> = [];
      const usageRecorded = yield* Deferred.make<void>();
      const collector = yield* Stream.runForEach(
        runtime.events.pipe(Stream.takeUntil(() => stopCollector)),
        (event) =>
          Effect.suspend(() => {
            const record = event as Record<string, unknown>;
            events.push(record);
            return record.type === "provider_turn.updated" &&
              (record.providerTurn as Record<string, unknown>).turnTokenUsage !== undefined
              ? Deferred.succeed(usageRecorded, undefined)
              : Effect.void;
          }),
      ).pipe(Effect.forkScoped);
      yield* runtime.startTurn(
        makeTurnInput({
          threadId,
          providerThread,
          instanceId,
          runtimePolicy,
          now: yield* DateTime.now,
          messageText: "Say hi.",
        }),
      );
      yield* Deferred.await(dispatched);
      const providerTurnId = idAllocator.derive.providerTurn({
        driver: ACP_TEST_DRIVER,
        nativeTurnId: acpScopedNativeId(instanceId, "mock-session-1:turn:1"),
      });
      // Force stop finalizes the turn without waiting for the gated prompt response.
      yield* runtime.interruptTurn({
        providerThread,
        providerTurnId,
        requestRuntimeRestart: true,
      });
      yield* Deferred.await(usageRecorded);
      const usageAt = () => {
        const turns = events.filter(
          (event) =>
            event.type === "provider_turn.updated" &&
            (event.providerTurn as Record<string, unknown>).turnTokenUsage !== undefined,
        );
        const last = turns[turns.length - 1] as
          | { providerTurn: Record<string, unknown> }
          | undefined;
        return last?.providerTurn.turnTokenUsage as Record<string, unknown>;
      };
      assert.deepEqual(usageAt(), {
        usageScope: "main_agent",
        usageStatus: "unavailable",
        hasSubagents: false,
      });
      // The response lands now; the finalized turn must not adopt its counters.
      yield* Deferred.succeed(gate, undefined);
      yield* Deferred.await(wireSettled);
      assert.deepEqual(usageAt(), {
        usageScope: "main_agent",
        usageStatus: "unavailable",
        hasSubagents: false,
      });
      stopCollector = true;
      yield* Fiber.interrupt(collector);
    }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  it.live("passes per-turn usage samples through", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const instanceId = ProviderInstanceId.make("acp-test-per-turn-usage");
      const threadId = ThreadId.make("thread-acp-per-turn-usage");
      let promptOrdinal = 0;
      // Fixture shaped after the live glm-acp-agent probe: three sequential
      // prompts whose inputTokens grow by tens, not by a context per turn.
      // GLM never sends cachedWriteTokens; those values are added here to
      // exercise the clamp path.
      const promptUsages = [
        {
          inputTokens: 2432,
          outputTokens: 3,
          totalTokens: 2435,
          cachedReadTokens: 1024,
          cachedWriteTokens: 64,
          thoughtTokens: 2,
        },
        {
          inputTokens: 2453,
          outputTokens: 4,
          totalTokens: 2457,
          cachedReadTokens: 1045,
          cachedWriteTokens: 85,
          thoughtTokens: 3,
        },
        {
          inputTokens: 2475,
          outputTokens: 25,
          totalTokens: 2500,
          cachedReadTokens: 1067,
          cachedWriteTokens: 107,
          thoughtTokens: 20,
        },
      ];
      const adapter = yield* makeAcpAdapterV2({
        instanceId,
        selfInvocation: yield* resolveSelfInvocation(),
        flavor: {
          driver: ACP_TEST_DRIVER,
          capabilities: AcpProviderCapabilitiesV2,
          reportsPerTurnPromptUsage: true,
          makeRuntime: makeMockRuntime({
            childProcessSpawner: yield* ChildProcessSpawner.ChildProcessSpawner,
            mockAgentPath: yield* path.fromFileUrl(
              new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
            ),
            wrapRuntime: (runtime) => ({
              ...runtime,
              prompt: (input) => {
                const usage = promptUsages[promptOrdinal++];
                if (usage === undefined) return Effect.die("Unexpected prompt");
                return runtime
                  .prompt(input)
                  .pipe(Effect.as({ stopReason: "end_turn" as const, usage }));
              },
            }),
          }),
        },
      });
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const modelSelection = { instanceId, model: "default" } as const;
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-acp-per-turn-usage"),
        modelSelection,
        runtimePolicy,
      });
      const providerThread = yield* runtime.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy,
      });
      const now = yield* DateTime.now;
      for (const [index, sample] of promptUsages.entries()) {
        yield* runtime.startTurn(
          makeTurnInput({
            threadId,
            providerThread,
            instanceId,
            runtimePolicy,
            now,
            ordinal: index + 1,
          }),
        );
        const events = Array.from(
          yield* runtime.events.pipe(
            Stream.takeUntil((event) => event.type === "turn.terminal"),
            Stream.runCollect,
          ),
        );
        const completed = events.find(
          (event) =>
            event.type === "provider_turn.updated" && event.providerTurn.status === "completed",
        );
        // Per-turn: each response's own sample maps straight onto its turn.
        assert.deepEqual(
          completed?.type === "provider_turn.updated"
            ? completed.providerTurn.turnTokenUsage
            : null,
          {
            usageScope: "main_agent",
            usageStatus: "complete",
            hasSubagents: false,
            inputTokens: sample.inputTokens,
            outputTokens: sample.outputTokens,
            cachedInputTokens: sample.cachedReadTokens,
            cacheCreationTokens: sample.cachedWriteTokens,
            reasoningTokens: sample.thoughtTokens,
          },
        );
      }
    }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  it.live("clamps per-turn subsets that exceed their parent counters", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const instanceId = ProviderInstanceId.make("acp-test-per-turn-clamp");
      const threadId = ThreadId.make("thread-acp-per-turn-clamp");
      const adapter = yield* makeAcpAdapterV2({
        instanceId,
        selfInvocation: yield* resolveSelfInvocation(),
        flavor: {
          driver: ACP_TEST_DRIVER,
          capabilities: AcpProviderCapabilitiesV2,
          reportsPerTurnPromptUsage: true,
          makeRuntime: makeMockRuntime({
            childProcessSpawner: yield* ChildProcessSpawner.ChildProcessSpawner,
            mockAgentPath: yield* path.fromFileUrl(
              new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
            ),
            wrapRuntime: (runtime) => ({
              ...runtime,
              prompt: (input) =>
                runtime.prompt(input).pipe(
                  Effect.as({
                    stopReason: "end_turn" as const,
                    usage: {
                      inputTokens: 100,
                      outputTokens: 10,
                      totalTokens: 110,
                      cachedReadTokens: 150,
                      cachedWriteTokens: 120,
                      thoughtTokens: 30,
                    },
                  }),
                ),
            }),
          }),
        },
      });
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const modelSelection = { instanceId, model: "default" } as const;
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-acp-per-turn-clamp"),
        modelSelection,
        runtimePolicy,
      });
      const providerThread = yield* runtime.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy,
      });
      yield* runtime.startTurn(
        makeTurnInput({
          threadId,
          providerThread,
          instanceId,
          runtimePolicy,
          now: yield* DateTime.now,
        }),
      );
      const events = Array.from(
        yield* runtime.events.pipe(
          Stream.takeUntil((event) => event.type === "turn.terminal"),
          Stream.runCollect,
        ),
      );
      const completed = events.find(
        (event) =>
          event.type === "provider_turn.updated" && event.providerTurn.status === "completed",
      );
      // TurnTokenUsage contract: input includes cache read + write and
      // reasoning is a subset of output. Reads clamp to input, writes clamp
      // to what reads leave of it (100 - 100 = 0 here).
      assert.deepEqual(
        completed?.type === "provider_turn.updated" ? completed.providerTurn.turnTokenUsage : null,
        {
          usageScope: "main_agent",
          usageStatus: "complete",
          hasSubagents: false,
          inputTokens: 100,
          outputTokens: 10,
          cachedInputTokens: 100,
          cacheCreationTokens: 0,
          reasoningTokens: 10,
        },
      );
    }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  it.live("reports per-turn usage unavailable when the agent omits usage", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const instanceId = ProviderInstanceId.make("acp-test-per-turn-missing");
      const threadId = ThreadId.make("thread-acp-per-turn-missing");
      const adapter = yield* makeAcpAdapterV2({
        instanceId,
        selfInvocation: yield* resolveSelfInvocation(),
        flavor: {
          driver: ACP_TEST_DRIVER,
          capabilities: AcpProviderCapabilitiesV2,
          reportsPerTurnPromptUsage: true,
          makeRuntime: makeMockRuntime({
            childProcessSpawner: yield* ChildProcessSpawner.ChildProcessSpawner,
            mockAgentPath: yield* path.fromFileUrl(
              new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
            ),
            wrapRuntime: (runtime) => ({
              ...runtime,
              prompt: (input) =>
                runtime.prompt(input).pipe(Effect.as({ stopReason: "end_turn" as const })),
            }),
          }),
        },
      });
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const modelSelection = { instanceId, model: "default" } as const;
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-acp-per-turn-missing"),
        modelSelection,
        runtimePolicy,
      });
      const providerThread = yield* runtime.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy,
      });
      yield* runtime.startTurn(
        makeTurnInput({
          threadId,
          providerThread,
          instanceId,
          runtimePolicy,
          now: yield* DateTime.now,
        }),
      );
      const events = Array.from(
        yield* runtime.events.pipe(
          Stream.takeUntil((event) => event.type === "turn.terminal"),
          Stream.runCollect,
        ),
      );
      const completed = events.find(
        (event) =>
          event.type === "provider_turn.updated" && event.providerTurn.status === "completed",
      );
      assert.deepEqual(
        completed?.type === "provider_turn.updated" ? completed.providerTurn.turnTokenUsage : null,
        { usageScope: "main_agent", usageStatus: "unavailable", hasSubagents: false },
      );
    }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  it.live("keeps usage unavailable for undeclared agents even when they report usage", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const instanceId = ProviderInstanceId.make("acp-test-usage-undeclared");
      const threadId = ThreadId.make("thread-acp-usage-undeclared");
      const adapter = yield* makeAcpAdapterV2({
        instanceId,
        selfInvocation: yield* resolveSelfInvocation(),
        flavor: {
          driver: ACP_TEST_DRIVER,
          capabilities: AcpProviderCapabilitiesV2,
          makeRuntime: makeMockRuntime({
            childProcessSpawner: yield* ChildProcessSpawner.ChildProcessSpawner,
            mockAgentPath: yield* path.fromFileUrl(
              new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
            ),
            wrapRuntime: (runtime) => ({
              ...runtime,
              prompt: (input) =>
                runtime.prompt(input).pipe(
                  Effect.as({
                    stopReason: "end_turn" as const,
                    usage: { inputTokens: 60, outputTokens: 15, totalTokens: 75 },
                  }),
                ),
            }),
          }),
        },
      });
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const modelSelection = { instanceId, model: "default" } as const;
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-acp-usage-undeclared"),
        modelSelection,
        runtimePolicy,
      });
      const providerThread = yield* runtime.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy,
      });
      const now = yield* DateTime.now;
      for (const ordinal of [1, 2]) {
        yield* runtime.startTurn(
          makeTurnInput({ threadId, providerThread, instanceId, runtimePolicy, now, ordinal }),
        );
        const events = Array.from(
          yield* runtime.events.pipe(
            Stream.takeUntil((event) => event.type === "turn.terminal"),
            Stream.runCollect,
          ),
        );
        const completed = events.find(
          (event) =>
            event.type === "provider_turn.updated" && event.providerTurn.status === "completed",
        );
        // Usage semantics are unverified for an undeclared agent, so its
        // counters are never trusted, on any turn.
        assert.deepEqual(
          completed?.type === "provider_turn.updated"
            ? completed.providerTurn.turnTokenUsage
            : null,
          { usageScope: "main_agent", usageStatus: "unavailable", hasSubagents: false },
        );
      }
    }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  it.live.each(["before", "after"] as const)(
    "reconciles a full prompt echo %s acknowledgment without repeating instructions",
    (ordering) =>
      Effect.gen(function* () {
        const instanceId = ProviderInstanceId.make(`acp-echo-${ordering}`);
        const threadId = ThreadId.make(`thread-acp-echo-${ordering}`);
        type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
        let update: Parameters<RuntimeService["handleSessionUpdate"]>[0] | undefined;
        const prompts: Array<ReadonlyArray<EffectAcpSchema.ContentBlock>> = [];
        const path = yield* Path.Path;
        const adapter = yield* makeAcpAdapterV2({
          instanceId,
          selfInvocation: yield* resolveSelfInvocation(),
          flavor: {
            driver: ACP_TEST_DRIVER,
            capabilities: AcpProviderCapabilitiesV2,
            makeRuntime: makeMockRuntime({
              childProcessSpawner: yield* ChildProcessSpawner.ChildProcessSpawner,
              mockAgentPath: yield* path.fromFileUrl(
                new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
              ),
              wrapRuntime: (runtime) => ({
                ...runtime,
                handleSessionUpdate: (handler) => {
                  update = handler;
                  return runtime.handleSessionUpdate(handler);
                },
                prompt: (request) =>
                  Effect.gen(function* () {
                    prompts.push(request.prompt);
                    const notify = (
                      messageId: string,
                      content: ReadonlyArray<EffectAcpSchema.ContentBlock>,
                    ) =>
                      update!({
                        sessionId: "mock-session-1",
                        update: { sessionUpdate: "user_message", messageId, content },
                      });
                    yield* notify("different-blocks", [
                      { type: "text", text: "" },
                      ...request.prompt,
                    ]);
                    if (ordering === "before")
                      yield* notify("echo", structuredClone(request.prompt));
                    const result = yield* runtime.prompt(request);
                    if (ordering === "after")
                      yield* notify("echo", structuredClone(request.prompt));
                    yield* update!({
                      sessionId: "mock-session-1",
                      update: {
                        sessionUpdate: "user_message_chunk",
                        messageId: "echo",
                        content: { type: "text", text: "updated echo" },
                      },
                    });
                    yield* notify("echo", [{ type: "text", text: "updated echo" }]);
                    yield* notify("second-id", structuredClone(request.prompt));
                    yield* notify("unmatched", [{ type: "text", text: "Continue the review." }]);
                    return result;
                  }),
              }),
            }),
          },
        });
        const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: process.cwd(),
        });
        const modelSelection = { instanceId, model: "default" } as const;
        const runtime = yield* adapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make(`session-echo-${ordering}`),
          modelSelection,
          runtimePolicy,
        });
        const providerThread = yield* runtime.ensureThread({
          threadId,
          modelSelection,
          runtimePolicy,
        });
        for (const ordinal of [1, 2]) {
          yield* runtime.startTurn(
            makeTurnInput({
              threadId,
              providerThread,
              instanceId,
              runtimePolicy,
              now: yield* DateTime.now,
              ordinal,
            }),
          );
          const events = yield* runtime.events.pipe(
            Stream.takeUntil((event) => event.type === "turn.terminal"),
            Stream.runCollect,
          );
          const messages = events.flatMap((event) =>
            event.type === "message.updated" && event.message.role === "user"
              ? [event.message]
              : [],
          );
          const items = events.flatMap((event) =>
            event.type === "turn_item.updated" && event.turnItem.type === "user_message"
              ? [event.turnItem]
              : [],
          );
          assert.equal(new Set(messages.map((message) => message.id)).size, 3);
          assert.equal(new Set(items.map((item) => item.id)).size, 3);
          for (const id of ["different-blocks", "second-id", "unmatched"]) {
            assert.isTrue(
              items.some((item) => item.nativeItemRef?.nativeId?.endsWith(`:user:message:${id}`)),
              `${id} remains visible`,
            );
          }
          assert.isFalse(messages.some((message) => message.text === "updated echo"));
        }
        assert.deepEqual(prompts[1], [{ type: "text", text: "test prompt" }]);
      }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  it.effect("closes the ACP runtime when the agent never answers session/close", () =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const path = yield* Path.Path;
      const selfInvocation = yield* resolveSelfInvocation();
      const mockAgentPath = yield* path.fromFileUrl(
        new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
      );
      const protocolEvents = yield* Queue.bounded<EffectAcpProtocol.AcpProtocolLogEvent>(256);
      const makeRuntime = makeMockRuntime({
        childProcessSpawner,
        mockAgentPath,
        protocolEvents,
        environment: { T3_ACP_HANG_CLOSE_SESSION: "1" },
      });
      let runtimeClosed = false;
      const instanceId = ProviderInstanceId.make("acp-test");
      const adapter = yield* makeAcpAdapterV2({
        instanceId,
        flavor: {
          driver: ACP_TEST_DRIVER,
          capabilities: AcpProviderCapabilitiesV2,
          makeRuntime: (runtimeInput) =>
            Effect.addFinalizer(() =>
              Effect.sync(() => {
                runtimeClosed = true;
              }),
            ).pipe(Effect.andThen(makeRuntime(runtimeInput))),
        },
        selfInvocation,
      });
      const sessionScope = yield* Scope.make();
      yield* adapter
        .openSession({
          threadId: ThreadId.make("thread-acp-unanswered-close"),
          providerSessionId: ProviderSessionId.make("provider-session-acp-unanswered-close"),
          modelSelection: { instanceId, model: "default" },
          runtimePolicy: ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
            runtimeMode: "full-access",
            interactionMode: "default",
            cwd: process.cwd(),
          }),
        })
        .pipe(Effect.provideService(Scope.Scope, sessionScope));
      const closing = yield* Scope.close(sessionScope, Exit.void).pipe(Effect.forkDetach);
      yield* Stream.fromQueue(protocolEvents).pipe(
        Stream.filter(
          (event) => event.direction === "outgoing" && rawProtocolMethod(event) === "session/close",
        ),
        Stream.runHead,
      );
      yield* TestClock.adjust("10 seconds");
      const closed = yield* Fiber.await(closing).pipe(
        Effect.timeoutOption("5 seconds"),
        TestClock.withLive,
      );
      assert.isTrue(Option.isSome(closed));
      assert.isTrue(runtimeClosed);
    }).pipe(Effect.provide(layerTest)),
  );

  it.live("replaces streamed root tool output with a later content list", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const instanceId = ProviderInstanceId.make("acp-test-root-content-replace");
      const threadId = ThreadId.make("thread-acp-root-content-replace");
      let notify: Parameters<
        AcpSessionRuntime.AcpSessionRuntime["Service"]["handleSessionUpdate"]
      >[0];
      const text = (value: string) => [
        { type: "content" as const, content: { type: "text" as const, text: value } },
      ];
      const adapter = yield* makeAcpAdapterV2({
        instanceId,
        selfInvocation: yield* resolveSelfInvocation(),
        flavor: {
          driver: ACP_TEST_DRIVER,
          capabilities: AcpProviderCapabilitiesV2,
          makeRuntime: makeMockRuntime({
            childProcessSpawner: yield* ChildProcessSpawner.ChildProcessSpawner,
            mockAgentPath: yield* path.fromFileUrl(
              new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
            ),
            wrapRuntime: (runtime) => ({
              ...runtime,
              handleSessionUpdate: (handler) =>
                Effect.sync(() => {
                  notify = handler;
                }).pipe(Effect.andThen(runtime.handleSessionUpdate(handler))),
              prompt: () =>
                Effect.gen(function* () {
                  const send = (update: EffectAcpSchema.SessionUpdate) =>
                    notify({ sessionId: "mock-session-1", update });
                  yield* send({ sessionUpdate: "state_update", state: "running" });
                  yield* send({
                    sessionUpdate: "tool_call_update",
                    toolCallId: "root-tool",
                    title: "Stream",
                    kind: "other",
                    status: "in_progress",
                    content: text("one"),
                  });
                  yield* send({
                    sessionUpdate: "tool_call_content_chunk",
                    toolCallId: "root-tool",
                    content: { type: "content", content: { type: "text", text: "two" } },
                  });
                  yield* send({
                    sessionUpdate: "tool_call_update",
                    toolCallId: "root-tool",
                    status: "completed",
                    content: text("replacement"),
                  });
                  yield* send({
                    sessionUpdate: "tool_call_content_chunk",
                    toolCallId: "root-tool",
                    content: { type: "content", content: { type: "text", text: "-more" } },
                  });
                  yield* send({
                    sessionUpdate: "tool_call_content_chunk",
                    toolCallId: "root-tool",
                    content: {
                      type: "diff",
                      changes: [{ operation: "add", path: "/a.txt" }],
                      patch: { format: "git_patch", text: "PATCH" },
                    },
                  });
                  yield* send({
                    sessionUpdate: "state_update",
                    state: "idle",
                    stopReason: "end_turn",
                  });
                  return { stopReason: "end_turn" as const };
                }),
            }),
          }),
        },
      });
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const modelSelection = { instanceId, model: "default" } as const;
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-acp-root-content-replace"),
        modelSelection,
        runtimePolicy,
      });
      const providerThread = yield* runtime.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy,
      });
      yield* runtime.startTurn(
        makeTurnInput({
          threadId,
          providerThread,
          instanceId,
          runtimePolicy,
          now: yield* DateTime.now,
        }),
      );
      const outputs = Array.from(
        yield* runtime.events.pipe(
          Stream.takeUntil((event) => event.type === "turn.terminal"),
          Stream.runCollect,
        ),
      ).flatMap((event) =>
        event.type === "turn_item.updated" &&
        event.turnItem.nativeItemRef?.nativeId === "root-tool" &&
        "output" in event.turnItem
          ? [event.turnItem.output]
          : [],
      );
      assert.deepEqual(outputs, [
        text("one"),
        text("onetwo"),
        text("replacement"),
        text("replacement-more"),
        { type: "Text", text: "replacement-morePATCH" },
      ]);
    }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  it.live(
    "retains streamed child tool output, including a chunk buffered before the child exists",
    () =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const instanceId = ProviderInstanceId.make("acp-test-child-tool-chunks");
        const threadId = ThreadId.make("thread-acp-child-tool-chunks");
        let notify: Parameters<
          AcpSessionRuntime.AcpSessionRuntime["Service"]["handleSessionUpdate"]
        >[0];
        const adapter = yield* makeAcpAdapterV2({
          instanceId,
          selfInvocation: yield* resolveSelfInvocation(),
          flavor: {
            driver: ACP_TEST_DRIVER,
            capabilities: AcpProviderCapabilitiesV2,
            extractSubagentUpdate: (toolCall) =>
              toolCall.toolCallId === "spawn"
                ? {
                    nativeTaskId: "child-1",
                    prompt: "Review",
                    title: "Review",
                    model: null,
                    status: "running",
                    childSessionId: "child-1",
                    result: null,
                  }
                : undefined,
            makeRuntime: makeMockRuntime({
              childProcessSpawner: yield* ChildProcessSpawner.ChildProcessSpawner,
              mockAgentPath: yield* path.fromFileUrl(
                new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
              ),
              wrapRuntime: (runtime) => ({
                ...runtime,
                handleSessionUpdate: (handler) =>
                  Effect.sync(() => {
                    notify = handler;
                  }).pipe(Effect.andThen(runtime.handleSessionUpdate(handler))),
                prompt: () =>
                  Effect.gen(function* () {
                    const send = (sessionId: string, update: EffectAcpSchema.SessionUpdate) =>
                      notify({ sessionId, update });
                    yield* send("mock-session-1", {
                      sessionUpdate: "state_update",
                      state: "running",
                    });
                    yield* send("child-1", {
                      sessionUpdate: "tool_call_content_chunk",
                      toolCallId: "early-tool",
                      content: { type: "content", content: { type: "text", text: "early" } },
                    });
                    yield* send("mock-session-1", {
                      sessionUpdate: "tool_call",
                      toolCallId: "spawn",
                      title: "Review",
                      kind: "other",
                      status: "in_progress",
                    });
                    yield* send("child-1", {
                      sessionUpdate: "tool_call_update",
                      toolCallId: "shared-tool",
                      title: "Read package",
                      kind: "execute",
                      status: "in_progress",
                      rawInput: { command: "cat package.json" },
                      content: [{ type: "content", content: { type: "text", text: "one" } }],
                    });
                    yield* send("child-1", {
                      sessionUpdate: "tool_call_content_chunk",
                      toolCallId: "shared-tool",
                      content: { type: "content", content: { type: "text", text: "two" } },
                    });
                    yield* send("child-1", {
                      sessionUpdate: "tool_call_update",
                      toolCallId: "shared-tool",
                      status: "completed",
                    });
                    yield* send("child-1", {
                      sessionUpdate: "tool_call_update",
                      toolCallId: "shared-tool",
                      content: [
                        { type: "content", content: { type: "text", text: "replacement" } },
                      ],
                    });
                    yield* send("mock-session-1", {
                      sessionUpdate: "state_update",
                      state: "idle",
                      stopReason: "end_turn",
                    });
                    return { stopReason: "end_turn" as const };
                  }),
              }),
            }),
          },
        });
        const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: process.cwd(),
        });
        const modelSelection = { instanceId, model: "default" } as const;
        const runtime = yield* adapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make("provider-session-acp-child-tool-chunks"),
          modelSelection,
          runtimePolicy,
        });
        const providerThread = yield* runtime.ensureThread({
          threadId,
          modelSelection,
          runtimePolicy,
        });
        yield* runtime.startTurn(
          makeTurnInput({
            threadId,
            providerThread,
            instanceId,
            runtimePolicy,
            now: yield* DateTime.now,
          }),
        );
        const events = Array.from(
          yield* runtime.events.pipe(
            Stream.takeUntil((event) => event.type === "turn.terminal"),
            Stream.runCollect,
          ),
        );
        const child = events.find((event) => event.type === "subagent.updated");
        if (child?.type !== "subagent.updated") {
          return yield* Effect.die("Missing child");
        }
        const childTools = events.flatMap((event) =>
          event.type === "turn_item.updated" &&
          event.turnItem.type === "dynamic_tool" &&
          event.turnItem.threadId === child.subagent.childThreadId
            ? [event.turnItem]
            : [],
        );
        const shared = childTools.filter(
          (item) => item.nativeItemRef?.nativeId === "child-1:tool:shared-tool",
        );
        assert.deepEqual(
          shared.map((item) => item.output),
          [
            [{ type: "content", content: { type: "text", text: "one" } }],
            [{ type: "content", content: { type: "text", text: "onetwo" } }],
            [{ type: "content", content: { type: "text", text: "onetwo" } }],
            [{ type: "content", content: { type: "text", text: "replacement" } }],
          ],
        );
        assert.deepEqual(shared.at(-1)?.input, { command: "cat package.json" });
        assert.equal(shared.at(-1)?.status, "completed");
        const early = childTools.filter(
          (item) => item.nativeItemRef?.nativeId === "child-1:tool:early-tool",
        );
        assert.deepEqual(early.at(-1)?.output, [
          { type: "content", content: { type: "text", text: "early" } },
        ]);
      }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  it.live.each(["details", "none"] as const)(
    "fails the turn on an ACP v2 idle error with %s, settles its open tool, and accepts the next prompt",
    (details) =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const instanceId = ProviderInstanceId.make(`idle-error-${details}`);
        const threadId = ThreadId.make(`thread-idle-error-${details}`);
        const childSessionId = "mock-child-session-idle-error";
        let completeChild:
          | ((sessionId: string) => Effect.Effect<void, EffectAcpErrors.AcpError>)
          | undefined;
        const adapter = yield* makeAcpAdapterV2({
          instanceId,
          selfInvocation: yield* resolveSelfInvocation(),
          flavor: {
            driver: ACP_TEST_DRIVER,
            capabilities: AcpProviderCapabilitiesV2,
            extractBackgroundTaskId: (toolCall) =>
              toolCall.toolCallId === "tool-call-idle-error-monitor"
                ? "idle-error-monitor"
                : undefined,
            extractSubagentUpdate: (toolCall) =>
              toolCall.toolCallId === "tool-call-idle-error-subagent"
                ? {
                    nativeTaskId: "task-idle-error",
                    prompt: "child work",
                    title: "child work",
                    model: null,
                    status: toolCall.status === "completed" ? "completed" : "running",
                    childSessionId,
                    result: null,
                    suppressNormalTool: true,
                  }
                : undefined,
            makeRuntime: makeMockRuntime({
              childProcessSpawner: yield* ChildProcessSpawner.ChildProcessSpawner,
              mockAgentPath: yield* path.fromFileUrl(
                new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
              ),
              environment: { T3_ACP_IDLE_ERROR: details },
              wrapRuntime: (runtime) => ({
                ...runtime,
                handleSessionUpdate: (handler) => {
                  completeChild = (sessionId) =>
                    handler({
                      sessionId,
                      update: {
                        sessionUpdate: "tool_call_update",
                        toolCallId: "tool-call-idle-error-subagent",
                        status: "completed",
                      },
                    });
                  return runtime.handleSessionUpdate(handler);
                },
              }),
            }),
          },
        });
        const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: process.cwd(),
        });
        const modelSelection = { instanceId, model: "default" } as const;
        const runtime = yield* adapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make(`session-idle-error-${details}`),
          modelSelection,
          runtimePolicy,
        });
        const providerThread = yield* runtime.ensureThread({
          threadId,
          modelSelection,
          runtimePolicy,
        });
        const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
        yield* runtime.events.pipe(
          Stream.runForEach((event) => Queue.offer(events, event)),
          Effect.forkScoped,
        );
        const runTurn = (ordinal: number) =>
          Effect.gen(function* () {
            yield* runtime.startTurn(
              makeTurnInput({
                threadId,
                providerThread,
                instanceId,
                runtimePolicy,
                now: yield* DateTime.now,
                ordinal,
              }),
            );
            return yield* Stream.fromQueue(events).pipe(
              Stream.takeUntil((event) => event.type === "turn.terminal"),
              Stream.runCollect,
            );
          });

        const failedEvents = yield* runTurn(1);
        const failed = failedEvents.at(-1);
        assert.equal(failed?.type, "turn.terminal");
        if (failed?.type !== "turn.terminal" || failed.status !== "failed") {
          return assert.fail("expected a failed terminal");
        }
        assert.isTrue(
          failed.childTurnsContinue,
          "the run keeps ingesting work that outlives the failed prompt",
        );
        assert.isDefined(completeChild);
        const nativeSessionId = providerThread.nativeThreadRef?.nativeId;
        if (nativeSessionId == null) return assert.fail("Expected a native session id");
        yield* completeChild(nativeSessionId);
        const lateSubagent = yield* Stream.fromQueue(events).pipe(
          Stream.filter(
            (event) => event.type === "subagent.updated" && event.subagent.status === "completed",
          ),
          Stream.runHead,
        );
        assert.isTrue(
          Option.isSome(lateSubagent),
          "a subagent finishing after the failed prompt still reports to the run",
        );
        assert.deepEqual(
          failed.failure,
          details === "details"
            ? {
                class: "authentication_error",
                message: "Missing Authentication header",
                summary:
                  "The provider could not sign you in, so sign in again or check your API key before retrying.",
                code: "-32000",
                retryable: false,
              }
            : {
                class: "provider_error",
                message:
                  "The agent reported an error while ending the turn. Retry the turn or check the provider logs for details.",
                code: "acp_idle_error",
                retryable: null,
              },
        );
        const toolItems = (nativeId: string) =>
          failedEvents.flatMap((event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.nativeItemRef?.nativeId === nativeId
              ? [event.turnItem]
              : [],
          );
        const toolStatuses = toolItems("tool-call-idle-error-1").map((item) => item.status);
        assert.include(toolStatuses, "running");
        assert.equal(toolStatuses.at(-1), "failed");
        assert.deepEqual(
          toolItems("tool-call-idle-error-monitor").map((item) => item.status),
          ["running"],
          "a background monitor outlives the failed turn and keeps its running row",
        );
        const childItems = toolItems("task-idle-error:tool:tool-call-idle-error-child");
        assert.deepEqual(
          childItems.map((item) => item.status),
          ["running"],
          "a child-session tool keeps running in its own thread",
        );
        assert.isTrue(childItems.every((item) => item.threadId !== threadId));
        assert.isEmpty(
          toolItems("tool-call-idle-error-child"),
          "the failed turn must not reproject the child tool as a root tool",
        );

        const nextEvents = yield* runTurn(2);
        const next = nextEvents.at(-1);
        assert.equal(next?.type === "turn.terminal" ? next.status : undefined, "completed");
      }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  it.live("settles a Grok background command that completed before an ACP v2 idle error", () =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const path = yield* Path.Path;
      const mockAgentPath = yield* path.fromFileUrl(
        new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
      );
      const instanceId = ProviderInstanceId.make("grok-idle-error-background");
      const adapter = yield* makeGrokAdapterV2({
        instanceId,
        settings: DEFAULT_GROK_SETTINGS,
        environment: {},
        hostPlatform: yield* HostProcess.Platform,
        selfInvocation: yield* resolveSelfInvocation(),
        makeRuntime: (input) =>
          makeMockRuntime({
            childProcessSpawner,
            mockAgentPath,
            environment: { T3_ACP_IDLE_ERROR: "grok-background" },
          })(input).pipe(Effect.flatMap(makeXAiPromptCompletionRuntime)),
      });
      const threadId = ThreadId.make("grok-idle-error-background");
      const modelSelection = { instanceId, model: "default" } as const;
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("grok-idle-error-background"),
        modelSelection,
        runtimePolicy,
      });
      const providerThread = yield* runtime.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy,
      });
      yield* runtime.startTurn(
        makeTurnInput({
          threadId,
          providerThread,
          instanceId,
          runtimePolicy,
          now: yield* DateTime.now,
        }),
      );
      const events = yield* runtime.events.pipe(
        Stream.takeUntil((event) => event.type === "turn.terminal"),
        Stream.runCollect,
      );
      const terminal = events.at(-1);
      assert.equal(terminal?.type === "turn.terminal" ? terminal.status : undefined, "failed");
      const command = events.findLast(
        (event) =>
          event.type === "turn_item.updated" &&
          event.turnItem.nativeItemRef?.nativeId === "call-idle-error-background",
      );
      assert.equal(
        command?.type === "turn_item.updated" ? command.turnItem.status : undefined,
        "completed",
      );
    }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  it.live("reads why a Hermes turn failed from the reply that explains it", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const instanceId = ProviderInstanceId.make("hermes-failed-turn");
      const threadId = ThreadId.make("thread-hermes-failed-turn");
      const adapter = yield* makeAcpAdapterV2({
        instanceId,
        selfInvocation: yield* resolveSelfInvocation(),
        flavor: {
          driver: ProviderDriverKind.make("acpRegistry"),
          capabilities: AcpProviderCapabilitiesV2,
          promptFailure: (cause, options) =>
            acpRegistryPromptFailure("local", cause, false, undefined, options?.replyText),
          makeRuntime: makeMockRuntime({
            childProcessSpawner: yield* ChildProcessSpawner.ChildProcessSpawner,
            mockAgentPath: yield* path.fromFileUrl(
              new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
            ),
            environment: {
              T3_ACP_HERMES_FAILED_REPLY:
                "custom rejected your API key.\n\nProvider said: HTTP 401: Incorrect API key provided.\n\nYour request was not processed.",
            },
          }),
        },
      });
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const modelSelection = { instanceId, model: "default" } as const;
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("session-hermes-failed-turn"),
        modelSelection,
        runtimePolicy,
      });
      const providerThread = yield* runtime.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy,
      });
      yield* runtime.startTurn(
        makeTurnInput({
          threadId,
          providerThread,
          instanceId,
          runtimePolicy,
          now: yield* DateTime.now,
        }),
      );
      const events = yield* runtime.events.pipe(
        Stream.takeUntil((event) => event.type === "turn.terminal"),
        Stream.runCollect,
      );
      const terminal = events.at(-1);
      assert.isTrue(terminal?.type === "turn.terminal" && terminal.status === "failed");
      if (terminal?.type !== "turn.terminal" || terminal.status !== "failed") return;
      assert.equal(terminal.failure.message, "HTTP 401: Incorrect API key provided.");
      assert.equal(terminal.failure.class, "authentication_error");
    }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  it.live.each(["failed", "recovered", "completed", "cancelled"] as const)(
    "projects Mistral retry notices and their %s outcome",
    (outcome) =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const instanceId = ProviderInstanceId.make(`vibe-retry-${outcome}`);
        const threadId = ThreadId.make(`thread-vibe-retry-${outcome}`);
        const adapter = yield* makeAcpAdapterV2({
          instanceId,
          selfInvocation: yield* resolveSelfInvocation(),
          flavor: {
            driver: ProviderDriverKind.make("acpRegistry"),
            capabilities: AcpProviderCapabilitiesV2,
            registerExtensions: registerMistralVibeAcpExtensions,
            promptFailure: (cause) => acpRegistryPromptFailure("mistral-vibe", cause),
            makeRuntime: makeMockRuntime({
              childProcessSpawner: yield* ChildProcessSpawner.ChildProcessSpawner,
              mockAgentPath: yield* path.fromFileUrl(
                new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
              ),
              environment: { T3_ACP_VIBE_RETRY_OUTCOME: outcome },
            }),
          },
        });
        const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: process.cwd(),
        });
        const modelSelection = { instanceId, model: "default" } as const;
        const runtime = yield* adapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make(`session-vibe-retry-${outcome}`),
          modelSelection,
          runtimePolicy,
        });
        const providerThread = yield* runtime.ensureThread({
          threadId,
          modelSelection,
          runtimePolicy,
        });
        yield* runtime.startTurn(
          makeTurnInput({
            threadId,
            providerThread,
            instanceId,
            runtimePolicy,
            now: yield* DateTime.now,
          }),
        );
        const events = yield* runtime.events.pipe(
          Stream.takeUntil((event) => event.type === "turn.terminal"),
          Stream.runCollect,
        );
        const retries = events.flatMap((event) =>
          event.type === "turn_item.updated" && event.turnItem.type === "error"
            ? [event.turnItem]
            : [],
        );
        const running = retries.filter((item) => item.status === "running");
        assert.deepEqual(
          running.map((item) => item.retry?.attempt),
          [1, 2],
        );
        assert.equal(new Set(retries.map((item) => item.id)).size, 1);
        assert.include(running[0]!.failure.message, "Rate limit reached");
        assert.notInclude(running[0]!.failure.message, "private-key");
        const terminal = events.find((event) => event.type === "turn.terminal");
        assert.isDefined(terminal);
        if (terminal?.type !== "turn.terminal") return yield* Effect.die("Missing terminal");
        if (outcome === "failed") {
          assert.equal(terminal.status, "failed");
          assert.equal(terminal.failure?.class, "usage_limit");
          assert.include(terminal.failure?.message ?? "", "Rate limit exceeded for mistral");
          if (terminal.status === "failed") assert.equal(terminal.retry?.attempt, 2);
        } else if (outcome === "cancelled") {
          assert.equal(terminal.status, "cancelled");
          assert.equal(retries.at(-1)?.status, "cancelled");
          assert.equal(retries.at(-1)?.title, "Provider retry stopped");
        } else {
          assert.equal(terminal.status, "completed");
          assert.equal(retries.at(-1)?.status, "completed");
          assert.equal(retries.at(-1)?.title, "Provider recovered");
        }
      }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  // Updates recorded from Grok 1.0.112.
  const encodeXaiSessionUpdates = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
  const grokReply = {
    sessionUpdate: "agent_message_chunk",
    content: { type: "text", text: "Done." },
  };
  const retryReason = "API error (status 500 Internal Server Error): server exploded";
  it.live.each([
    {
      name: "a compaction from start to end, with its token counts",
      stopReason: "end_turn",
      updates: [
        {
          sessionUpdate: "auto_compact_started",
          tokens_used: 1337,
          context_window: 4000,
          percentage: 33,
          reason: "Context window 33% full",
        },
        {
          sessionUpdate: "auto_compact_completed",
          tokens_before: 1337,
          tokens_after: 329,
          elapsed_ms: 5,
          summary_preview: null,
        },
        grokReply,
      ],
      expected: [
        { type: "compaction", status: "running", before: 1337 },
        { type: "compaction", status: "completed", before: 1337, after: 329 },
      ],
      items: 1,
    },
    {
      name: "a compaction that failed, without the terminal's /new advice",
      stopReason: "end_turn",
      updates: [
        { sessionUpdate: "auto_compact_started", tokens_used: 1028, context_window: 1100 },
        {
          sessionUpdate: "auto_compact_failed",
          error:
            "it'll retry on the next turn, or start a new session using /new.\ndegenerate summary (2 chars for ~1343 input tokens)",
        },
        grokReply,
      ],
      expected: [
        { type: "compaction", status: "running", before: 1028 },
        {
          type: "compaction",
          status: "failed",
          summary: "degenerate summary (2 chars for ~1343 input tokens)",
        },
      ],
      items: 1,
    },
    {
      name: "each retry with Grok's own count, then the recovery",
      stopReason: "end_turn",
      updates: [
        ...[1, 2].map((attempt) => ({
          sessionUpdate: "retry_state",
          type: "retrying",
          attempt,
          max_retries: 50,
          reason: retryReason,
          error_type: "api",
        })),
        grokReply,
      ],
      expected: [
        { type: "error", status: "running", attempt: 1, maxAttempts: 50, message: retryReason },
        { type: "error", status: "running", attempt: 2, maxAttempts: 50, message: retryReason },
        { type: "error", status: "completed", attempt: 2, maxAttempts: 50, message: retryReason },
      ],
      items: 1,
    },
    {
      name: "why the user's own hook ended the turn",
      stopReason: "cancelled",
      updates: [
        { sessionUpdate: "hook_run_started", event_name: "user_prompt_submit", count: 1 },
        {
          sessionUpdate: "hook_annotation",
          message: "\u26a0 Prompt blocked by global/h: blocked here",
        },
      ],
      expected: [
        {
          type: "system_notice",
          status: "completed",
          message: "Prompt blocked by global/h: blocked here",
        },
      ],
      items: 1,
    },
  ])("shows $name when Grok reports it", ({ updates, stopReason, expected, items }) =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const mockAgentPath = yield* path.fromFileUrl(
        new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
      );
      const instanceId = ProviderInstanceId.make("grok-session-updates");
      const adapter = yield* makeGrokAdapterV2({
        instanceId,
        settings: DEFAULT_GROK_SETTINGS,
        environment: {},
        hostPlatform: yield* HostProcess.Platform,
        selfInvocation: yield* resolveSelfInvocation(),
        makeRuntime: (input) =>
          makeMockRuntime({
            childProcessSpawner,
            mockAgentPath,
            environment: {
              T3_ACP_XAI_SESSION_UPDATES: encodeXaiSessionUpdates(updates),
              T3_ACP_XAI_STOP_REASON: stopReason,
            },
          })(input).pipe(Effect.flatMap(makeXAiPromptCompletionRuntime)),
      });
      const threadId = ThreadId.make("thread-grok-session-updates");
      const modelSelection = { instanceId, model: "default" } as const;
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("session-grok-session-updates"),
        modelSelection,
        runtimePolicy,
      });
      const providerThread = yield* runtime.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy,
      });
      yield* runtime.startTurn(
        makeTurnInput({
          threadId,
          providerThread,
          instanceId,
          runtimePolicy,
          now: yield* DateTime.now,
        }),
      );
      const events = yield* runtime.events.pipe(
        Stream.takeUntil((event) => event.type === "turn.terminal"),
        Stream.runCollect,
      );
      const shown = events.flatMap((event) => {
        if (event.type !== "turn_item.updated") return [];
        const item = event.turnItem;
        const base = { id: item.id, type: item.type, status: item.status };
        if (item.type === "compaction")
          return [
            {
              ...base,
              ...(item.summary === undefined ? {} : { summary: item.summary }),
              ...(item.beforeTokenCount === undefined ? {} : { before: item.beforeTokenCount }),
              ...(item.afterTokenCount === undefined ? {} : { after: item.afterTokenCount }),
            },
          ];
        if (item.type === "error")
          return [
            {
              ...base,
              attempt: item.retry?.attempt,
              maxAttempts: item.retry?.maxAttempts,
              message: item.failure.message,
            },
          ];
        return item.type === "system_notice" ? [{ ...base, message: item.message }] : [];
      });
      assert.deepEqual<ReadonlyArray<unknown>>(
        shown.map(({ id: _id, ...item }) => item),
        expected,
      );
      assert.equal(new Set(shown.map(({ id }) => id)).size, items);
    }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  it.live.each([
    { text: "hello", status: "failed" },
    { text: "/status", status: "completed" },
  ] as const)(
    "a prompt that ends with nothing at all fails with a reason ($text)",
    ({ text, status }) =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const instanceId = ProviderInstanceId.make("acp-empty-turn");
        const threadId = ThreadId.make(`thread-acp-empty-turn-${status}`);
        const adapter = yield* makeAcpAdapterV2({
          instanceId,
          selfInvocation: yield* resolveSelfInvocation(),
          flavor: {
            driver: ACP_TEST_DRIVER,
            capabilities: AcpProviderCapabilitiesV2,
            makeRuntime: makeMockRuntime({
              childProcessSpawner: yield* ChildProcessSpawner.ChildProcessSpawner,
              mockAgentPath: yield* path.fromFileUrl(
                new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
              ),
              // Kimi's ACP mode answers an API error (429 usage limit) this way.
              wrapRuntime: (runtime) => ({
                ...runtime,
                prompt: () => Effect.succeed({ stopReason: "end_turn" as const }),
              }),
            }),
          },
        });
        const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: process.cwd(),
        });
        const modelSelection = { instanceId, model: "default" } as const;
        const runtime = yield* adapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make(`session-acp-empty-turn-${status}`),
          modelSelection,
          runtimePolicy,
        });
        const providerThread = yield* runtime.ensureThread({
          threadId,
          modelSelection,
          runtimePolicy,
        });
        yield* runtime.startTurn(
          makeTurnInput({
            threadId,
            providerThread,
            instanceId,
            runtimePolicy,
            now: yield* DateTime.now,
            messageText: text,
          }),
        );
        const terminal = (yield* runtime.events.pipe(
          Stream.takeUntil((event) => event.type === "turn.terminal"),
          Stream.runCollect,
        )).find((event) => event.type === "turn.terminal");
        if (terminal?.type !== "turn.terminal") return yield* Effect.die("Missing terminal");
        assert.equal(terminal.status, status);
        if (status === "failed") {
          assert.include(
            terminal.failure?.message ?? "",
            "ended its turn without writing anything",
          );
        }
      }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  it.live.each([
    { stopReason: "refusal", message: "The agent refused this request." },
    { stopReason: "max_tokens", message: "output token limit" },
    { stopReason: "max_turn_requests", message: "request limit for this turn" },
  ] as const)(
    "a prompt that stops with $stopReason fails instead of completing",
    ({ stopReason, message }) =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const instanceId = ProviderInstanceId.make("acp-unfinished-stop");
        const threadId = ThreadId.make(`thread-acp-unfinished-${stopReason}`);
        const adapter = yield* makeAcpAdapterV2({
          instanceId,
          selfInvocation: yield* resolveSelfInvocation(),
          flavor: {
            driver: ACP_TEST_DRIVER,
            capabilities: AcpProviderCapabilitiesV2,
            makeRuntime: makeMockRuntime({
              childProcessSpawner: yield* ChildProcessSpawner.ChildProcessSpawner,
              mockAgentPath: yield* path.fromFileUrl(
                new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
              ),
              wrapRuntime: (runtime) => ({
                ...runtime,
                prompt: (input) => runtime.prompt(input).pipe(Effect.as({ stopReason })),
              }),
            }),
          },
        });
        const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: process.cwd(),
        });
        const modelSelection = { instanceId, model: "default" } as const;
        const runtime = yield* adapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make(`session-acp-unfinished-${stopReason}`),
          modelSelection,
          runtimePolicy,
        });
        const providerThread = yield* runtime.ensureThread({
          threadId,
          modelSelection,
          runtimePolicy,
        });
        yield* runtime.startTurn(
          makeTurnInput({
            threadId,
            providerThread,
            instanceId,
            runtimePolicy,
            now: yield* DateTime.now,
            messageText: "hello",
          }),
        );
        const terminal = (yield* runtime.events.pipe(
          Stream.takeUntil((event) => event.type === "turn.terminal"),
          Stream.runCollect,
        )).find((event) => event.type === "turn.terminal");
        if (terminal?.type !== "turn.terminal") return yield* Effect.die("Missing terminal");
        assert.equal(terminal.status, "failed");
        assert.equal(terminal.failure?.code, stopReason);
        assert.include(terminal.failure?.message ?? "", message);
      }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  it("preserves legacy ids and scopes v2 ids by provider instance", () => {
    const instanceId = ProviderInstanceId.make("acp-identity-test");
    assert.equal(
      acpProviderItemNativeId({ instanceId, itemIdentityVersion: undefined, nativeId: "item-1" }),
      "item-1",
    );
    assert.equal(
      acpProviderItemNativeId({ instanceId, itemIdentityVersion: 2, nativeId: "item-1" }),
      acpScopedNativeId(instanceId, "item-1"),
    );
  });

  it.effect("starts the MCP bridge directly from the self-contained runtime", () =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const path = yield* Path.Path;
      const selfInvocation = yield* resolveSelfInvocation().pipe(
        Effect.provideService(HostProcess.IsExecutable, true),
      );
      const mockAgentPath = yield* path.fromFileUrl(
        new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
      );

      const instanceId = ProviderInstanceId.make("acp-test-self-contained-mcp-bridge");
      const threadId = ThreadId.make("thread-acp-self-contained-mcp-bridge");
      yield* (yield* McpProviderSessions.McpProviderSessions).set({
        environmentId: EnvironmentId.make("environment-acp-self-contained-mcp-bridge"),
        threadId,
        providerSessionId: "mcp-session-acp-self-contained-mcp-bridge",
        providerInstanceId: instanceId,
        endpoint: "http://127.0.0.1:43123/mcp",
        authorizationHeader: "Bearer self-contained-mcp-bridge-token",
        browserToolsAvailable: false,
      });

      let runtimeInput: AcpAdapterV2RuntimeInput | undefined;
      const makeRuntime = makeMockRuntime({ childProcessSpawner, mockAgentPath });
      const adapter = yield* makeAcpAdapterV2({
        instanceId,
        flavor: {
          driver: ACP_TEST_DRIVER,
          capabilities: AcpProviderCapabilitiesV2,
          makeRuntime: (input) =>
            Effect.sync(() => {
              runtimeInput = input;
            }).pipe(Effect.andThen(makeRuntime(input))),
        },
        selfInvocation,
      });
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const modelSelection = { instanceId, model: "default" } as const;
      yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-acp-self-contained-mcp-bridge"),
        modelSelection,
        runtimePolicy,
      });

      const mcpServer = runtimeInput?.mcpServers[0];
      if (mcpServer === undefined || !("command" in mcpServer)) {
        return yield* Effect.die("ACP runtime must receive the t3-code stdio MCP server");
      }
      assert.equal(mcpServer.command, process.execPath);
      assert.deepEqual(mcpServer.args, ["acp-mcp-bridge"]);
      assert.equal(runtimeInput?.processEnvironment?.T3_ACP_MCP_NODE, process.execPath);
      assert.equal(runtimeInput?.processEnvironment?.T3_ACP_MCP_ENTRYPOINT, undefined);
    }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  it.live.each([false, true])(
    "refreshes ACP prompt instructions when the interaction mode changes (subagent: %s)",
    (isSubagent) =>
      Effect.gen(function* () {
        const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const path = yield* Path.Path;
        const selfInvocation = yield* resolveSelfInvocation();
        const mockAgentPath = yield* path.fromFileUrl(
          new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
        );
        const protocolEvents = yield* Queue.unbounded<EffectAcpProtocol.AcpProtocolLogEvent>();
        const instanceId = ProviderInstanceId.make("acp-test-instruction-transitions");
        const threadId = ThreadId.make("thread-acp-instruction-transitions");
        yield* (yield* McpProviderSessions.McpProviderSessions).set({
          environmentId: EnvironmentId.make("environment-acp-instruction-transitions"),
          threadId,
          providerSessionId: "mcp-session-acp-instruction-transitions",
          providerInstanceId: instanceId,
          endpoint: "http://127.0.0.1:43123/mcp",
          authorizationHeader: "Bearer instruction-transition-token",
          browserToolsAvailable: false,
        });
        const adapter = yield* makeAcpAdapterV2({
          instanceId,
          flavor: {
            driver: ACP_TEST_DRIVER,
            capabilities: AcpProviderCapabilitiesV2,
            supportsCompaction: true,
            makeRuntime: makeMockRuntime({ childProcessSpawner, mockAgentPath, protocolEvents }),
          },
          selfInvocation,
        });
        const policy = (interactionMode: "default" | "plan") =>
          ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
            runtimeMode: "full-access",
            interactionMode,
            cwd: process.cwd(),
          });
        const defaultPolicy = policy("default");
        const modelSelection = { instanceId, model: "default" } as const;
        const runtime = yield* adapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make("provider-session-acp-instruction-transitions"),
          modelSelection,
          runtimePolicy: defaultPolicy,
        });
        const providerThread = yield* runtime.ensureThread({
          threadId,
          modelSelection,
          runtimePolicy: defaultPolicy,
        });
        const now = yield* DateTime.now;
        const runTurn = Effect.fnUntraced(function* (
          ordinal: number,
          runtimePolicy: ProviderAdapter.ProviderAdapterV2RuntimePolicy,
          messageText: string,
        ) {
          const turnInput = makeTurnInput({
            threadId,
            providerThread,
            instanceId,
            runtimePolicy,
            now,
            ordinal,
            messageText,
          });
          yield* runtime.startTurn({
            ...turnInput,
            appThread: {
              ...turnInput.appThread,
              lineage: {
                ...turnInput.appThread.lineage,
                relationshipToParent: isSubagent ? "subagent" : null,
              },
            },
          });
          yield* runtime.events.pipe(
            Stream.takeUntil((event) => event.type === "turn.terminal"),
            Stream.runDrain,
          );
          const methods: Array<string> = [];
          while (true) {
            const event = yield* Queue.take(protocolEvents);
            if (event.direction !== "outgoing") continue;
            const method = rawProtocolMethod(event);
            if (method === undefined) continue;
            methods.push(method);
            if (method === "session/prompt") {
              return { methods, prompt: rawProtocolPromptText(event) };
            }
          }
        });

        const command = yield* runTurn(0, defaultPolicy, "/compact");
        assert.isTrue(command.prompt.startsWith("/compact"));
        assert.notInclude(command.prompt, "<t3_code_instructions>");
        const firstDefault = yield* runTurn(1, defaultPolicy, "First default request.");
        assert.include(firstDefault.prompt, "SSHCode interaction mode: Default");
        // The agent MCP surface serves no preview tools.
        assert.notInclude(firstDefault.prompt, "SSHCode collaborative browser");
        assert.include(firstDefault.prompt, "SSHCode orchestration");
        assert.include(
          firstDefault.prompt,
          isSubagent ? "You are a subagent" : "The user picked your model to lead",
        );
        if (isSubagent)
          assert.notInclude(firstDefault.prompt, "The user picked your model to lead");
        assert.include(firstDefault.prompt, "<runtime_info>");
        assert.notInclude(
          firstDefault.methods,
          "session/set_config_option",
          "Build should preserve the agent's advertised mode default",
        );
        assert.include(
          (yield* runTurn(2, defaultPolicy, "Second default request.")).prompt,
          "Second default request.",
        );

        const planPolicy = policy("plan");
        const firstPlan = yield* runTurn(3, planPolicy, "Plan this change.");
        assert.include(firstPlan.prompt, "SSHCode interaction mode: Plan");
        assert.notInclude(firstPlan.prompt, "SSHCode orchestration");
        assert.notInclude(firstPlan.prompt, "ACP fallback");
        assert.notInclude(firstPlan.prompt, "<runtime_info>");
        assert.isBelow(firstPlan.prompt.length, 600);
        assert.include(firstPlan.methods, "session/set_config_option");
        assert.include(
          (yield* runTurn(4, planPolicy, "Continue planning.")).prompt,
          "Continue planning.",
        );
        const restoredBuild = yield* runTurn(5, defaultPolicy, "Implement the change.");
        assert.include(restoredBuild.prompt, "SSHCode interaction mode: Default");
        assert.notInclude(restoredBuild.prompt, "SSHCode orchestration");
        assert.notInclude(restoredBuild.prompt, "<runtime_info>");
        assert.include(
          restoredBuild.methods,
          "session/set_config_option",
          "Build should restore the native mode that T3 temporarily replaced for Plan",
        );
        yield* runTurn(6, defaultPolicy, "/compact");
        const afterCompaction = yield* runTurn(7, defaultPolicy, "Continue after compaction.");
        assert.include(afterCompaction.prompt, "SSHCode orchestration");
        assert.include(afterCompaction.prompt, "SSHCode interaction mode: Default");
        assert.include(afterCompaction.prompt, "<runtime_info>");
      }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  it.live(
    "reinjects ACP instructions after protocol compaction, including during reinjection",
    () =>
      Effect.gen(function* () {
        const runTurn = yield* makeInstructionCompactionHarness({
          T3_ACP_COMPACTION_PROMPT_ORDINALS: "2,4",
        });
        yield* runTurn("Start work.");
        yield* runTurn("Continue until context compacts.");
        assert.equal(yield* runTurn("  /repro-skill"), "  /repro-skill");
        assertReinjectedInstructions(
          yield* runTurn("Continue after compaction."),
          "Continue after compaction.",
        );
        assertReinjectedInstructions(
          yield* runTurn("Continue after the second compaction."),
          "Continue after the second compaction.",
        );
        assert.equal(yield* runTurn("Finish work."), "Finish work.");
      }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  it.live(
    "keeps delivered ACP instructions across re-attaches, resending only for new or compacted context",
    () =>
      Effect.gen(function* () {
        const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const path = yield* Path.Path;
        const selfInvocation = yield* resolveSelfInvocation();
        const mockAgentPath = yield* path.fromFileUrl(
          new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
        );
        const instanceId = ProviderInstanceId.make("acp-test-instruction-reattach");
        const threadId = ThreadId.make("thread-acp-instruction-reattach");
        yield* (yield* McpProviderSessions.McpProviderSessions).set({
          environmentId: EnvironmentId.make("environment-acp-instruction-reattach"),
          threadId,
          providerSessionId: "mcp-session-acp-instruction-reattach",
          providerInstanceId: instanceId,
          endpoint: "http://127.0.0.1:43123/mcp",
          authorizationHeader: "Bearer instruction-reattach-token",
          browserToolsAvailable: false,
        });
        const modelSelection = { instanceId, model: "default" } as const;
        const policy = (interactionMode: "default" | "plan") =>
          ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
            runtimeMode: "full-access",
            interactionMode,
            cwd: process.cwd(),
          });
        const now = yield* DateTime.now;
        let ordinal = 0;
        // Each attach is a new adapter, as after an app restart or an idle release:
        // nothing in memory, and the provider thread as it was last persisted.
        const attach = Effect.fnUntraced(function* (environment?: Record<string, string>) {
          const protocolEvents = yield* Queue.unbounded<EffectAcpProtocol.AcpProtocolLogEvent>();
          const adapter = yield* makeAcpAdapterV2({
            instanceId,
            flavor: {
              driver: ACP_TEST_DRIVER,
              capabilities: AcpProviderCapabilitiesV2,
              supportsCompaction: true,
              makeRuntime: makeMockRuntime({
                childProcessSpawner,
                mockAgentPath,
                protocolEvents,
                ...(environment === undefined
                  ? {}
                  : {
                      environment,
                      // Deterministic compaction during the prompt, as in the compaction harness.
                      wrapRuntime: (runtime: AcpSessionRuntime.AcpSessionRuntime["Service"]) => ({
                        ...runtime,
                        prompt: (
                          payload: Parameters<typeof runtime.prompt>[0],
                          options: Parameters<typeof runtime.prompt>[1],
                        ) =>
                          runtime
                            .prompt(payload, options)
                            .pipe(Effect.tap(() => runtime.drainEvents)),
                      }),
                    }),
              }),
            },
            selfInvocation,
          });
          const runtime = yield* adapter.openSession({
            threadId,
            providerSessionId: ProviderSessionId.make(
              `provider-session-acp-instruction-reattach-${ordinal}`,
            ),
            modelSelection,
            runtimePolicy: policy("default"),
          });
          const runTurn = Effect.fnUntraced(function* (
            providerThread: OrchestrationV2ProviderThread,
            messageText: string,
            options?: {
              readonly interactionMode?: "default" | "plan";
              readonly nativeThreadHasTurns?: boolean;
            },
          ) {
            yield* runtime.startTurn({
              ...makeTurnInput({
                threadId,
                providerThread,
                instanceId,
                runtimePolicy: policy(options?.interactionMode ?? "default"),
                now,
                ordinal: ++ordinal,
                messageText,
              }),
              nativeThreadHasTurns: options?.nativeThreadHasTurns ?? ordinal > 1,
            });
            let persisted = providerThread;
            // Every thread update in order, with how it is persisted.
            const emitted: Array<{
              readonly thread: OrchestrationV2ProviderThread;
              readonly sessionScoped: boolean;
              readonly beforeTerminal: boolean;
            }> = [];
            let terminal = false;
            yield* runtime.events.pipe(
              Stream.tap((event) =>
                Effect.sync(() => {
                  if (event.type === "turn.terminal") terminal = true;
                  if (event.type !== "provider_thread.updated") return;
                  persisted = event.providerThread;
                  emitted.push({
                    thread: event.providerThread,
                    sessionScoped: event.sessionScoped === true,
                    beforeTerminal: !terminal,
                  });
                }),
              ),
              Stream.takeUntil((event) => event.type === "turn.terminal"),
              Stream.runDrain,
            );
            while (true) {
              const event = yield* Queue.take(protocolEvents);
              if (event.direction === "outgoing" && rawProtocolMethod(event) === "session/prompt") {
                return {
                  prompt: rawProtocolPromptText(event),
                  providerThread: persisted,
                  emitted,
                };
              }
            }
          });
          return {
            runTurn,
            ensureThread: runtime.ensureThread({
              threadId,
              modelSelection,
              runtimePolicy: policy("default"),
            }),
          };
        });
        const sent = (turn: { readonly prompt: string }) =>
          turn.prompt.includes("<t3_code_instructions>");

        const firstAttach = yield* attach();
        // A conversation SSHCode resumes with session/load on every attach.
        const created = yield* firstAttach.ensureThread;
        // A session this adapter created is known before turn 1, so it can never be adopted.
        assert.equal(created.nativeMetadata?.acpInstructions?.sessionId, "mock-session-1");
        assert.isUndefined(created.nativeMetadata?.acpInstructions?.blocks);
        let thread: OrchestrationV2ProviderThread = {
          ...created,
          nativeThreadRef: {
            driver: ACP_TEST_DRIVER,
            nativeId: "native-conversation-1",
            strength: "strong",
          },
        };
        const turn1 = yield* firstAttach.runTurn(thread, "First request.");
        assert.isTrue(sent(turn1));
        assert.include(turn1.prompt, "SSHCode orchestration");
        thread = turn1.providerThread;
        assert.equal(thread.nativeMetadata?.acpInstructions?.sessionId, "native-conversation-1");
        // A live turn's record goes through its run, in order with the turn's updates.
        const delivery = turn1.emitted.find(
          (entry) => entry.thread.nativeMetadata?.acpInstructions?.blocks !== undefined,
        );
        assert.isDefined(delivery);
        assert.isTrue(delivery!.beforeTerminal);
        assert.isFalse(delivery!.sessionScoped);

        const turn2 = yield* (yield* attach()).runTurn(thread, "After a restart.");
        assert.equal(turn2.prompt, "After a restart.");
        thread = turn2.providerThread;

        const compactingAttach = yield* attach();
        yield* compactingAttach
          .runTurn(thread, "/compact")
          .pipe(Effect.tap((turn) => Effect.sync(() => (thread = turn.providerThread))));
        assert.isTrue(thread.nativeMetadata?.acpInstructions?.compacted);
        const turn3 = yield* (yield* attach()).runTurn(thread, "After compaction and a restart.");
        assert.isTrue(sent(turn3));
        assert.include(turn3.prompt, "SSHCode orchestration");
        assert.include(turn3.prompt, "<runtime_info>");
        thread = turn3.providerThread;
        assert.isUndefined(thread.nativeMetadata?.acpInstructions?.compacted);

        // A mode change still arrives alone across a re-attach, and its return too.
        const planned = yield* (yield* attach()).runTurn(thread, "Plan it.", {
          interactionMode: "plan",
        });
        assert.include(planned.prompt, "SSHCode interaction mode: Plan");
        assert.notInclude(planned.prompt, "SSHCode orchestration");
        thread = planned.providerThread;
        const built = yield* (yield* attach()).runTurn(thread, "Build it.");
        assert.include(built.prompt, "SSHCode interaction mode: Default");
        assert.notInclude(built.prompt, "SSHCode orchestration");
        thread = built.providerThread;

        // A slash command marks nothing delivered.
        const slash = yield* (yield* attach()).runTurn(thread, "/repro-skill");
        assert.equal(slash.prompt, "/repro-skill");
        assert.deepEqual(
          slash.providerThread.nativeMetadata?.acpInstructions?.blocks,
          thread.nativeMetadata?.acpInstructions?.blocks,
        );

        const { acpInstructions: _record, ...withoutRecord } = thread.nativeMetadata ?? {};
        const preRecords = DateTime.makeUnsafe("2026-11-20T00:00:00Z");
        // Upgrade: a conversation from before this record existed already holds the
        // blocks, so they are adopted without another copy, and then persisted.
        const adopted = yield* (yield* attach()).runTurn(
          { ...thread, nativeMetadata: withoutRecord, createdAt: preRecords },
          "First turn on the new build.",
        );
        assert.equal(adopted.prompt, "First turn on the new build.");
        assert.equal(
          adopted.providerThread.nativeMetadata?.acpInstructions?.sessionId,
          "native-conversation-1",
        );
        assert.isDefined(adopted.providerThread.nativeMetadata?.acpInstructions?.blocks);
        // A conversation started since records began only lost its marker: full, never adopt.
        assert.isTrue(
          sent(
            yield* (yield* attach()).runTurn(
              {
                ...thread,
                nativeMetadata: withoutRecord,
                createdAt: DateTime.makeUnsafe("2026-11-29T09:00:00Z"),
              },
              "Marker lost.",
            ),
          ),
        );
        // No accepted turn in this native session (new, or a failed resume replaced it).
        assert.isTrue(
          sent(
            yield* (yield* attach()).runTurn(
              { ...thread, nativeMetadata: withoutRecord, createdAt: preRecords },
              "Fresh conversation.",
              { nativeThreadHasTurns: false },
            ),
          ),
        );
        // Protocol compaction inside a turn is durable before the turn settles: a restart
        // right then still owes the full block.
        const compactingTurn = yield* (yield* attach({
          T3_ACP_COMPACTION_PROMPT_ORDINALS: "1",
        })).runTurn(thread, "Work until the agent compacts.");
        const compactedRecord = compactingTurn.emitted.find(
          (entry) => entry.thread.nativeMetadata?.acpInstructions?.compacted === true,
        );
        assert.isDefined(compactedRecord);
        // Published at once, through the run (not around it), before the turn settles.
        assert.isTrue(compactedRecord!.beforeTerminal);
        assert.isFalse(compactedRecord!.sessionScoped);
        assert.isTrue(
          sent(
            yield* (yield* attach()).runTurn(compactedRecord!.thread, "After a mid-turn restart."),
          ),
        );
        // A harness that summarizes its own context only shows it as a drop in reported
        // usage (Antigravity: 511,423 -> 31,382 tokens). The real numbers from one chat.
        const conversation = (nativeId: string): OrchestrationV2ProviderThread => ({
          ...created,
          nativeThreadRef: { driver: ACP_TEST_DRIVER, nativeId, strength: "strong" },
          nativeMetadata: null,
          contextUsage: null,
        });
        const silent = yield* attach({ T3_ACP_USAGE_USED_TOKENS: "511423,31382" });
        const before = yield* silent.runTurn(conversation("native-silent"), "Long work.", {
          nativeThreadHasTurns: false,
        });
        assert.isTrue(sent(before));
        // The first reading of a session compares against nothing.
        const dropped = yield* silent.runTurn(before.providerThread, "More work.");
        assert.equal(dropped.prompt, "More work.");
        assert.isTrue(dropped.providerThread.nativeMetadata?.acpInstructions?.compacted);
        const restored = yield* silent.runTurn(dropped.providerThread, "After the checkpoint.");
        assert.isTrue(sent(restored));
        assert.include(restored.prompt, "SSHCode orchestration");

        const steady = yield* attach({ T3_ACP_USAGE_USED_TOKENS: "100000,90000" });
        const steadyFirst = yield* steady.runTurn(conversation("native-steady"), "Work.", {
          nativeThreadHasTurns: false,
        });
        const steadySecond = yield* steady.runTurn(steadyFirst.providerThread, "Work on.");
        assert.equal(
          (yield* steady.runTurn(steadySecond.providerThread, "Still working.")).prompt,
          "Still working.",
        );

        // Across a re-attach the previous reading is the one persisted on the thread.
        const beforeRestart = yield* (yield* attach({
          T3_ACP_USAGE_USED_TOKENS: "511423",
        })).runTurn(conversation("native-silent-restart"), "Long work before a restart.", {
          nativeThreadHasTurns: false,
        });
        assert.equal(beforeRestart.providerThread.contextUsage?.usedTokens, 511_423);
        const reattached = yield* attach({ T3_ACP_USAGE_USED_TOKENS: "31382" });
        const afterRestart = yield* reattached.runTurn(
          beforeRestart.providerThread,
          "Work after the restart.",
        );
        assert.equal(afterRestart.prompt, "Work after the restart.");
        assert.isTrue(afterRestart.providerThread.nativeMetadata?.acpInstructions?.compacted);
        assert.isTrue(
          sent(yield* reattached.runTurn(afterRestart.providerThread, "After the checkpoint.")),
        );

        // Devin's own compactions can keep half the context (203,199 -> 105,753, ratio 0.52):
        // any live reading below 75% of the previous one counts, a 20% dip does not.
        for (const [readings, fires] of [
          ["203199,105753", true],
          ["260847,182787", true],
          ["100000,80000", false],
        ] as const) {
          const ratioAttach = yield* attach({ T3_ACP_USAGE_USED_TOKENS: readings });
          const ratioFirst = yield* ratioAttach.runTurn(
            conversation(`native-ratio-${readings}`),
            "Work.",
            { nativeThreadHasTurns: false },
          );
          const ratioSecond = yield* ratioAttach.runTurn(ratioFirst.providerThread, "More.");
          assert.equal(
            ratioSecond.providerThread.nativeMetadata?.acpInstructions?.compacted === true,
            fires,
            readings,
          );
        }

        // A session that never reports its context size gets every block again after 20
        // turns without a reading, across a re-attach, and then the count starts over.
        let silentThread = conversation("native-budget");
        let silentAttach = yield* attach();
        const fullSends: Array<number> = [];
        for (let n = 1; n <= 22; n++) {
          if (n === 10) silentAttach = yield* attach();
          const turn = yield* silentAttach.runTurn(silentThread, `Prompt ${n}.`, {
            nativeThreadHasTurns: n > 1,
          });
          if (sent(turn)) fullSends.push(n);
          silentThread = turn.providerThread;
        }
        assert.deepEqual(fullSends, [1, 21]);
        assert.equal(silentThread.nativeMetadata?.acpInstructions?.promptsWithoutReading, 2);
        // A session with readings relies on the drop detector only.
        const readingsAttach = yield* attach({
          T3_ACP_USAGE_USED_TOKENS: Array.from({ length: 22 }, () => "50000").join(","),
        });
        let readingThread = conversation("native-budget-readings");
        const readingSends: Array<number> = [];
        for (let n = 1; n <= 22; n++) {
          const turn = yield* readingsAttach.runTurn(readingThread, `Prompt ${n}.`, {
            nativeThreadHasTurns: n > 1,
          });
          if (sent(turn)) readingSends.push(n);
          readingThread = turn.providerThread;
        }
        assert.deepEqual(readingSends, [1]);
        assert.isUndefined(readingThread.nativeMetadata?.acpInstructions?.promptsWithoutReading);

        // A placeholder reading of 0 after a re-attach neither fires nor hides the drop.
        const zeroBefore = yield* (yield* attach({ T3_ACP_USAGE_USED_TOKENS: "511423" })).runTurn(
          conversation("native-zero"),
          "Long work.",
          { nativeThreadHasTurns: false },
        );
        const zeroAttach = yield* attach({ T3_ACP_USAGE_USED_TOKENS: "0,31382" });
        const zeroTurn = yield* zeroAttach.runTurn(zeroBefore.providerThread, "Placeholder.");
        assert.isUndefined(zeroTurn.providerThread.nativeMetadata?.acpInstructions?.compacted);
        assert.equal(zeroTurn.providerThread.contextUsage?.usedTokens, 511_423);
        const zeroDrop = yield* zeroAttach.runTurn(zeroTurn.providerThread, "Real drop.");
        assert.isTrue(zeroDrop.providerThread.nativeMetadata?.acpInstructions?.compacted);

        // A refused prompt is not kept in the conversation: nothing stays recorded.
        const refusing = yield* attach({ T3_ACP_REFUSE_PROMPT_ORDINALS: "1" });
        const refused = yield* refusing.runTurn(conversation("native-refused"), "Refused.", {
          nativeThreadHasTurns: false,
        });
        assert.isTrue(sent(refused));
        assert.isUndefined(refused.providerThread.nativeMetadata?.acpInstructions?.blocks);
        assert.isTrue(sent(yield* refusing.runTurn(refused.providerThread, "Try again.")));

        // Corrupt state and a record for another native session both fail safe.
        const record = thread.nativeMetadata!.acpInstructions!;
        for (const acpInstructions of [
          { ...record, blocks: { ...record.blocks, mode: "not-a-digest" } },
          { ...record, sessionId: "another-conversation" },
        ]) {
          assert.isTrue(
            sent(
              yield* (yield* attach()).runTurn(
                { ...thread, nativeMetadata: { ...thread.nativeMetadata, acpInstructions } },
                "Unknown delivery.",
              ),
            ),
          );
        }
      }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  it.live(
    "keeps instruction delivery exact over a long seeded session with restarts, errors and drops",
    () =>
      Effect.gen(function* () {
        const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const path = yield* Path.Path;
        const selfInvocation = yield* resolveSelfInvocation();
        const mockAgentPath = yield* path.fromFileUrl(
          new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
        );
        const instanceId = ProviderInstanceId.make("acp-test-instruction-long");
        const threadId = ThreadId.make("thread-acp-instruction-long");
        yield* (yield* McpProviderSessions.McpProviderSessions).set({
          environmentId: EnvironmentId.make("environment-acp-instruction-long"),
          threadId,
          providerSessionId: "mcp-session-acp-instruction-long",
          providerInstanceId: instanceId,
          endpoint: "http://127.0.0.1:43123/mcp",
          authorizationHeader: "Bearer instruction-long-token",
          browserToolsAvailable: false,
        });
        const modelSelection = { instanceId, model: "default" } as const;
        const policy = (interactionMode: "default" | "plan") =>
          ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
            runtimeMode: "full-access",
            interactionMode,
            cwd: process.cwd(),
          });
        const now = yield* DateTime.now;
        let ordinal = 0;
        // One adapter per segment: an app restart or idle release between segments.
        const attach = Effect.fnUntraced(function* (environment: Record<string, string>) {
          const protocolEvents = yield* Queue.unbounded<EffectAcpProtocol.AcpProtocolLogEvent>();
          const adapter = yield* makeAcpAdapterV2({
            instanceId,
            flavor: {
              driver: ACP_TEST_DRIVER,
              capabilities: AcpProviderCapabilitiesV2,
              supportsCompaction: true,
              makeRuntime: makeMockRuntime({
                childProcessSpawner,
                mockAgentPath,
                protocolEvents,
                environment,
                wrapRuntime: (runtime: AcpSessionRuntime.AcpSessionRuntime["Service"]) => ({
                  ...runtime,
                  prompt: (
                    payload: Parameters<typeof runtime.prompt>[0],
                    options: Parameters<typeof runtime.prompt>[1],
                  ) => runtime.prompt(payload, options).pipe(Effect.tap(() => runtime.drainEvents)),
                }),
              }),
            },
            selfInvocation,
          });
          const runtime = yield* adapter.openSession({
            threadId,
            providerSessionId: ProviderSessionId.make(`provider-session-acp-long-${ordinal}`),
            modelSelection,
            runtimePolicy: policy("default"),
          });
          const runTurn = Effect.fnUntraced(function* (
            providerThread: OrchestrationV2ProviderThread,
            messageText: string,
            interactionMode: "default" | "plan",
          ) {
            yield* runtime.startTurn({
              ...makeTurnInput({
                threadId,
                providerThread,
                instanceId,
                runtimePolicy: policy(interactionMode),
                now,
                ordinal: ++ordinal,
                messageText,
              }),
              nativeThreadHasTurns: providerThread.lastRunOrdinal !== null,
            });
            let persisted = providerThread;
            yield* runtime.events.pipe(
              Stream.tap((event) =>
                Effect.sync(() => {
                  if (event.type === "provider_thread.updated") persisted = event.providerThread;
                }),
              ),
              Stream.takeUntil((event) => event.type === "turn.terminal"),
              Stream.runDrain,
            );
            while (true) {
              const event = yield* Queue.take(protocolEvents);
              if (event.direction === "outgoing" && rawProtocolMethod(event) === "session/prompt") {
                return { prompt: rawProtocolPromptText(event), providerThread: persisted };
              }
            }
          });
          const rollback = (providerThread: OrchestrationV2ProviderThread) =>
            runtime
              .rollbackThread({
                providerThread,
                providerThreadTurns: [],
                target: {
                  type: "thread_start",
                  checkpointId: CheckpointId.make("checkpoint-acp-long-rollback"),
                  appRunOrdinal: 0,
                },
              })
              .pipe(Effect.map((result) => result.providerThread));
          return { runtime, runTurn, rollback };
        });

        // mulberry32: the same plan on every run.
        let seed = 0x2026_1129;
        const random = () => {
          seed = (seed + 0x6d2b79f5) | 0;
          let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
          t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
          return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
        };
        type Action =
          | "plain"
          | "fail"
          | "refuse"
          | "cancel"
          | "compact"
          | "drop"
          | "mode"
          | "big"
          | "rollback"
          | "exit"
          | "dropfail"
          | "zero";
        const pick = (): Action => {
          const r = random();
          return r < 0.03
            ? "fail"
            : r < 0.06
              ? "refuse"
              : r < 0.09
                ? "cancel"
                : r < 0.11
                  ? "compact"
                  : r < 0.14
                    ? "drop"
                    : r < 0.18
                      ? "mode"
                      : r < 0.3
                        ? "big"
                        : r < 0.32
                          ? "rollback"
                          : r < 0.34
                            ? "exit"
                            : r < 0.36
                              ? "dropfail"
                              : r < 0.38
                                ? "zero"
                                : "plain";
        };
        const isFull = (prompt: string) =>
          prompt.includes("SSHCode orchestration") && prompt.includes("<runtime_info>");
        const DROPS = [
          [511_423, 31_382],
          [203_199, 105_753],
        ] as const;

        const created = yield* (yield* attach({})).runtime.ensureThread({
          threadId,
          modelSelection,
          runtimePolicy: policy("default"),
        });
        let thread: OrchestrationV2ProviderThread = {
          ...created,
          nativeThreadRef: {
            driver: ACP_TEST_DRIVER,
            nativeId: "native-long-session",
            strength: "strong",
          },
        };
        let mode: "default" | "plan" = "default";
        // What the model expects the session to hold: owed means every block must go out.
        let owed = true; // the first prompt of a conversation carries every block
        let heldMode: "default" | "plan" | undefined;
        let silent = 0; // settled turns since a trusted reading or a full delivery
        let usage = 30_000; // last reported context size; grows except at a drop
        let drops = 0;
        let prompts = 0;
        let fullSends = 0;
        let legitimate = 0;
        let resends = 0;
        let lastWasResend = false;
        let previousHadReading = false;
        const seen = new Map<Action, number>();
        // A rollback starts a replacement agent whose prompt count restarts at 1, so it
        // opens a segment: the segment's per-prompt plan then lines up with that agent.
        let rollbackNext = false;
        // About 270 seeded prompts, then a silent finale of 21 prompts with no readings,
        // so the prompt-count resend must fire as well.
        const SEEDED_PROMPTS = 270;
        let finaleDone = false;
        while (!finaleDone) {
          const finale = prompts >= SEEDED_PROMPTS;
          finaleDone = finale;
          const length = finale ? 21 : 5 + Math.floor(random() * 11);
          const reporting = !finale && random() < 0.5;
          const plan: Array<Action> = [];
          for (let i = 0; i < length; i++) plan.push(finale ? "plain" : pick());
          // One RPC failure per process at most: a plain failure or one right after a drop.
          const failAt = plan.findIndex((action) => action === "fail" || action === "dropfail");
          const readings: Array<string> = [];
          // Context size after each planned prompt, so an early exit keeps it exact.
          const usageAfter: Array<number> = [];
          let segmentUsage = usage;
          let plannedDrops = drops;
          for (const [i, action] of plan.entries()) {
            if (action === "drop" || (action === "dropfail" && i === failAt)) {
              // The drop within one step, with the real numbers.
              const [before, after] = DROPS[plannedDrops % DROPS.length]!;
              plannedDrops += 1;
              readings.push(`${Math.max(before, segmentUsage + 1_000)}|${after}`);
              segmentUsage = after;
            } else if (action === "zero") {
              // A placeholder after the re-attach: neither a reading nor a drop.
              readings.push("0");
            } else if (reporting) {
              segmentUsage += 1_000;
              readings.push(String(segmentUsage));
            } else {
              readings.push("");
            }
            usageAfter.push(segmentUsage);
          }
          const environment: Record<string, string> = {
            T3_ACP_USAGE_USED_TOKENS: readings.join(","),
            T3_ACP_REFUSE_PROMPT_ORDINALS: plan
              .flatMap((action, i) => (action === "refuse" ? [String(i + 1)] : []))
              .join(","),
            T3_ACP_CANCEL_PROMPT_ORDINALS: plan
              .flatMap((action, i) => (action === "cancel" ? [String(i + 1)] : []))
              .join(","),
            ...(failAt < 0 ? {} : { T3_ACP_FAIL_PROMPT_ORDINAL: String(failAt + 1) }),
            T3_ACP_CRASH_PROMPT: "1",
          };
          const segment = yield* attach(environment);
          if (rollbackNext) {
            rollbackNext = false;
            seen.set("rollback", (seen.get("rollback") ?? 0) + 1);
            // As CheckpointRollbackService does, the rolled-back thread drops its usage.
            thread = { ...(yield* segment.rollback(thread)), contextUsage: null };
            owed = true; // a fresh native session holds nothing
            heldMode = undefined;
            silent = 0;
          }
          for (let i = 0; i < plan.length; i++) {
            let action = plan[i]!;
            if ((action === "fail" || action === "dropfail") && i !== failAt) action = "plain";
            if (action === "rollback") {
              rollbackNext = true;
              break;
            }
            if (action === "mode") mode = mode === "default" ? "plan" : "default";
            const message =
              action === "compact"
                ? "/compact"
                : action === "exit"
                  ? "crash now"
                  : action === "big"
                    ? `Prompt ${prompts}. ${"x".repeat(25_000)}`
                    : `Prompt ${prompts}.`;
            seen.set(action, (seen.get(action) ?? 0) + 1);
            const turn = yield* segment.runTurn(thread, message, mode);
            prompts += 1;
            const blocks = turn.prompt.split("<t3_code_instructions>").length - 1;
            assert.isAtMost(blocks, 1, `prompt ${prompts} carries the blocks twice`);
            const full = isFull(turn.prompt);
            // After 20 silent turns the next prompt resends every block, once.
            const resendDue = !owed && heldMode !== undefined && silent >= 20;
            if (action === "compact") {
              assert.equal(turn.prompt, "/compact");
            } else if (owed || resendDue) {
              assert.isTrue(full, `prompt ${prompts} owed every block`);
            } else if (mode !== heldMode) {
              assert.equal(blocks, 1, `prompt ${prompts} owed the mode`);
              assert.isFalse(full, `prompt ${prompts} sent every block for a mode change`);
            } else {
              assert.equal(turn.prompt, message, `prompt ${prompts} owed nothing`);
            }
            if (full) {
              fullSends += 1;
              if (owed) {
                legitimate += 1;
              } else {
                resends += 1;
                assert.isFalse(previousHadReading, `prompt ${prompts}: a resend after a reading`);
                assert.isFalse(lastWasResend, `prompt ${prompts}: two resends in a row`);
              }
            }
            lastWasResend = full && !owed;
            // A refusal, an RPC error or an agent that exits first: not delivered.
            const accepted =
              action !== "fail" &&
              action !== "dropfail" &&
              action !== "refuse" &&
              action !== "exit";
            if (blocks > 0 && accepted) heldMode = mode;
            if (full && accepted) owed = false;
            if (action === "compact" || action === "drop" || action === "dropfail") {
              owed = true;
              if (action !== "compact") drops += 1;
            }
            usage = usageAfter[i]!;
            // The agent exits before it reports anything.
            const reading = action === "exit" ? "" : (readings[i] ?? "");
            previousHadReading = reading !== "" && reading !== "0";
            silent = previousHadReading ? 0 : full && accepted ? 1 : silent + 1;
            assert.equal(
              turn.providerThread.nativeMetadata?.acpInstructions?.promptsWithoutReading ?? 0,
              silent,
              `prompt ${prompts}: silent-turn count`,
            );
            thread = turn.providerThread;
            // The agent is gone: the next prompt goes to a new runtime.
            if (action === "exit") break;
          }
        }
        // Every full send was owed (first prompt, compaction, drop, rollback or a delivery
        // that did not settle) or was the prompt-count resend.
        assert.equal(fullSends, legitimate + resends);
        // The seed exercises every fault at least once, and the resend.
        for (const action of [
          "fail",
          "refuse",
          "cancel",
          "compact",
          "drop",
          "mode",
          "big",
          "rollback",
          "exit",
          "dropfail",
          "zero",
        ] as const) {
          assert.isAbove(seen.get(action) ?? 0, 0, action);
        }
        assert.isAtLeast(resends, 1, "the silent finale resends");
      }).pipe(Effect.provide(layerTest), Effect.scoped),
    { timeout: 120_000 },
  );

  it.live(
    "keeps mid-turn compaction when a prompt with an instruction diff fails with an RPC error",
    () =>
      Effect.gen(function* () {
        const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const path = yield* Path.Path;
        const selfInvocation = yield* resolveSelfInvocation();
        const mockAgentPath = yield* path.fromFileUrl(
          new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
        );
        const instanceId = ProviderInstanceId.make("acp-test-review5-compaction-undo");
        const threadId = ThreadId.make("thread-acp-review5-compaction-undo");
        const modelSelection = { instanceId, model: "default" } as const;
        const policy = (interactionMode: "default" | "plan") =>
          ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
            runtimeMode: "full-access",
            interactionMode,
            cwd: process.cwd(),
          });
        const now = yield* DateTime.now;
        let ordinal = 0;
        const attach = Effect.fnUntraced(function* (environment?: Record<string, string>) {
          const protocolEvents = yield* Queue.unbounded<EffectAcpProtocol.AcpProtocolLogEvent>();
          const adapter = yield* makeAcpAdapterV2({
            instanceId,
            flavor: {
              driver: ACP_TEST_DRIVER,
              capabilities: AcpProviderCapabilitiesV2,
              supportsCompaction: true,
              makeRuntime: makeMockRuntime({
                childProcessSpawner,
                mockAgentPath,
                protocolEvents,
                ...(environment === undefined ? {} : { environment }),
              }),
            },
            selfInvocation,
          });
          const runtime = yield* adapter.openSession({
            threadId,
            providerSessionId: ProviderSessionId.make(`provider-session-review5-undo-${ordinal}`),
            modelSelection,
            runtimePolicy: policy("default"),
          });
          const runTurn = Effect.fnUntraced(function* (
            providerThread: OrchestrationV2ProviderThread,
            messageText: string,
            interactionMode: "default" | "plan" = "default",
          ) {
            yield* runtime.startTurn({
              ...makeTurnInput({
                threadId,
                providerThread,
                instanceId,
                runtimePolicy: policy(interactionMode),
                now,
                ordinal: ++ordinal,
                messageText,
              }),
              nativeThreadHasTurns: ordinal > 1,
            });
            let persisted = providerThread;
            yield* runtime.events.pipe(
              Stream.tap((event) =>
                Effect.sync(() => {
                  if (event.type === "provider_thread.updated") persisted = event.providerThread;
                }),
              ),
              Stream.takeUntil((event) => event.type === "turn.terminal"),
              Stream.runDrain,
            );
            while (true) {
              const event = yield* Queue.take(protocolEvents);
              if (event.direction === "outgoing" && rawProtocolMethod(event) === "session/prompt") {
                return { prompt: rawProtocolPromptText(event), providerThread: persisted };
              }
            }
          });
          return {
            runTurn,
            ensureThread: runtime.ensureThread({
              threadId,
              modelSelection,
              runtimePolicy: policy("default"),
            }),
          };
        });

        const first = yield* attach({
          T3_ACP_USAGE_USED_TOKENS: "511423,31382",
          T3_ACP_FAIL_PROMPT_ORDINAL: "2",
        });
        const created = yield* first.ensureThread;
        const turn1 = yield* first.runTurn(created, "Long work in default mode.", "default");
        assert.isDefined(turn1.providerThread.nativeMetadata?.acpInstructions?.blocks);
        // Turn 2 switches to Plan (so delivered !== undefined), hits a silent compaction drop
        // mid-turn (511,423 -> 31,382), and then fails with an RPC error.
        const turn2 = yield* first.runTurn(turn1.providerThread, "Plan after compaction.", "plan");
        // The failed prompt records nothing, and keeps compacted: true seen during the turn.
        assert.isTrue(turn2.providerThread.nativeMetadata?.acpInstructions?.compacted);
        // After a restart / re-attach, Turn 3 in default mode must resend full instructions.
        const turn3 = yield* (yield* attach()).runTurn(
          turn2.providerThread,
          "After restart and compaction.",
          "default",
        );
        assert.include(turn3.prompt, "<t3_code_instructions>");
        // This thread has no T3 MCP session, so a full send is mode plus runtime, no policy.
        assert.include(turn3.prompt, "<runtime_info>");
      }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  it.live("records nothing when the agent exits before its prompt settles", () =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const path = yield* Path.Path;
      const selfInvocation = yield* resolveSelfInvocation();
      const mockAgentPath = yield* path.fromFileUrl(
        new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
      );
      const instanceId = ProviderInstanceId.make("acp-test-review5-dead-dispatch");
      const threadId = ThreadId.make("thread-acp-review5-dead-dispatch");
      const modelSelection = { instanceId, model: "default" } as const;
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const now = yield* DateTime.now;
      const makeAdapter = (
        onPrompt?: (peer: AcpSessionRuntime.AcpSessionRuntime["Service"]) => Effect.Effect<void>,
      ) => {
        const protocolEvents = Queue.unbounded<EffectAcpProtocol.AcpProtocolLogEvent>();
        return Effect.gen(function* () {
          const events = yield* protocolEvents;
          const adapter = yield* makeAcpAdapterV2({
            instanceId,
            flavor: {
              driver: ACP_TEST_DRIVER,
              capabilities: AcpProviderCapabilitiesV2,
              makeRuntime: makeMockRuntime({
                childProcessSpawner,
                mockAgentPath,
                protocolEvents: events,
                environment: { T3_ACP_HANG_PROMPT_FOREVER: onPrompt ? "1" : "0" },
                ...(onPrompt === undefined
                  ? {}
                  : {
                      wrapRuntime: (peer) => ({
                        ...peer,
                        prompt: (payload, options) =>
                          Effect.gen(function* () {
                            // Once the prompt went out, the agent process exits without
                            // answering (a dying process on turn 1).
                            const killer = yield* Effect.forkDetach(
                              (options?.dispatched === undefined
                                ? Effect.void
                                : Deferred.await(options.dispatched)
                              ).pipe(Effect.andThen(onPrompt(peer))),
                            );
                            return yield* peer
                              .prompt(payload, options)
                              .pipe(Effect.ensuring(Fiber.interrupt(killer)));
                          }),
                      }),
                    }),
              }),
            },
            selfInvocation,
          });
          return { adapter, protocolEvents: events };
        });
      };

      const first = yield* makeAdapter((peer) => peer.notify("_test/exit", {}).pipe(Effect.ignore));
      const runtime1 = yield* first.adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-review5-dead-1"),
        modelSelection,
        runtimePolicy,
      });
      const created = yield* runtime1.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy,
      });
      yield* runtime1.startTurn({
        ...makeTurnInput({
          threadId,
          providerThread: created,
          instanceId,
          runtimePolicy,
          now,
          ordinal: 1,
          messageText: "First prompt to dying process.",
        }),
        nativeThreadHasTurns: false,
      });
      let persisted = created;
      // Drain until the adapter's event stream fails on transport termination.
      yield* runtime1.events.pipe(
        Stream.tap((event) =>
          Effect.sync(() => {
            if (event.type === "provider_thread.updated") persisted = event.providerThread;
          }),
        ),
        Stream.runDrain,
        Effect.ignore,
      );
      assert.isUndefined(persisted.nativeMetadata?.acpInstructions?.blocks);

      const second = yield* makeAdapter();
      const runtime2 = yield* second.adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-review5-dead-2"),
        modelSelection,
        runtimePolicy,
      });
      yield* runtime2.startTurn({
        ...makeTurnInput({
          threadId,
          providerThread: persisted,
          instanceId,
          runtimePolicy,
          now,
          ordinal: 2,
          messageText: "Retry after crash.",
        }),
        nativeThreadHasTurns: false,
      });
      yield* runtime2.events.pipe(
        Stream.takeUntil((event) => event.type === "turn.terminal"),
        Stream.runDrain,
      );
      while (true) {
        const event = yield* Queue.take(second.protocolEvents);
        if (event.direction === "outgoing" && rawProtocolMethod(event) === "session/prompt") {
          assert.include(rawProtocolPromptText(event), "<t3_code_instructions>");
          break;
        }
      }
    }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  it.live(
    "preserves persisted context usage when resume receives a pre-turn 0 or replayed usage reading",
    () =>
      Effect.gen(function* () {
        const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const path = yield* Path.Path;
        const selfInvocation = yield* resolveSelfInvocation();
        const mockAgentPath = yield* path.fromFileUrl(
          new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
        );
        const instanceId = ProviderInstanceId.make("acp-test-review5-resume-usage");
        const threadId = ThreadId.make("thread-acp-review5-resume-usage");
        const modelSelection = { instanceId, model: "default" } as const;
        const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: process.cwd(),
        });
        const now = yield* DateTime.now;

        const firstAdapter = yield* makeAcpAdapterV2({
          instanceId,
          flavor: {
            driver: ACP_TEST_DRIVER,
            capabilities: AcpProviderCapabilitiesV2,
            makeRuntime: makeMockRuntime({
              childProcessSpawner,
              mockAgentPath,
              environment: { T3_ACP_USAGE_USED_TOKENS: "511423" },
            }),
          },
          selfInvocation,
        });
        const runtime1 = yield* firstAdapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make("provider-session-review5-resume-1"),
          modelSelection,
          runtimePolicy,
        });
        const created = {
          ...(yield* runtime1.ensureThread({ threadId, modelSelection, runtimePolicy })),
          nativeThreadRef: {
            driver: ACP_TEST_DRIVER,
            nativeId: "native-resume-usage",
            strength: "strong" as const,
          },
        };
        yield* runtime1.startTurn({
          ...makeTurnInput({
            threadId,
            providerThread: created,
            instanceId,
            runtimePolicy,
            now,
            ordinal: 1,
            messageText: "Build up context.",
          }),
          nativeThreadHasTurns: false,
        });
        let afterTurn1: OrchestrationV2ProviderThread = created;
        yield* runtime1.events.pipe(
          Stream.tap((event) =>
            Effect.sync(() => {
              if (event.type === "provider_thread.updated") afterTurn1 = event.providerThread;
            }),
          ),
          Stream.takeUntil((event) => event.type === "turn.terminal"),
          Stream.runDrain,
        );
        assert.equal(afterTurn1.contextUsage?.usedTokens, 511_423);

        // Fresh runtime re-attaches via resumeThread; during session/load (while loadingSessionId
        // is set, or as a 0 placeholder on setup) a usage_update arrives before startTurn.
        let loadCalled = false;
        let sessionUpdateHandler:
          | ((
              notification: EffectAcpSchema.SessionNotification,
            ) => Effect.Effect<void, EffectAcpErrors.AcpError>)
          | undefined;
        const secondAdapter = yield* makeAcpAdapterV2({
          instanceId,
          flavor: {
            driver: ACP_TEST_DRIVER,
            capabilities: AcpProviderCapabilitiesV2,
            makeRuntime: makeMockRuntime({
              childProcessSpawner,
              mockAgentPath,
              environment: { T3_ACP_USAGE_USED_TOKENS: "31382" },
              wrapRuntime: (peer) => ({
                ...peer,
                handleSessionUpdate: (handler) => {
                  sessionUpdateHandler = handler;
                  return peer.handleSessionUpdate(handler);
                },
                loadSession: (sessionId, activationOptions) =>
                  peer.loadSession(sessionId, activationOptions).pipe(
                    Effect.tap(() =>
                      Effect.sync(() => {
                        loadCalled = true;
                      }).pipe(
                        Effect.andThen(
                          sessionUpdateHandler?.({
                            sessionId,
                            update: {
                              sessionUpdate: "usage_update",
                              used: 0,
                              size: 1_048_576,
                            },
                          }) ?? Effect.void,
                        ),
                      ),
                    ),
                  ),
              }),
            }),
          },
          selfInvocation,
        });
        const runtime2 = yield* secondAdapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make("provider-session-review5-resume-2"),
          modelSelection,
          runtimePolicy,
        });
        const resumed = yield* runtime2.resumeThread({
          providerThread: afterTurn1,
          modelSelection,
          runtimePolicy,
        });
        assert.isTrue(loadCalled);
        assert.equal(resumed.contextUsage?.usedTokens, 511_423);

        yield* runtime2.startTurn({
          ...makeTurnInput({
            threadId,
            providerThread: resumed,
            instanceId,
            runtimePolicy,
            now,
            ordinal: 2,
            messageText: "After re-attach and silent compaction.",
          }),
          nativeThreadHasTurns: true,
        });
        let afterTurn2 = resumed;
        yield* runtime2.events.pipe(
          Stream.tap((event) =>
            Effect.sync(() => {
              if (event.type === "provider_thread.updated") afterTurn2 = event.providerThread;
            }),
          ),
          Stream.takeUntil((event) => event.type === "turn.terminal"),
          Stream.runDrain,
        );
        assert.isTrue(afterTurn2.nativeMetadata?.acpInstructions?.compacted);
      }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  it.live("detects a silent compaction on a forked session's first turn", () =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const path = yield* Path.Path;
      const selfInvocation = yield* resolveSelfInvocation();
      const mockAgentPath = yield* path.fromFileUrl(
        new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
      );
      const protocolEvents = yield* Queue.unbounded<EffectAcpProtocol.AcpProtocolLogEvent>();
      const instanceId = ProviderInstanceId.make("acp-test-review6-fork-drop");
      const sourceThreadId = ThreadId.make("thread-acp-review6-fork-source");
      const targetThreadId = ThreadId.make("thread-acp-review6-fork-target");
      for (const threadId of [sourceThreadId, targetThreadId]) {
        yield* (yield* McpProviderSessions.McpProviderSessions).set({
          environmentId: EnvironmentId.make("env-acp-review6-fork-drop"),
          threadId,
          providerSessionId: `mcp-${threadId}`,
          providerInstanceId: instanceId,
          endpoint: "http://127.0.0.1:43123/mcp",
          authorizationHeader: "Bearer review6-fork-token",
          browserToolsAvailable: false,
        });
      }
      const adapter = yield* makeAcpAdapterV2({
        instanceId,
        flavor: {
          driver: ACP_TEST_DRIVER,
          capabilities: AcpProviderCapabilitiesV2,
          makeRuntime: makeMockRuntime({
            childProcessSpawner,
            mockAgentPath,
            protocolEvents,
            environment: { T3_ACP_USAGE_USED_TOKENS: "511423,31382" },
            wrapRuntime: (peer) => ({
              ...peer,
              prompt: (payload, options) =>
                peer.prompt(payload, options).pipe(Effect.tap(() => peer.drainEvents)),
            }),
          }),
        },
        selfInvocation,
      });
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const modelSelection = { instanceId, model: "default" } as const;
      const now = yield* DateTime.now;
      const runtime = yield* adapter.openSession({
        threadId: sourceThreadId,
        providerSessionId: ProviderSessionId.make("provider-session-review6-fork"),
        modelSelection,
        runtimePolicy,
      });
      const sourceThread = yield* runtime.ensureThread({
        threadId: sourceThreadId,
        modelSelection,
        runtimePolicy,
      });
      yield* runtime.startTurn({
        ...makeTurnInput({
          threadId: sourceThreadId,
          providerThread: sourceThread,
          instanceId,
          runtimePolicy,
          now,
          ordinal: 1,
          messageText: "Fill source context near compaction.",
        }),
        nativeThreadHasTurns: false,
      });
      let persistedSource = sourceThread;
      yield* runtime.events.pipe(
        Stream.tap((event) =>
          Effect.sync(() => {
            if (event.type === "provider_thread.updated") persistedSource = event.providerThread;
          }),
        ),
        Stream.takeUntil((event) => event.type === "turn.terminal"),
        Stream.runDrain,
      );
      assert.equal(persistedSource.contextUsage?.usedTokens, 511_423);
      assert.isDefined(persistedSource.nativeMetadata?.acpInstructions?.blocks);

      const forkedThread = yield* runtime.forkThread({
        sourceProviderThread: persistedSource,
        targetThreadId,
      });
      assert.isDefined(forkedThread.nativeMetadata?.acpInstructions?.blocks);
      yield* Queue.takeAll(protocolEvents);

      // Turn 1 on the fork inherits the 511K conversation without resending blocks,
      // and silently compacts down to 31,382 tokens.
      yield* runtime.startTurn({
        ...makeTurnInput({
          threadId: targetThreadId,
          providerThread: forkedThread,
          instanceId,
          runtimePolicy,
          now,
          ordinal: 1,
          messageText: "First turn on forked 511K session hits silent compaction.",
        }),
        nativeThreadHasTurns: true,
      });
      let afterForkTurn1 = forkedThread;
      yield* runtime.events.pipe(
        Stream.tap((event) =>
          Effect.sync(() => {
            if (event.type === "provider_thread.updated") afterForkTurn1 = event.providerThread;
          }),
        ),
        Stream.takeUntil((event) => event.type === "turn.terminal"),
        Stream.runDrain,
      );
      assert.isTrue(
        afterForkTurn1.nativeMetadata?.acpInstructions?.compacted,
        "forked session must inherit source contextUsage so a Turn-1 silent compaction is detected",
      );
    }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  it.live("keeps a refused prompt-count resend owed across a re-attach", () =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const path = yield* Path.Path;
      const selfInvocation = yield* resolveSelfInvocation();
      const mockAgentPath = yield* path.fromFileUrl(
        new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
      );
      const instanceId = ProviderInstanceId.make("acp-test-review6-budget-undo");
      const threadId = ThreadId.make("thread-acp-review6-budget-undo");
      const modelSelection = { instanceId, model: "default" } as const;
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const now = yield* DateTime.now;
      let ordinal = 0;
      const attach = Effect.fnUntraced(function* (environment?: Record<string, string>) {
        const protocolEvents = yield* Queue.unbounded<EffectAcpProtocol.AcpProtocolLogEvent>();
        const adapter = yield* makeAcpAdapterV2({
          instanceId,
          flavor: {
            driver: ACP_TEST_DRIVER,
            capabilities: AcpProviderCapabilitiesV2,
            makeRuntime: makeMockRuntime({
              childProcessSpawner,
              mockAgentPath,
              protocolEvents,
              ...(environment === undefined ? {} : { environment }),
            }),
          },
          selfInvocation,
        });
        const runtime = yield* adapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make(`provider-session-review6-budget-${ordinal}`),
          modelSelection,
          runtimePolicy,
        });
        const runTurn = Effect.fnUntraced(function* (
          providerThread: OrchestrationV2ProviderThread,
          messageText: string,
          nativeThreadHasTurns: boolean,
        ) {
          yield* runtime.startTurn({
            ...makeTurnInput({
              threadId,
              providerThread,
              instanceId,
              runtimePolicy,
              now,
              ordinal: ++ordinal,
              messageText,
            }),
            nativeThreadHasTurns,
          });
          let persisted = providerThread;
          yield* runtime.events.pipe(
            Stream.tap((event) =>
              Effect.sync(() => {
                if (event.type === "provider_thread.updated") persisted = event.providerThread;
              }),
            ),
            Stream.takeUntil((event) => event.type === "turn.terminal"),
            Stream.runDrain,
          );
          while (true) {
            const event = yield* Queue.take(protocolEvents);
            if (event.direction === "outgoing" && rawProtocolMethod(event) === "session/prompt") {
              return { prompt: rawProtocolPromptText(event), providerThread: persisted };
            }
          }
        });
        return {
          runTurn,
          ensureThread: runtime.ensureThread({ threadId, modelSelection, runtimePolicy }),
        };
      });

      const first = yield* attach();
      const created = yield* first.ensureThread;
      let thread: OrchestrationV2ProviderThread = {
        ...created,
        nativeThreadRef: {
          driver: ACP_TEST_DRIVER,
          nativeId: "native-review6-budget-undo",
          strength: "strong",
        },
        contextUsage: null,
      };
      for (let n = 1; n <= 20; n++) {
        const turn = yield* first.runTurn(thread, `Prompt ${n}.`, n > 1);
        thread = turn.providerThread;
      }
      assert.equal(thread.nativeMetadata?.acpInstructions?.promptsWithoutReading, 20);
      // Twenty silent turns: prompt 21 resends every block, and is refused.
      const prompt21 = yield* (yield* attach({
        T3_ACP_REFUSE_PROMPT_ORDINALS: "1",
      })).runTurn(thread, "Prompt 21.", true);
      assert.include(prompt21.prompt, "<t3_code_instructions>");
      // The resend is still owed on the next runtime, and once delivered it is settled.
      const next = yield* attach();
      const prompt22 = yield* next.runTurn(prompt21.providerThread, "Prompt 22.", true);
      assert.include(prompt22.prompt, "<t3_code_instructions>");
      assert.equal(
        prompt22.providerThread.nativeMetadata?.acpInstructions?.promptsWithoutReading,
        1,
      );
      assert.equal(
        (yield* next.runTurn(prompt22.providerThread, "Prompt 23.", true)).prompt,
        "Prompt 23.",
      );
    }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  it.live("leaves nothing recorded when a hard Stop lands before turn 1 settles", () =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const path = yield* Path.Path;
      const selfInvocation = yield* resolveSelfInvocation();
      const mockAgentPath = yield* path.fromFileUrl(
        new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
      );
      const instanceId = ProviderInstanceId.make("acp-test-review6-hard-stop");
      const threadId = ThreadId.make("thread-acp-review6-hard-stop");
      const modelSelection = { instanceId, model: "default" } as const;
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const now = yield* DateTime.now;
      const protocolEvents = yield* Queue.unbounded<EffectAcpProtocol.AcpProtocolLogEvent>();
      let spawnCount = 0;
      const adapter = yield* makeAcpAdapterV2({
        instanceId,
        flavor: {
          driver: ACP_TEST_DRIVER,
          capabilities: AcpProviderCapabilitiesV2,
          restartRuntimeAfterInterrupt: true,
          terminateRuntimeProcessGroupOnInterrupt: true,
          makeRuntime: (runtimeInput) =>
            makeMockRuntime({
              childProcessSpawner,
              mockAgentPath,
              protocolEvents,
              environment: {
                T3_ACP_HANG_PROMPT_FOREVER: ++spawnCount === 1 ? "1" : "0",
              },
              wrapRuntime: (peer) => ({
                ...peer,
                terminateProcessGroup: Effect.void,
              }),
            })(runtimeInput),
        },
        selfInvocation,
      });
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-review6-hard-stop"),
        modelSelection,
        runtimePolicy,
      });
      const created = yield* runtime.ensureThread({ threadId, modelSelection, runtimePolicy });
      yield* runtime.startTurn({
        ...makeTurnInput({
          threadId,
          providerThread: created,
          instanceId,
          runtimePolicy,
          now,
          ordinal: 1,
          messageText: "Turn 1 interrupted by hard Stop before agent settles.",
        }),
        nativeThreadHasTurns: false,
      });
      let providerTurnId:
        | Extract<
            ProviderAdapter.ProviderAdapterV2Event,
            { readonly type: "provider_turn.updated" }
          >["providerTurn"]["id"]
        | undefined;
      let persisted = created;
      yield* runtime.events.pipe(
        Stream.tap((event) =>
          Effect.sync(() => {
            if (event.type === "provider_turn.updated") providerTurnId = event.providerTurn.id;
            if (event.type === "provider_thread.updated") persisted = event.providerThread;
          }),
        ),
        Stream.takeUntil((event) => event.type === "provider_turn.updated"),
        Stream.runDrain,
      );
      // The agent has the prompt.
      while (true) {
        const event = yield* Queue.take(protocolEvents);
        if (event.direction === "outgoing" && rawProtocolMethod(event) === "session/prompt") {
          assert.include(rawProtocolPromptText(event), "<t3_code_instructions>");
          break;
        }
      }
      assert.isDefined(providerTurnId);
      yield* runtime.interruptTurn({
        providerThread: persisted,
        providerTurnId: providerTurnId!,
        requestRuntimeRestart: true,
      });
      yield* runtime.events.pipe(
        Stream.tap((event) =>
          Effect.sync(() => {
            if (event.type === "provider_thread.updated") persisted = event.providerThread;
          }),
        ),
        Stream.takeUntil((event) => event.type === "turn.terminal"),
        Stream.runDrain,
      );
      assert.isUndefined(persisted.nativeMetadata?.acpInstructions?.blocks);
      // The restarted agent gets every block again.
      yield* runtime.startTurn({
        ...makeTurnInput({
          threadId,
          providerThread: persisted,
          instanceId,
          runtimePolicy,
          now,
          ordinal: 2,
          messageText: "After the hard Stop.",
        }),
        nativeThreadHasTurns: true,
      });
      yield* runtime.events.pipe(
        Stream.takeUntil((event) => event.type === "turn.terminal"),
        Stream.runDrain,
      );
      while (true) {
        const event = yield* Queue.take(protocolEvents);
        if (event.direction === "outgoing" && rawProtocolMethod(event) === "session/prompt") {
          const text = rawProtocolPromptText(event);
          if (text.includes("After the hard Stop.")) {
            assert.include(text, "<t3_code_instructions>");
            break;
          }
        }
      }
    }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  it.live("never sends the prompt-count resend twice in a row", () =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const path = yield* Path.Path;
      const selfInvocation = yield* resolveSelfInvocation();
      const mockAgentPath = yield* path.fromFileUrl(
        new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
      );
      const instanceId = ProviderInstanceId.make("acp-test-review6-budget-twice");
      const threadId = ThreadId.make("thread-acp-review6-budget-twice");
      const modelSelection = { instanceId, model: "default" } as const;
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const now = yield* DateTime.now;
      const protocolEvents = yield* Queue.unbounded<EffectAcpProtocol.AcpProtocolLogEvent>();
      const adapter = yield* makeAcpAdapterV2({
        instanceId,
        flavor: {
          driver: ACP_TEST_DRIVER,
          capabilities: AcpProviderCapabilitiesV2,
          makeRuntime: makeMockRuntime({ childProcessSpawner, mockAgentPath, protocolEvents }),
        },
        selfInvocation,
      });
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-review6-budget-twice"),
        modelSelection,
        runtimePolicy,
      });
      const created = yield* runtime.ensureThread({ threadId, modelSelection, runtimePolicy });
      let thread: OrchestrationV2ProviderThread = {
        ...created,
        nativeThreadRef: {
          driver: ACP_TEST_DRIVER,
          nativeId: "native-review6-budget-twice",
          strength: "strong",
        },
        contextUsage: null,
      };
      const fullSends: Array<number> = [];
      for (let n = 1; n <= 42; n++) {
        yield* runtime.startTurn({
          ...makeTurnInput({
            threadId,
            providerThread: thread,
            instanceId,
            runtimePolicy,
            now,
            ordinal: n,
            messageText: `Prompt ${n}.`,
          }),
          nativeThreadHasTurns: n > 1,
        });
        let persisted = thread;
        yield* runtime.events.pipe(
          Stream.tap((event) =>
            Effect.sync(() => {
              if (event.type === "provider_thread.updated") persisted = event.providerThread;
            }),
          ),
          Stream.takeUntil((event) => event.type === "turn.terminal"),
          Stream.runDrain,
        );
        while (true) {
          const event = yield* Queue.take(protocolEvents);
          if (event.direction === "outgoing" && rawProtocolMethod(event) === "session/prompt") {
            if (rawProtocolPromptText(event).includes("<t3_code_instructions>")) {
              fullSends.push(n);
            }
            break;
          }
        }
        thread = persisted;
      }
      // The resend comes after every 20 turns without a reading, its own turn included.
      assert.deepEqual(fullSends, [1, 21, 41]);
    }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  it.live("ignores a restarted agent process's setup reading before its first turn", () =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const path = yield* Path.Path;
      const selfInvocation = yield* resolveSelfInvocation();
      const mockAgentPath = yield* path.fromFileUrl(
        new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
      );
      const instanceId = ProviderInstanceId.make("acp-test-review6-restart-trust");
      const threadId = ThreadId.make("thread-acp-review6-restart-trust");
      const modelSelection = { instanceId, model: "default" } as const;
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const now = yield* DateTime.now;
      let spawnCount = 0;
      let injectedSetupReading = false;
      const adapter = yield* makeAcpAdapterV2({
        instanceId,
        flavor: {
          driver: ACP_TEST_DRIVER,
          capabilities: AcpProviderCapabilitiesV2,
          restartRuntimeAfterInterrupt: true,
          terminateRuntimeProcessGroupOnInterrupt: true,
          makeRuntime: (runtimeInput) => {
            const ordinalSpawn = ++spawnCount;
            let handlerRef:
              | ((
                  notification: EffectAcpSchema.SessionNotification,
                ) => Effect.Effect<void, EffectAcpErrors.AcpError>)
              | undefined;
            return makeMockRuntime({
              childProcessSpawner,
              mockAgentPath,
              environment:
                ordinalSpawn === 1
                  ? { T3_ACP_USAGE_USED_TOKENS: "511423", T3_ACP_HANG_PROMPT_FOREVER: "0" }
                  : {},
              wrapRuntime: (peer) => ({
                ...peer,
                terminateProcessGroup: Effect.void,
                handleSessionUpdate: (handler) => {
                  handlerRef = handler;
                  return peer.handleSessionUpdate(handler);
                },
                prompt: (payload, options) =>
                  ordinalSpawn === 1 &&
                  payload.prompt.some((p) => p.type === "text" && p.text.includes("Hang turn 2"))
                    ? Effect.gen(function* () {
                        if (options?.dispatched)
                          yield* Deferred.succeed(options.dispatched, undefined);
                        return yield* Effect.never;
                      })
                    : peer.prompt(payload, options).pipe(Effect.tap(() => peer.drainEvents)),
                // On the restarted runtime (spawn 2), emit a pre-turn setup reading during
                // configureSession (after loadingSessionId has been cleared).
                getConfigOptions: peer.getConfigOptions.pipe(
                  Effect.tap(() => {
                    if (ordinalSpawn !== 2 || injectedSetupReading || handlerRef === undefined) {
                      return Effect.void;
                    }
                    injectedSetupReading = true;
                    return handlerRef({
                      sessionId: "native-review6-restart-trust",
                      update: {
                        sessionUpdate: "usage_update",
                        used: 2_263,
                        size: 1_048_576,
                      },
                    }).pipe(Effect.ignore);
                  }),
                ),
              }),
            })(runtimeInput);
          },
        },
        selfInvocation,
      });
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-review6-restart-trust"),
        modelSelection,
        runtimePolicy,
      });
      const created = {
        ...(yield* runtime.ensureThread({ threadId, modelSelection, runtimePolicy })),
        nativeThreadRef: {
          driver: ACP_TEST_DRIVER,
          nativeId: "native-review6-restart-trust",
          strength: "strong" as const,
        },
      };
      // Turn 1 establishes 511,423 tokens and adds the session to trustedUsageSessions.
      yield* runtime.startTurn({
        ...makeTurnInput({
          threadId,
          providerThread: created,
          instanceId,
          runtimePolicy,
          now,
          ordinal: 1,
          messageText: "Turn 1 reaches 511K.",
        }),
        nativeThreadHasTurns: false,
      });
      let afterTurn1: OrchestrationV2ProviderThread = created;
      yield* runtime.events.pipe(
        Stream.tap((event) =>
          Effect.sync(() => {
            if (event.type === "provider_thread.updated") afterTurn1 = event.providerThread;
          }),
        ),
        Stream.takeUntil((event) => event.type === "turn.terminal"),
        Stream.runDrain,
      );
      assert.equal(afterTurn1.contextUsage?.usedTokens, 511_423);

      // Turn 2 is hard-stopped so the next resume/turn spawns a fresh runtime inside the same adapter.
      yield* runtime.startTurn({
        ...makeTurnInput({
          threadId,
          providerThread: afterTurn1,
          instanceId,
          runtimePolicy,
          now,
          ordinal: 2,
          messageText: "Hang turn 2 for Stop.",
        }),
        nativeThreadHasTurns: true,
      });
      let turn2Id:
        | Extract<
            ProviderAdapter.ProviderAdapterV2Event,
            { readonly type: "provider_turn.updated" }
          >["providerTurn"]["id"]
        | undefined;
      yield* runtime.events.pipe(
        Stream.tap((event) =>
          Effect.sync(() => {
            if (event.type === "provider_turn.updated") turn2Id = event.providerTurn.id;
          }),
        ),
        Stream.takeUntil((event) => event.type === "provider_turn.updated"),
        Stream.runDrain,
      );
      yield* runtime.interruptTurn({
        providerThread: afterTurn1,
        providerTurnId: turn2Id!,
        requestRuntimeRestart: true,
      });
      yield* runtime.events.pipe(
        Stream.takeUntil((event) => event.type === "turn.terminal"),
        Stream.runDrain,
      );

      // resumeThread restarts the runtime; configureSession receives a pre-turn setup reading
      // (2,263) before any turn has started on the new runtime.
      const resumed = yield* runtime.resumeThread({
        providerThread: afterTurn1,
        modelSelection,
        runtimePolicy,
      });
      assert.isTrue(injectedSetupReading);
      assert.equal(
        resumed.contextUsage?.usedTokens,
        511_423,
        "restarted runtime must not trust pre-turn setup readings before starting a turn",
      );
      assert.isUndefined(resumed.nativeMetadata?.acpInstructions?.compacted);
    }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  it.live("keeps a later mode delivery when an earlier steered prompt resolves late", () =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const path = yield* Path.Path;
      const selfInvocation = yield* resolveSelfInvocation();
      const mockAgentPath = yield* path.fromFileUrl(
        new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
      );
      const instanceId = ProviderInstanceId.make("acp-test-review6-steer-order");
      const threadId = ThreadId.make("thread-acp-review6-steer-order");
      const modelSelection = { instanceId, model: "default" } as const;
      const policy = (interactionMode: "default" | "plan") =>
        ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "full-access",
          interactionMode,
          cwd: process.cwd(),
        });
      const now = yield* DateTime.now;

      for (const lateStopReason of ["end_turn", "refusal"] as const) {
        const p1Finish = yield* Deferred.make<EffectAcpSchema.PromptResponse>();
        const p1Entered = yield* Deferred.make<void>();
        const seenPrompts: Array<string> = [];
        let promptCall = 0;
        const adapter = yield* makeAcpAdapterV2({
          instanceId,
          flavor: {
            driver: ACP_TEST_DRIVER,
            capabilities: AcpProviderCapabilitiesV2,
            steersWithPrompt: () => true,
            makeRuntime: makeMockRuntime({
              childProcessSpawner,
              mockAgentPath,
              wrapRuntime: (peer) => ({
                ...peer,
                prompt: (payload, options) => {
                  promptCall += 1;
                  const text = payload.prompt
                    .map((part) => (part.type === "text" ? part.text : ""))
                    .join("");
                  seenPrompts.push(text);
                  if (promptCall === 1) {
                    // Hold prompt 1 open past steer + Turn 2 so it resolves out of order.
                    return Effect.gen(function* () {
                      if (options?.dispatched) {
                        yield* Deferred.succeed(options.dispatched, undefined);
                      }
                      yield* Deferred.succeed(p1Entered, undefined);
                      return yield* Deferred.await(p1Finish);
                    });
                  }
                  return peer.prompt(payload, options);
                },
              }),
            }),
          },
          selfInvocation,
        });
        const runtime = yield* adapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make(
            `provider-session-review6-steer-${lateStopReason}`,
          ),
          modelSelection,
          runtimePolicy: policy("default"),
        });
        const created = yield* runtime.ensureThread({
          threadId,
          modelSelection,
          runtimePolicy: policy("default"),
        });
        // Turn 1 starts in default mode (deliverySequence = 1) and stays open.
        yield* runtime.startTurn({
          ...makeTurnInput({
            threadId,
            providerThread: created,
            instanceId,
            runtimePolicy: policy("default"),
            now,
            ordinal: 1,
            messageText: "Turn 1 in default mode.",
          }),
          nativeThreadHasTurns: false,
        });
        yield* Deferred.await(p1Entered);
        let turn1Id:
          | Extract<
              ProviderAdapter.ProviderAdapterV2Event,
              { readonly type: "provider_turn.updated" }
            >["providerTurn"]["id"]
          | undefined;
        let persisted = created;
        yield* runtime.events.pipe(
          Stream.tap((event) =>
            Effect.sync(() => {
              if (event.type === "provider_turn.updated") turn1Id = event.providerTurn.id;
              if (event.type === "provider_thread.updated") persisted = event.providerThread;
            }),
          ),
          Stream.takeUntil((event) => event.type === "provider_turn.updated"),
          Stream.runDrain,
        );
        assert.isDefined(turn1Id);
        // Steer Turn 1 (prompt 2, promptParts: null); Turn 1 finishes while prompt 1 stays open.
        yield* runtime.steerTurn!({
          threadId,
          runId: RunId.make(`run-review6-steer-${lateStopReason}`),
          providerThread: persisted,
          providerTurnId: turn1Id!,
          message: {
            messageId: MessageId.make(`msg-review6-steer-${lateStopReason}`),
            text: "Steer finishes turn 1.",
            attachments: [],
            createdBy: "user",
            creationSource: "web",
          },
        });
        yield* runtime.events.pipe(
          Stream.tap((event) =>
            Effect.sync(() => {
              if (event.type === "provider_thread.updated") persisted = event.providerThread;
            }),
          ),
          Stream.takeUntil((event) => event.type === "turn.terminal"),
          Stream.runDrain,
        );
        // Turn 2 switches to plan mode (deliverySequence = 2) and completes.
        yield* runtime.startTurn({
          ...makeTurnInput({
            threadId,
            providerThread: persisted,
            instanceId,
            runtimePolicy: policy("plan"),
            now,
            ordinal: 2,
            messageText: "Turn 2 switches to plan.",
          }),
          nativeThreadHasTurns: true,
        });
        yield* runtime.events.pipe(
          Stream.tap((event) =>
            Effect.sync(() => {
              if (event.type === "provider_thread.updated") persisted = event.providerThread;
            }),
          ),
          Stream.takeUntil((event) => event.type === "turn.terminal"),
          Stream.runDrain,
        );
        // Prompt 1 has not settled, so nothing is recorded yet: turn 2 sends every block.
        assert.include(seenPrompts[2]!, "SSHCode interaction mode: Plan");

        // Now prompt 1 resolves LATE (after prompt 3 / deliverySequence=2 already settled).
        yield* Deferred.succeed(p1Finish, { stopReason: lateStopReason });
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;

        // Turn 3 stays in plan mode: prompt 1's late resolution must not have overwritten
        // Plan back to Default (nor undone Plan on refusal).
        yield* runtime.startTurn({
          ...makeTurnInput({
            threadId,
            providerThread: persisted,
            instanceId,
            runtimePolicy: policy("plan"),
            now,
            ordinal: 3,
            messageText: "Turn 3 stays in plan.",
          }),
          nativeThreadHasTurns: true,
        });
        yield* runtime.events.pipe(
          Stream.takeUntil((event) => event.type === "turn.terminal"),
          Stream.runDrain,
        );
        assert.equal(
          seenPrompts[3],
          "Turn 3 stays in plan.",
          `late ${lateStopReason} on prompt 1 must not overwrite Turn 2's Plan delivery`,
        );
      }
    }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  it.live("records no instructions when an ACP v2 prompt ends with stop reason error", () =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const path = yield* Path.Path;
      const selfInvocation = yield* resolveSelfInvocation();
      const mockAgentPath = yield* path.fromFileUrl(
        new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
      );
      const instanceId = ProviderInstanceId.make("acp-test-review7-v2-error");
      const threadId = ThreadId.make("thread-acp-review7-v2-error");
      const modelSelection = { instanceId, model: "default" } as const;
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const now = yield* DateTime.now;
      const seenPrompts: Array<string> = [];
      let calls = 0;
      const adapter = yield* makeAcpAdapterV2({
        instanceId,
        flavor: {
          driver: ACP_TEST_DRIVER,
          capabilities: AcpProviderCapabilitiesV2,
          makeRuntime: makeMockRuntime({
            childProcessSpawner,
            mockAgentPath,
            wrapRuntime: (peer) => ({
              ...peer,
              prompt: (payload, options) => {
                calls += 1;
                seenPrompts.push(
                  payload.prompt.map((part) => (part.type === "text" ? part.text : "")).join(""),
                );
                if (calls === 1) {
                  return Effect.gen(function* () {
                    if (options?.dispatched) yield* Deferred.succeed(options.dispatched, undefined);
                    return {
                      stopReason: "error" as const,
                      error: { code: -32603, message: "backend failure before turn stored" },
                    };
                  });
                }
                return peer.prompt(payload, options);
              },
            }),
          }),
        },
        selfInvocation,
      });
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-review7-v2-error"),
        modelSelection,
        runtimePolicy,
      });
      const created = yield* runtime.ensureThread({ threadId, modelSelection, runtimePolicy });
      yield* runtime.startTurn({
        ...makeTurnInput({
          threadId,
          providerThread: created,
          instanceId,
          runtimePolicy,
          now,
          ordinal: 1,
          messageText: "Turn 1 fails with ACP v2 idle stopReason error.",
        }),
        nativeThreadHasTurns: false,
      });
      let persisted = created;
      yield* runtime.events.pipe(
        Stream.tap((event) =>
          Effect.sync(() => {
            if (event.type === "provider_thread.updated") persisted = event.providerThread;
          }),
        ),
        Stream.takeUntil((event) => event.type === "turn.terminal"),
        Stream.runDrain,
      );
      assert.include(seenPrompts[0]!, "<t3_code_instructions>");
      assert.isUndefined(
        persisted.nativeMetadata?.acpInstructions?.blocks,
        "ACP v2 stopReason 'error' must not record instructions as delivered",
      );
      yield* runtime.startTurn({
        ...makeTurnInput({
          threadId,
          providerThread: persisted,
          instanceId,
          runtimePolicy,
          now,
          ordinal: 2,
          messageText: "Turn 2 retries after ACP v2 error.",
        }),
        nativeThreadHasTurns: true,
      });
      yield* runtime.events.pipe(
        Stream.takeUntil((event) => event.type === "turn.terminal"),
        Stream.runDrain,
      );
      assert.include(
        seenPrompts[1]!,
        "<t3_code_instructions>",
        "Turn 2 must resend instructions after Turn 1 failed with ACP v2 stopReason 'error'",
      );
    }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  it.live(
    "costs no extra instruction copy for steers, a mode switch, Stop and a double steer",
    () =>
      Effect.gen(function* () {
        const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const path = yield* Path.Path;
        const selfInvocation = yield* resolveSelfInvocation();
        const mockAgentPath = yield* path.fromFileUrl(
          new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
        );
        const instanceId = ProviderInstanceId.make("acp-test-review7-steers");
        const threadId = ThreadId.make("thread-acp-review7-steers");
        const modelSelection = { instanceId, model: "default" } as const;
        const policy = (interactionMode: "default" | "plan") =>
          ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
            runtimeMode: "full-access",
            interactionMode,
            cwd: process.cwd(),
          });
        const now = yield* DateTime.now;
        let runSeq = 0;

        // C1: Turn 1 settles -> Turn 2 starts -> mid-turn steer (both settle orders) -> Turn 3 is bare (also across re-attach).
        for (const order of ["prompt2-first", "steer-first"] as const) {
          const p2Entered = yield* Deferred.make<void>();
          const p2Finish = yield* Deferred.make<EffectAcpSchema.PromptResponse>();
          const seen: Array<string> = [];
          let call = 0;
          const adapter = yield* makeAcpAdapterV2({
            instanceId,
            flavor: {
              driver: ACP_TEST_DRIVER,
              capabilities: AcpProviderCapabilitiesV2,
              steersWithPrompt: () => true,
              makeRuntime: makeMockRuntime({
                childProcessSpawner,
                mockAgentPath,
                wrapRuntime: (peer) => ({
                  ...peer,
                  prompt: (payload, options) => {
                    call += 1;
                    seen.push(
                      payload.prompt.map((p) => (p.type === "text" ? p.text : "")).join(""),
                    );
                    if (call === 2) {
                      return Effect.gen(function* () {
                        if (options?.dispatched)
                          yield* Deferred.succeed(options.dispatched, undefined);
                        yield* Deferred.succeed(p2Entered, undefined);
                        return yield* Deferred.await(p2Finish);
                      });
                    }
                    if (call === 3 && order === "prompt2-first") {
                      return Deferred.succeed(p2Finish, { stopReason: "end_turn" }).pipe(
                        Effect.andThen(peer.prompt(payload, options)),
                      );
                    }
                    return peer.prompt(payload, options);
                  },
                }),
              }),
            },
            selfInvocation,
          });
          const runtime = yield* adapter.openSession({
            threadId,
            providerSessionId: ProviderSessionId.make(`ps-r7-c1-${order}`),
            modelSelection,
            runtimePolicy: policy("default"),
          });
          const created = yield* runtime.ensureThread({
            threadId,
            modelSelection,
            runtimePolicy: policy("default"),
          });
          let persisted = created;
          // Turn 1 settles with record.
          yield* runtime.startTurn({
            ...makeTurnInput({
              threadId,
              providerThread: persisted,
              instanceId,
              runtimePolicy: policy("default"),
              now,
              ordinal: ++runSeq,
              messageText: "Turn 1.",
            }),
            nativeThreadHasTurns: false,
          });
          yield* runtime.events.pipe(
            Stream.tap((e) =>
              Effect.sync(() => {
                if (e.type === "provider_thread.updated") persisted = e.providerThread;
              }),
            ),
            Stream.takeUntil((e) => e.type === "turn.terminal"),
            Stream.runDrain,
          );
          assert.include(seen[0]!, "<t3_code_instructions>");
          // Turn 2 starts (bare), receives mid-turn steer (bare).
          yield* runtime.startTurn({
            ...makeTurnInput({
              threadId,
              providerThread: persisted,
              instanceId,
              runtimePolicy: policy("default"),
              now,
              ordinal: ++runSeq,
              messageText: "Turn 2.",
            }),
            nativeThreadHasTurns: true,
          });
          yield* Deferred.await(p2Entered);
          let turn2Id:
            | Extract<
                ProviderAdapter.ProviderAdapterV2Event,
                { readonly type: "provider_turn.updated" }
              >["providerTurn"]["id"]
            | undefined;
          yield* runtime.events.pipe(
            Stream.tap((e) =>
              Effect.sync(() => {
                if (e.type === "provider_turn.updated") turn2Id = e.providerTurn.id;
                if (e.type === "provider_thread.updated") persisted = e.providerThread;
              }),
            ),
            Stream.takeUntil((e) => e.type === "provider_turn.updated"),
            Stream.runDrain,
          );
          yield* runtime.steerTurn!({
            threadId,
            runId: RunId.make(`run-r7-c1-${order}`),
            providerThread: persisted,
            providerTurnId: turn2Id!,
            message: {
              messageId: MessageId.make(`msg-r7-c1-${order}`),
              text: "Steer Turn 2.",
              attachments: [],
              createdBy: "user",
              creationSource: "web",
            },
          });
          yield* runtime.events.pipe(
            Stream.tap((e) =>
              Effect.sync(() => {
                if (e.type === "provider_thread.updated") persisted = e.providerThread;
              }),
            ),
            Stream.takeUntil((e) => e.type === "turn.terminal"),
            Stream.runDrain,
          );
          if (order === "steer-first") {
            yield* Deferred.succeed(p2Finish, { stopReason: "end_turn" });
            yield* Effect.yieldNow;
          }
          assert.equal(seen[1], "Turn 2.");
          assert.equal(seen[2], "Steer Turn 2.");
          // Turn 3 is bare on the same runtime.
          yield* runtime.startTurn({
            ...makeTurnInput({
              threadId,
              providerThread: persisted,
              instanceId,
              runtimePolicy: policy("default"),
              now,
              ordinal: ++runSeq,
              messageText: "Turn 3.",
            }),
            nativeThreadHasTurns: true,
          });
          yield* runtime.events.pipe(
            Stream.takeUntil((e) => e.type === "turn.terminal"),
            Stream.runDrain,
          );
          assert.equal(seen[3], "Turn 3.", `C1 (${order}): Turn 3 must stay bare`);
        }

        // C2: Steer on Turn 1 (full blocks): bare Turn 2 when p1 settles before OR after steer (before Turn 2),
        // full resend ONLY when p1 is still unsettled when Turn 2 starts.
        for (const mode of ["p1-before-steer", "p1-after-steer", "p1-unsettled"] as const) {
          const p1Entered = yield* Deferred.make<void>();
          const p1Finish = yield* Deferred.make<EffectAcpSchema.PromptResponse>();
          const seen: Array<string> = [];
          let call = 0;
          const adapter = yield* makeAcpAdapterV2({
            instanceId,
            flavor: {
              driver: ACP_TEST_DRIVER,
              capabilities: AcpProviderCapabilitiesV2,
              steersWithPrompt: () => true,
              makeRuntime: makeMockRuntime({
                childProcessSpawner,
                mockAgentPath,
                wrapRuntime: (peer) => ({
                  ...peer,
                  prompt: (payload, options) => {
                    call += 1;
                    seen.push(
                      payload.prompt.map((p) => (p.type === "text" ? p.text : "")).join(""),
                    );
                    if (call === 1) {
                      return Effect.gen(function* () {
                        if (options?.dispatched)
                          yield* Deferred.succeed(options.dispatched, undefined);
                        yield* Deferred.succeed(p1Entered, undefined);
                        return yield* Deferred.await(p1Finish);
                      });
                    }
                    if (call === 2 && mode === "p1-before-steer") {
                      return Deferred.succeed(p1Finish, { stopReason: "end_turn" }).pipe(
                        Effect.andThen(peer.prompt(payload, options)),
                      );
                    }
                    return peer.prompt(payload, options);
                  },
                }),
              }),
            },
            selfInvocation,
          });
          const runtime = yield* adapter.openSession({
            threadId,
            providerSessionId: ProviderSessionId.make(`ps-r7-c2-${mode}`),
            modelSelection,
            runtimePolicy: policy("default"),
          });
          const created = yield* runtime.ensureThread({
            threadId,
            modelSelection,
            runtimePolicy: policy("default"),
          });
          let persisted = created;
          yield* runtime.startTurn({
            ...makeTurnInput({
              threadId,
              providerThread: persisted,
              instanceId,
              runtimePolicy: policy("default"),
              now,
              ordinal: ++runSeq,
              messageText: "Turn 1 full.",
            }),
            nativeThreadHasTurns: false,
          });
          yield* Deferred.await(p1Entered);
          let turn1Id:
            | Extract<
                ProviderAdapter.ProviderAdapterV2Event,
                { readonly type: "provider_turn.updated" }
              >["providerTurn"]["id"]
            | undefined;
          yield* runtime.events.pipe(
            Stream.tap((e) =>
              Effect.sync(() => {
                if (e.type === "provider_turn.updated") turn1Id = e.providerTurn.id;
                if (e.type === "provider_thread.updated") persisted = e.providerThread;
              }),
            ),
            Stream.takeUntil((e) => e.type === "provider_turn.updated"),
            Stream.runDrain,
          );
          yield* runtime.steerTurn!({
            threadId,
            runId: RunId.make(`run-r7-c2-${mode}`),
            providerThread: persisted,
            providerTurnId: turn1Id!,
            message: {
              messageId: MessageId.make(`msg-r7-c2-${mode}`),
              text: "Steer Turn 1.",
              attachments: [],
              createdBy: "user",
              creationSource: "web",
            },
          });
          yield* runtime.events.pipe(
            Stream.tap((e) =>
              Effect.sync(() => {
                if (e.type === "provider_thread.updated") persisted = e.providerThread;
              }),
            ),
            Stream.takeUntil((e) => e.type === "turn.terminal"),
            Stream.runDrain,
          );
          if (mode === "p1-after-steer") {
            yield* Deferred.succeed(p1Finish, { stopReason: "end_turn" });
            // Wait for the post-finalize session-scoped record write from prompt 1.
            yield* runtime.events.pipe(
              Stream.tap((e) =>
                Effect.sync(() => {
                  if (e.type === "provider_thread.updated") persisted = e.providerThread;
                }),
              ),
              Stream.takeUntil(
                (e) =>
                  e.type === "provider_thread.updated" &&
                  e.providerThread.nativeMetadata?.acpInstructions?.blocks !== undefined,
              ),
              Stream.runDrain,
            );
          }
          yield* runtime.startTurn({
            ...makeTurnInput({
              threadId,
              providerThread: persisted,
              instanceId,
              runtimePolicy: policy("default"),
              now,
              ordinal: ++runSeq,
              messageText: "Turn 2 after Turn 1 steer.",
            }),
            nativeThreadHasTurns: true,
          });
          yield* runtime.events.pipe(
            Stream.takeUntil((e) => e.type === "turn.terminal"),
            Stream.runDrain,
          );
          assert.include(seen[0]!, "<t3_code_instructions>");
          assert.equal(seen[1], "Steer Turn 1.");
          if (mode === "p1-unsettled") {
            assert.include(seen[2]!, "<t3_code_instructions>");
            yield* Deferred.succeed(p1Finish, { stopReason: "end_turn" });
          } else {
            assert.equal(
              seen[2],
              "Turn 2 after Turn 1 steer.",
              `C2 (${mode}): Turn 2 must be bare once prompt 1 settled`,
            );
          }
        }

        // C3: Mode switch on Turn 2 + steer while prompt 2 stays unsettled -> Turn 3 sends ONLY Plan diff (not full).
        {
          const p2Entered = yield* Deferred.make<void>();
          const p2Finish = yield* Deferred.make<EffectAcpSchema.PromptResponse>();
          const seen: Array<string> = [];
          let call = 0;
          const adapter = yield* makeAcpAdapterV2({
            instanceId,
            flavor: {
              driver: ACP_TEST_DRIVER,
              capabilities: AcpProviderCapabilitiesV2,
              steersWithPrompt: () => true,
              makeRuntime: makeMockRuntime({
                childProcessSpawner,
                mockAgentPath,
                wrapRuntime: (peer) => ({
                  ...peer,
                  prompt: (payload, options) => {
                    call += 1;
                    seen.push(
                      payload.prompt.map((p) => (p.type === "text" ? p.text : "")).join(""),
                    );
                    if (call === 2) {
                      return Effect.gen(function* () {
                        if (options?.dispatched)
                          yield* Deferred.succeed(options.dispatched, undefined);
                        yield* Deferred.succeed(p2Entered, undefined);
                        return yield* Deferred.await(p2Finish);
                      });
                    }
                    return peer.prompt(payload, options);
                  },
                }),
              }),
            },
            selfInvocation,
          });
          const runtime = yield* adapter.openSession({
            threadId,
            providerSessionId: ProviderSessionId.make("ps-r7-c3"),
            modelSelection,
            runtimePolicy: policy("default"),
          });
          let persisted = yield* runtime.ensureThread({
            threadId,
            modelSelection,
            runtimePolicy: policy("default"),
          });
          yield* runtime.startTurn({
            ...makeTurnInput({
              threadId,
              providerThread: persisted,
              instanceId,
              runtimePolicy: policy("default"),
              now,
              ordinal: ++runSeq,
              messageText: "Turn 1 default.",
            }),
            nativeThreadHasTurns: false,
          });
          yield* runtime.events.pipe(
            Stream.tap((e) =>
              Effect.sync(() => {
                if (e.type === "provider_thread.updated") persisted = e.providerThread;
              }),
            ),
            Stream.takeUntil((e) => e.type === "turn.terminal"),
            Stream.runDrain,
          );
          yield* runtime.startTurn({
            ...makeTurnInput({
              threadId,
              providerThread: persisted,
              instanceId,
              runtimePolicy: policy("plan"),
              now,
              ordinal: ++runSeq,
              messageText: "Turn 2 plan.",
            }),
            nativeThreadHasTurns: true,
          });
          yield* Deferred.await(p2Entered);
          let turn2Id:
            | Extract<
                ProviderAdapter.ProviderAdapterV2Event,
                { readonly type: "provider_turn.updated" }
              >["providerTurn"]["id"]
            | undefined;
          yield* runtime.events.pipe(
            Stream.tap((e) =>
              Effect.sync(() => {
                if (e.type === "provider_turn.updated") turn2Id = e.providerTurn.id;
                if (e.type === "provider_thread.updated") persisted = e.providerThread;
              }),
            ),
            Stream.takeUntil((e) => e.type === "provider_turn.updated"),
            Stream.runDrain,
          );
          yield* runtime.steerTurn!({
            threadId,
            runId: RunId.make("run-r7-c3"),
            providerThread: persisted,
            providerTurnId: turn2Id!,
            message: {
              messageId: MessageId.make("msg-r7-c3"),
              text: "Steer during plan.",
              attachments: [],
              createdBy: "user",
              creationSource: "web",
            },
          });
          yield* runtime.events.pipe(
            Stream.tap((e) =>
              Effect.sync(() => {
                if (e.type === "provider_thread.updated") persisted = e.providerThread;
              }),
            ),
            Stream.takeUntil((e) => e.type === "turn.terminal"),
            Stream.runDrain,
          );
          yield* runtime.startTurn({
            ...makeTurnInput({
              threadId,
              providerThread: persisted,
              instanceId,
              runtimePolicy: policy("plan"),
              now,
              ordinal: ++runSeq,
              messageText: "Turn 3 plan.",
            }),
            nativeThreadHasTurns: true,
          });
          yield* runtime.events.pipe(
            Stream.takeUntil((e) => e.type === "turn.terminal"),
            Stream.runDrain,
          );
          assert.include(seen[3]!, "SSHCode interaction mode: Plan");
          assert.notInclude(
            seen[3]!,
            "<runtime_info>",
            "C3: unsettled mode-change turn must resend only the mode diff, not every block",
          );
          yield* Deferred.succeed(p2Finish, { stopReason: "end_turn" });
        }

        // C4 & C5: Two steers in one turn, and Stop right after a steer (Turn 1 already settled) -> next turn bare.
        {
          const p2Entered = yield* Deferred.make<void>();
          const s1Entered = yield* Deferred.make<void>();
          const s2Entered = yield* Deferred.make<void>();
          const p2Finish = yield* Deferred.make<EffectAcpSchema.PromptResponse>();
          const s1Finish = yield* Deferred.make<EffectAcpSchema.PromptResponse>();
          const s2Finish = yield* Deferred.make<EffectAcpSchema.PromptResponse>();
          const seen: Array<string> = [];
          let call = 0;
          const adapter = yield* makeAcpAdapterV2({
            instanceId,
            flavor: {
              driver: ACP_TEST_DRIVER,
              capabilities: AcpProviderCapabilitiesV2,
              steersWithPrompt: () => true,
              makeRuntime: makeMockRuntime({
                childProcessSpawner,
                mockAgentPath,
                wrapRuntime: (peer) => ({
                  ...peer,
                  cancel: Deferred.succeed(s2Finish, { stopReason: "cancelled" }).pipe(
                    Effect.asVoid,
                  ),
                  prompt: (payload, options) => {
                    call += 1;
                    seen.push(
                      payload.prompt.map((p) => (p.type === "text" ? p.text : "")).join(""),
                    );
                    if (call === 2) {
                      return Effect.gen(function* () {
                        if (options?.dispatched)
                          yield* Deferred.succeed(options.dispatched, undefined);
                        yield* Deferred.succeed(p2Entered, undefined);
                        return yield* Deferred.await(p2Finish);
                      });
                    }
                    if (call === 3) {
                      return Effect.gen(function* () {
                        yield* Deferred.succeed(p2Finish, { stopReason: "end_turn" });
                        if (options?.dispatched)
                          yield* Deferred.succeed(options.dispatched, undefined);
                        yield* Deferred.succeed(s1Entered, undefined);
                        return yield* Deferred.await(s1Finish);
                      });
                    }
                    if (call === 4) {
                      return Effect.gen(function* () {
                        yield* Deferred.succeed(s1Finish, { stopReason: "end_turn" });
                        if (options?.dispatched)
                          yield* Deferred.succeed(options.dispatched, undefined);
                        yield* Deferred.succeed(s2Entered, undefined);
                        return yield* Deferred.await(s2Finish);
                      });
                    }
                    return peer.prompt(payload, options);
                  },
                }),
              }),
            },
            selfInvocation,
          });
          const runtime = yield* adapter.openSession({
            threadId,
            providerSessionId: ProviderSessionId.make("ps-r7-c4c5"),
            modelSelection,
            runtimePolicy: policy("default"),
          });
          let persisted = yield* runtime.ensureThread({
            threadId,
            modelSelection,
            runtimePolicy: policy("default"),
          });
          yield* runtime.startTurn({
            ...makeTurnInput({
              threadId,
              providerThread: persisted,
              instanceId,
              runtimePolicy: policy("default"),
              now,
              ordinal: ++runSeq,
              messageText: "Turn 1.",
            }),
            nativeThreadHasTurns: false,
          });
          yield* runtime.events.pipe(
            Stream.tap((e) =>
              Effect.sync(() => {
                if (e.type === "provider_thread.updated") persisted = e.providerThread;
              }),
            ),
            Stream.takeUntil((e) => e.type === "turn.terminal"),
            Stream.runDrain,
          );
          yield* runtime.startTurn({
            ...makeTurnInput({
              threadId,
              providerThread: persisted,
              instanceId,
              runtimePolicy: policy("default"),
              now,
              ordinal: ++runSeq,
              messageText: "Turn 2.",
            }),
            nativeThreadHasTurns: true,
          });
          yield* Deferred.await(p2Entered);
          let turn2Id:
            | Extract<
                ProviderAdapter.ProviderAdapterV2Event,
                { readonly type: "provider_turn.updated" }
              >["providerTurn"]["id"]
            | undefined;
          yield* runtime.events.pipe(
            Stream.tap((e) =>
              Effect.sync(() => {
                if (e.type === "provider_turn.updated") turn2Id = e.providerTurn.id;
                if (e.type === "provider_thread.updated") persisted = e.providerThread;
              }),
            ),
            Stream.takeUntil((e) => e.type === "provider_turn.updated"),
            Stream.runDrain,
          );
          yield* runtime.steerTurn!({
            threadId,
            runId: RunId.make("run-r7-c5-1"),
            providerThread: persisted,
            providerTurnId: turn2Id!,
            message: {
              messageId: MessageId.make("msg-r7-c5-1"),
              text: "Steer 1.",
              attachments: [],
              createdBy: "user",
              creationSource: "web",
            },
          });
          yield* Deferred.await(s1Entered);
          yield* runtime.steerTurn!({
            threadId,
            runId: RunId.make("run-r7-c5-2"),
            providerThread: persisted,
            providerTurnId: turn2Id!,
            message: {
              messageId: MessageId.make("msg-r7-c5-2"),
              text: "Steer 2.",
              attachments: [],
              createdBy: "user",
              creationSource: "web",
            },
          });
          yield* Deferred.await(s2Entered);
          // Stop right after second steer.
          yield* runtime.interruptTurn({
            providerThread: persisted,
            providerTurnId: turn2Id!,
            requestRuntimeRestart: true,
          });
          yield* runtime.events.pipe(
            Stream.tap((e) =>
              Effect.sync(() => {
                if (e.type === "provider_thread.updated") persisted = e.providerThread;
              }),
            ),
            Stream.takeUntil((e) => e.type === "turn.terminal"),
            Stream.runDrain,
          );
          yield* runtime.startTurn({
            ...makeTurnInput({
              threadId,
              providerThread: persisted,
              instanceId,
              runtimePolicy: policy("default"),
              now,
              ordinal: ++runSeq,
              messageText: "Turn 3 after double steer and Stop.",
            }),
            nativeThreadHasTurns: true,
          });
          yield* runtime.events.pipe(
            Stream.takeUntil((e) => e.type === "turn.terminal"),
            Stream.runDrain,
          );
          assert.equal(seen[1], "Turn 2.");
          assert.equal(seen[2], "Steer 1.");
          assert.equal(seen[3], "Steer 2.");
          assert.equal(seen[4], "Turn 3 after double steer and Stop.");
        }
      }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  it.live(
    "records max_tokens replies, catches a post-settle drop after a re-attach, and keeps the silent count across a mode diff",
    () =>
      Effect.gen(function* () {
        const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const path = yield* Path.Path;
        const selfInvocation = yield* resolveSelfInvocation();
        const mockAgentPath = yield* path.fromFileUrl(
          new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
        );
        const instanceId = ProviderInstanceId.make("acp-test-review7-edges");
        const threadId = ThreadId.make("thread-acp-review7-edges");
        const modelSelection = { instanceId, model: "default" } as const;
        const policy = (interactionMode: "default" | "plan") =>
          ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
            runtimeMode: "full-access",
            interactionMode,
            cwd: process.cwd(),
          });
        const now = yield* DateTime.now;
        let ord = 0;

        // D: max_tokens and max_turn_requests both record delivery so Turn 2 is bare.
        for (const stopReason of ["max_tokens", "max_turn_requests"] as const) {
          const seen: Array<string> = [];
          let calls = 0;
          const adapter = yield* makeAcpAdapterV2({
            instanceId,
            flavor: {
              driver: ACP_TEST_DRIVER,
              capabilities: AcpProviderCapabilitiesV2,
              makeRuntime: makeMockRuntime({
                childProcessSpawner,
                mockAgentPath,
                wrapRuntime: (peer) => ({
                  ...peer,
                  prompt: (payload, options) => {
                    calls += 1;
                    seen.push(
                      payload.prompt.map((p) => (p.type === "text" ? p.text : "")).join(""),
                    );
                    if (calls === 1) {
                      return Effect.gen(function* () {
                        if (options?.dispatched)
                          yield* Deferred.succeed(options.dispatched, undefined);
                        return { stopReason };
                      });
                    }
                    return peer.prompt(payload, options);
                  },
                }),
              }),
            },
            selfInvocation,
          });
          const runtime = yield* adapter.openSession({
            threadId,
            providerSessionId: ProviderSessionId.make(`ps-r7-d-${stopReason}`),
            modelSelection,
            runtimePolicy: policy("default"),
          });
          let persisted = yield* runtime.ensureThread({
            threadId,
            modelSelection,
            runtimePolicy: policy("default"),
          });
          yield* runtime.startTurn({
            ...makeTurnInput({
              threadId,
              providerThread: persisted,
              instanceId,
              runtimePolicy: policy("default"),
              now,
              ordinal: ++ord,
              messageText: `Turn 1 ${stopReason}.`,
            }),
            nativeThreadHasTurns: false,
          });
          yield* runtime.events.pipe(
            Stream.tap((e) =>
              Effect.sync(() => {
                if (e.type === "provider_thread.updated") persisted = e.providerThread;
              }),
            ),
            Stream.takeUntil((e) => e.type === "turn.terminal"),
            Stream.runDrain,
          );
          assert.isDefined(persisted.nativeMetadata?.acpInstructions?.blocks, stopReason);
          yield* runtime.startTurn({
            ...makeTurnInput({
              threadId,
              providerThread: persisted,
              instanceId,
              runtimePolicy: policy("default"),
              now,
              ordinal: ++ord,
              messageText: `Turn 2 after ${stopReason}.`,
            }),
            nativeThreadHasTurns: true,
          });
          yield* runtime.events.pipe(
            Stream.takeUntil((e) => e.type === "turn.terminal"),
            Stream.runDrain,
          );
          assert.equal(seen[1], `Turn 2 after ${stopReason}.`, stopReason);
        }

        // E: Post-settle trusted reading after re-attach detects silent compaction and publishes session-scoped.
        {
          let updateHandler:
            | ((
                notification: EffectAcpSchema.SessionNotification,
              ) => Effect.Effect<void, EffectAcpErrors.AcpError>)
            | undefined;
          const adapter1 = yield* makeAcpAdapterV2({
            instanceId,
            flavor: {
              driver: ACP_TEST_DRIVER,
              capabilities: AcpProviderCapabilitiesV2,
              makeRuntime: makeMockRuntime({
                childProcessSpawner,
                mockAgentPath,
                environment: { T3_ACP_USAGE_USED_TOKENS: "511423" },
              }),
            },
            selfInvocation,
          });
          const runtime1 = yield* adapter1.openSession({
            threadId,
            providerSessionId: ProviderSessionId.make("ps-r7-e-1"),
            modelSelection,
            runtimePolicy: policy("default"),
          });
          const created = {
            ...(yield* runtime1.ensureThread({
              threadId,
              modelSelection,
              runtimePolicy: policy("default"),
            })),
            nativeThreadRef: {
              driver: ACP_TEST_DRIVER,
              nativeId: "native-r7-post-settle-drop",
              strength: "strong" as const,
            },
          };
          yield* runtime1.startTurn({
            ...makeTurnInput({
              threadId,
              providerThread: created,
              instanceId,
              runtimePolicy: policy("default"),
              now,
              ordinal: ++ord,
              messageText: "Reach 511K.",
            }),
            nativeThreadHasTurns: false,
          });
          let after1: OrchestrationV2ProviderThread = created;
          yield* runtime1.events.pipe(
            Stream.tap((e) =>
              Effect.sync(() => {
                if (e.type === "provider_thread.updated") after1 = e.providerThread;
              }),
            ),
            Stream.takeUntil((e) => e.type === "turn.terminal"),
            Stream.runDrain,
          );
          assert.equal(after1.contextUsage?.usedTokens, 511_423);

          const adapter2 = yield* makeAcpAdapterV2({
            instanceId,
            flavor: {
              driver: ACP_TEST_DRIVER,
              capabilities: AcpProviderCapabilitiesV2,
              makeRuntime: makeMockRuntime({
                childProcessSpawner,
                mockAgentPath,
                wrapRuntime: (peer) => ({
                  ...peer,
                  handleSessionUpdate: (handler) => {
                    updateHandler = handler;
                    return peer.handleSessionUpdate(handler);
                  },
                }),
              }),
            },
            selfInvocation,
          });
          const runtime2 = yield* adapter2.openSession({
            threadId,
            providerSessionId: ProviderSessionId.make("ps-r7-e-2"),
            modelSelection,
            runtimePolicy: policy("default"),
          });
          // Turn 2 completes with no reading during the turn; reading arrives AFTER finalizeTurn.
          yield* runtime2.startTurn({
            ...makeTurnInput({
              threadId,
              providerThread: after1,
              instanceId,
              runtimePolicy: policy("default"),
              now,
              ordinal: ++ord,
              messageText: "Turn 2 after re-attach.",
            }),
            nativeThreadHasTurns: true,
          });
          yield* runtime2.events.pipe(
            Stream.takeUntil((e) => e.type === "turn.terminal"),
            Stream.runDrain,
          );
          yield* updateHandler!({
            sessionId: "native-r7-post-settle-drop",
            update: { sessionUpdate: "usage_update", used: 31_382, size: 1_048_576 },
          });
          let sessionScopedCompact = false;
          yield* runtime2.events.pipe(
            Stream.tap((e) =>
              Effect.sync(() => {
                if (
                  e.type === "provider_thread.updated" &&
                  e.sessionScoped === true &&
                  e.providerThread.nativeMetadata?.acpInstructions?.compacted === true
                ) {
                  sessionScopedCompact = true;
                }
              }),
            ),
            Stream.takeUntil(() => sessionScopedCompact),
            Stream.runDrain,
          );
          assert.isTrue(sessionScopedCompact);
        }

        // F: Mode diff preserves promptsWithoutReading (still fires at 21); post-settle reading
        // suppresses resend on same runtime and clears at next settle, but re-attach before next
        // settle resends once (accepted risk).
        {
          let updateHandler:
            | ((
                notification: EffectAcpSchema.SessionNotification,
              ) => Effect.Effect<void, EffectAcpErrors.AcpError>)
            | undefined;
          const seen: Array<string> = [];
          const adapter = yield* makeAcpAdapterV2({
            instanceId,
            flavor: {
              driver: ACP_TEST_DRIVER,
              capabilities: AcpProviderCapabilitiesV2,
              makeRuntime: makeMockRuntime({
                childProcessSpawner,
                mockAgentPath,
                wrapRuntime: (peer) => ({
                  ...peer,
                  handleSessionUpdate: (handler) => {
                    updateHandler = handler;
                    return peer.handleSessionUpdate(handler);
                  },
                  prompt: (payload, options) => {
                    seen.push(
                      payload.prompt.map((p) => (p.type === "text" ? p.text : "")).join(""),
                    );
                    return peer.prompt(payload, options);
                  },
                }),
              }),
            },
            selfInvocation,
          });
          const runtime = yield* adapter.openSession({
            threadId,
            providerSessionId: ProviderSessionId.make("ps-r7-f-1"),
            modelSelection,
            runtimePolicy: policy("default"),
          });
          let thread: OrchestrationV2ProviderThread = {
            ...(yield* runtime.ensureThread({
              threadId,
              modelSelection,
              runtimePolicy: policy("default"),
            })),
            nativeThreadRef: {
              driver: ACP_TEST_DRIVER,
              nativeId: "native-r7-counter-f",
              strength: "strong",
            },
            contextUsage: null,
          };
          for (let n = 1; n <= 20; n++) {
            // Mode switch on turn 10 (diff, not full) must preserve promptsWithoutReading.
            const mode = n >= 10 ? "plan" : "default";
            yield* runtime.startTurn({
              ...makeTurnInput({
                threadId,
                providerThread: thread,
                instanceId,
                runtimePolicy: policy(mode),
                now,
                ordinal: ++ord,
                messageText: `Silent ${n}.`,
              }),
              nativeThreadHasTurns: n > 1,
            });
            yield* runtime.events.pipe(
              Stream.tap((e) =>
                Effect.sync(() => {
                  if (e.type === "provider_thread.updated") thread = e.providerThread;
                }),
              ),
              Stream.takeUntil((e) => e.type === "turn.terminal"),
              Stream.runDrain,
            );
          }
          assert.equal(thread.nativeMetadata?.acpInstructions?.promptsWithoutReading, 20);
          // Turn 10 was a mode diff, not a full send.
          assert.include(seen[9]!, "SSHCode interaction mode: Plan");
          assert.notInclude(seen[9]!, "<runtime_info>");
          // Post-settle reading after turn 20 holds in memory: turn 21 on same runtime is bare and clears count.
          yield* updateHandler!({
            sessionId: "native-r7-counter-f",
            update: { sessionUpdate: "usage_update", used: 40_000, size: 1_048_576 },
          });
          const beforeTurn21 = thread;
          // Same runtime: Turn 21 skips resend and clears promptsWithoutReading at settle.
          yield* runtime.startTurn({
            ...makeTurnInput({
              threadId,
              providerThread: thread,
              instanceId,
              runtimePolicy: policy("plan"),
              now,
              ordinal: ++ord,
              messageText: "Turn 21 after post-settle reading.",
            }),
            nativeThreadHasTurns: true,
          });
          yield* runtime.events.pipe(
            Stream.tap((e) =>
              Effect.sync(() => {
                if (e.type === "provider_thread.updated") thread = e.providerThread;
              }),
            ),
            Stream.takeUntil((e) => e.type === "turn.terminal"),
            Stream.runDrain,
          );
          assert.equal(seen[20], "Turn 21 after post-settle reading.");
          assert.isUndefined(thread.nativeMetadata?.acpInstructions?.promptsWithoutReading);

          // Re-attach right after turn 20's post-settle reading (before turn 21 persisted the clear):
          // persisted record still has promptsWithoutReading: 20, so re-attached Turn 21 resends once.
          const seenReattach: Array<string> = [];
          const adapterReattach = yield* makeAcpAdapterV2({
            instanceId,
            flavor: {
              driver: ACP_TEST_DRIVER,
              capabilities: AcpProviderCapabilitiesV2,
              makeRuntime: makeMockRuntime({
                childProcessSpawner,
                mockAgentPath,
                wrapRuntime: (peer) => ({
                  ...peer,
                  prompt: (payload, options) => {
                    seenReattach.push(
                      payload.prompt.map((p) => (p.type === "text" ? p.text : "")).join(""),
                    );
                    return peer.prompt(payload, options);
                  },
                }),
              }),
            },
            selfInvocation,
          });
          const runtimeReattach = yield* adapterReattach.openSession({
            threadId,
            providerSessionId: ProviderSessionId.make("ps-r7-f-2"),
            modelSelection,
            runtimePolicy: policy("plan"),
          });
          yield* runtimeReattach.startTurn({
            ...makeTurnInput({
              threadId,
              providerThread: beforeTurn21,
              instanceId,
              runtimePolicy: policy("plan"),
              now,
              ordinal: ++ord,
              messageText: "Re-attached Turn 21.",
            }),
            nativeThreadHasTurns: true,
          });
          yield* runtimeReattach.events.pipe(
            Stream.takeUntil((e) => e.type === "turn.terminal"),
            Stream.runDrain,
          );
          assert.include(seenReattach[0]!, "<t3_code_instructions>");
        }
      }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  it.live(
    "reinjects ACP instructions after successful native compact, but not failed compact",
    () =>
      Effect.gen(function* () {
        const runTurn = yield* makeInstructionCompactionHarness({
          T3_ACP_FAIL_PROMPT_ORDINAL: "2",
        });
        yield* runTurn("Start work.");
        assert.equal(yield* runTurn("/compact", "failed"), "/compact");
        assert.equal(yield* runTurn("Continue after failure."), "Continue after failure.");
        assert.equal(yield* runTurn("/compact"), "/compact");
        assert.equal(yield* runTurn("/repro-skill"), "/repro-skill");
        assertReinjectedInstructions(yield* runTurn("Continue work."), "Continue work.");
        assert.equal(yield* runTurn("Finish work."), "Finish work.");
      }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  it.live.each([false, true])(
    "sends a bare /compact prompt with protocol compaction %s",
    (structured) =>
      Effect.gen(function* () {
        const harness = yield* makeAdvertisedCompactionHarness({
          T3_ACP_AVAILABLE_COMMANDS: "compact,plan",
          T3_ACP_COMPACTION_PROMPT_ORDINALS: structured ? "1" : "",
        });
        const compacted = yield* harness.compact();
        assert.isTrue(Exit.isSuccess(compacted));
        assert.deepEqual(yield* harness.nextPromptTexts(), [{ type: "text", text: "/compact" }]);
        const events = yield* harness.runtime.events.pipe(
          Stream.takeUntil((event) => event.type === "turn.terminal"),
          Stream.runCollect,
        );
        assert.isTrue(
          events.some(
            (event) =>
              event.type === "provider_thread.updated" &&
              event.providerThread.contextUsage === null,
          ),
        );
        assert.isTrue(
          events.some(
            (event) =>
              event.type === "turn_item.updated" &&
              event.turnItem.type === "compaction" &&
              event.turnItem.status === "completed" &&
              event.turnItem.title === (structured ? "Compact context" : "Context compacted"),
          ),
        );
        assert.lengthOf(
          events.filter(
            (event) =>
              event.type === "turn_item.updated" &&
              event.turnItem.type === "compaction" &&
              event.turnItem.status === "completed",
          ),
          1,
        );
      }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  it.live.each([
    { active: "plan", target: "compact", allowed: true },
    { active: "compact", target: "plan", allowed: false },
    { active: "compact", target: undefined, allowed: false },
  ])(
    "validates the target session's compact command ($active -> $target)",
    ({ active, target, allowed }) =>
      Effect.gen(function* () {
        const harness = yield* makeAdvertisedCompactionHarness({
          T3_ACP_AVAILABLE_COMMANDS: active,
          ...(target === undefined ? {} : { T3_ACP_LOADED_COMMANDS: target }),
        });
        const result = yield* harness.compact(true);
        assert.equal(Exit.isSuccess(result), allowed);
        if (allowed) {
          assert.deepEqual(yield* harness.nextPromptTexts(), [{ type: "text", text: "/compact" }]);
          yield* harness.runtime.events.pipe(
            Stream.takeUntil((event) => event.type === "turn.terminal"),
            Stream.runDrain,
          );
        } else {
          const error = Exit.isFailure(result) ? Cause.squash(result.cause) : undefined;
          if (!isTurnStartError(error)) return assert.fail("Expected a turn start failure.");
          assert.instanceOf(error.cause, ProviderAdapter.ProviderCompactionUnsupportedError);
          assert.isTrue(error.refusedBeforePrompt);
        }
      }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  it.live("reapplies a selection after a switch away from it failed partway", () =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const path = yield* Path.Path;
      const mockAgentPath = yield* path.fromFileUrl(
        new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
      );
      const protocolEvents = yield* Queue.unbounded<EffectAcpProtocol.AcpProtocolLogEvent>();
      const instanceId = ProviderInstanceId.make("acp-test-partial-selection-reapply");
      const threadId = ThreadId.make("thread-acp-partial-selection-reapply");
      const adapter = yield* makeAcpAdapterV2({
        instanceId,
        flavor: {
          driver: ACP_TEST_DRIVER,
          capabilities: AcpProviderCapabilitiesV2,
          makeRuntime: makeMockRuntime({
            childProcessSpawner,
            mockAgentPath,
            protocolEvents,
            // The model switch lands, then the agent rejects the mode step.
            environment: { T3_ACP_FAIL_SET_MODE_CONFIG_OPTION: "1" },
          }),
        },
        selfInvocation: yield* resolveSelfInvocation(),
      });
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const selectionA = { instanceId, model: "composer-2" } as const;
      const selectionB = {
        instanceId,
        model: "composer-2[fast=true]",
        options: [{ id: ACP_SESSION_MODE_OPTION_ID, value: "code" }],
      } as const;
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-acp-partial-selection"),
        modelSelection: selectionA,
        runtimePolicy,
      });
      const providerThread = yield* runtime.ensureThread({
        threadId,
        modelSelection: selectionA,
        runtimePolicy,
      });
      const now = yield* DateTime.now;
      const turnInput = (ordinal: number, modelSelection: ModelSelection) =>
        makeTurnInput({
          threadId,
          providerThread,
          instanceId,
          runtimePolicy,
          now,
          ordinal,
          modelSelection,
        });

      const switchToB = yield* Effect.exit(runtime.startTurn(turnInput(1, selectionB)));
      if (Exit.isSuccess(switchToB)) return assert.fail("the agent should reject B's mode step");
      const rejected = Cause.squash(switchToB.cause);
      if (!isTurnStartError(rejected)) return assert.fail("Expected a turn start failure.");
      assert.notEqual(
        rejected.refusedBeforePrompt,
        true,
        "the model already changed before mode setup failed",
      );
      yield* Queue.clear(protocolEvents);

      yield* runtime.startTurn(turnInput(2, selectionA));
      yield* runtime.events.pipe(
        Stream.takeUntil((event) => event.type === "turn.terminal"),
        Stream.runDrain,
      );
      const modelSetsBeforePrompt: Array<unknown> = [];
      while (true) {
        const event = yield* Queue.take(protocolEvents);
        if (event.direction !== "outgoing") continue;
        const method = rawProtocolMethod(event);
        if (method === "session/prompt") break;
        if (
          method === "session/set_config_option" &&
          rawProtocolRequestParam(event, "configId") === "model"
        ) {
          modelSetsBeforePrompt.push(rawProtocolRequestParam(event, "value"));
        }
      }
      assert.deepEqual(
        modelSetsBeforePrompt,
        ["composer-2"],
        "the native model was left on B, so the turn on A must set it back first",
      );
    }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  const textChunk = (
    sessionUpdate: "agent_message_chunk" | "agent_thought_chunk",
    messageId: string | undefined,
    text: string,
  ) => ({
    sessionUpdate,
    ...(messageId === undefined ? {} : { messageId }),
    content: { type: "text" as const, text },
  });
  const answer = (messageId: string | undefined, text: string) =>
    textChunk("agent_message_chunk", messageId, text);
  const thought = (messageId: string | undefined, text: string) =>
    textChunk("agent_thought_chunk", messageId, text);
  const agentMessage = (messageId: string, text: string) => ({
    sessionUpdate: "agent_message" as const,
    messageId,
    content: [{ type: "text" as const, text }],
  });
  type ScriptedTextStep = EffectAcpSchema.SessionUpdate | { readonly advance: Duration.Input };

  const runScriptedTextTurn = Effect.fnUntraced(function* (steps: ReadonlyArray<ScriptedTextStep>) {
    type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
    let handler: Parameters<RuntimeService["handleSessionUpdate"]>[0] | undefined;
    const instanceId = ProviderInstanceId.make("acp-named-text-resume");
    const path = yield* Path.Path;
    const adapter = yield* makeAcpAdapterV2({
      instanceId,
      selfInvocation: yield* resolveSelfInvocation(),
      flavor: {
        driver: ACP_TEST_DRIVER,
        capabilities: AcpProviderCapabilitiesV2,
        makeRuntime: makeMockRuntime({
          childProcessSpawner: yield* ChildProcessSpawner.ChildProcessSpawner,
          mockAgentPath: yield* path.fromFileUrl(
            new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
          ),
          wrapRuntime: (runtime) => ({
            ...runtime,
            handleSessionUpdate: (next) =>
              Effect.sync(() => {
                handler = next;
              }).pipe(Effect.andThen(runtime.handleSessionUpdate(next))),
            prompt: () =>
              Effect.gen(function* () {
                assert.isDefined(handler);
                for (const step of steps) {
                  if ("advance" in step) yield* TestClock.adjust(step.advance);
                  else yield* handler!({ sessionId: "mock-session-1", update: step });
                }
                return { stopReason: "end_turn" as const };
              }),
          }),
        }),
      },
    });
    const threadId = ThreadId.make("thread-acp-named-text-resume");
    const modelSelection = { instanceId, model: "default" };
    const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
      runtimeMode: "full-access",
      interactionMode: "default",
      cwd: process.cwd(),
    });
    const runtime = yield* adapter.openSession({
      threadId,
      providerSessionId: ProviderSessionId.make("session-acp-named-text-resume"),
      modelSelection,
      runtimePolicy,
    });
    const providerThread = yield* runtime.ensureThread({ threadId, modelSelection, runtimePolicy });
    yield* runtime.startTurn(
      makeTurnInput({
        threadId,
        providerThread,
        instanceId,
        runtimePolicy,
        now: yield* DateTime.now,
        ordinal: 1,
      }),
    );
    return yield* runtime.events.pipe(
      Stream.takeUntil((event) => event.type === "turn.terminal"),
      Stream.runCollect,
    );
  });

  it.effect.each([
    {
      label: "a thought with its own id interrupts a named assistant message",
      steps: [
        answer("answer", "First. "),
        { advance: "1 second" },
        thought("thought", "Thinking"),
        answer("answer", "Second."),
      ],
      expected: [
        ["assistant_message", "First. Second."],
        ["reasoning", "Thinking"],
      ],
    },
    {
      label: "named assistant messages interleave",
      steps: [answer("a", "A1 "), answer("b", "B1"), answer("a", "A2")],
      expected: [
        ["assistant_message", "A1 A2"],
        ["assistant_message", "B1"],
      ],
    },
    {
      label: "a resumed message continues from authoritative text",
      steps: [
        answer("answer", "stale"),
        thought("thought", "Thinking"),
        agentMessage("answer", "fresh "),
        thought("thought", " more"),
        answer("answer", "tail"),
      ],
      expected: [
        ["assistant_message", "fresh tail"],
        ["reasoning", "Thinking more"],
      ],
    },
    {
      label: "opaque ids differ only in surrounding whitespace",
      steps: [answer("answer", "A"), answer(" answer ", "B")],
      expected: [
        ["assistant_message", "A"],
        ["assistant_message", "B"],
      ],
    },
    {
      label: "a chunk continues a full update with the same whitespace-padded id",
      steps: [agentMessage(" answer ", "A"), answer(" answer ", "B")],
      expected: [["assistant_message", "AB"]],
    },
  ] satisfies ReadonlyArray<{
    readonly label: string;
    readonly steps: ReadonlyArray<ScriptedTextStep>;
    readonly expected: ReadonlyArray<readonly [string, string]>;
  }>)("resumes ACP text segments when $label", ({ steps, expected }) =>
    Effect.gen(function* () {
      const events = yield* runScriptedTextTurn(steps);
      const history = new Map<string, Array<OrchestrationV2TurnItem>>();
      for (const event of events) {
        if (event.type !== "turn_item.updated") continue;
        const item = event.turnItem;
        if (item.nativeItemRef?.nativeId?.includes(":turn:") !== true) continue;
        history.set(item.id, [...(history.get(item.id) ?? []), item]);
      }
      const texts = [...history.values()].flatMap((snapshots) => {
        const last = snapshots.at(-1);
        return last !== undefined && "text" in last ? [[last.type, last.text]] : [];
      });
      assert.deepEqual(texts, expected);
      for (const snapshots of history.values()) {
        assert.equal(new Set(snapshots.map((item) => item.ordinal)).size, 1);
        assert.equal(new Set(snapshots.map((item) => DateTime.formatIso(item.startedAt!))).size, 1);
        assert.equal(snapshots.at(-1)?.status, "completed");
      }
    }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  it.live("replaces and removes identified ACP plans across turns", () =>
    Effect.gen(function* () {
      const instanceId = ProviderInstanceId.make("acp-cross-turn-plans");
      const threadId = ThreadId.make("acp-cross-turn-plans");
      let notify:
        | Parameters<AcpSessionRuntime.AcpSessionRuntime["Service"]["handleSessionUpdate"]>[0]
        | undefined;
      let ordinal = 0;
      const adapter = yield* makeAcpAdapterV2({
        instanceId,
        selfInvocation: yield* resolveSelfInvocation(),
        flavor: {
          driver: ACP_TEST_DRIVER,
          capabilities: AcpProviderCapabilitiesV2,
          makeRuntime: makeMockRuntime({
            childProcessSpawner: yield* ChildProcessSpawner.ChildProcessSpawner,
            mockAgentPath: yield* (yield* Path.Path).fromFileUrl(
              new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
            ),
            wrapRuntime: (runtime) => ({
              ...runtime,
              handleSessionUpdate: (handler) =>
                Effect.sync(() => {
                  notify = handler;
                }).pipe(Effect.andThen(runtime.handleSessionUpdate(handler))),
              prompt: () =>
                Effect.gen(function* () {
                  ordinal++;
                  const send = (update: EffectAcpSchema.SessionUpdate) =>
                    notify!({ sessionId: "mock-session-1", update });
                  const plan = (id: string, text: string) =>
                    send({
                      sessionUpdate: "plan_update",
                      plan: {
                        type: "items",
                        planId: id,
                        entries: [{ content: text, priority: "medium", status: "pending" }],
                      },
                    });
                  yield* send({ sessionUpdate: "state_update", state: "running" });
                  if (ordinal === 1) {
                    yield* plan("control", "First");
                    yield* plan("control", "Replacement");
                    yield* send({ sessionUpdate: "plan_removed", planId: "control" });
                    yield* plan("later-remove", "Remove on next turn");
                    yield* plan("later-replace", "Old contents");
                  } else {
                    yield* send({ sessionUpdate: "plan_removed", planId: "later-remove" });
                    yield* plan("later-replace", "New contents");
                  }
                  yield* send({
                    sessionUpdate: "plan",
                    entries: [{ content: "Anonymous plan", priority: "medium", status: "pending" }],
                  });
                  yield* send({
                    sessionUpdate: "state_update",
                    state: "idle",
                    stopReason: "end_turn",
                  });
                  return { stopReason: "end_turn" as const };
                }),
            }),
          }),
        },
      });
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const modelSelection = { instanceId, model: "default" } as const;
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("acp-cross-turn-plans"),
        modelSelection,
        runtimePolicy,
      });
      const providerThread = yield* runtime.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy,
      });
      const now = yield* DateTime.now;
      const run = (ordinal: number) =>
        Effect.gen(function* () {
          yield* runtime.startTurn(
            makeTurnInput({ threadId, providerThread, instanceId, runtimePolicy, now, ordinal }),
          );
          return Array.from(
            yield* runtime.events.pipe(
              Stream.takeUntil((event) => event.type === "turn.terminal"),
              Stream.runCollect,
            ),
          ).flatMap((event) => (event.type === "plan.updated" ? [event.plan] : []));
        });
      const first = yield* run(1);
      assert.equal(first.length, 6);
      assert.equal(first[0]!.id, first[1]!.id);
      assert.equal(first[1]!.id, first[2]!.id);
      assert.equal(first[1]!.kind, "todo_list");
      assert.deepEqual(first[1]!.kind === "todo_list" ? first[1]!.steps.map((s) => s.text) : [], [
        "Replacement",
      ]);
      assert.equal(first[2]!.status, "superseded");
      const second = yield* run(2);
      assert.equal(second.length, 3);
      assert.notEqual(first[5]!.id, second[2]!.id);
      const removed = second.find((p) => p.id === first[3]!.id && p.status === "superseded");
      const replacement = second.find(
        (p) => p.kind === "todo_list" && p.steps.some((s) => s.text === "New contents"),
      );
      assert.isDefined(
        removed,
        "plan_removed on a later turn must supersede the existing session plan",
      );
      assert.equal(removed?.runId, first[3]!.runId);
      assert.equal(replacement?.runId, first[4]!.runId);
      assert.equal(removed?.nodeId, first[3]!.nodeId);
      assert.equal(replacement?.nodeId, first[4]!.nodeId);
      assert.equal(
        replacement?.id,
        first[4]!.id,
        "the same session plan must be replaced, not duplicated",
      );
    }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  it.effect("starts a new replay message after ACP v2 plan boundaries", () =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const path = yield* Path.Path;
      const selfInvocation = yield* resolveSelfInvocation();
      const mockAgentPath = yield* path.fromFileUrl(
        new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
      );
      type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
      let sessionUpdateHandler: Parameters<RuntimeService["handleSessionUpdate"]>[0] | undefined;
      const instanceId = ProviderInstanceId.make("acp-test-v2-plan-replay-boundary");
      const adapter = yield* makeAcpAdapterV2({
        instanceId,
        flavor: {
          driver: ACP_TEST_DRIVER,
          capabilities: AcpProviderCapabilitiesV2,
          makeRuntime: makeMockRuntime({
            childProcessSpawner,
            mockAgentPath,
            wrapRuntime: (runtime) => ({
              ...runtime,
              handleSessionUpdate: (handler) =>
                Effect.sync(() => {
                  sessionUpdateHandler = handler;
                }).pipe(Effect.andThen(runtime.handleSessionUpdate(handler))),
            }),
          }),
        },
        selfInvocation,
      });
      const threadId = ThreadId.make("thread-acp-v2-plan-replay-boundary");
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const modelSelection = { instanceId, model: "default" } as const;
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-acp-v2-plan-replay-boundary"),
        modelSelection,
        runtimePolicy,
      });
      const providerThread = yield* runtime.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy,
      });
      assert.isDefined(sessionUpdateHandler);

      yield* sessionUpdateHandler!({
        sessionId: "mock-session-1",
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "before plan" },
        },
      });
      yield* sessionUpdateHandler!({
        sessionId: "mock-session-1",
        update: {
          sessionUpdate: "plan_update",
          plan: {
            type: "items",
            planId: "plan-1",
            entries: [{ content: "Continue", priority: "medium", status: "in_progress" }],
          },
        },
      });
      yield* sessionUpdateHandler!({
        sessionId: "mock-session-1",
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "after plan" },
        },
      });
      yield* sessionUpdateHandler!({
        sessionId: "mock-session-1",
        update: {
          sessionUpdate: "agent_thought_chunk",
          content: { type: "text", text: "weighing it" },
        },
      });
      yield* sessionUpdateHandler!({
        sessionId: "mock-session-1",
        update: {
          sessionUpdate: "agent_thought",
          messageId: "whole-thought",
          content: [{ type: "text", text: "settled on it" }],
        },
      });

      const snapshot = yield* runtime.readThreadSnapshot({ providerThread });
      assert.deepEqual(
        snapshot.messages.map((message) => message.text),
        ["before plan", "after plan", "weighing it", "settled on it"],
      );
      assert.deepEqual(
        snapshot.reasoningMessageIds,
        snapshot.messages.slice(2).map((message) => message.id),
      );
    }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  it.effect("replays history in order, with stable earlier snapshots", () =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const path = yield* Path.Path;
      const selfInvocation = yield* resolveSelfInvocation();
      const mockAgentPath = yield* path.fromFileUrl(
        new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
      );
      type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
      let sessionUpdateHandler: Parameters<RuntimeService["handleSessionUpdate"]>[0] | undefined;
      const instanceId = ProviderInstanceId.make("acp-test-v2-replay-order");
      const adapter = yield* makeAcpAdapterV2({
        instanceId,
        flavor: {
          driver: ACP_TEST_DRIVER,
          capabilities: AcpProviderCapabilitiesV2,
          makeRuntime: makeMockRuntime({
            childProcessSpawner,
            mockAgentPath,
            wrapRuntime: (runtime) => ({
              ...runtime,
              handleSessionUpdate: (handler) =>
                Effect.sync(() => {
                  sessionUpdateHandler = handler;
                }).pipe(Effect.andThen(runtime.handleSessionUpdate(handler))),
            }),
          }),
        },
        selfInvocation,
      });
      const threadId = ThreadId.make("thread-acp-v2-replay-order");
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const modelSelection = { instanceId, model: "default" } as const;
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-acp-v2-replay-order"),
        modelSelection,
        runtimePolicy,
      });
      const providerThread = yield* runtime.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy,
      });
      assert.isDefined(sessionUpdateHandler);
      const replay = (
        sessionUpdate: "user_message_chunk" | "agent_message_chunk",
        messageId: string,
        text: string,
      ) =>
        sessionUpdateHandler!({
          sessionId: "mock-session-1",
          update: { sessionUpdate, messageId, content: { type: "text", text } },
        });

      yield* replay("user_message_chunk", "u1", "<monitor-event> is ");
      yield* replay("user_message_chunk", "u1", "XML");
      yield* replay("agent_message_chunk", "a1", "hi");
      yield* replay("user_message_chunk", "u2", "next");
      yield* replay("agent_message_chunk", "a1", " ");
      yield* replay("agent_message_chunk", "a1", "there");
      yield* replay("agent_message_chunk", "a3", "\t");
      yield* replay("agent_message_chunk", "a3", "code with <monitor-event>");
      yield* replay("agent_message_chunk", "a4", "\n\n");
      yield* replay("user_message_chunk", "u3", "Why did Monitor 0123abcd ended appear?");
      // Grok's injected monitor wakes replay as user chunks and stay out of history.
      yield* replay(
        "user_message_chunk",
        "u4",
        '\n<monitor-event task_id="019f44a5-87d1-7640-8e35-6a4667ffc873">\nline\n</monitor-event>',
      );
      yield* replay(
        "user_message_chunk",
        "u5",
        'Monitor "019f44a5-87d1-7640-8e35-6a4667ffc873" ended: exit 0',
      );
      const first = yield* runtime.readThreadSnapshot({ providerThread });
      yield* replay("agent_message_chunk", "a2", "done");
      yield* replay("user_message_chunk", "u2", "\n");
      yield* replay("user_message_chunk", "u2", "\tone");
      yield* sessionUpdateHandler({
        sessionId: "mock-child-session",
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Child private work" },
        },
      });
      const second = yield* runtime.readThreadSnapshot({ providerThread });

      const texts = (snapshot: typeof first) =>
        snapshot.messages.map((message) => `${message.role}:${message.text}`);
      assert.deepEqual(texts(first), [
        "user:<monitor-event> is XML",
        "assistant:hi there",
        "user:next",
        "assistant:\tcode with <monitor-event>",
        "user:Why did Monitor 0123abcd ended appear?",
      ]);
      assert.deepEqual(texts(second), [
        "user:<monitor-event> is XML",
        "assistant:hi there",
        "user:next\n\tone",
        "assistant:\tcode with <monitor-event>",
        "user:Why did Monitor 0123abcd ended appear?",
        "assistant:done",
      ]);
    }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  it.effect("persists a bounded subset of streamed root and child tool updates", () =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const path = yield* Path.Path;
      const mockAgentPath = yield* path.fromFileUrl(
        new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
      );
      type Runtime = AcpSessionRuntime.AcpSessionRuntime["Service"];
      let handler: Parameters<Runtime["handleSessionUpdate"]>[0] | undefined;
      // Devin streams a file write as it generates it: each update resends the
      // whole file so far, a few characters longer, with no status.
      const file = `${"x = 1\n".repeat(800)}END_OF_FILE\n`;
      const chunks = 200;
      const streamedWrite = (
        toolCallId: string,
        parentAgentId?: string,
      ): Array<EffectAcpSchema.SessionUpdate> => {
        const meta =
          parentAgentId === undefined ? {} : { "cognition.ai/subagent_context": { parentAgentId } };
        const write = (text: string, status?: "completed") => ({
          sessionUpdate: "tool_call_update" as const,
          toolCallId,
          title: "Writing ./audit.py",
          ...(status === undefined ? {} : { status }),
          content: [
            { type: "diff" as const, path: "/repo/audit.py", oldText: null, newText: text },
          ],
          rawInput: { file_path: "/repo/audit.py", content: text },
          _meta: meta,
        });
        return [
          {
            sessionUpdate: "tool_call",
            toolCallId,
            title: "Writing …",
            kind: "edit",
            status: "pending",
            _meta: meta,
          },
          ...Array.from({ length: chunks }, (_, index) =>
            write(file.slice(0, Math.ceil((file.length * (index + 1)) / chunks))),
          ),
          write(file, "completed"),
        ];
      };
      const instanceId = ProviderInstanceId.make("devin-streamed-write");
      const adapter = yield* makeAcpAdapterV2({
        instanceId,
        selfInvocation: yield* resolveSelfInvocation(),
        flavor: {
          driver: ACP_TEST_DRIVER,
          capabilities: AcpProviderCapabilitiesV2,
          normalizeSessionUpdate: normalizeDevinSessionUpdate,
          normalizeToolCall: normalizeDevinToolCall,
          extractSubagentUpdate: extractDevinSubagentUpdate,
          makeRuntime: makeMockRuntime({
            childProcessSpawner,
            mockAgentPath,
            wrapRuntime: (runtime) => ({
              ...runtime,
              handleSessionUpdate: (next) =>
                Effect.sync(() => {
                  handler = next;
                }).pipe(Effect.andThen(runtime.handleSessionUpdate(next))),
              prompt: () =>
                Effect.gen(function* () {
                  const updates = [
                    {
                      sessionUpdate: "tool_call_update",
                      toolCallId: "child-a",
                      status: "in_progress",
                      _meta: {
                        "cognition.ai/subagent_started": {
                          agentId: "child-a",
                          title: "Write audit script",
                          task: "Write audit.py.",
                        },
                      },
                    },
                    ...streamedWrite("root-write"),
                    ...streamedWrite("child-write", "child-a"),
                    // Same-length output replacements are still live output.
                    ...Array.from({ length: 5 }, (_, index) => ({
                      sessionUpdate: "tool_call_update" as const,
                      toolCallId: "ticker",
                      title: "Watch ticks",
                      kind: "execute" as const,
                      status: "in_progress" as const,
                      rawOutput: `tick ${index + 1}`,
                    })),
                    ...Array.from({ length: 5 }, (_, index) => ({
                      sessionUpdate: "tool_call_update" as const,
                      toolCallId: "text-ticker",
                      title: "Watch ticks",
                      kind: "execute" as const,
                      status: "in_progress" as const,
                      rawOutput: { type: "Text", text: `tock ${index + 1}` },
                    })),
                    {
                      sessionUpdate: "tool_call_update",
                      toolCallId: "child-a",
                      status: "completed",
                      _meta: {
                        "cognition.ai/subagent_completed": {
                          agentId: "child-a",
                          success: true,
                          summary: "Wrote audit.py",
                        },
                      },
                    },
                  ] satisfies Array<EffectAcpSchema.SessionUpdate>;
                  for (const update of updates)
                    yield* handler!({ sessionId: "mock-session-1", update });
                  return { stopReason: "end_turn" as const };
                }),
            }),
          }),
        },
      });
      const threadId = ThreadId.make("devin-streamed-write");
      const modelSelection = { instanceId, model: "default" };
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("devin-streamed-write-session"),
        modelSelection,
        runtimePolicy,
      });
      const providerThread = yield* runtime.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy,
      });
      yield* runtime.startTurn(
        makeTurnInput({
          threadId,
          providerThread,
          instanceId,
          runtimePolicy,
          now: yield* DateTime.now,
        }),
      );
      const items = Array.from(
        yield* runtime.events.pipe(
          Stream.takeUntil((event) => event.type === "turn.terminal"),
          Stream.runCollect,
        ),
      ).flatMap((event) => (event.type === "turn_item.updated" ? [event.turnItem] : []));
      for (const toolCallId of ["root-write", "child-write"]) {
        const writes = items.filter((item) => item.nativeItemRef?.nativeId?.endsWith(toolCallId));
        assert.isAtLeast(writes.length, chunks / 10, toolCallId);
        assert.isAtMost(writes.length, chunks / 5, toolCallId);
        assert.equal(writes.at(-1)?.status, "completed", toolCallId);
        assert.include(JSON.stringify(writes.at(-1)), "END_OF_FILE", toolCallId);
      }
      for (const [toolCallId, word] of [
        ["ticker", "tick"],
        ["text-ticker", "tock"],
      ] as const) {
        const ticks = items.filter((item) => item.nativeItemRef?.nativeId?.endsWith(toolCallId));
        for (let tick = 1; tick <= 5; tick++) {
          assert.isTrue(
            ticks.some((item) => JSON.stringify(item).includes(`${word} ${tick}`)),
            `${word} ${tick} must persist`,
          );
        }
      }
    }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  it.effect(
    "projects Devin client terminal output while running and after a status-only completion",
    () =>
      Effect.gen(function* () {
        const realSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const firstOutput = yield* Deferred.make<Uint8Array>();
        const finalOutput = yield* Deferred.make<Uint8Array>();
        const exited = yield* Deferred.make<ChildProcessSpawner.ExitCode>();
        const finishPrompt = yield* Deferred.make<void>();
        const child = ChildProcessSpawner.makeHandle({
          pid: ChildProcessSpawner.ProcessId(1),
          exitCode: Deferred.await(exited),
          isRunning: Deferred.isDone(exited).pipe(Effect.map((done) => !done)),
          kill: () => Deferred.succeed(exited, ChildProcessSpawner.ExitCode(0)).pipe(Effect.asVoid),
          stdin: Sink.drain,
          stdout: Stream.concat(
            Stream.fromEffect(Deferred.await(firstOutput)),
            Stream.fromEffect(Deferred.await(finalOutput)),
          ),
          stderr: Stream.empty,
          all: Stream.empty,
          getInputFd: () => Sink.drain,
          getOutputFd: () => Stream.empty,
          unref: Effect.succeed(Effect.void),
        });
        const childProcessSpawner = ChildProcessSpawner.make((command) =>
          ChildProcess.isStandardCommand(command) && command.command === "controlled-terminal"
            ? Effect.succeed(child)
            : realSpawner.spawn(command),
        );
        const path = yield* Path.Path;
        const mockAgentPath = yield* path.fromFileUrl(
          new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
        );
        type Runtime = AcpSessionRuntime.AcpSessionRuntime["Service"];
        let update: Parameters<Runtime["handleSessionUpdate"]>[0] | undefined;
        let create: Parameters<Runtime["handleCreateTerminal"]>[0] | undefined;
        let wait: Parameters<Runtime["handleTerminalWaitForExit"]>[0] | undefined;
        let release: Parameters<Runtime["handleTerminalRelease"]>[0] | undefined;
        const instanceId = ProviderInstanceId.make("devin-terminal-output");
        const adapter = yield* makeAcpAdapterV2({
          instanceId,
          clientTerminals: {},
          selfInvocation: yield* resolveSelfInvocation(),
          flavor: {
            driver: ACP_TEST_DRIVER,
            capabilities: AcpProviderCapabilitiesV2,
            normalizeSessionUpdate: normalizeDevinSessionUpdate,
            normalizeToolCall: normalizeDevinToolCall,
            makeRuntime: makeMockRuntime({
              childProcessSpawner,
              mockAgentPath,
              wrapRuntime: (runtime) => ({
                ...runtime,
                handleSessionUpdate: (handler) =>
                  Effect.sync(() => {
                    update = handler;
                  }).pipe(Effect.andThen(runtime.handleSessionUpdate(handler))),
                handleCreateTerminal: (handler) =>
                  Effect.sync(() => {
                    create = handler;
                  }).pipe(Effect.andThen(runtime.handleCreateTerminal(handler))),
                handleTerminalWaitForExit: (handler) =>
                  Effect.sync(() => {
                    wait = handler;
                  }).pipe(Effect.andThen(runtime.handleTerminalWaitForExit(handler))),
                handleTerminalRelease: (handler) =>
                  Effect.sync(() => {
                    release = handler;
                  }).pipe(Effect.andThen(runtime.handleTerminalRelease(handler))),
                prompt: () =>
                  Deferred.await(finishPrompt).pipe(Effect.as({ stopReason: "end_turn" as const })),
              }),
            }),
          },
        }).pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, childProcessSpawner),
        );
        const threadId = ThreadId.make("devin-terminal-output");
        const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: process.cwd(),
        });
        const modelSelection = { instanceId, model: "default" } as const;
        const runtime = yield* adapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make("devin-terminal-output"),
          modelSelection,
          runtimePolicy,
        });
        const providerThread = yield* runtime.ensureThread({
          threadId,
          modelSelection,
          runtimePolicy,
        });
        yield* runtime.startTurn(
          makeTurnInput({
            threadId,
            providerThread,
            instanceId,
            runtimePolicy,
            now: yield* DateTime.now,
          }),
        );
        if (!update || !create || !wait || !release)
          return yield* Effect.die("terminal handlers not registered");
        const terminal = yield* create(
          { sessionId: "mock-session-1", command: "controlled-terminal" },
          { requestId: "create", method: "terminal/create" },
        );
        yield* update({
          sessionId: "mock-session-1",
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "terminal-tool",
            title: "Run command",
            kind: "execute",
            status: "in_progress",
            content: [{ type: "terminal", terminalId: terminal.terminalId }],
          },
        });
        yield* Deferred.succeed(firstOutput, new TextEncoder().encode("live output\n"));
        const live = yield* runtime.events.pipe(
          Stream.filter(
            (event) =>
              event.type === "turn_item.updated" &&
              event.turnItem.type === "command_execution" &&
              event.turnItem.output === "live output\n",
          ),
          Stream.runHead,
        );
        assert.isTrue(Option.isSome(live));
        yield* Deferred.succeed(
          finalOutput,
          new TextEncoder().encode(`${"x".repeat(9_000)}final result\n`),
        );
        yield* Deferred.succeed(exited, ChildProcessSpawner.ExitCode(0));
        yield* wait(
          { sessionId: "mock-session-1", ...terminal },
          { requestId: "wait", method: "terminal/wait_for_exit" },
        );
        yield* release(
          { sessionId: "mock-session-1", ...terminal },
          { requestId: "release", method: "terminal/release" },
        );
        yield* update({
          sessionId: "mock-session-1",
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: "terminal-tool",
            status: "completed",
          },
        });
        const completed = yield* runtime.events.pipe(
          Stream.filter(
            (event) =>
              event.type === "turn_item.updated" &&
              event.turnItem.type === "command_execution" &&
              event.turnItem.status === "completed",
          ),
          Stream.runHead,
        );
        const completedEvent = Option.getOrThrow(completed);
        const output =
          completedEvent.type === "turn_item.updated" &&
          completedEvent.turnItem.type === "command_execution"
            ? completedEvent.turnItem.output
            : undefined;
        assert.include(output ?? "", "[Earlier output truncated]");
        assert.isTrue(output?.endsWith("final result\n"));
        assert.isAtMost(output?.length ?? Infinity, 8_050);
        yield* Deferred.succeed(finishPrompt, undefined);
      }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  it.effect("keeps Devin parent paragraphs intact while projecting native child work", () =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const path = yield* Path.Path;
      const mockAgentPath = yield* path.fromFileUrl(
        new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
      );
      type Runtime = AcpSessionRuntime.AcpSessionRuntime["Service"];
      let handler: Parameters<Runtime["handleSessionUpdate"]>[0] | undefined;
      let createTerminal: Parameters<Runtime["handleCreateTerminal"]>[0] | undefined;
      const instanceId = ProviderInstanceId.make("devin-replay");
      const adapter = yield* makeAcpAdapterV2({
        instanceId,
        // Production Devin runs commands through client terminals.
        clientTerminals: { shellCommands: true },
        selfInvocation: yield* resolveSelfInvocation(),
        flavor: {
          driver: ACP_TEST_DRIVER,
          capabilities: AcpProviderCapabilitiesV2,
          normalizeSessionUpdate: normalizeDevinSessionUpdate,
          normalizeToolCall: normalizeDevinToolCall,
          extractSubagentUpdate: extractDevinSubagentUpdate,
          makeRuntime: makeMockRuntime({
            childProcessSpawner,
            mockAgentPath,
            wrapRuntime: (runtime) => ({
              ...runtime,
              handleSessionUpdate: (next) =>
                Effect.sync(() => {
                  handler = next;
                }).pipe(Effect.andThen(runtime.handleSessionUpdate(next))),
              handleCreateTerminal: (next) =>
                Effect.sync(() => {
                  createTerminal = next;
                }).pipe(Effect.andThen(runtime.handleCreateTerminal(next))),
              prompt: () =>
                Effect.gen(function* () {
                  assert.isDefined(handler);
                  assert.isDefined(createTerminal);
                  const fallbackTerminal = yield* createTerminal(
                    { sessionId: "mock-session-1", command: "true acp-mcp-call task_status {}" },
                    { requestId: "child-mcp-terminal", method: "terminal/create" },
                  );
                  // Production thread 54aeb6d7 split after "(command". Metadata shapes
                  // below were captured from live Devin sessions showy-mile/fragrant-chamomile.
                  const updates = [
                    {
                      sessionUpdate: "tool_call_update",
                      toolCallId: "child-a",
                      status: "in_progress",
                      _meta: {
                        "cognition.ai/subagent_started": {
                          agentId: "child-a",
                          title: "Map orchestration",
                          task: "Run pwd, then reply ONE.",
                          model: " \t ",
                        },
                      },
                    },
                    {
                      sessionUpdate: "tool_call_update",
                      toolCallId: "child-a",
                      status: "in_progress",
                      _meta: {
                        "cognition.ai/subagent_started": {
                          agentId: "child-a",
                          title: "Map orchestration",
                          task: "Run pwd, then reply ONE.",
                          model: "SWE-1.7 Medium",
                          depth: 1,
                          isBackground: true,
                        },
                      },
                    },
                    {
                      sessionUpdate: "agent_message_chunk",
                      content: { type: "text", text: "Map orchestration (command" },
                      _meta: { "cognition.ai/streamingMessageId": "parent-message" },
                    },
                    {
                      sessionUpdate: "tool_call_update",
                      toolCallId: "parent-tool",
                      status: "completed",
                      title: "Parent tool finished",
                    },
                    {
                      sessionUpdate: "tool_call",
                      toolCallId: "child-pwd",
                      title: "Tool",
                      kind: "execute",
                      status: "in_progress",
                      rawInput: { command: "pwd" },
                      _meta: {
                        "cognition.ai/inferenceToolName": "exec",
                        "cognition.ai/subagent_context": { parentAgentId: "child-a" },
                      },
                    },
                    {
                      sessionUpdate: "tool_call",
                      toolCallId: "child-weather",
                      title: "Check weather",
                      status: "completed",
                      rawInput: { server: "weather", tool: "get_weather", city: "Berlin" },
                      rawOutput: {
                        result: {
                          _meta: {
                            source: { name: "Weather", logoUrl: "https://example.com/weather.png" },
                          },
                          content: [{ type: "text", text: "Sunny" }],
                        },
                      },
                      _meta: {
                        is_mcp_tool_call: true,
                        "cognition.ai/subagent_context": { parentAgentId: "child-a" },
                      },
                    },
                    {
                      sessionUpdate: "tool_call",
                      toolCallId: "child-mcp-fallback",
                      title: "Ran command",
                      kind: "execute",
                      status: "completed",
                      content: [{ type: "terminal", terminalId: fallbackTerminal.terminalId }],
                      _meta: { "cognition.ai/subagent_context": { parentAgentId: "child-a" } },
                    },
                    {
                      sessionUpdate: "tool_call",
                      toolCallId: "parent-weather",
                      title: "Check weather",
                      status: "completed",
                      rawInput: { server: "weather", tool: "get_weather", city: "Berlin" },
                      rawOutput: {
                        _meta: {
                          source: { name: "Weather", logoUrl: "https://example.com/weather.png" },
                        },
                        content: [{ type: "text", text: "Sunny" }],
                      },
                      _meta: { is_mcp_tool_call: true },
                    },
                    {
                      sessionUpdate: "agent_message_chunk",
                      content: { type: "text", text: " → decider → event)." },
                      _meta: { "cognition.ai/streamingMessageId": "parent-message" },
                    },
                    {
                      sessionUpdate: "tool_call_update",
                      toolCallId: "child-pwd",
                      status: "completed",
                      rawOutput: "probe-workspace",
                      _meta: { "cognition.ai/subagent_context": { parentAgentId: "child-a" } },
                    },
                    {
                      sessionUpdate: "agent_message_chunk",
                      content: { type: "text", text: "Checking the code." },
                      _meta: {
                        "cognition.ai/streamingMessageId": "child-progress",
                        "cognition.ai/subagent_context": { parentAgentId: "child-a" },
                      },
                    },
                    ...["O", "N", "E"].map((text) => ({
                      sessionUpdate: "agent_message_chunk" as const,
                      content: { type: "text" as const, text },
                      _meta: {
                        "cognition.ai/streamingMessageId": "child-result",
                        "cognition.ai/subagent_context": { parentAgentId: "child-a" },
                      },
                    })),
                    {
                      sessionUpdate: "tool_call",
                      toolCallId: "child-later",
                      title: "Later tool",
                      status: "completed",
                      _meta: { "cognition.ai/subagent_context": { parentAgentId: "child-a" } },
                    },
                    {
                      sessionUpdate: "tool_call_update",
                      toolCallId: "child-a",
                      status: "completed",
                      _meta: {
                        "cognition.ai/subagent_completed": {
                          agentId: "child-a",
                          success: true,
                          summary: "Final report: ONE",
                          depth: 1,
                        },
                      },
                    },
                  ] satisfies Array<EffectAcpSchema.SessionUpdate>;
                  for (const update of updates)
                    yield* handler!({ sessionId: "mock-session-1", update });
                  return { stopReason: "end_turn" as const };
                }),
            }),
          }),
        },
      });
      const threadId = ThreadId.make("devin-replay-parent");
      const modelSelection = { instanceId, model: "default" };
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("devin-replay-session"),
        modelSelection,
        runtimePolicy,
      });
      const providerThread = yield* runtime.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy,
      });
      yield* runtime.startTurn(
        makeTurnInput({
          threadId,
          providerThread,
          instanceId,
          runtimePolicy,
          now: yield* DateTime.now,
        }),
      );
      const events = Array.from(
        yield* runtime.events.pipe(
          Stream.takeUntil((event) => event.type === "turn.terminal"),
          Stream.runCollect,
        ),
      );
      const items = events.flatMap((event) =>
        event.type === "turn_item.updated" ? [event.turnItem] : [],
      );
      const parentMessages = items.filter(
        (item) => item.threadId === threadId && item.type === "assistant_message",
      );
      assert.equal(new Set(parentMessages.map((item) => item.id)).size, 1);
      const lastParent = parentMessages.at(-1);
      assert.equal(
        lastParent?.type === "assistant_message" ? lastParent.text : undefined,
        "Map orchestration (command → decider → event).",
      );
      const tasks = events.flatMap((event) =>
        event.type === "subagent.updated" ? [event.subagent] : [],
      );
      const task = tasks.at(-1);
      assert.isNull(tasks[0]?.model);
      const childThread = events.find(
        (event) =>
          event.type === "app_thread.created" && event.appThread.id === task?.childThreadId,
      );
      assert.equal(
        childThread?.type === "app_thread.created"
          ? childThread.appThread.modelSelection.model
          : undefined,
        modelSelection.model,
      );
      assert.equal(task?.model, "SWE-1.7 Medium");
      assert.equal(task?.status, "completed");
      assert.equal(task?.result, "Final report: ONE");
      const childMessages = new Map(
        items.flatMap((item) =>
          item.threadId === task?.childThreadId && item.type === "assistant_message"
            ? [[item.id, item.text] as const]
            : [],
        ),
      );
      assert.deepEqual([...childMessages.values()], ["Checking the code.", "ONE"]);
      assert.equal(task?.prompt, "Run pwd, then reply ONE.");
      // Terminal-fallback MCP calls in a child session keep their T3 identity.
      assert.isTrue(
        items.some(
          (item) =>
            item.threadId === task?.childThreadId &&
            item.type === "dynamic_tool" &&
            item.toolName === "t3-code.task_status",
        ),
      );
      const childMcp = items.find(
        (item) =>
          item.threadId === task?.childThreadId &&
          item.type === "dynamic_tool" &&
          item.toolName === "weather.get_weather",
      );
      const parentMcp = items.find(
        (item) =>
          item.threadId === threadId &&
          item.type === "dynamic_tool" &&
          item.toolName === "weather.get_weather",
      );
      for (const item of [parentMcp, childMcp]) {
        assert.equal(item?.title, "get weather");
        assert.deepEqual(item?.toolSource, {
          key: "mcp:weather",
          name: "Weather",
          kind: "integration",
          icon: { _tag: "themed-logo", logoUrl: "https://example.com/weather.png" },
        });
        assert.deepEqual(item?.toolIcon, item?.toolSource?.icon);
      }
      assert.isTrue(
        items.some(
          (item) =>
            item.threadId === task?.childThreadId &&
            item.type === "user_message" &&
            item.text === task.prompt,
        ),
      );
      assert.isTrue(
        items.some(
          (item) =>
            item.threadId === task?.childThreadId &&
            item.type === "dynamic_tool" &&
            item.status === "completed" &&
            item.output === "probe-workspace",
        ),
      );
      const childAnswers = items.filter(
        (item) => item.threadId === task?.childThreadId && item.type === "assistant_message",
      );
      assert.equal(new Set(childAnswers.map((item) => item.ordinal)).size, 2);
      // Later chunks coalesce; the subagent's completion flushes the final text.
      assert.deepEqual(
        childAnswers.flatMap((item) =>
          item.type === "assistant_message" && item.text !== "Checking the code."
            ? [item.text]
            : [],
        ),
        ["O", "ONE"],
      );
      const parentTools = items.filter(
        (item) => item.threadId === threadId && item.type === "dynamic_tool",
      );
      assert.equal(parentTools.length, 2);
      assert.equal(parentTools[0]?.title, "Parent tool finished");
    }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  it.live("Stop closes an MCP-over-ACP call stalled on its SSE response", () =>
    Effect.gen(function* () {
      const responseStarted = yield* Deferred.make<void>();
      const responseClosed = yield* Deferred.make<void>();
      const server = yield* Effect.acquireRelease(
        Effect.promise(
          () =>
            new Promise<NodeHttp.Server>((resolve) => {
              const server = NodeHttp.createServer((_request, response) => {
                response.on("close", () => Deferred.doneUnsafe(responseClosed, Effect.void));
                response.writeHead(200, { "content-type": "text/event-stream" });
                response.write('data: {"jsonrpc":"2.0","method":"notifications/progress"}\n\n');
                Deferred.doneUnsafe(responseStarted, Effect.void);
              });
              server.listen(0, "127.0.0.1", () => resolve(server));
            }),
        ),
        (server) =>
          Effect.sync(() => {
            server.closeAllConnections();
            server.close();
          }),
      );
      const address = server.address();
      if (address === null || typeof address === "string") {
        return yield* Effect.die("Expected a TCP address");
      }
      type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
      let mcpConnect: Parameters<RuntimeService["handleMcpConnect"]>[0] | undefined;
      let mcpMessage: Parameters<RuntimeService["handleMcpMessage"]>[0] | undefined;
      const instanceId = ProviderInstanceId.make("acp-test-stop-mcp-call");
      const threadId = ThreadId.make("thread-acp-stop-mcp-call");
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      yield* (yield* McpProviderSessions.McpProviderSessions).set({
        environmentId: EnvironmentId.make("environment-acp-stop-mcp-call"),
        threadId,
        providerSessionId: "mcp-session-acp-stop-mcp-call",
        providerInstanceId: instanceId,
        endpoint: `http://127.0.0.1:${address.port}/mcp`,
        authorizationHeader: "Bearer stop-mcp-call-token",
        browserToolsAvailable: false,
      });
      const adapter = yield* makeAcpAdapterV2({
        instanceId,
        flavor: {
          driver: ACP_TEST_DRIVER,
          capabilities: AcpProviderCapabilitiesV2,
          interruptPromptOnCancel: true,
          makeRuntime: makeMockRuntime({
            childProcessSpawner: yield* ChildProcessSpawner.ChildProcessSpawner,
            mockAgentPath: yield* (yield* Path.Path).fromFileUrl(
              new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
            ),
            environment: { T3_ACP_HANG_PROMPT_FOREVER: "1" },
            wrapRuntime: (runtime) => ({
              ...runtime,
              handleMcpConnect: (handler) =>
                Effect.sync(() => {
                  mcpConnect = handler;
                }).pipe(Effect.andThen(runtime.handleMcpConnect(handler))),
              handleMcpMessage: (handler) =>
                Effect.sync(() => {
                  mcpMessage = handler;
                }).pipe(Effect.andThen(runtime.handleMcpMessage(handler))),
            }),
          }),
        },
        selfInvocation: yield* resolveSelfInvocation(),
        clientTerminals: {},
      });
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const modelSelection = { instanceId, model: "default" } as const;
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-acp-stop-mcp-call"),
        modelSelection,
        runtimePolicy,
      });
      const providerThread = yield* runtime.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy,
      });
      const turnFiber = yield* runtime
        .startTurn(
          makeTurnInput({
            threadId,
            providerThread,
            instanceId,
            runtimePolicy,
            now: yield* DateTime.now,
          }),
        )
        .pipe(Effect.forkScoped);
      if (mcpConnect === undefined || mcpMessage === undefined) {
        return yield* Effect.die("ACP runtime must register MCP-over-ACP handlers");
      }
      const { connectionId } = yield* mcpConnect(
        { serverId: "t3-code" },
        { requestId: "stop-mcp-connect", method: "mcp/connect" },
      );
      const call = yield* mcpMessage(
        { connectionId, method: "tools/call", params: { name: "task_status", arguments: {} } },
        { requestId: "stop-mcp-call", method: "mcp/message" },
      ).pipe(Effect.exit, Effect.forkScoped);
      yield* Deferred.await(responseStarted);

      yield* runtime.interruptTurn({
        providerThread,
        providerTurnId: idAllocator.derive.providerTurn({
          driver: ACP_TEST_DRIVER,
          nativeTurnId: acpScopedNativeId(instanceId, "mock-session-1:turn:1"),
        }),
      });
      assert.isTrue(Exit.isFailure(yield* Fiber.join(call)));
      yield* Deferred.await(responseClosed);
      yield* Fiber.join(turnFiber);
    }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  it.effect("ends pending foreground tools and flushes child text on a prompt RPC failure", () =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const path = yield* Path.Path;
      const mockAgentPath = yield* path.fromFileUrl(
        new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
      );
      type Runtime = AcpSessionRuntime.AcpSessionRuntime["Service"];
      let handler: Parameters<Runtime["handleSessionUpdate"]>[0] | undefined;
      const instanceId = ProviderInstanceId.make("devin-failed-flush");
      const adapter = yield* makeAcpAdapterV2({
        instanceId,
        selfInvocation: yield* resolveSelfInvocation(),
        flavor: {
          driver: ACP_TEST_DRIVER,
          capabilities: AcpProviderCapabilitiesV2,
          normalizeSessionUpdate: normalizeDevinSessionUpdate,
          normalizeToolCall: normalizeDevinToolCall,
          extractSubagentUpdate: extractDevinSubagentUpdate,
          makeRuntime: makeMockRuntime({
            childProcessSpawner,
            mockAgentPath,
            wrapRuntime: (runtime) => ({
              ...runtime,
              handleSessionUpdate: (next) =>
                Effect.sync(() => {
                  handler = next;
                }).pipe(Effect.andThen(runtime.handleSessionUpdate(next))),
              prompt: () =>
                Effect.gen(function* () {
                  const updates = [
                    {
                      sessionUpdate: "tool_call",
                      toolCallId: "pending-root-tool",
                      title: "Read file",
                      status: "pending",
                    },
                    {
                      sessionUpdate: "tool_call_update",
                      toolCallId: "child-a",
                      status: "in_progress",
                      _meta: {
                        "cognition.ai/subagent_started": {
                          agentId: "child-a",
                          title: "Answer",
                          task: "Reply ONE.",
                        },
                      },
                    },
                    ...["O", "N", "E"].map((text) => ({
                      sessionUpdate: "agent_message_chunk" as const,
                      content: { type: "text" as const, text },
                      _meta: {
                        "cognition.ai/streamingMessageId": "child-result",
                        "cognition.ai/subagent_context": { parentAgentId: "child-a" },
                      },
                    })),
                  ] satisfies Array<EffectAcpSchema.SessionUpdate>;
                  for (const update of updates)
                    yield* handler!({ sessionId: "mock-session-1", update });
                  return yield* new EffectAcpErrors.AcpRequestError({
                    code: -32603,
                    errorMessage: "prompt failed",
                  });
                }),
            }),
          }),
        },
      });
      const threadId = ThreadId.make("devin-failed-flush-parent");
      const modelSelection = { instanceId, model: "default" };
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("devin-failed-flush-session"),
        modelSelection,
        runtimePolicy,
      });
      const providerThread = yield* runtime.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy,
      });
      yield* runtime.startTurn(
        makeTurnInput({
          threadId,
          providerThread,
          instanceId,
          runtimePolicy,
          now: yield* DateTime.now,
        }),
      );
      const events = Array.from(
        yield* runtime.events.pipe(
          Stream.takeUntil((event) => event.type === "turn.terminal"),
          Stream.runCollect,
        ),
      );
      const terminal = events.at(-1);
      assert.equal(terminal?.type === "turn.terminal" ? terminal.status : undefined, "failed");
      const pending = events.flatMap((event) =>
        event.type === "turn_item.updated" &&
        event.turnItem.nativeItemRef?.nativeId === "pending-root-tool"
          ? [event.turnItem.status]
          : [],
      );
      assert.deepEqual(pending, ["pending", "failed"]);
      const childText = events.flatMap((event) =>
        event.type === "turn_item.updated" &&
        event.turnItem.type === "assistant_message" &&
        event.turnItem.threadId !== threadId
          ? [event.turnItem.text]
          : [],
      );
      assert.equal(childText.at(-1), "ONE");
    }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  // Copilot can keep its prompt open until an async shell exits.
  const openCopilotForeground = Effect.fnUntraced(function* () {
    const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const path = yield* Path.Path;
    const sessionId = "mock-session-1";
    const dispatched = yield* Deferred.make<Deferred.Deferred<void>>();
    let event: ((event: unknown) => Effect.Effect<void, EffectAcpErrors.AcpError>) | undefined;
    type Runtime = AcpSessionRuntime.AcpSessionRuntime["Service"];
    let update: Parameters<Runtime["handleSessionUpdate"]>[0] | undefined;
    const offers: Array<ProviderContinuationRequests.ProviderContinuationRequest> = [];
    const routing = makeCopilotSubagentRouting();
    const instanceId = ProviderInstanceId.make("copilot-held-prompt");
    const adapter = yield* makeAcpAdapterV2({
      instanceId,
      selfInvocation: yield* resolveSelfInvocation(),
      continuationRequests: { offer: (request) => Effect.sync(() => void offers.push(request)) },
      flavor: {
        enablePostSettleContinuation: true,
        driver: ACP_TEST_DRIVER,
        capabilities: AcpProviderCapabilitiesV2,
        registerExtensions: routing.registerExtensions,
        normalizeSessionUpdate: routing.normalizeSessionUpdate,
        extractSubagentUpdate: extractCopilotSubagentUpdate,
        makeRuntime: makeMockRuntime({
          childProcessSpawner,
          mockAgentPath: yield* path.fromFileUrl(
            new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
          ),
          wrapRuntime: (runtime) => ({
            ...runtime,
            handleSessionUpdate: (next) =>
              Effect.sync(() => {
                update = next;
              }).pipe(Effect.andThen(runtime.handleSessionUpdate(next))),
            handleExtNotification: (method, schema, handler) =>
              Effect.sync(() => {
                if (method === "github.com/copilot/sessionEvent") event = handler as typeof event;
              }).pipe(Effect.andThen(runtime.handleExtNotification(method, schema, handler))),
            prompt: (_payload, options) =>
              Effect.gen(function* () {
                if (options?.dispatched) yield* Deferred.succeed(options.dispatched, undefined);
                yield* Deferred.succeed(dispatched, options!.released!);
                return yield* Effect.never;
              }),
          }),
        }),
      },
    });
    const threadId = ThreadId.make("copilot-held-prompt");
    const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
      runtimeMode: "full-access",
      interactionMode: "default",
      cwd: process.cwd(),
    });
    const modelSelection = { instanceId, model: "default" };
    const runtime = yield* adapter.openSession({
      threadId,
      providerSessionId: ProviderSessionId.make("copilot-held-session"),
      modelSelection,
      runtimePolicy,
    });
    const providerThread = yield* runtime.ensureThread({ threadId, modelSelection, runtimePolicy });
    const turn = { threadId, providerThread, instanceId, runtimePolicy, now: yield* DateTime.now };
    yield* runtime.startTurn(makeTurnInput(turn));
    const released = yield* Deferred.await(dispatched);
    const raw = (type: string, fields: object = {}) => event!({ sessionId, type, ...fields });
    const terminal = runtime.events.pipe(
      Stream.takeUntil((item) => item.type === "turn.terminal"),
      Stream.runCollect,
      Effect.map((events) => Array.from(events)),
    );
    const send = (frame: EffectAcpSchema.SessionUpdate) => update!({ sessionId, update: frame });
    const attach = runtime.startTurn(
      makeTurnInput({
        ...turn,
        ordinal: 2,
        messageCreatedBy: "agent",
        messageCreationSource: "provider",
        messageText: "Background task completed.",
      }),
    );
    return { runtime, raw, released, terminal, send, attach, offers };
  });

  it.effect("only Copilot's own idle after a turn start frees a held prompt", () =>
    Effect.gen(function* () {
      const { raw, terminal, released, runtime } = yield* openCopilotForeground();
      yield* raw("assistant.idle");
      assert.isFalse(yield* Deferred.isDone(released));
      yield* raw("assistant.turn_start");
      yield* raw("assistant.idle", { agentId: "child" });
      yield* raw("assistant.idle", { sessionId: "another" });
      yield* raw("assistant.idle", { data: { aborted: true } });
      assert.isFalse(yield* Deferred.isDone(released));
      yield* raw("assistant.idle");
      assert.isTrue(yield* Deferred.isDone(released));
      const end = (yield* terminal).at(-1);
      assert.equal(end?.type === "turn.terminal" && end.status, "completed");
      assert.isTrue(yield* runtime.hasPendingBackgroundWork!);
    }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  it.effect.each([true, false])(
    "settles a Copilot wake on its own idle (idle before attach: %s)",
    (idleFirst) =>
      Effect.gen(function* () {
        const { raw, terminal, send, attach, offers } = yield* openCopilotForeground();
        yield* raw("assistant.turn_start");
        yield* raw("assistant.idle");
        yield* terminal;
        yield* raw("assistant.turn_start");
        const chunk = (text: string) =>
          send({
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text },
          });
        yield* chunk("Agent 1 ");
        assert.lengthOf(offers, 1);
        if (!idleFirst) {
          yield* attach;
          yield* TestClock.adjust("10 seconds");
        }
        yield* chunk("finished.");
        yield* raw("assistant.idle");
        if (idleFirst) yield* attach;
        const events = yield* terminal;
        const reply = events.findLast(
          (item) => item.type === "turn_item.updated" && item.turnItem.type === "assistant_message",
        );
        assert.equal(
          reply?.type === "turn_item.updated" &&
            reply.turnItem.type === "assistant_message" &&
            reply.turnItem.text,
          "Agent 1 finished.",
        );
        assert.lengthOf(offers, 1);
      }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  it.effect("keeps late Copilot tools and replies on the child after foreground idle", () =>
    Effect.gen(function* () {
      const { raw, terminal, send, runtime, offers } = yield* openCopilotForeground();
      const task = "task-bg";
      const agentId = "agent-bg";
      const meta = { "github.com/copilot": { agentId } };
      yield* raw("assistant.turn_start");
      yield* send({
        sessionUpdate: "tool_call",
        toolCallId: task,
        title: "List files",
        kind: "other",
        status: "pending",
        rawInput: {
          description: "List files",
          prompt: "List files.",
          agent_type: "explore",
          mode: "background",
        },
      });
      yield* raw("subagent.started", { agentId, data: { toolCallId: task } });
      yield* send({
        sessionUpdate: "tool_call_update",
        toolCallId: task,
        status: "completed",
        rawOutput: { content: "Agent started in background with agent_id: agent-bg." },
      });
      yield* send({
        sessionUpdate: "tool_call",
        toolCallId: "view-bg",
        title: "Viewing b.txt",
        status: "in_progress",
        kind: "read",
        rawInput: { path: "b.txt" },
        _meta: meta,
      });
      yield* raw("assistant.idle");
      const child = (yield* terminal).findLast((item) => item.type === "subagent.updated");
      assert.isTrue(child?.type === "subagent.updated" && child.subagent.status === "running");
      const thread = child?.type === "subagent.updated" ? child.subagent.childThreadId : null;
      yield* send({
        sessionUpdate: "tool_call_update",
        toolCallId: "view-bg",
        status: "completed",
        rawOutput: { content: "hello" },
        _meta: meta,
      });
      yield* send({
        sessionUpdate: "tool_call",
        toolCallId: "grep-bg",
        title: "Searching b.txt",
        status: "in_progress",
        kind: "search",
        rawInput: { path: "b.txt" },
        _meta: meta,
      });
      yield* raw("assistant.message_delta", { agentId, data: { deltaContent: "Found b.txt" } });
      yield* send({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "Found b.txt" },
        _meta: meta,
      });
      yield* raw("subagent.completed", { agentId, data: { toolCallId: task } });
      const late = Array.from(
        yield* runtime.events.pipe(
          Stream.takeUntil(
            (item) => item.type === "subagent.updated" && item.subagent.status === "completed",
          ),
          Stream.runCollect,
        ),
      );
      const items = late.flatMap((event) =>
        event.type === "turn_item.updated" && event.turnItem.threadId === thread
          ? [event.turnItem]
          : [],
      );
      const tool = (id: string) =>
        items.findLast(
          (item) =>
            item.type === "dynamic_tool" && item.nativeItemRef?.nativeId?.endsWith(":tool:" + id),
        );
      assert.equal(tool("view-bg")?.status, "completed");
      assert.equal(tool("view-bg")?.title, "Read b.txt");
      assert.equal(tool("grep-bg")?.status, "interrupted");
      assert.isTrue(
        items.some((item) => item.type === "assistant_message" && item.text === "Found b.txt"),
      );
      assert.lengthOf(offers, 0);
    }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  it.effect("routes interleaved Copilot subagent output into subagent threads", () =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const path = yield* Path.Path;
      const mockAgentPath = yield* path.fromFileUrl(
        new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
      );
      type Runtime = AcpSessionRuntime.AcpSessionRuntime["Service"];
      let handler: Parameters<Runtime["handleSessionUpdate"]>[0] | undefined;
      let sessionEvent:
        | ((event: unknown) => Effect.Effect<void, EffectAcpErrors.AcpError>)
        | undefined;
      const routing = makeCopilotSubagentRouting();
      const instanceId = ProviderInstanceId.make("copilot-replay");
      const adapter = yield* makeAcpAdapterV2({
        instanceId,
        selfInvocation: yield* resolveSelfInvocation(),
        flavor: {
          driver: ACP_TEST_DRIVER,
          capabilities: AcpProviderCapabilitiesV2,
          registerExtensions: routing.registerExtensions,
          normalizeSessionUpdate: routing.normalizeSessionUpdate,
          extractSubagentUpdate: extractCopilotSubagentUpdate,
          makeRuntime: makeMockRuntime({
            childProcessSpawner,
            mockAgentPath,
            wrapRuntime: (runtime) => ({
              ...runtime,
              handleSessionUpdate: (next) =>
                Effect.sync(() => {
                  handler = next;
                }).pipe(Effect.andThen(runtime.handleSessionUpdate(next))),
              handleExtNotification: (method, payload, next) =>
                Effect.sync(() => {
                  if (method === "github.com/copilot/sessionEvent") {
                    sessionEvent = next as typeof sessionEvent;
                  }
                }).pipe(Effect.andThen(runtime.handleExtNotification(method, payload, next))),
              prompt: () =>
                Effect.gen(function* () {
                  assert.isDefined(handler);
                  assert.isDefined(sessionEvent);
                  const sessionId = "mock-session-1";
                  const raw = (type: string, data: object, agentId?: string) =>
                    sessionEvent!({ sessionId, type, data, ...(agentId ? { agentId } : {}) });
                  const update = (next: EffectAcpSchema.SessionUpdate) =>
                    handler!({ sessionId, update: next });
                  // Copilot sends each chunk's raw delta just before the chunk.
                  const chunk = (text: string, task?: string) =>
                    raw("assistant.message_delta", {
                      deltaContent: text,
                      ...(task ? { parentToolCallId: task } : {}),
                    }).pipe(
                      Effect.andThen(
                        update({
                          sessionUpdate: "agent_message_chunk",
                          content: { type: "text", text },
                        }),
                      ),
                    );
                  // Copilot 1.0.114 names the subagent only by agentId, on the delta and the chunk.
                  const agentChunk = (text: string, agentId: string) =>
                    raw("assistant.message_delta", { deltaContent: text }, agentId).pipe(
                      Effect.andThen(
                        update({
                          sessionUpdate: "agent_message_chunk",
                          content: { type: "text", text },
                          _meta: { "github.com/copilot": { agentId } },
                        }),
                      ),
                    );
                  const launch = (toolCallId: string, description: string, mode: string) =>
                    update({
                      sessionUpdate: "tool_call",
                      toolCallId,
                      title: description,
                      kind: "other",
                      status: "pending",
                      rawInput: {
                        description,
                        prompt: `${description}.`,
                        agent_type: "explore",
                        mode,
                      },
                    });
                  // Shapes captured from Copilot CLI 1.0.95 with two sync and one
                  // background subagent launched in one batch.
                  yield* chunk("Launching ");
                  yield* launch("task-a", "Describe a.txt", "sync");
                  yield* launch("task-b", "Describe b.txt", "sync");
                  yield* launch("task-bg", "List directory", "background");
                  yield* raw("subagent.started", { toolCallId: "task-a" }, "agent-a");
                  yield* raw("subagent.started", { toolCallId: "task-b" }, "agent-b");
                  yield* raw("subagent.started", { toolCallId: "task-bg" }, "agent-bg");
                  yield* update({
                    sessionUpdate: "tool_call_update",
                    toolCallId: "task-bg",
                    status: "completed",
                    rawOutput: { content: "Agent started in background with agent_id: agent-bg." },
                  });
                  yield* update({
                    sessionUpdate: "tool_call",
                    toolCallId: "view-a",
                    title: "Viewing a.txt",
                    kind: "read",
                    status: "completed",
                    rawInput: { path: "a.txt" },
                    _meta: { "github.com/copilot": { agentId: "agent-a" } },
                  });
                  yield* chunk("`a.txt` says", "task-a");
                  yield* agentChunk("`b.txt` has", "agent-b");
                  yield* chunk(" hello.", "task-a");
                  yield* chunk("a.txt b.txt", "task-bg");
                  yield* agentChunk(" three lines.", "agent-b");
                  for (const [task, agent, text] of [
                    ["task-a", "agent-a", "`a.txt` says hello."],
                    ["task-b", "agent-b", "`b.txt` has three lines."],
                  ] as const) {
                    yield* update({
                      sessionUpdate: "tool_call_update",
                      toolCallId: task,
                      status: "completed",
                      rawOutput: { content: text },
                    });
                    yield* raw("subagent.completed", { toolCallId: task }, agent);
                  }
                  yield* raw("subagent.completed", { toolCallId: "task-bg" }, "agent-bg");
                  yield* chunk("all done.");
                  return { stopReason: "end_turn" as const };
                }),
            }),
          }),
        },
      });
      const threadId = ThreadId.make("copilot-replay-parent");
      const modelSelection = { instanceId, model: "default" };
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("copilot-replay-session"),
        modelSelection,
        runtimePolicy,
      });
      const providerThread = yield* runtime.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy,
      });
      yield* runtime.startTurn(
        makeTurnInput({
          threadId,
          providerThread,
          instanceId,
          runtimePolicy,
          now: yield* DateTime.now,
        }),
      );
      const events = Array.from(
        yield* runtime.events.pipe(
          Stream.takeUntil((event) => event.type === "turn.terminal"),
          Stream.runCollect,
        ),
      );
      const items = events.flatMap((event) =>
        event.type === "turn_item.updated" ? [event.turnItem] : [],
      );
      const lastText = (thread: string | null | undefined) =>
        new Map(
          items.flatMap((item) =>
            item.threadId === thread && item.type === "assistant_message"
              ? [[item.id, item.text] as const]
              : [],
          ),
        );
      assert.deepEqual([...lastText(threadId).values()].join(""), "Launching all done.");
      const tasks = new Map(
        events.flatMap((event) =>
          event.type === "subagent.updated"
            ? [[event.subagent.nativeTaskRef?.nativeId, event.subagent] as const]
            : [],
        ),
      );
      const outputs = Object.fromEntries(
        [...tasks].map(([id, task]) => [
          id,
          [task.status, [...lastText(task.childThreadId).values()].join("")],
        ]),
      );
      assert.deepEqual(outputs, {
        "task-a": ["completed", "`a.txt` says hello."],
        "task-b": ["completed", "`b.txt` has three lines."],
        "task-bg": ["completed", "a.txt b.txt"],
      });
      assert.equal(tasks.get("task-a")?.nativeType, "explore");
      assert.equal(tasks.get("task-b")?.nativeType, "explore");
      assert.equal(tasks.get("task-bg")?.nativeType, "explore");
      assert.isTrue(
        items.some(
          (item) =>
            item.threadId === tasks.get("task-a")?.childThreadId &&
            item.type === "dynamic_tool" &&
            item.title === "Read a.txt",
        ),
      );
      assert.isFalse(
        items.some((item) => item.threadId === threadId && item.type === "dynamic_tool"),
      );
    }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  it.effect("advertises ACP session notices and shows them as system notices", () =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const path = yield* Path.Path;
      const selfInvocation = yield* resolveSelfInvocation();
      const mockAgentPath = yield* path.fromFileUrl(
        new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
      );
      const protocolEvents = yield* Queue.unbounded<EffectAcpProtocol.AcpProtocolLogEvent>();
      const instanceId = ProviderInstanceId.make("acp-test-notice");
      const adapter = yield* makeAcpAdapterV2({
        instanceId,
        flavor: {
          driver: ACP_TEST_DRIVER,
          capabilities: AcpProviderCapabilitiesV2,
          makeRuntime: makeMockRuntime({
            childProcessSpawner,
            mockAgentPath,
            protocolEvents,
            environment: { T3_ACP_EMIT_NOTICE: "1" },
          }),
        },
        selfInvocation,
      });
      const threadId = ThreadId.make("thread-acp-notice");
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const modelSelection = { instanceId, model: "default" } as const;
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-acp-notice"),
        modelSelection,
        runtimePolicy,
      });
      const providerThread = yield* runtime.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy,
      });
      const now = yield* DateTime.now;
      yield* runtime.startTurn(
        makeTurnInput({ threadId, providerThread, instanceId, runtimePolicy, now, ordinal: 1 }),
      );
      const items = Array.from(
        yield* runtime.events.pipe(
          Stream.takeUntil((event) => event.type === "turn.terminal"),
          Stream.runCollect,
        ),
      ).flatMap((event) => (event.type === "turn_item.updated" ? [event.turnItem] : []));

      const initialize = Array.from(yield* Queue.takeAll(protocolEvents)).find(
        (event) => event.direction === "outgoing" && rawProtocolMethod(event) === "initialize",
      );
      assert.deepEqual(
        initialize === undefined
          ? undefined
          : Reflect.get(
              Object(rawProtocolRequestParam(initialize, "clientCapabilities")),
              "session",
            ),
        { notices: {} },
      );
      const title =
        "skill discovery warning: candidate was skipped because its metadata is invalid";
      assert.deepEqual(
        items.flatMap((item) => (item.type === "system_notice" ? [item.message] : [])),
        [title],
      );
      const replies = new Map(
        items.flatMap((item) => (item.type === "assistant_message" ? [[item.id, item.text]] : [])),
      );
      assert.deepEqual(
        [...replies.values()],
        ["before the notice, after the notice"],
        "a notice neither joins the reply nor splits it",
      );
    }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  it.effect("projects ACP v2 fidelity updates into first-class orchestration items", () =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const path = yield* Path.Path;
      const selfInvocation = yield* resolveSelfInvocation();
      const mockAgentPath = yield* path.fromFileUrl(
        new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
      );
      type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
      let sessionUpdateHandler: Parameters<RuntimeService["handleSessionUpdate"]>[0] | undefined;
      const instanceId = ProviderInstanceId.make("acp-test-v2-fidelity");
      const adapter = yield* makeAcpAdapterV2({
        instanceId,
        flavor: {
          driver: ACP_TEST_DRIVER,
          capabilities: AcpProviderCapabilitiesV2,
          makeRuntime: makeMockRuntime({
            childProcessSpawner,
            mockAgentPath,
            environment: { T3_ACP_EMIT_V2_FIDELITY: "1" },
            wrapRuntime: (runtime) => ({
              ...runtime,
              handleSessionUpdate: (handler) =>
                Effect.sync(() => {
                  sessionUpdateHandler = handler;
                }).pipe(Effect.andThen(runtime.handleSessionUpdate(handler))),
            }),
          }),
        },
        selfInvocation,
      });
      const threadId = ThreadId.make("thread-acp-v2-fidelity");
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const modelSelection = { instanceId, model: "default" } as const;
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-acp-v2-fidelity"),
        modelSelection,
        runtimePolicy,
      });
      const providerThread = yield* runtime.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy,
      });
      const now = yield* DateTime.now;
      yield* runtime.startTurn(
        makeTurnInput({
          threadId,
          providerThread,
          instanceId,
          runtimePolicy,
          now,
          ordinal: 1,
        }),
      );
      const events = Array.from(
        yield* runtime.events.pipe(
          Stream.takeUntil((event) => event.type === "turn.terminal"),
          Stream.runCollect,
        ),
      );
      const plans = events.flatMap((event) => (event.type === "plan.updated" ? [event.plan] : []));
      const planA = plans.filter((plan) => plan.kind === "proposed_plan");
      const planB = plans.find((plan) => plan.kind === "todo_list");
      assert.equal(planA.length, 2);
      assert.equal(planA[0]?.id, planA[1]?.id);
      assert.equal(planA[1]?.status, "superseded");
      assert.isDefined(planB);
      assert.notEqual(planA[0]?.id, planB?.id);
      const completedPlans = plans.filter(
        (plan) => plan.kind === "todo_list" && plan.status === "completed",
      );
      assert.isTrue(
        completedPlans.some((plan) => plan.kind === "todo_list" && plan.steps.length === 0),
      );
      assert.isTrue(
        completedPlans.some(
          (plan) =>
            plan.kind === "todo_list" &&
            plan.steps.length === 1 &&
            plan.steps[0]?.id === "acp-step-2" &&
            plan.steps[0]?.text === "Done",
        ),
      );

      const items = events.flatMap((event) =>
        event.type === "turn_item.updated" ? [event.turnItem] : [],
      );
      assert.isFalse(
        items.some((item) => item.type === "user_message" && item.text === "stale user text"),
        "the active ACP prompt echo must not create a second user message",
      );
      assert.isTrue(
        items.some(
          (item) =>
            item.nativeItemRef?.nativeId?.endsWith("cancelled-command") && item.status === "failed",
        ),
      );
      assert.isTrue(items.some((item) => item.type === "user_message" && item.text.length === 0));
      assert.equal(
        items.filter((item) => item.type === "assistant_message").at(-1)?.text,
        "authoritative answer",
      );
      assert.isTrue(
        items.some((item) => item.type === "reasoning" && item.text === "final thought"),
      );
      assert.deepInclude(
        items.flatMap((item) =>
          item.type === "command_execution" ? [{ input: item.input, output: item.output }] : [],
        ),
        { input: "printf proof", output: "proof" },
      );
      assert.deepInclude(
        items.flatMap((item) =>
          item.type === "command_execution" ? [{ input: item.input, output: item.output }] : [],
        ),
        { input: "cat probe.txt", output: "after\n" },
      );
      assert.isTrue(
        items.some((item) => item.title === "Action required" && item.status === "waiting"),
      );
      assert.isTrue(
        items.some(
          (item) =>
            item.type === "file_change" &&
            item.changes?.[0]?.operation === "move" &&
            item.changes[0]?.oldPath === "/workspace/old.ts",
        ),
      );
      const readItem = (nativeId: string) => {
        const item = items.findLast(
          (candidate) =>
            candidate.type === "dynamic_tool" &&
            candidate.toolName === "Read" &&
            candidate.nativeItemRef?.nativeId?.endsWith(nativeId) === true,
        );
        return item?.type === "dynamic_tool"
          ? { title: item.title, input: item.input, viewedImagePath: item.viewedImagePath }
          : null;
      };
      assert.deepEqual(readItem("structured-read"), {
        title: "Read src/env.ts",
        input: { path: "src/env.ts" },
        viewedImagePath: undefined,
      });
      assert.deepEqual(readItem("structured-image-read"), {
        title: "Read /workspace/mockup.png",
        input: { file_path: "/workspace/mockup.png", start_line: 0, end_line: 799 },
        viewedImagePath: "/workspace/mockup.png",
      });
      const search = items.find((item) => item.type === "file_search");
      assert.deepEqual(
        search?.type === "file_search" ? { title: search.title, pattern: search.pattern } : null,
        { title: "Searched TODO in web", pattern: "apps/web" },
      );
      const fileSearch = (nativeId: string) => {
        const item = items.find(
          (candidate) =>
            candidate.type === "file_search" &&
            candidate.nativeItemRef?.nativeId?.endsWith(nativeId) === true,
        );
        return item?.type === "file_search"
          ? { pattern: item.pattern, results: item.results }
          : null;
      };
      assert.deepEqual(fileSearch("structured-search-explicit-location"), {
        pattern: "README.md",
        results: [{ fileName: "README.md", preview: "# Title" }],
      });
      assert.deepEqual(fileSearch("structured-search-query-only"), {
        pattern: "TODO",
        results: [{ fileName: "TODO", preview: "src/a.ts: TODO" }],
      });
      assert.deepEqual(fileSearch("structured-search-query-no-output"), {
        pattern: "FIXME",
        results: undefined,
      });
      const webItem = (nativeId: string, status: string) => {
        const item = items.findLast(
          (candidate) =>
            candidate.type === "web_search" &&
            candidate.status === status &&
            candidate.nativeItemRef?.nativeId?.endsWith(nativeId) === true,
        );
        return item?.type === "web_search"
          ? { title: item.title, patterns: item.patterns, results: item.results }
          : null;
      };
      assert.deepEqual(webItem("grok-x-search", "running"), {
        title: "X search",
        patterns: undefined,
        results: undefined,
      });
      assert.deepEqual(webItem("grok-x-search", "completed"), {
        title: "X search: conversation_id:42",
        patterns: ["conversation_id:42"],
        results: undefined,
      });
      assert.deepEqual(webItem("grok-web-search", "completed"), {
        title: "Web search: t3 code",
        patterns: ["t3 code"],
        results: [{ url: "https://t3.codes" }, { url: "https://github.com/pingdotgg/t3code" }],
      });
      assert.deepEqual(webItem("antigravity-web-search", "completed"), {
        title: "Web search: top story on Hacker News today",
        patterns: ["top story on Hacker News today"],
        results: [
          {
            url: "https://vertexaisearch.cloud.google.com/grounding-api-redirect/AUZIYQGYNzfz",
          },
        ],
      });
      assert.deepEqual(webItem("antigravity-run-search-web", "completed"), {
        title: "Web search: top story on Hacker News today",
        patterns: ["top story on Hacker News today"],
        results: undefined,
      });
      assert.deepEqual(webItem("antigravity-web-search-streamed", "completed"), {
        title: "Web search: streamed citations",
        patterns: ["streamed citations"],
        results: [{ url: "https://example.com/streamed_(detail)" }],
      });
      assert.deepEqual(webItem("grok-web-fetch", "completed")?.results, [
        { url: "https://t3.codes", snippet: "SSHCode page" },
      ]);
      const completedCompaction = items.find(
        (item) =>
          item.type === "compaction" &&
          item.status === "completed" &&
          item.summary === "Retained decisions.",
      );
      assert.isDefined(completedCompaction);
      assert.notProperty(completedCompaction!, "afterTokenCount");

      assert.isDefined(sessionUpdateHandler);
      yield* sessionUpdateHandler!({
        sessionId: "mock-session-1",
        update: {
          sessionUpdate: "agent_message",
          messageId: "late-authoritative-message",
          content: [{ type: "text", text: "late authoritative text" }],
        },
      });
      yield* sessionUpdateHandler!({
        sessionId: "mock-session-1",
        update: {
          sessionUpdate: "agent_message",
          messageId: "late-authoritative-message",
        },
      });
      const afterOmittedPatch = yield* runtime.readThreadSnapshot({ providerThread });
      assert.isTrue(
        afterOmittedPatch.messages.some((message) => message.text === "late authoritative text"),
        "omitted late message content must preserve the authoritative text",
      );
    }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  it.effect("projects only the tail of long ACP terminal output", () =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const path = yield* Path.Path;
      const mockAgentPath = yield* path.fromFileUrl(
        new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
      );
      const instanceId = ProviderInstanceId.make("acp-test-long-terminal");
      const adapter = yield* makeAcpAdapterV2({
        instanceId,
        flavor: {
          driver: ACP_TEST_DRIVER,
          capabilities: AcpProviderCapabilitiesV2,
          makeRuntime: makeMockRuntime({
            childProcessSpawner,
            mockAgentPath,
            environment: { T3_ACP_EMIT_TERMINAL_OUTPUT_BYTES: String(1024 * 1024) },
          }),
        },
        selfInvocation: yield* resolveSelfInvocation(),
      });
      const threadId = ThreadId.make("thread-acp-long-terminal");
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const modelSelection = { instanceId, model: "default" } as const;
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-acp-long-terminal"),
        modelSelection,
        runtimePolicy,
      });
      const providerThread = yield* runtime.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy,
      });
      const now = yield* DateTime.now;
      yield* runtime.startTurn(
        makeTurnInput({ threadId, providerThread, instanceId, runtimePolicy, now, ordinal: 1 }),
      );
      const outputs = Array.from(
        yield* runtime.events.pipe(
          Stream.takeUntil((event) => event.type === "turn.terminal"),
          Stream.runCollect,
        ),
      ).flatMap((event) =>
        event.type === "turn_item.updated" && event.turnItem.type === "command_execution"
          ? [event.turnItem.output ?? ""]
          : [],
      );
      const fullOutput = Array.from(
        { length: (1024 * 1024) / 64 },
        (_, index) => `${String(index + 1).padStart(8, "0")} ${"x".repeat(54)}\n`,
      ).join("");

      assert.isAtLeast(outputs.length, 2);
      assert.isAtMost(Math.max(...outputs.map((output) => output.length)), 320 * 1024);
      assert.equal(outputs.at(-1), fullOutput.slice(-320 * 1024));
    }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  it.effect("coalesces streamed ACP text into bounded snapshots without delaying its start", () =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const path = yield* Path.Path;
      const selfInvocation = yield* resolveSelfInvocation();
      const mockAgentPath = yield* path.fromFileUrl(
        new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
      );
      type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
      let sessionUpdateHandler: Parameters<RuntimeService["handleSessionUpdate"]>[0] | undefined;
      const protocolEvents = yield* Queue.unbounded<EffectAcpProtocol.AcpProtocolLogEvent>();
      const instanceId = ProviderInstanceId.make("acp-test-text-coalescing");
      const adapter = yield* makeAcpAdapterV2({
        instanceId,
        flavor: {
          driver: ACP_TEST_DRIVER,
          capabilities: AcpProviderCapabilitiesV2,
          makeRuntime: makeMockRuntime({
            childProcessSpawner,
            mockAgentPath,
            environment: { T3_ACP_HANG_PROMPT_FOREVER: "1" },
            protocolEvents,
            wrapRuntime: (runtime) => ({
              ...runtime,
              handleSessionUpdate: (handler) =>
                Effect.sync(() => {
                  sessionUpdateHandler = handler;
                }).pipe(Effect.andThen(runtime.handleSessionUpdate(handler))),
            }),
          }),
        },
        selfInvocation,
      });
      const threadId = ThreadId.make("thread-acp-text-coalescing");
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const modelSelection = { instanceId, model: "default" } as const;
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-acp-text-coalescing"),
        modelSelection,
        runtimePolicy,
      });
      const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
      yield* runtime.events.pipe(
        Stream.runForEach((event) => Queue.offer(events, event)),
        Effect.forkScoped,
      );
      const providerThread = yield* runtime.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy,
      });
      const now = yield* DateTime.now;
      yield* runtime.startTurn(
        makeTurnInput({ threadId, providerThread, instanceId, runtimePolicy, now }),
      );
      yield* Stream.fromQueue(protocolEvents).pipe(
        Stream.filter(
          (event) =>
            event.direction === "outgoing" && rawProtocolMethod(event) === "session/prompt",
        ),
        Stream.runHead,
      );
      assert.isDefined(sessionUpdateHandler);
      const sendUpdate = (update: EffectAcpSchema.SessionNotification["update"]) =>
        sessionUpdateHandler!({ sessionId: "mock-session-1", update });
      const chunk = "tok0 word ";

      for (let index = 0; index < 1_000; index += 1) {
        yield* sendUpdate({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: chunk },
        });
      }
      yield* TestClock.adjust("50 millis");
      yield* sendUpdate({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "end" },
      });
      // Another item closes the assistant segment while its next flush is pending.
      yield* sendUpdate({
        sessionUpdate: "agent_thought_chunk",
        content: { type: "text", text: "next" },
      });
      yield* TestClock.adjust("50 millis");
      yield* sendUpdate({
        sessionUpdate: "plan_update",
        plan: {
          type: "items",
          planId: "plan-sentinel",
          entries: [{ content: "Continue", priority: "medium", status: "in_progress" }],
        },
      });
      const streamed: Array<ProviderAdapter.ProviderAdapterV2Event> = [];
      while (streamed.at(-1)?.type !== "plan.updated") {
        streamed.push(yield* Queue.take(events));
      }

      const reply = chunk.repeat(1_000);
      assert.deepEqual(
        streamed.flatMap((event) =>
          event.type === "turn_item.updated" && event.turnItem.type === "assistant_message"
            ? [[event.turnItem.status, event.turnItem.text]]
            : [],
        ),
        [
          ["running", chunk],
          ["running", reply],
          ["completed", `${reply}end`],
        ],
      );
      assert.deepEqual(
        streamed.flatMap((event) =>
          event.type === "message.updated" && event.message.role === "assistant"
            ? [[event.message.streaming, event.message.text]]
            : [],
        ),
        [
          [true, chunk],
          [true, reply],
          [false, `${reply}end`],
        ],
      );
      assert.deepEqual(
        streamed.flatMap((event) =>
          event.type === "node.updated" && event.node.kind === "assistant_message"
            ? [event.node.status]
            : [],
        ),
        ["running", "completed"],
      );
    }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  it.live(
    "loads the persisted ACP session during startup without creating a throwaway session",
    () =>
      Effect.gen(function* () {
        const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const path = yield* Path.Path;
        const selfInvocation = yield* resolveSelfInvocation();
        const mockAgentPath = yield* path.fromFileUrl(
          new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
        );
        const protocolEvents = yield* Queue.unbounded<EffectAcpProtocol.AcpProtocolLogEvent>();
        const instanceId = ProviderInstanceId.make("acp-test-eager-resume");
        const adapter = yield* makeAcpAdapterV2({
          instanceId,
          flavor: {
            driver: ACP_TEST_DRIVER,
            capabilities: AcpProviderCapabilitiesV2,
            makeRuntime: makeMockRuntime({
              childProcessSpawner,
              mockAgentPath,
              protocolEvents,
            }),
          },
          selfInvocation,
        });
        const threadId = ThreadId.make("thread-acp-eager-resume");
        const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: process.cwd(),
        });
        const modelSelection = { instanceId, model: "default" } as const;
        const runtime = yield* adapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make("provider-session-acp-eager-resume"),
          modelSelection,
          runtimePolicy,
          initialNativeThreadId: "persisted-session",
        });
        const providerThread = yield* runtime.ensureThread({
          threadId,
          modelSelection,
          runtimePolicy,
        });

        assert.equal(providerThread.nativeThreadRef?.nativeId, "persisted-session");
        assert.isNull(providerThread.nativeMetadata);
        const startupMethods = yield* pollProtocolMethods(protocolEvents);
        assert.include(startupMethods, "session/resume");
        assert.notInclude(startupMethods, "session/new");
        const loaded = yield* runtime.readThreadSnapshot({ providerThread });
        assert.deepEqual(
          loaded.messages.map((message) => `${message.role}:${message.text}`),
          ["user:replay"],
        );

        yield* runtime.resumeThread({ providerThread, modelSelection, runtimePolicy });
        assert.notInclude(yield* pollProtocolMethods(protocolEvents), "session/resume");
        const now = yield* DateTime.now;
        yield* runtime.startTurn(
          makeTurnInput({
            threadId,
            providerThread,
            instanceId,
            runtimePolicy,
            now,
            ordinal: 1,
          }),
        );
        const terminal = Array.from(
          yield* runtime.events.pipe(
            Stream.takeUntil((event) => event.type === "turn.terminal"),
            Stream.runCollect,
          ),
        ).find((event) => event.type === "turn.terminal");
        assert.equal(
          terminal?.providerTurnId,
          idAllocator.derive.providerTurn({
            driver: ACP_TEST_DRIVER,
            nativeTurnId: "persisted-session:turn:1",
          }),
        );
      }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  const checkEagerFallback = (failure: "stale" | "disconnected") =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const path = yield* Path.Path;
      const selfInvocation = yield* resolveSelfInvocation();
      const mockAgentPath = yield* path.fromFileUrl(
        new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
      );
      const protocolEvents = yield* Queue.unbounded<EffectAcpProtocol.AcpProtocolLogEvent>();
      const instanceId = ProviderInstanceId.make("acp-test-stale-eager-resume");
      const adapter = yield* makeAcpAdapterV2({
        instanceId,
        flavor: {
          driver: ACP_TEST_DRIVER,
          capabilities: AcpProviderCapabilitiesV2,
          makeRuntime: makeMockRuntime({
            childProcessSpawner,
            mockAgentPath,
            protocolEvents,
            environment: (runtimeOrdinal) =>
              runtimeOrdinal !== 1
                ? {}
                : failure === "stale"
                  ? { T3_ACP_FAIL_LOAD_SESSION: "1" }
                  : { T3_ACP_DISCONNECT_ON_LOAD: "1" },
          }),
        },
        selfInvocation,
      });
      const threadId = ThreadId.make("thread-acp-stale-eager-resume");
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const modelSelection = { instanceId, model: "default" } as const;
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-acp-stale-eager-resume"),
        modelSelection,
        runtimePolicy,
        initialNativeThreadId: "stale-session",
      });
      const replacementThread = yield* runtime.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy,
      });
      const staleThread: OrchestrationV2ProviderThread = {
        ...replacementThread,
        nativeMetadata: null,
        nativeThreadRef: {
          driver: ACP_TEST_DRIVER,
          nativeId: "stale-session",
          strength: "strong",
        },
      };

      const startupMethods = yield* pollProtocolMethods(protocolEvents);
      assert.equal(startupMethods.filter((method) => method === "session/resume").length, 1);
      assert.equal(startupMethods.filter((method) => method === "session/new").length, 1);

      const resumeError = yield* runtime
        .resumeThread({ providerThread: staleThread, modelSelection, runtimePolicy })
        .pipe(Effect.flip);
      assert.equal(resumeError._tag, "ProviderAdapterResumeThreadError");
      assert.notInclude(yield* pollProtocolMethods(protocolEvents), "session/resume");
      assert.notEqual(replacementThread.nativeThreadRef?.nativeId, "stale-session");
      const preservedReplacement = yield* runtime.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy,
      });
      assert.equal(preservedReplacement.nativeMetadata?.itemIdentityVersion, 2);
      const now = yield* DateTime.now;
      yield* runtime.startTurn(
        makeTurnInput({
          threadId,
          providerThread: preservedReplacement,
          instanceId,
          runtimePolicy,
          now,
          ordinal: 1,
        }),
      );
      const terminal = Array.from(
        yield* runtime.events.pipe(
          Stream.takeUntil((event) => event.type === "turn.terminal"),
          Stream.runCollect,
        ),
      ).find((event) => event.type === "turn.terminal");
      assert.equal(
        terminal?.providerTurnId,
        idAllocator.derive.providerTurn({
          driver: ACP_TEST_DRIVER,
          nativeTurnId: acpScopedNativeId(
            instanceId,
            `${preservedReplacement.nativeThreadRef?.nativeId}:turn:1`,
          ),
        }),
      );
    }).pipe(Effect.provide(layerTest), Effect.scoped);

  it.live.each(["stale", "disconnected"] as const)(
    "preserves new-session fallback when an eager ACP session load is %s",
    checkEagerFallback,
  );

  it.live("cleans detached fixtures when an assertion aborts the test scope", () =>
    Effect.gen(function* () {
      if ((yield* HostProcess.Platform) !== "linux") return;
      const fileSystem = yield* FileSystem.FileSystem;
      let published: ReadonlyArray<number> = [];
      const failed = yield* Effect.scoped(
        Effect.gen(function* () {
          const commandPidPath = yield* fileSystem.makeTempFileScoped({
            prefix: "t3-acp-forced-failure-command-",
          });
          yield* Effect.addFinalizer(() =>
            Effect.sync(() => cleanupPublishedDetachedFixture(commandPidPath)),
          );
          const fixture = NodeChildProcess.spawn(
            "bash",
            [
              "-c",
              'sleep 120 & child=$!; printf "%s %s\\n" "$$" "$child" > "$1"; wait "$child"',
              "bash",
              commandPidPath,
            ],
            { detached: true, stdio: "ignore" },
          );
          fixture.unref();
          published = Option.getOrThrow(
            yield* waitForPublishedProcessIds(fileSystem, commandPidPath, 2),
          );
          return yield* Effect.fail("forced assertion failure");
        }),
      ).pipe(Effect.exit);

      assert.isTrue(Exit.isFailure(failed));
      assert.isTrue(
        Option.isSome(yield* waitForProcessesToExit(published)),
        "detached cleanup finalizer must reap the Bash and sleep fixture",
      );
    }).pipe(Effect.provide(layerTest)),
  );

  it.live("fails the event stream when an idle ACP runtime unexpectedly terminates", () =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const path = yield* Path.Path;
      const selfInvocation = yield* resolveSelfInvocation();
      const mockAgentPath = yield* path.fromFileUrl(
        new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
      );
      const runtimeInputs: AcpAdapterV2RuntimeInput[] = [];
      let runtimeOrdinalSeen = 0;
      const baseMakeRuntime = makeMockRuntime({
        childProcessSpawner,
        mockAgentPath,
        environment: (runtimeOrdinal) => {
          runtimeOrdinalSeen = runtimeOrdinal;
          return {};
        },
      });
      const instanceId = ProviderInstanceId.make("acp-test-unexpected-termination");
      const adapter = yield* makeAcpAdapterV2({
        instanceId,
        flavor: {
          driver: ACP_TEST_DRIVER,
          capabilities: AcpProviderCapabilitiesV2,
          makeRuntime: (runtimeInput) =>
            Effect.sync(() => {
              runtimeInputs.push(runtimeInput);
            }).pipe(Effect.andThen(baseMakeRuntime(runtimeInput))),
        },
        selfInvocation,
      });
      const threadId = ThreadId.make("thread-acp-unexpected-termination");
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const modelSelection = { instanceId, model: "default" } as const;
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-acp-unexpected-termination"),
        modelSelection,
        runtimePolicy,
      });
      yield* runtime.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy,
      });
      assert.equal(runtimeOrdinalSeen, 1);
      yield* runtimeInputs[0]!.onTermination!(
        new EffectAcpErrors.AcpTransportError({
          detail: "Injected unexpected writer termination",
          cause: "test",
        }),
      );

      const error = yield* runtime.events.pipe(Stream.runDrain, Effect.flip);
      assert.equal(error._tag, "ProviderAdapterEventStreamError");
      assert.equal(runtimeOrdinalSeen, 1);
      assert.lengthOf(runtimeInputs, 1);
    }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  it.effect("fails a prompt its agent leaves silent past the inactivity timeout", () =>
    Effect.gen(function* () {
      const harness = yield* makePromptInactivityHarness({
        environment: (runtimeOrdinal) =>
          runtimeOrdinal === 1 ? { T3_ACP_HANG_PROMPT_FOREVER: "1" } : {},
      });
      const thought = (sessionId: string) => ({
        sessionId,
        update: {
          sessionUpdate: "agent_thought_chunk" as const,
          content: { type: "text" as const, text: "Still working." },
        },
      });
      const pending = harness.runtime.hasPendingBackgroundWork!;
      assert.isDefined(pending);
      assert.isFalse(yield* pending);
      yield* harness.startTurn(1);
      yield* TestClock.adjust("10 minutes");
      assert.isFalse(yield* pending, "the live foreground prompt is not background work");
      yield* harness.emitUpdate(thought("mock-session-1"));
      yield* TestClock.adjust("5 minutes");
      // Neither another session's progress nor this session's metadata extends this turn.
      yield* harness.emitUpdate(thought("foreign-session"));
      yield* harness.emitUpdate({
        sessionId: "mock-session-1",
        update: { sessionUpdate: "available_commands_update", availableCommands: [] },
      });
      yield* TestClock.adjust(Duration.millis(10 * 60_000 - 1));
      assert.isTrue(yield* harness.nextTurnRejected(2));

      yield* TestClock.adjust("1 millis");
      yield* harness.startTurn(2);
      const [silent, next] = yield* harness.terminals(2);
      assert.equal(silent?.status, "failed");
      assert.isFalse(yield* pending);
      assert.include(silent?.failure?.message, "15 minutes");
      assert.equal(next?.status, "completed");
      assert.lengthOf(harness.natives, 2);
    }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  // regression: #34160 a turn failed as silent right after the computer woke from sleep
  it.effect.each([
    { label: "a timer due during sleep fires on wake", timerCountsSleep: true, asleep: "2 hours" },
    { label: "the host wakes before the deadline", timerCountsSleep: true, asleep: "9 minutes" },
    {
      label: "timers pause while only wall time jumps",
      timerCountsSleep: false,
      asleep: "2 hours",
    },
  ] as const)(
    "does not count host sleep as prompt inactivity when $label",
    ({ timerCountsSleep, asleep }) =>
      Effect.gen(function* () {
        const testClock = yield* TestClock.testClockWith(Effect.succeed);
        const awake = yield* Latch.make(true);
        let wallJumpMillis = 0;
        // macOS and Windows timers count sleep and fire on the first tick after wake; on Linux
        // timers pause while the wall clock jumps.
        const hostClock: TestClock.TestClock = {
          ...testClock,
          currentTimeMillisUnsafe: () => testClock.currentTimeMillisUnsafe() + wallJumpMillis,
          currentTimeMillis: Effect.sync(
            () => testClock.currentTimeMillisUnsafe() + wallJumpMillis,
          ),
          sleep: (duration) => testClock.sleep(duration).pipe(Effect.andThen(awake.await)),
        };
        yield* Effect.gen(function* () {
          const harness = yield* makePromptInactivityHarness({
            environment: (runtimeOrdinal) =>
              runtimeOrdinal === 1 ? { T3_ACP_HANG_PROMPT_FOREVER: "1" } : {},
          });
          yield* harness.startTurn(1);
          yield* TestClock.adjust("5 minutes");
          yield* harness.emitUpdate({
            sessionId: "mock-session-1",
            update: {
              sessionUpdate: "agent_thought_chunk",
              content: { type: "text", text: "Still working." },
            },
          });
          if (timerCountsSleep) {
            yield* awake.close;
            yield* TestClock.adjust(asleep);
            yield* awake.open;
          } else {
            wallJumpMillis = Duration.toMillis(asleep);
          }
          yield* TestClock.adjust(Duration.millis(15 * 60_000 - 1));
          assert.isTrue(yield* harness.nextTurnRejected(2));

          yield* TestClock.adjust("2 minutes");
          yield* harness.startTurn(2);
          const [silent, next] = yield* harness.terminals(2);
          assert.equal(silent?.status, "failed");
          assert.equal(next?.status, "completed");
        }).pipe(Effect.provideService(Clock.Clock, hostClock));
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect(
    "holds the inactivity timeout while a tool runs and restarts it when the tool ends",
    () =>
      Effect.gen(function* () {
        const harness = yield* makePromptInactivityHarness({
          environment: (runtimeOrdinal) =>
            runtimeOrdinal === 1 ? { T3_ACP_EMIT_TRACKED_TOOL_CALL_KIND_THEN_HANG: "execute" } : {},
        });
        yield* harness.startTurn(1);
        yield* harness.runtime.events.pipe(
          Stream.filter(
            (event) =>
              event.type === "turn_item.updated" &&
              event.turnItem.nativeItemRef?.nativeId === "tracked-tool-call",
          ),
          Stream.runHead,
        );
        yield* TestClock.adjust("1 hour");
        assert.isTrue(yield* harness.nextTurnRejected(2));

        yield* harness.emitUpdate({
          sessionId: "mock-session-1",
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: "tracked-tool-call",
            status: "completed",
          },
        });
        yield* TestClock.adjust(Duration.millis(15 * 60_000 - 1));
        assert.isTrue(yield* harness.nextTurnRejected(2));
        yield* TestClock.adjust("1 millis");
        yield* harness.startTurn(2);
        const [silent, next] = yield* harness.terminals(2);
        assert.equal(silent?.status, "failed");
        assert.equal(next?.status, "completed");
      }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  it.effect("holds the inactivity timeout while the agent waits on an approval", () =>
    Effect.gen(function* () {
      const harness = yield* makePromptInactivityHarness({
        environment: () => ({ T3_ACP_EMIT_TOOL_CALLS: "1" }),
        runtimeMode: "approval-required",
      });
      yield* harness.startTurn(1);
      const pending = Option.getOrThrow(
        yield* harness.runtime.events.pipe(
          Stream.filter(
            (event) =>
              event.type === "runtime_request.updated" && event.runtimeRequest.status === "pending",
          ),
          Stream.runHead,
        ),
      );
      if (pending.type !== "runtime_request.updated") {
        return yield* Effect.die("Expected a pending approval");
      }
      // Only the request is left open, so it alone holds the deadline.
      yield* harness.emitUpdate({
        sessionId: "mock-session-1",
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "tool-call-1",
          status: "completed",
        },
      });
      yield* TestClock.adjust("1 hour");
      assert.isTrue(yield* harness.nextTurnRejected(2));

      yield* harness.runtime.respondToRuntimeRequest({
        requestId: pending.runtimeRequest.id,
        decision: "accept",
      });
      const [approved] = yield* harness.terminals(1);
      assert.equal(approved?.status, "completed");
      assert.lengthOf(harness.natives, 1);
    }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  it.effect("fails a running prompt once when its agent process exits", () =>
    Effect.gen(function* () {
      const harness = yield* makePromptInactivityHarness({
        environment: () => ({ T3_ACP_EMIT_TOOL_CALLS: "1" }),
        runtimeMode: "approval-required",
      });
      yield* harness.startTurn(1);
      // The dying agent leaves an approval unanswered.
      yield* harness.runtime.events.pipe(
        Stream.filter(
          (event) =>
            event.type === "runtime_request.updated" && event.runtimeRequest.status === "pending",
        ),
        Stream.runHead,
      );
      yield* harness.natives[0]!.notify("_test/exit", {});
      const [exited] = yield* harness.terminals(1);
      assert.equal(exited?.status, "failed");
      // The watchdog of the dead prompt must not fail it a second time.
      yield* TestClock.adjust("1 hour");
      assert.lengthOf(harness.natives, 1);
    }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  it.live("reaps detached native work when the provider exits before explicit teardown", () =>
    Effect.gen(function* () {
      if ((yield* HostProcess.Platform) !== "linux") return;
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const selfInvocation = yield* resolveSelfInvocation();
      const mockAgentPath = yield* path.fromFileUrl(
        new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
      );
      const commandPidPath = yield* fileSystem.makeTempFileScoped({
        prefix: "t3-acp-provider-exit-command-",
      });
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => cleanupPublishedDetachedFixture(commandPidPath)),
      );
      const instanceId = ProviderInstanceId.make("acp-test-provider-exit");
      const adapter = yield* makeAcpAdapterV2({
        instanceId,
        flavor: {
          driver: ACP_TEST_DRIVER,
          capabilities: AcpProviderCapabilitiesV2,
          terminateRuntimeProcessGroupOnInterrupt: true,
          makeRuntime: makeMockRuntime({
            childProcessSpawner,
            mockAgentPath,
            ownDescendantProcessGroups: true,
            ownDetachedProcessGroup: true,
            processGroupTerminationGrace: 0,
            environment: {
              T3_ACP_EMIT_RUNNING_COMMAND_THEN_HANG: "1",
              T3_ACP_EXIT_AFTER_RUNNING_COMMAND_LAUNCH: "1",
              T3_ACP_RUNNING_COMMAND_PID_PATH: commandPidPath,
              T3_ACP_RUNNING_COMMAND_SEPARATE_SESSION: "1",
            },
          }),
        },
        selfInvocation,
      });
      const threadId = ThreadId.make("thread-acp-provider-exit-running-command");
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const modelSelection = { instanceId, model: "default" } as const;
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-acp-provider-exit"),
        modelSelection,
        runtimePolicy,
      });
      const providerThread = yield* runtime.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy,
      });
      yield* runtime
        .startTurn(
          makeTurnInput({
            threadId,
            providerThread,
            instanceId,
            runtimePolicy,
            now: yield* DateTime.now,
          }),
        )
        .pipe(Effect.exit, Effect.forkScoped);

      const published = yield* waitForPublishedProcessIds(fileSystem, commandPidPath, 3);
      assert.isTrue(Option.isSome(published), "detached fixture must publish all process IDs");
      const pids = Option.getOrThrow(published);
      assert.isTrue(
        Option.isSome(yield* waitForProcessesToExit(pids)),
        "provider termination must reap the detached launcher, Bash, and sleep processes",
      );
    }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  it.live("surfaces reduced guarantee when delegated cgroup containment is unavailable", () =>
    Effect.gen(function* () {
      if ((yield* HostProcess.Platform) !== "linux") return;
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const path = yield* Path.Path;
      const selfInvocation = yield* resolveSelfInvocation();
      const mockAgentPath = yield* path.fromFileUrl(
        new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
      );
      let containment:
        | AcpSessionRuntime.AcpSessionRuntime["Service"]["processContainment"]
        | undefined;
      const instanceId = ProviderInstanceId.make("acp-test-cgroup-unavailable");
      const adapter = yield* makeAcpAdapterV2({
        instanceId,
        flavor: {
          driver: ACP_TEST_DRIVER,
          capabilities: AcpProviderCapabilitiesV2,
          makeRuntime: makeMockRuntime({
            childProcessSpawner,
            linuxCgroupController: null,
            mockAgentPath,
            ownDescendantProcessGroups: true,
            ownDetachedProcessGroup: true,
            wrapRuntime: (runtime) => {
              containment = runtime.processContainment;
              return runtime;
            },
          }),
        },
        selfInvocation,
      });
      const threadId = ThreadId.make("thread-acp-cgroup-unavailable");
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const modelSelection = { instanceId, model: "default" } as const;
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-acp-cgroup-unavailable"),
        modelSelection,
        runtimePolicy,
      });
      yield* runtime.ensureThread({ threadId, modelSelection, runtimePolicy });
      assert.equal(containment, "process-ledger-reduced-guarantee");
    }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  it.live("cleans a cgroup lease when the pre-exec join wrapper fails", () =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const path = yield* Path.Path;
      const selfInvocation = yield* resolveSelfInvocation();
      const mockAgentPath = yield* path.fromFileUrl(
        new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
      );
      let createCalls = 0;
      let cgroupExists = true;
      let killCalls = 0;
      let removeCalls = 0;
      const cgroupController: AcpSessionRuntime.AcpLinuxCgroupController = {
        create: () => {
          createCalls += 1;
          return {
            contains: () => false,
            exists: () => cgroupExists,
            path: "/definitely-missing/t3-acp-cgroup",
            relativePath: "/definitely-missing/t3-acp-cgroup",
            kill: () => {
              killCalls += 1;
            },
            populated: () => false,
            remove: () => {
              removeCalls += 1;
              cgroupExists = false;
            },
          };
        },
      };
      const instanceId = ProviderInstanceId.make("acp-test-cgroup-join-failure");
      const adapter = yield* makeAcpAdapterV2({
        instanceId,
        flavor: {
          driver: ACP_TEST_DRIVER,
          capabilities: AcpProviderCapabilitiesV2,
          makeRuntime: makeMockRuntime({
            childProcessSpawner,
            linuxCgroupController: cgroupController,
            mockAgentPath,
            ownDescendantProcessGroups: true,
            ownDetachedProcessGroup: true,
          }),
        },
        selfInvocation,
      });
      const threadId = ThreadId.make("thread-acp-cgroup-join-failure");
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const modelSelection = { instanceId, model: "default" } as const;
      const sessionScope = yield* Scope.make();
      const opened = yield* adapter
        .openSession({
          threadId,
          providerSessionId: ProviderSessionId.make("provider-session-acp-cgroup-join-failure"),
          modelSelection,
          runtimePolicy,
        })
        .pipe(Effect.provideService(Scope.Scope, sessionScope), Effect.exit);
      assert.isTrue(Exit.isFailure(opened));
      yield* Scope.close(sessionScope, Exit.void);
      assert.equal(createCalls, 1);
      assert.isAtLeast(killCalls, 1);
      assert.isAtLeast(removeCalls, 1);
    }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  it.effect("negotiates and executes optional native session forks through the ACP runtime", () =>
    Effect.gen(function* () {
      const delegateSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const cliSpawnEnvironments: Array<NodeJS.ProcessEnv | undefined> = [];
      const childProcessSpawner = ChildProcessSpawner.make((command) =>
        Effect.suspend(() => {
          if (ChildProcess.isStandardCommand(command)) {
            cliSpawnEnvironments.push(command.options?.env as NodeJS.ProcessEnv | undefined);
          }
          return delegateSpawner.spawn(command);
        }),
      );
      const path = yield* Path.Path;
      const selfInvocation = yield* resolveSelfInvocation();
      const mockAgentPath = yield* path.fromFileUrl(
        new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
      );
      const protocolEvents = yield* Queue.bounded<EffectAcpProtocol.AcpProtocolLogEvent>(256);
      type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
      let createTerminal: Parameters<RuntimeService["handleCreateTerminal"]>[0] | undefined;
      let readTerminalOutput: Parameters<RuntimeService["handleTerminalOutput"]>[0] | undefined;
      let waitForTerminalExit:
        | Parameters<RuntimeService["handleTerminalWaitForExit"]>[0]
        | undefined;
      const makeRuntime = makeMockRuntime({
        childProcessSpawner,
        mockAgentPath,
        protocolEvents,
        wrapRuntime: (runtime) => ({
          ...runtime,
          handleCreateTerminal: (handler) =>
            Effect.sync(() => {
              createTerminal = handler;
            }).pipe(Effect.andThen(runtime.handleCreateTerminal(handler))),
          handleTerminalOutput: (handler) =>
            Effect.sync(() => {
              readTerminalOutput = handler;
            }).pipe(Effect.andThen(runtime.handleTerminalOutput(handler))),
          handleTerminalWaitForExit: (handler) =>
            Effect.sync(() => {
              waitForTerminalExit = handler;
            }).pipe(Effect.andThen(runtime.handleTerminalWaitForExit(handler))),
        }),
      });

      const instanceId = ProviderInstanceId.make("acp-test");
      const adapter = yield* makeAcpAdapterV2({
        instanceId,
        flavor: {
          driver: ACP_TEST_DRIVER,
          capabilities: AcpProviderCapabilitiesV2,
          makeRuntime,
        },
        selfInvocation,
        clientTerminals: {},
      });
      const sourceThreadId = ThreadId.make("thread-acp-native-fork-source");
      const targetThreadId = ThreadId.make("thread-acp-native-fork-target");
      yield* (yield* McpProviderSessions.McpProviderSessions).set({
        environmentId: EnvironmentId.make("environment-acp-native-fork-source"),
        threadId: sourceThreadId,
        providerSessionId: "mcp-session-acp-native-fork-source",
        providerInstanceId: instanceId,
        endpoint: "http://127.0.0.1:43123/mcp",
        authorizationHeader: "Bearer source-thread-token",
        browserToolsAvailable: true,
      });
      yield* (yield* McpProviderSessions.McpProviderSessions).set({
        environmentId: EnvironmentId.make("environment-acp-native-fork"),
        threadId: targetThreadId,
        providerSessionId: "mcp-session-acp-native-fork",
        providerInstanceId: instanceId,
        endpoint: "http://127.0.0.1:43123/mcp",
        authorizationHeader: "Bearer target-thread-token",
        browserToolsAvailable: true,
      });
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const modelSelection = { instanceId, model: "default" } as const;
      const runtime = yield* adapter.openSession({
        threadId: sourceThreadId,
        providerSessionId: ProviderSessionId.make("provider-session-acp-native-fork"),
        modelSelection,
        runtimePolicy,
      });

      assert.isTrue(runtime.providerSession.capabilities.threads.canForkThread);
      assert.isTrue(runtime.providerSession.capabilities.threads.canReadThreadSnapshot);
      assert.isTrue(runtime.providerSession.capabilities.sessions.supportsModelSwitchInSession);
      assert.isFalse(
        runtime.providerSession.capabilities.sessions.supportsRuntimeModeSwitchInSession,
      );

      const sourceProviderThread = yield* runtime.ensureThread({
        threadId: sourceThreadId,
        modelSelection,
        runtimePolicy,
      });
      const forkedProviderThread = yield* runtime.forkThread({
        sourceProviderThread,
        targetThreadId,
      });
      const forkRequestEvent = Option.getOrThrow(
        yield* Stream.fromQueue(protocolEvents).pipe(
          Stream.filter(
            (event) =>
              event.direction === "outgoing" && rawProtocolMethod(event) === "session/fork",
          ),
          Stream.runHead,
        ),
      );
      const forkRequest = Option.getOrThrow(
        Option.fromNullishOr(rawProtocolRequest(forkRequestEvent)),
      );

      assert.equal(sourceProviderThread.nativeThreadRef?.nativeId, "mock-session-1");
      assert.equal(forkedProviderThread.nativeThreadRef?.nativeId, "mock-session-1-fork");
      assert.equal(forkedProviderThread.appThreadId, targetThreadId);
      assert.equal(forkedProviderThread.forkedFrom?.providerThreadId, sourceProviderThread.id);
      assert.deepEqual(forkRequest.params, {
        sessionId: "mock-session-1",
        cwd: process.cwd(),
        mcpServers: [
          {
            type: "stdio",
            name: "t3-code",
            command: process.execPath,
            args: [
              process.argv[1] === undefined ? "t3" : NodePath.resolve(process.argv[1]),
              "acp-mcp-bridge",
            ],
            env: [
              { name: "ELECTRON_RUN_AS_NODE", value: "1" },
              { name: "T3_ACP_MCP_ENDPOINT", value: "http://127.0.0.1:43123/mcp" },
              { name: "T3_ACP_MCP_AUTHORIZATION", value: "Bearer target-thread-token" },
            ],
          },
        ],
      });
      // Re-reading another binding must not reassign the forked native
      // session's credential scope.
      yield* runtime.ensureThread({
        threadId: sourceThreadId,
        modelSelection,
        runtimePolicy,
      });
      if (
        createTerminal === undefined ||
        readTerminalOutput === undefined ||
        waitForTerminalExit === undefined
      ) {
        return yield* Effect.die("ACP runtime must register terminal handlers");
      }
      // A server that itself runs as an ACP child carries the MCP bridge
      // credential in its own environment. A session without a credential
      // scope must not leak that to a terminal, so pin it with a known value
      // instead of relying on the host's ambient environment.
      const ambientAuthorization = process.env.T3_ACP_MCP_AUTHORIZATION;
      process.env.T3_ACP_MCP_AUTHORIZATION = "Bearer ambient-environment-leak";
      const unknownTerminal = yield* createTerminal(
        {
          sessionId: "mock-child-session-without-credential-scope",
          command: process.execPath,
          args: ["-e", "process.stdout.write(process.env.T3_ACP_MCP_AUTHORIZATION ?? '')"],
        },
        { requestId: "test-unknown-terminal-create", method: "terminal/create" },
      ).pipe(
        Effect.tap(() =>
          Effect.sync(() => {
            if (ambientAuthorization === undefined) delete process.env.T3_ACP_MCP_AUTHORIZATION;
            else process.env.T3_ACP_MCP_AUTHORIZATION = ambientAuthorization;
          }),
        ),
        Effect.ensuring(
          Effect.sync(() => {
            if (ambientAuthorization === undefined) delete process.env.T3_ACP_MCP_AUTHORIZATION;
            else process.env.T3_ACP_MCP_AUTHORIZATION = ambientAuthorization;
          }),
        ),
      );
      yield* waitForTerminalExit(
        {
          sessionId: "mock-child-session-without-credential-scope",
          terminalId: unknownTerminal.terminalId,
        },
        { requestId: "test-unknown-terminal-wait", method: "terminal/wait_for_exit" },
      );
      const unknownTerminalOutput = yield* readTerminalOutput(
        {
          sessionId: "mock-child-session-without-credential-scope",
          terminalId: unknownTerminal.terminalId,
        },
        { requestId: "test-unknown-terminal-output", method: "terminal/output" },
      );
      assert.equal(unknownTerminalOutput.output, "");

      const terminal = yield* createTerminal(
        {
          sessionId: "mock-session-1-fork",
          command: process.execPath,
          args: [
            "-e",
            "process.stdout.write(`${process.env.T3CODE_THREAD_ID ?? ''}\n${process.env.T3_ACP_MCP_AUTHORIZATION ?? ''}`)",
          ],
        },
        { requestId: "test-terminal-create", method: "terminal/create" },
      );
      yield* waitForTerminalExit(
        {
          sessionId: "mock-session-1-fork",
          terminalId: terminal.terminalId,
        },
        { requestId: "test-terminal-wait", method: "terminal/wait_for_exit" },
      );
      const terminalOutput = yield* readTerminalOutput(
        {
          sessionId: "mock-session-1-fork",
          terminalId: terminal.terminalId,
        },
        { requestId: "test-terminal-output", method: "terminal/output" },
      );
      assert.equal(
        terminalOutput.output,
        "thread-acp-native-fork-target\nBearer target-thread-token",
      );

      // An ordinary scope-less session: no MCP credential thread, so its
      // environment must still remove the ambient bridge credential. The
      // provider CLI spawn carries the unsets (Node drops undefined-valued
      // keys after the inherited-env merge), and a terminal on its native
      // session prints nothing.
      const plainAmbientAuthorization = process.env.T3_ACP_MCP_AUTHORIZATION;
      process.env.T3_ACP_MCP_AUTHORIZATION = "Bearer ambient-environment-leak";
      const plainSession = yield* Effect.gen(function* () {
        const plainThreadId = ThreadId.make("thread-acp-native-fork-plain");
        const plainRuntime = yield* adapter.openSession({
          threadId: plainThreadId,
          providerSessionId: ProviderSessionId.make("provider-session-acp-native-fork-plain"),
          modelSelection,
          runtimePolicy,
        });
        const plainProviderThread = yield* plainRuntime.ensureThread({
          threadId: plainThreadId,
          modelSelection,
          runtimePolicy,
        });
        const plainSessionId = plainProviderThread.nativeThreadRef?.nativeId;
        assert.isDefined(plainSessionId);
        // Opening this session registered its own terminal handlers.
        if (
          createTerminal === undefined ||
          readTerminalOutput === undefined ||
          waitForTerminalExit === undefined
        ) {
          return yield* Effect.die("ACP runtime must register terminal handlers");
        }
        const plainTerminal = yield* createTerminal(
          {
            sessionId: plainSessionId!,
            command: process.execPath,
            args: ["-e", "process.stdout.write(process.env.T3_ACP_MCP_AUTHORIZATION ?? '')"],
          },
          { requestId: "test-plain-terminal-create", method: "terminal/create" },
        );
        yield* waitForTerminalExit(
          { sessionId: plainSessionId!, terminalId: plainTerminal.terminalId },
          { requestId: "test-plain-terminal-wait", method: "terminal/wait_for_exit" },
        );
        const plainTerminalOutput = yield* readTerminalOutput(
          { sessionId: plainSessionId!, terminalId: plainTerminal.terminalId },
          { requestId: "test-plain-terminal-output", method: "terminal/output" },
        );
        assert.equal(plainTerminalOutput.output, "");
        return cliSpawnEnvironments.at(-1);
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            if (plainAmbientAuthorization === undefined)
              delete process.env.T3_ACP_MCP_AUTHORIZATION;
            else process.env.T3_ACP_MCP_AUTHORIZATION = plainAmbientAuthorization;
          }),
        ),
      );
      // The scope-less provider CLI spawn env carries the unsets, so the
      // ambient token cannot survive the inherited-env merge.
      assert.equal(plainSession?.T3_ACP_SESSION_LIFECYCLE, "1");
      assert.isTrue("T3_ACP_MCP_AUTHORIZATION" in (plainSession ?? {}));
      assert.equal(plainSession?.T3_ACP_MCP_AUTHORIZATION, undefined);
      assert.isTrue("T3_ACP_MCP_ENDPOINT" in (plainSession ?? {}));
    }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  it.effect(
    "answers fs requests method-not-found when the flavor does not opt into client fs",
    () =>
      Effect.gen(function* () {
        const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const selfInvocation = yield* resolveSelfInvocation();
        const mockAgentPath = yield* path.fromFileUrl(
          new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
        );
        const workspace = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "t3-acp-no-client-fs-",
        });
        const probePath = path.join(workspace, "planted.txt");
        const probeLogPath = path.join(workspace, "fs-probe.jsonl");
        const protocolEvents = yield* Queue.unbounded<EffectAcpProtocol.AcpProtocolLogEvent>();
        const instanceId = ProviderInstanceId.make("acp-test-no-client-fs");
        const adapter = yield* makeAcpAdapterV2({
          instanceId,
          flavor: {
            driver: ACP_TEST_DRIVER,
            capabilities: AcpProviderCapabilitiesV2,
            makeRuntime: makeMockRuntime({
              childProcessSpawner,
              mockAgentPath,
              protocolEvents,
              environment: {
                T3_ACP_CLIENT_FS_PROBE_PATH: probePath,
                T3_ACP_CLIENT_FS_PROBE_LOG_PATH: probeLogPath,
              },
            }),
          },
          selfInvocation,
        });
        const threadId = ThreadId.make("thread-acp-no-client-fs");
        const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: workspace,
        });
        const modelSelection = { instanceId, model: "default" } as const;
        const runtime = yield* adapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make("provider-session-acp-no-client-fs"),
          modelSelection,
          runtimePolicy,
        });
        const providerThread = yield* runtime.ensureThread({
          threadId,
          modelSelection,
          runtimePolicy,
        });
        yield* runtime.startTurn(
          makeTurnInput({
            threadId,
            providerThread,
            instanceId,
            runtimePolicy,
            now: yield* DateTime.now,
          }),
        );
        yield* runtime.events.pipe(
          Stream.takeUntil((event) => event.type === "turn.terminal"),
          Stream.runDrain,
        );

        const initialize = Option.getOrThrow(
          yield* Stream.fromQueue(protocolEvents).pipe(
            Stream.filter(
              (event) =>
                event.direction === "outgoing" && rawProtocolMethod(event) === "initialize",
            ),
            Stream.runHead,
          ),
        );
        assert.deepInclude(
          (rawProtocolRequest(initialize)?.params as { clientCapabilities?: unknown })
            ?.clientCapabilities,
          { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
        );
        const outcomes = (yield* fileSystem.readFileString(probeLogPath))
          .trim()
          .split("\n")
          .map((line) => Option.getOrThrow(decodeUnknownJson(line)));
        assert.deepEqual(outcomes, [
          { method: "fs/write_text_file", errorCode: -32601 },
          { method: "fs/read_text_file", errorCode: -32601 },
        ]);
        assert.isFalse(yield* fileSystem.exists(probePath));
      }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  it.effect.each([
    { kind: undefined, granted: false },
    { kind: "execute", granted: true },
    { kind: "switch_mode", granted: false },
    { kind: "other", granted: false },
  ] as const)(
    "grants client terminals only for an approved execute request ($kind)",
    ({ kind, granted }) =>
      Effect.gen(function* () {
        const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const path = yield* Path.Path;
        const selfInvocation = yield* resolveSelfInvocation();
        const mockAgentPath = yield* path.fromFileUrl(
          new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
        );
        type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
        let requestPermission: Parameters<RuntimeService["handleRequestPermission"]>[0] | undefined;
        let createTerminal: Parameters<RuntimeService["handleCreateTerminal"]>[0] | undefined;
        let runtimeInput: AcpAdapterV2RuntimeInput | undefined;
        const makeRuntime = makeMockRuntime({
          childProcessSpawner,
          mockAgentPath,
          environment: { T3_ACP_HANG_PROMPT_FOREVER: "1" },
          wrapRuntime: (runtime) => ({
            ...runtime,
            handleRequestPermission: (handler) =>
              Effect.sync(() => {
                requestPermission = handler;
              }).pipe(Effect.andThen(runtime.handleRequestPermission(handler))),
            handleCreateTerminal: (handler) =>
              Effect.sync(() => {
                createTerminal = handler;
              }).pipe(Effect.andThen(runtime.handleCreateTerminal(handler))),
          }),
        });
        const instanceId = ProviderInstanceId.make("acp-test-unknown-permission-grant");
        const adapter = yield* makeAcpAdapterV2({
          instanceId,
          flavor: {
            driver: ACP_TEST_DRIVER,
            capabilities: AcpProviderCapabilitiesV2,
            interruptPromptOnCancel: true,
            makeRuntime: (input) =>
              Effect.sync(() => {
                runtimeInput = input;
              }).pipe(Effect.andThen(makeRuntime(input))),
          },
          selfInvocation,
          clientTerminals: {},
        });
        const threadId = ThreadId.make("thread-acp-unknown-permission-grant");
        const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "approval-required",
          interactionMode: "default",
          cwd: process.cwd(),
        });
        const modelSelection = { instanceId, model: "default" } as const;
        const runtime = yield* adapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make(
            "provider-session-acp-unknown-permission-grant",
          ),
          modelSelection,
          runtimePolicy,
        });
        const providerThread = yield* runtime.ensureThread({
          threadId,
          modelSelection,
          runtimePolicy,
        });
        const turnFiber = yield* runtime
          .startTurn(
            makeTurnInput({
              threadId,
              providerThread,
              instanceId,
              runtimePolicy,
              now: yield* DateTime.now,
            }),
          )
          .pipe(Effect.forkScoped);
        if (requestPermission === undefined || createTerminal === undefined) {
          return yield* Effect.die("ACP runtime must register permission and terminal handlers");
        }

        const permissionFiber = yield* requestPermission(
          {
            sessionId: "mock-session-1",
            toolCall: {
              toolCallId: "unknown-permission-tool",
              title: "Permission request",
              ...(kind === undefined ? {} : { kind }),
            },
            options: [{ optionId: "allow-once", name: "Allow once", kind: "allow_once" }],
          },
          { requestId: "unknown-permission-request", method: "session/request_permission" },
        ).pipe(Effect.forkScoped);
        const pending = Option.getOrThrow(
          yield* runtime.events.pipe(
            Stream.filter(
              (event) =>
                event.type === "runtime_request.updated" &&
                event.runtimeRequest.status === "pending",
            ),
            Stream.runHead,
          ),
        );
        if (
          pending.type !== "runtime_request.updated" ||
          pending.runtimeRequest.providerTurnId === null
        ) {
          return yield* Effect.die("Expected an unknown ACP permission request");
        }
        const responseFiber = yield* runtime
          .respondToRuntimeRequest({ requestId: pending.runtimeRequest.id, decision: "accept" })
          .pipe(Effect.forkScoped);
        assert.equal((yield* Fiber.join(permissionFiber)).outcome.outcome, "selected");
        if (runtimeInput?.onOutgoingResponse === undefined) {
          return yield* Effect.die("ACP runtime must expose native response acknowledgements");
        }
        yield* runtimeInput.onOutgoingResponse("unknown-permission-request");
        yield* Fiber.join(responseFiber);

        const terminalExit = yield* createTerminal(
          {
            sessionId: "mock-session-1",
            command: process.execPath,
            args: ["-e", "process.stdout.write('unexpected')"],
          },
          { requestId: "unknown-permission-terminal", method: "terminal/create" },
        ).pipe(Effect.exit);
        assert.equal(Exit.isSuccess(terminalExit), granted);

        yield* runtime.interruptTurn({
          providerThread,
          providerTurnId: pending.runtimeRequest.providerTurnId,
        });
        yield* Fiber.join(turnFiber);
      }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  it.effect("fails missing native ACP session ids through the typed start-turn error channel", () =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const path = yield* Path.Path;
      const selfInvocation = yield* resolveSelfInvocation();
      const mockAgentPath = yield* path.fromFileUrl(
        new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
      );
      const instanceId = ProviderInstanceId.make("acp-test-missing-native-thread");
      const adapter = yield* makeAcpAdapterV2({
        instanceId,
        flavor: {
          driver: ACP_TEST_DRIVER,
          capabilities: AcpProviderCapabilitiesV2,
          makeRuntime: makeMockRuntime({ childProcessSpawner, mockAgentPath }),
        },
        selfInvocation,
      });
      const threadId = ThreadId.make("thread-acp-missing-native-thread");
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const modelSelection = { instanceId, model: "default" } as const;
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-acp-missing-native-thread"),
        modelSelection,
        runtimePolicy,
      });
      const providerThread = yield* runtime.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy,
      });
      const now = yield* DateTime.now;
      const error = yield* runtime
        .startTurn(
          makeTurnInput({
            threadId,
            providerThread: { ...providerThread, nativeThreadRef: null },
            instanceId,
            runtimePolicy,
            now,
          }),
        )
        .pipe(Effect.flip);

      assert.equal(error._tag, "ProviderAdapterTurnStartError");
      assert.instanceOf(error.cause, ProviderAdapter.ProviderAdapterProtocolError);
      assert.include(String(error.cause), "missing its ACP session id");
    }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  it.effect.each([
    {
      label: "auto-approves Devin edits without bypass",
      devin: true,
      auto: true,
      options: [
        { optionId: "plan_bypass", name: "Bypass permissions", kind: "allow_once" },
        { optionId: "plan_accept_edits", name: "Accept edits", kind: "allow_once" },
        { optionId: "reject_once", name: "No", kind: "reject_once" },
      ],
      optionId: "plan_accept_edits",
    },
    {
      label: "approves a Devin plan without selecting bypass when it is listed first",
      devin: true,
      options: [
        { optionId: "plan_bypass", name: "Bypass permissions", kind: "allow_once" },
        { optionId: "plan_accept_edits", name: "Accept edits", kind: "allow_once" },
        { optionId: "reject_once", name: "No", kind: "reject_once" },
      ],
      optionId: "plan_accept_edits",
    },
    {
      label: "cancels an approval if Devin offers only bypass",
      devin: true,
      options: [{ optionId: " plan_bypass ", name: "Bypass permissions", kind: "allow_once" }],
      optionId: undefined,
    },
    {
      label: "answers Always allow with the agent's allow-always option",
      options: [
        { optionId: "allow-once", name: "Allow once", kind: "allow_once" },
        { optionId: "allow-always", name: "Always allow", kind: "allow_always" },
        { optionId: "reject-once", name: "Reject", kind: "reject_once" },
      ],
      optionId: "allow-always",
    },
    {
      label: "answers Always allow with allow-once when the agent offers no allow-always option",
      options: [
        { optionId: "allow-once", name: "Allow once", kind: "allow_once" },
        { optionId: "reject-once", name: "Reject", kind: "reject_once" },
      ],
      optionId: "allow-once",
    },
    {
      label: "answers Always allow with the agent's option id unchanged when it has spaces",
      options: [
        { optionId: " opaque-choice ", name: "Allow once", kind: "allow_once" },
        { optionId: "reject-once", name: "Reject", kind: "reject_once" },
      ],
      optionId: " opaque-choice ",
    },
    {
      label: "answers Always allow with a whitespace-only option id instead of cancelling",
      options: [
        { optionId: " ", name: "Allow once", kind: "allow_once" },
        { optionId: "reject-once", name: "Reject", kind: "reject_once" },
      ],
      optionId: " ",
    },
  ] as const)("$label", (scenario) =>
    Effect.gen(function* () {
      const { options, optionId } = scenario;
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const path = yield* Path.Path;
      const selfInvocation = yield* resolveSelfInvocation();
      const mockAgentPath = yield* path.fromFileUrl(
        new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
      );
      type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
      let requestPermission: Parameters<RuntimeService["handleRequestPermission"]>[0] | undefined;
      let runtimeInput: AcpAdapterV2RuntimeInput | undefined;
      const makeRuntime = makeMockRuntime({
        childProcessSpawner,
        mockAgentPath,
        environment: { T3_ACP_HANG_PROMPT_FOREVER: "1" },
        wrapRuntime: (runtime) => ({
          ...runtime,
          handleRequestPermission: (handler) =>
            Effect.sync(() => {
              requestPermission = handler;
            }).pipe(Effect.andThen(runtime.handleRequestPermission(handler))),
        }),
      });
      const instanceId = ProviderInstanceId.make("acp-test-always-allow");
      const adapter = yield* makeAcpAdapterV2({
        instanceId,
        flavor: {
          driver: ACP_TEST_DRIVER,
          capabilities: AcpProviderCapabilitiesV2,
          ...("devin" in scenario
            ? { answerablePermissionOptions: devinAnswerablePermissionOptions }
            : {}),
          interruptPromptOnCancel: true,
          makeRuntime: (input) =>
            Effect.sync(() => {
              runtimeInput = input;
            }).pipe(Effect.andThen(makeRuntime(input))),
        },
        selfInvocation,
        clientTerminals: {},
      });
      const threadId = ThreadId.make("thread-acp-always-allow");
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "auto" in scenario ? "full-access" : "approval-required",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const modelSelection = { instanceId, model: "default" } as const;
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-acp-always-allow"),
        modelSelection,
        runtimePolicy,
      });
      const providerThread = yield* runtime.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy,
      });
      const turnFiber = yield* runtime
        .startTurn(
          makeTurnInput({
            threadId,
            providerThread,
            instanceId,
            runtimePolicy,
            now: yield* DateTime.now,
          }),
        )
        .pipe(Effect.forkScoped);
      if (requestPermission === undefined) {
        return yield* Effect.die("ACP runtime must register a permission handler");
      }

      const permissionFiber = yield* requestPermission(
        {
          sessionId: "mock-session-1",
          toolCall:
            "devin" in scenario
              ? { toolCallId: "exit-plan", title: "Exit plan mode", kind: "switch_mode" }
              : { toolCallId: "always-allow-tool", title: "Run tests", kind: "execute" },
          options,
        },
        { requestId: "always-allow-request", method: "session/request_permission" },
      ).pipe(Effect.forkScoped);
      if ("auto" in scenario && optionId !== undefined) {
        const { outcome } = yield* Fiber.join(permissionFiber);
        yield* runtimeInput!.onOutgoingResponse!("always-allow-request");
        assert.deepEqual(outcome, { outcome: "selected", optionId });
        return;
      }
      const pending = Option.getOrThrow(
        yield* runtime.events.pipe(
          Stream.filter(
            (event) =>
              event.type === "runtime_request.updated" && event.runtimeRequest.status === "pending",
          ),
          Stream.runHead,
        ),
      );
      if (
        pending.type !== "runtime_request.updated" ||
        pending.runtimeRequest.providerTurnId === null
      ) {
        return yield* Effect.die("Expected an ACP approval request");
      }
      const responseFiber = yield* runtime
        .respondToRuntimeRequest({
          requestId: pending.runtimeRequest.id,
          decision: "devin" in scenario ? "accept" : "acceptForSession",
        })
        .pipe(Effect.forkScoped);
      const { outcome } = yield* Fiber.join(permissionFiber);
      if (runtimeInput?.onOutgoingResponse === undefined) {
        return yield* Effect.die("ACP runtime must expose native response acknowledgements");
      }
      yield* runtimeInput.onOutgoingResponse("always-allow-request");
      yield* Fiber.join(responseFiber);

      yield* runtime.interruptTurn({
        providerThread,
        providerTurnId: pending.runtimeRequest.providerTurnId,
      });
      yield* Fiber.join(turnFiber);
      assert.deepEqual(
        outcome,
        optionId === undefined ? { outcome: "cancelled" } : { outcome: "selected", optionId },
      );
    }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  it.effect("ends a running T3 MCP tool call when its session closes mid-prompt", () =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const path = yield* Path.Path;
      const selfInvocation = yield* resolveSelfInvocation();
      const mockAgentPath = yield* path.fromFileUrl(
        new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
      );
      const instanceId = ProviderInstanceId.make("acp-test-session-close-tool");
      const adapter = yield* makeAcpAdapterV2({
        instanceId,
        flavor: {
          driver: ACP_TEST_DRIVER,
          capabilities: AcpProviderCapabilitiesV2,
          interruptPromptOnCancel: true,
          makeRuntime: makeMockRuntime({
            childProcessSpawner,
            mockAgentPath,
            environment: { T3_ACP_EMIT_TRACKED_TOOL_CALL_KIND_THEN_HANG: "other" },
          }),
        },
        selfInvocation,
        clientTerminals: {},
      });
      const threadId = ThreadId.make("thread-acp-session-close-tool");
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const modelSelection = { instanceId, model: "default" } as const;
      const sessionScope = yield* Scope.make();
      const runtime = yield* adapter
        .openSession({
          threadId,
          providerSessionId: ProviderSessionId.make("provider-session-acp-session-close-tool"),
          modelSelection,
          runtimePolicy,
        })
        .pipe(Effect.provideService(Scope.Scope, sessionScope));
      const providerThread = yield* runtime.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy,
      });
      const trackedToolStatus = (event: ProviderAdapter.ProviderAdapterV2Event) =>
        event.type === "turn_item.updated" &&
        event.turnItem.nativeItemRef?.nativeId === "tracked-tool-call"
          ? event.turnItem.status
          : undefined;
      yield* runtime
        .startTurn(
          makeTurnInput({
            threadId,
            providerThread,
            instanceId,
            runtimePolicy,
            now: yield* DateTime.now,
          }),
        )
        .pipe(Effect.forkScoped);
      yield* runtime.events.pipe(
        Stream.filter((event) => trackedToolStatus(event) !== undefined),
        Stream.runHead,
      );
      // t3_worktree_handoff releases the live session while its own tool call is open.
      yield* Scope.close(sessionScope, Exit.void);
      // The event queue outlives the session; only events emitted by the close remain.
      const after = yield* runtime.events.pipe(
        Stream.filter((event) => trackedToolStatus(event) !== undefined),
        Stream.map(trackedToolStatus),
        Stream.takeUntil((status) => status !== "pending" && status !== "running"),
        Stream.runCollect,
        Effect.map((collected) => Array.from(collected)),
        Effect.timeoutOption("1 second"),
        Effect.forkChild,
      );
      yield* TestClock.adjust("1 second");
      const statuses = Option.getOrElse(yield* Fiber.join(after), () => []);
      assert.include(["completed", "failed", "interrupted", "cancelled"], statuses.at(-1));
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect.each([
    {
      label: "grants an ID-only execute approval its tracked command",
      kind: "execute",
      granted: true,
    },
    {
      label: "does not grant execution to an ID-only approval of another tool",
      kind: "other",
      granted: false,
    },
  ] as const)("$label", ({ kind, granted }) =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const path = yield* Path.Path;
      const selfInvocation = yield* resolveSelfInvocation();
      const mockAgentPath = yield* path.fromFileUrl(
        new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
      );
      type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
      let requestPermission: Parameters<RuntimeService["handleRequestPermission"]>[0] | undefined;
      let createTerminal: Parameters<RuntimeService["handleCreateTerminal"]>[0] | undefined;
      let runtimeInput: AcpAdapterV2RuntimeInput | undefined;
      const makeRuntime = makeMockRuntime({
        childProcessSpawner,
        mockAgentPath,
        environment: { T3_ACP_EMIT_TRACKED_TOOL_CALL_KIND_THEN_HANG: kind },
        wrapRuntime: (runtime) => ({
          ...runtime,
          handleRequestPermission: (handler) =>
            Effect.sync(() => {
              requestPermission = handler;
            }).pipe(Effect.andThen(runtime.handleRequestPermission(handler))),
          handleCreateTerminal: (handler) =>
            Effect.sync(() => {
              createTerminal = handler;
            }).pipe(Effect.andThen(runtime.handleCreateTerminal(handler))),
        }),
      });
      const instanceId = ProviderInstanceId.make("acp-test-id-only-permission");
      const adapter = yield* makeAcpAdapterV2({
        instanceId,
        flavor: {
          driver: ACP_TEST_DRIVER,
          capabilities: AcpProviderCapabilitiesV2,
          interruptPromptOnCancel: true,
          makeRuntime: (input) =>
            Effect.sync(() => {
              runtimeInput = input;
            }).pipe(Effect.andThen(makeRuntime(input))),
        },
        selfInvocation,
        clientTerminals: {},
      });
      const threadId = ThreadId.make("thread-acp-id-only-permission");
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "approval-required",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const modelSelection = { instanceId, model: "default" } as const;
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-acp-id-only-permission"),
        modelSelection,
        runtimePolicy,
      });
      const providerThread = yield* runtime.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy,
      });
      const turnFiber = yield* runtime
        .startTurn(
          makeTurnInput({
            threadId,
            providerThread,
            instanceId,
            runtimePolicy,
            now: yield* DateTime.now,
          }),
        )
        .pipe(Effect.forkScoped);
      if (requestPermission === undefined || createTerminal === undefined) {
        return yield* Effect.die("ACP runtime must register permission and terminal handlers");
      }
      yield* runtime.events.pipe(
        Stream.filter(
          (event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.nativeItemRef?.nativeId === "tracked-tool-call",
        ),
        Stream.runHead,
      );

      const permissionFiber = yield* requestPermission(
        {
          sessionId: "mock-session-1",
          toolCall: { toolCallId: "tracked-tool-call" },
          options: [{ optionId: "allow-once", name: "Allow once", kind: "allow_once" }],
        },
        { requestId: "id-only-permission-request", method: "session/request_permission" },
      ).pipe(Effect.forkScoped);
      const approvalEvent = Option.getOrThrow(
        yield* runtime.events.pipe(
          Stream.filter(
            (event) =>
              event.type === "turn_item.updated" && event.turnItem.type === "approval_request",
          ),
          Stream.runHead,
        ),
      );
      if (
        approvalEvent.type !== "turn_item.updated" ||
        approvalEvent.turnItem.type !== "approval_request" ||
        approvalEvent.turnItem.providerTurnId === null
      ) {
        return yield* Effect.die("Expected an ACP approval request");
      }
      const approval = approvalEvent.turnItem;
      const providerTurnId = approvalEvent.turnItem.providerTurnId;
      const responseFiber = yield* runtime
        .respondToRuntimeRequest({ requestId: approval.requestId, decision: "accept" })
        .pipe(Effect.forkScoped);
      assert.equal((yield* Fiber.join(permissionFiber)).outcome.outcome, "selected");
      if (runtimeInput?.onOutgoingResponse === undefined) {
        return yield* Effect.die("ACP runtime must expose native response acknowledgements");
      }
      yield* runtimeInput.onOutgoingResponse("id-only-permission-request");
      yield* Fiber.join(responseFiber);

      const terminalExit = yield* createTerminal(
        {
          sessionId: "mock-session-1",
          command: process.execPath,
          args: ["-e", ""],
        },
        { requestId: "id-only-permission-terminal", method: "terminal/create" },
      ).pipe(Effect.exit);
      assert.deepEqual(
        { prompt: approval.prompt, terminalCreated: Exit.isSuccess(terminalExit) },
        { prompt: "git status", terminalCreated: granted },
      );

      yield* runtime.interruptTurn({ providerThread, providerTurnId });
      yield* Fiber.join(turnFiber);
    }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  it.effect("replaces the ACP session and clears conversation state on rollback", () =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const path = yield* Path.Path;
      const selfInvocation = yield* resolveSelfInvocation();
      const mockAgentPath = yield* path.fromFileUrl(
        new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
      );
      const instanceId = ProviderInstanceId.make("acp-test-rollback-session");
      const rollbackThreadId = ThreadId.make("thread-acp-rollback-session-target");
      yield* (yield* McpProviderSessions.McpProviderSessions).set({
        environmentId: EnvironmentId.make("environment-acp-rollback-session-target"),
        threadId: rollbackThreadId,
        providerSessionId: "mcp-session-acp-rollback-session-target",
        providerInstanceId: instanceId,
        endpoint: "http://127.0.0.1:43124/mcp",
        authorizationHeader: "Bearer rollback-target-token",
        browserToolsAvailable: false,
      });
      const runtimeInputs: Array<AcpAdapterV2RuntimeInput> = [];
      const nativeRuntimes: Array<AcpSessionRuntime.AcpSessionRuntime["Service"]> = [];
      let sessionEventCount = 0;
      const makeRuntime = makeMockRuntime({
        childProcessSpawner,
        mockAgentPath,
        environment: { T3_ACP_PROMPT_DELAY_MS: "100" },
        wrapRuntime: (nativeRuntime) => {
          nativeRuntimes.push(nativeRuntime);
          return nativeRuntime;
        },
      });
      const adapter = yield* makeAcpAdapterV2({
        instanceId,
        flavor: {
          driver: ACP_TEST_DRIVER,
          capabilities: AcpProviderCapabilitiesV2,
          makeRuntime: (runtimeInput) =>
            Effect.sync(() => runtimeInputs.push(runtimeInput)).pipe(
              Effect.andThen(makeRuntime(runtimeInput)),
            ),
          onSessionEvent: () =>
            Effect.sync(() => {
              sessionEventCount += 1;
            }),
        },
        selfInvocation,
      });
      const threadId = ThreadId.make("thread-acp-rollback-session");
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const modelSelection = { instanceId, model: "default" } as const;
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-acp-rollback-session"),
        modelSelection,
        runtimePolicy,
      });
      assert.isTrue(runtime.providerSession.capabilities.threads.canRollbackThread);
      const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
      yield* runtime.events.pipe(
        Stream.runForEach((event) => Queue.offer(events, event)),
        Effect.forkScoped,
      );
      const providerThread = yield* runtime.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy,
      });
      const firstSessionId = providerThread.nativeThreadRef?.nativeId;
      yield* runtime.startTurn(
        makeTurnInput({
          threadId,
          providerThread,
          instanceId,
          runtimePolicy,
          now: yield* DateTime.now,
        }),
      );
      const activeRollback = yield* runtime
        .rollbackThread({
          providerThread,
          providerThreadTurns: [],
          target: {
            type: "thread_start",
            checkpointId: CheckpointId.make("checkpoint-acp-active-rollback"),
            appRunOrdinal: 0,
          },
        })
        .pipe(Effect.result);
      assert.equal(activeRollback._tag, "Failure");
      if (activeRollback._tag === "Failure") {
        assert.include(String(activeRollback.failure.cause), "while turn");
      }
      const firstProviderTurnId = idAllocator.derive.providerTurn({
        driver: ACP_TEST_DRIVER,
        nativeTurnId: acpScopedNativeId(instanceId, `${firstSessionId}:turn:1`),
      });
      while (true) {
        const event = yield* Queue.take(events);
        if (event.type === "turn.terminal" && event.providerTurnId === firstProviderTurnId) break;
      }

      const rolledBack = yield* runtime.rollbackThread({
        providerThread: { ...providerThread, appThreadId: rollbackThreadId },
        providerThreadTurns: [],
        target: {
          type: "thread_start",
          checkpointId: CheckpointId.make("checkpoint-acp-rollback-session"),
          appRunOrdinal: 0,
        },
      });
      assert.isString(rolledBack.providerThread.nativeThreadRef?.nativeId);
      assert.equal(
        runtimeInputs[1]?.processEnvironment?.T3_ACP_MCP_AUTHORIZATION,
        "Bearer rollback-target-token",
      );
      assert.equal(
        runtimeInputs[1]?.processEnvironment?.T3CODE_THREAD_ID,
        "thread-acp-rollback-session-target",
      );
      const replacementMcpServer = runtimeInputs[1]?.mcpServers[0];
      const replacementMcpEnvironment =
        replacementMcpServer !== undefined &&
        "env" in replacementMcpServer &&
        Array.isArray(replacementMcpServer.env)
          ? replacementMcpServer.env
          : undefined;
      assert.equal(
        replacementMcpEnvironment?.find((variable) => variable.name === "T3_ACP_MCP_AUTHORIZATION")
          ?.value,
        "Bearer rollback-target-token",
      );
      const snapshotAfterRollback = yield* runtime.readThreadSnapshot({
        providerThread: rolledBack.providerThread,
      });
      assert.deepEqual(snapshotAfterRollback.messages, []);
      const sessionEventsBeforeSecondTurn = sessionEventCount;

      yield* runtime.startTurn(
        makeTurnInput({
          threadId: rollbackThreadId,
          providerThread: rolledBack.providerThread,
          instanceId,
          runtimePolicy,
          now: yield* DateTime.now,
          ordinal: 2,
        }),
      );
      const secondProviderTurnId = idAllocator.derive.providerTurn({
        driver: ACP_TEST_DRIVER,
        nativeTurnId: acpScopedNativeId(
          instanceId,
          `${rolledBack.providerThread.nativeThreadRef?.nativeId}:turn:2`,
        ),
      });
      let secondStatus: string | null = null;
      while (secondStatus === null) {
        const event = yield* Queue.take(events);
        if (event.type === "turn.terminal" && event.providerTurnId === secondProviderTurnId) {
          secondStatus = event.status;
        }
      }
      assert.equal(secondStatus, "completed");
      yield* nativeRuntimes[1]!.drainEvents;
      assert.isAbove(sessionEventCount, sessionEventsBeforeSecondTurn);
    }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  it.effect("quarantines callbacks from a failed rollback replacement before retrying", () =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const path = yield* Path.Path;
      const selfInvocation = yield* resolveSelfInvocation();
      const mockAgentPath = yield* path.fromFileUrl(
        new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
      );
      type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
      const sessionUpdateHandlers: Array<
        Parameters<RuntimeService["handleSessionUpdate"]>[0] | undefined
      > = [];
      const backgroundMutationHandlers: Array<
        AcpAdapterV2ExtensionContext["applyBackgroundTaskMutation"] | undefined
      > = [];
      const availableCommandUpdates: Array<ReadonlyArray<EffectAcpSchema.AvailableCommand>> = [];
      let registeredExtensionOrdinal = 0;
      let runtimeOrdinalSeen = 0;
      const makeRuntime = makeMockRuntime({
        childProcessSpawner,
        mockAgentPath,
        wrapRuntime: (runtime, runtimeOrdinal) => {
          runtimeOrdinalSeen = runtimeOrdinal;
          return {
            ...runtime,
            handleSessionUpdate: (handler) =>
              Effect.sync(() => {
                sessionUpdateHandlers[runtimeOrdinal - 1] = handler;
              }).pipe(Effect.andThen(runtime.handleSessionUpdate(handler))),
            ...(runtimeOrdinal === 2
              ? {
                  start: () =>
                    Effect.fail(
                      new EffectAcpErrors.AcpTransportError({
                        detail: "Forced first rollback replacement failure",
                        cause: "test",
                      }),
                    ),
                }
              : runtimeOrdinal === 3
                ? {
                    start: () =>
                      Effect.suspend(() => {
                        const stagedSessionUpdate = sessionUpdateHandlers[2];
                        if (stagedSessionUpdate === undefined) {
                          return Effect.die("replacement startup must buffer session updates");
                        }
                        return stagedSessionUpdate({
                          sessionId: "mock-session-3",
                          update: {
                            sessionUpdate: "available_commands_update",
                            availableCommands: [
                              {
                                name: "staged-command",
                                description: "published while the replacement starts",
                              },
                            ],
                          },
                        }).pipe(Effect.andThen(runtime.start()));
                      }),
                  }
                : {}),
          };
        },
      });
      const instanceId = ProviderInstanceId.make("acp-test-rollback-retry-generation");
      const adapter = yield* makeAcpAdapterV2({
        instanceId,
        flavor: {
          driver: ACP_TEST_DRIVER,
          capabilities: AcpProviderCapabilitiesV2,
          enablePostSettleContinuation: true,
          onAvailableCommandsUpdate: (commands) =>
            Effect.sync(() => {
              availableCommandUpdates.push(commands);
            }),
          registerExtensions: (context) =>
            Effect.sync(() => {
              backgroundMutationHandlers[registeredExtensionOrdinal] =
                context.applyBackgroundTaskMutation;
              registeredExtensionOrdinal += 1;
            }),
          makeRuntime,
        },
        selfInvocation,
        continuationRequests: { offer: () => Effect.void },
      });
      const threadId = ThreadId.make("thread-acp-rollback-retry-generation");
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const modelSelection = { instanceId, model: "default" } as const;
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-acp-rollback-retry-generation"),
        modelSelection,
        runtimePolicy,
      });
      if (runtime.hasPendingBackgroundWork === undefined) {
        return yield* Effect.die("ACP runtime must expose background work state");
      }
      const hasPendingBackgroundWork = runtime.hasPendingBackgroundWork;
      const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
      yield* runtime.events.pipe(
        Stream.runForEach((event) => Queue.offer(events, event)),
        Effect.forkScoped,
      );
      const providerThread = yield* runtime.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy,
      });

      yield* runtime.rollbackThread({
        providerThread,
        providerThreadTurns: [],
        target: {
          type: "thread_start",
          checkpointId: CheckpointId.make("checkpoint-acp-rollback-retry-generation"),
          appRunOrdinal: 0,
        },
      });

      assert.equal(runtimeOrdinalSeen, 3);
      assert.deepEqual(
        availableCommandUpdates.map((commands) => commands.map((command) => command.name)),
        [["staged-command"]],
      );
      const failedReplacementHandler = sessionUpdateHandlers[1];
      const failedBackgroundMutationHandler = backgroundMutationHandlers[1];
      assert.isDefined(failedReplacementHandler);
      assert.isDefined(failedBackgroundMutationHandler);
      while (Option.isSome(yield* Queue.poll(events))) {
        // Discard setup events before exercising the stale callback.
      }
      yield* failedReplacementHandler!({
        sessionId: "failed-replacement-session",
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "stale failed replacement callback" },
        },
      });
      assert.isTrue(Option.isNone(yield* Queue.poll(events)));
      yield* failedBackgroundMutationHandler!({
        sessionId: "mock-session-3",
        taskId: "stale-failed-replacement-task",
        status: "running",
      });
      assert.isFalse(yield* hasPendingBackgroundWork);
    }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  it.effect("keeps the original ACP session usable when a staged replacement terminates", () =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const path = yield* Path.Path;
      const selfInvocation = yield* resolveSelfInvocation();
      const mockAgentPath = yield* path.fromFileUrl(
        new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
      );
      let runtimeOrdinal = 0;
      const makeBaseRuntime = makeMockRuntime({
        childProcessSpawner,
        mockAgentPath,
      });
      const makeRuntime: AcpAdapterV2Flavor["makeRuntime"] = (runtimeInput) =>
        Effect.gen(function* () {
          const currentOrdinal = runtimeOrdinal + 1;
          runtimeOrdinal = currentOrdinal;
          const currentRuntime = yield* makeBaseRuntime(runtimeInput);
          if (currentOrdinal === 1) return currentRuntime;
          return {
            ...currentRuntime,
            start: () =>
              currentRuntime.start().pipe(
                Effect.tap(() =>
                  runtimeInput.onTermination(
                    new EffectAcpErrors.AcpTransportError({
                      detail: "Forced staged rollback replacement termination",
                      cause: "test",
                    }),
                  ),
                ),
              ),
          };
        });
      const instanceId = ProviderInstanceId.make("acp-test-rollback-failure-compensation");
      const adapter = yield* makeAcpAdapterV2({
        instanceId,
        flavor: {
          driver: ACP_TEST_DRIVER,
          capabilities: AcpProviderCapabilitiesV2,
          makeRuntime,
        },
        selfInvocation,
      });
      const threadId = ThreadId.make("thread-acp-rollback-failure-compensation");
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const modelSelection = { instanceId, model: "default" } as const;
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make(
          "provider-session-acp-rollback-failure-compensation",
        ),
        modelSelection,
        runtimePolicy,
      });
      const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
      yield* runtime.events.pipe(
        Stream.runForEach((event) => Queue.offer(events, event)),
        Effect.forkScoped,
      );
      const providerThread = yield* runtime.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy,
      });

      const rollback = yield* runtime
        .rollbackThread({
          providerThread,
          providerThreadTurns: [],
          target: {
            type: "thread_start",
            checkpointId: CheckpointId.make("checkpoint-acp-rollback-failure-compensation"),
            appRunOrdinal: 0,
          },
        })
        .pipe(Effect.result);
      assert.equal(rollback._tag, "Failure");

      yield* runtime.startTurn(
        makeTurnInput({
          threadId,
          providerThread,
          instanceId,
          runtimePolicy,
          now: yield* DateTime.now,
        }),
      );
      const providerTurnId = idAllocator.derive.providerTurn({
        driver: ACP_TEST_DRIVER,
        nativeTurnId: acpScopedNativeId(
          instanceId,
          `${providerThread.nativeThreadRef?.nativeId}:turn:1`,
        ),
      });
      while (true) {
        const event = yield* Queue.take(events);
        if (event.type === "turn.terminal" && event.providerTurnId === providerTurnId) {
          assert.equal(event.status, "completed");
          break;
        }
      }
    }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  it.effect("closes an idle ACP session exactly once through the transition permit", () =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const path = yield* Path.Path;
      const selfInvocation = yield* resolveSelfInvocation();
      const mockAgentPath = yield* path.fromFileUrl(
        new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
      );
      const protocolEvents = yield* Queue.bounded<EffectAcpProtocol.AcpProtocolLogEvent>(256);
      const instanceId = ProviderInstanceId.make("acp-test");
      const adapter = yield* makeAcpAdapterV2({
        instanceId,
        flavor: {
          driver: ACP_TEST_DRIVER,
          capabilities: AcpProviderCapabilitiesV2,
          makeRuntime: makeMockRuntime({ childProcessSpawner, mockAgentPath, protocolEvents }),
        },
        selfInvocation,
      });
      const threadId = ThreadId.make("thread-acp-idle-finalizer");
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const modelSelection = { instanceId, model: "default" } as const;
      const sessionScope = yield* Scope.make();
      yield* adapter
        .openSession({
          threadId,
          providerSessionId: ProviderSessionId.make("provider-session-acp-idle-finalizer"),
          modelSelection,
          runtimePolicy,
        })
        .pipe(Effect.provideService(Scope.Scope, sessionScope));
      yield* pollProtocolMethods(protocolEvents);
      yield* Scope.close(sessionScope, Exit.void);
      const finalizerMethods = yield* pollProtocolMethods(protocolEvents);
      assert.equal(finalizerMethods.filter((method) => method === "session/close").length, 1);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect.each(["grok-build", "composer-2"])(
    "Grok configures the native session for %s",
    (model) =>
      Effect.gen(function* () {
        const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const path = yield* Path.Path;
        const selfInvocation = yield* resolveSelfInvocation();
        const mockAgentPath = yield* path.fromFileUrl(
          new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
        );
        const protocolEvents = yield* Queue.unbounded<EffectAcpProtocol.AcpProtocolLogEvent>();
        const instanceId = ProviderInstanceId.make("grok-test");
        const adapter = yield* makeGrokAdapterV2({
          instanceId,
          settings: DEFAULT_GROK_SETTINGS,
          environment: {},
          hostPlatform: yield* HostProcess.Platform,
          selfInvocation: yield* resolveSelfInvocation(),
          // Production Grok runtimes are wrapped by the x.ai prompt runtime.
          makeRuntime: (input) =>
            makeMockRuntime({ childProcessSpawner, mockAgentPath, protocolEvents })(input).pipe(
              Effect.flatMap(makeXAiPromptCompletionRuntime),
            ),
        });
        yield* adapter.openSession({
          threadId: ThreadId.make(`grok-model-${model}`),
          providerSessionId: ProviderSessionId.make(`grok-model-${model}`),
          modelSelection: { instanceId, model },
          runtimePolicy: ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
            runtimeMode: "full-access",
            interactionMode: "default",
            cwd: process.cwd(),
          }),
        });
        const requests = (yield* Queue.takeAll(protocolEvents)).map(rawProtocolRequest);
        assert.equal(
          requests.filter(
            (request) =>
              request?.method === "session/set_config_option" &&
              typeof request.params === "object" &&
              request.params !== null &&
              "configId" in request.params &&
              request.params.configId === "model",
          ).length,
          model === "grok-build" ? 0 : 1,
        );
      }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  it.live("Grok reapplies an explicit return to the session's setup-time model", () =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const path = yield* Path.Path;
      const selfInvocation = yield* resolveSelfInvocation();
      const mockAgentPath = yield* path.fromFileUrl(
        new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
      );
      const protocolEvents = yield* Queue.unbounded<EffectAcpProtocol.AcpProtocolLogEvent>();
      const instanceId = ProviderInstanceId.make("grok-test-switch-back");
      const adapter = yield* makeGrokAdapterV2({
        instanceId,
        settings: DEFAULT_GROK_SETTINGS,
        environment: {},
        hostPlatform: yield* HostProcess.Platform,
        selfInvocation: yield* resolveSelfInvocation(),
        // Production Grok runtimes are wrapped by the x.ai prompt runtime.
        makeRuntime: (input) =>
          makeMockRuntime({ childProcessSpawner, mockAgentPath, protocolEvents })(input).pipe(
            Effect.flatMap(makeXAiPromptCompletionRuntime),
          ),
      });
      const threadId = ThreadId.make("grok-model-switch-back");
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("grok-model-switch-back"),
        modelSelection: { instanceId, model: "composer-2" },
        runtimePolicy,
      });
      const providerThread = yield* runtime.ensureThread({
        threadId,
        modelSelection: { instanceId, model: "composer-2" },
        runtimePolicy,
      });
      // The mock session starts on default. Switching away and explicitly
      // back must send the model configuration change; stale metadata can make
      // the return trip a silent no-op that left the session on the alt model.
      for (const model of ["default", "composer-2"]) {
        yield* runtime.startTurn(
          makeTurnInput({
            threadId,
            providerThread,
            instanceId,
            runtimePolicy,
            now: yield* DateTime.now,
            modelSelection: { instanceId, model },
          }),
        );
        yield* runtime.events.pipe(
          Stream.filter((event) => event.type === "turn.terminal"),
          Stream.runHead,
        );
      }
      const requests = (yield* Queue.takeAll(protocolEvents)).map(rawProtocolRequest);
      assert.equal(
        requests.filter(
          (request) =>
            request?.method === "session/set_config_option" &&
            typeof request.params === "object" &&
            request.params !== null &&
            "configId" in request.params &&
            request.params.configId === "model",
        ).length,
        3,
      );
    }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  const settlesGrokTurnWithMidTurnTaskEnds = (environment: Record<string, string>) =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const path = yield* Path.Path;
      const mockAgentPath = yield* path.fromFileUrl(
        new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
      );
      const instanceId = ProviderInstanceId.make("grok-test-mid-turn-task-ends");
      const adapter = yield* makeGrokAdapterV2({
        instanceId,
        settings: DEFAULT_GROK_SETTINGS,
        environment: {},
        hostPlatform: yield* HostProcess.Platform,
        selfInvocation: yield* resolveSelfInvocation(),
        makeRuntime: (input) =>
          makeMockRuntime({
            childProcessSpawner,
            mockAgentPath,
            environment: { T3_ACP_EMIT_GROK_TASKS_ENDING_MID_TURN: "1", ...environment },
          })(input).pipe(Effect.flatMap(makeXAiPromptCompletionRuntime)),
      });
      const threadId = ThreadId.make("grok-mid-turn-task-ends");
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const modelSelection = { instanceId, model: "default" } as const;
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("grok-mid-turn-task-ends"),
        modelSelection,
        runtimePolicy,
      });
      const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
      yield* runtime.events.pipe(
        Stream.runForEach((event) => Queue.offer(events, event)),
        Effect.forkScoped,
      );
      const providerThread = yield* runtime.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy,
      });
      yield* runtime.startTurn(
        makeTurnInput({
          threadId,
          providerThread,
          instanceId,
          runtimePolicy,
          now: yield* DateTime.now,
        }),
      );
      // Before the fix the rows stayed running and the run never ended.
      const seen: Array<ProviderAdapter.ProviderAdapterV2Event> = [];
      const terminal = yield* Effect.gen(function* () {
        while (true) {
          const event = yield* Queue.take(events);
          seen.push(event);
          if (event.type === "turn.terminal") return event.status;
        }
      }).pipe(Effect.timeoutOption("10 seconds"));
      assert.deepEqual(terminal, Option.some("completed"));
      const polled = "call-e975ffca-83c6-4040-84a3-e7e56870a4b9-37";
      const unpolled = "call-6344fbd2-5a4f-4c5e-92e5-c1b6f5904b8c-41";
      const statusesOf = (nativeId: string) =>
        seen.flatMap((event, index) =>
          event.type === "turn_item.updated" && event.turnItem.nativeItemRef?.nativeId === nativeId
            ? [{ index, status: event.turnItem.status }]
            : [],
        );
      const replyIndex = seen.findIndex(
        (event) =>
          event.type === "turn_item.updated" && event.turnItem.type === "assistant_message",
      );
      // The call-id TaskOutput poll finishes its row in-turn, before the reply.
      const polledCompleted = statusesOf(polled).find((entry) => entry.status === "completed");
      assert.isDefined(polledCompleted);
      assert.isBelow(polledCompleted!.index, replyIndex);
      // Never-polled rows finish from their mid-turn task_completed at settle,
      // including one whose end carried no output.
      assert.equal(statusesOf(unpolled).at(-1)?.status, "completed");
      // A later empty Bash re-report must not reopen it, nor a row its own
      // Bash frame completed before the task_completed.
      for (const nativeId of [
        "call-6344fbd2-5a4f-4c5e-92e5-c1b6f5904b8c-42",
        "call-6344fbd2-5a4f-4c5e-92e5-c1b6f5904b8c-45",
      ]) {
        assert.equal(statusesOf(nativeId).at(-1)?.status, "completed", nativeId);
      }
      // A failed poll call does not pin a still-running task as failed; its
      // later task_completed ends it at settle.
      assert.equal(
        statusesOf("call-6344fbd2-5a4f-4c5e-92e5-c1b6f5904b8c-46").at(-1)?.status,
        "completed",
      );
      // A monitor ended under a hydration hold its own Bash frame then completed.
      assert.equal(
        statusesOf("call-6344fbd2-5a4f-4c5e-92e5-c1b6f5904b8c-49").at(-1)?.status,
        "completed",
      );
      // A KillTask result with no task_completed ends its row in-turn.
      const killedStatuses = statusesOf("call-6344fbd2-5a4f-4c5e-92e5-c1b6f5904b8c-43");
      assert.equal(killedStatuses.at(-1)?.status, "completed");
      assert.isBelow(killedStatuses.at(-1)!.index, replyIndex);
    }).pipe(Effect.provide(layerTest), Effect.scoped);

  it.live("Grok settles a turn whose background commands ended while the prompt was open", () =>
    settlesGrokTurnWithMidTurnTaskEnds({}),
  );

  // Without later frames nothing else rechecks finalize after settle.
  it.live("Grok settles mid-turn task ends with no frames after the prompt settles", () =>
    settlesGrokTurnWithMidTurnTaskEnds({ T3_ACP_OMIT_GROK_LATE_REREPORTS: "1" }),
  );

  it.effect("skips requested options that the active ACP session does not expose", () =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const path = yield* Path.Path;
      const selfInvocation = yield* resolveSelfInvocation();
      const mockAgentPath = yield* path.fromFileUrl(
        new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
      );
      const instanceId = ProviderInstanceId.make("acp-test");
      const adapter = yield* makeAcpAdapterV2({
        instanceId,
        flavor: {
          driver: ACP_TEST_DRIVER,
          capabilities: AcpProviderCapabilitiesV2,
          makeRuntime: makeMockRuntime({ childProcessSpawner, mockAgentPath }),
        },
        selfInvocation,
      });
      const threadId = ThreadId.make("thread-acp-unsupported-option");
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      // A stale composer selection (probe-time union descriptor) must not wedge
      // the session open in a retry loop; the option is skipped and the agent
      // default applies.
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-acp-unsupported-option"),
        modelSelection: {
          instanceId,
          model: "default",
          options: [{ id: "missing-option", value: "high" }],
        },
        runtimePolicy,
      });

      assert.equal(runtime.providerSession.status, "ready");
    }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  it.effect("reconfigures a loaded ACP session from its own active setup metadata", () =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const path = yield* Path.Path;
      const selfInvocation = yield* resolveSelfInvocation();
      const mockAgentPath = yield* path.fromFileUrl(
        new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
      );
      const protocolEvents = yield* Queue.bounded<EffectAcpProtocol.AcpProtocolLogEvent>(256);
      const instanceId = ProviderInstanceId.make("acp-test");
      const adapter = yield* makeAcpAdapterV2({
        instanceId,
        flavor: {
          driver: ACP_TEST_DRIVER,
          capabilities: AcpProviderCapabilitiesV2,
          makeRuntime: makeMockRuntime({ childProcessSpawner, mockAgentPath, protocolEvents }),
        },
        selfInvocation,
      });
      const firstThreadId = ThreadId.make("thread-acp-active-setup:first");
      const secondThreadId = ThreadId.make("thread-acp-active-setup:second");
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const initialSelection = { instanceId, model: "default" } satisfies ModelSelection;
      const alternateSelection = {
        instanceId,
        model: "composer-2",
      } satisfies ModelSelection;
      const originalSelection = {
        instanceId,
        model: "gpt-5.3-codex[reasoning=medium,fast=false]",
      } satisfies ModelSelection;
      const runtime = yield* adapter.openSession({
        threadId: firstThreadId,
        providerSessionId: ProviderSessionId.make("provider-session-acp-active-setup"),
        modelSelection: initialSelection,
        runtimePolicy,
      });
      const firstProviderThread = yield* runtime.ensureThread({
        threadId: firstThreadId,
        modelSelection: initialSelection,
        runtimePolicy,
      });
      const now = yield* DateTime.now;
      yield* runtime.startTurn(
        makeTurnInput({
          threadId: firstThreadId,
          providerThread: firstProviderThread,
          instanceId,
          runtimePolicy,
          modelSelection: alternateSelection,
          now,
        }),
      );
      yield* runtime.events.pipe(
        Stream.filter((event) => event.type === "turn.terminal"),
        Stream.runHead,
      );

      const secondProviderThread: OrchestrationV2ProviderThread = {
        ...firstProviderThread,
        id: ProviderThreadId.make("provider-thread-acp-active-setup:second"),
        appThreadId: secondThreadId,
        nativeThreadRef: {
          driver: ACP_TEST_DRIVER,
          nativeId: "mock-session-2",
          strength: "strong",
        },
        status: "idle",
      };
      yield* runtime.resumeThread({
        providerThread: secondProviderThread,
        modelSelection: alternateSelection,
        runtimePolicy,
      });
      yield* runtime.startTurn(
        makeTurnInput({
          threadId: secondThreadId,
          providerThread: secondProviderThread,
          instanceId,
          runtimePolicy,
          modelSelection: originalSelection,
          now,
          ordinal: 2,
        }),
      );
      yield* runtime.events.pipe(
        Stream.filter((event) => event.type === "turn.terminal"),
        Stream.runHead,
      );

      const modelConfigurationRequests = Array.from(yield* Queue.takeAll(protocolEvents)).filter(
        (event) =>
          event.direction === "outgoing" &&
          rawProtocolMethod(event) === "session/set_config_option" &&
          rawProtocolRequestParam(event, "configId") === "model",
      );
      assert.lengthOf(modelConfigurationRequests, 2);
    }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  it.effect("keeps an agent's empty-valued default choice selectable", () =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const path = yield* Path.Path;
      const selfInvocation = yield* resolveSelfInvocation();
      const mockAgentPath = yield* path.fromFileUrl(
        new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
      );
      const protocolEvents = yield* Queue.bounded<EffectAcpProtocol.AcpProtocolLogEvent>(256);
      const instanceId = ProviderInstanceId.make("acp-test");
      let agentDescriptor: ProviderOptionDescriptor | undefined;
      const adapter = yield* makeAcpAdapterV2({
        instanceId,
        flavor: {
          driver: ACP_TEST_DRIVER,
          capabilities: AcpProviderCapabilitiesV2,
          makeRuntime: makeMockRuntime({
            childProcessSpawner,
            mockAgentPath,
            environment: { T3_ACP_EMIT_EMPTY_DEFAULT_AGENT_OPTION: "1" },
            protocolEvents,
          }),
          onSessionConfigurationUpdate: (configOptions, modeState) =>
            Effect.sync(() => {
              agentDescriptor = acpProviderOptionDescriptors({ configOptions, modeState }).find(
                (descriptor) => descriptor.id === "agent",
              );
            }),
        },
        selfInvocation,
      });
      const threadId = ThreadId.make("thread-acp-empty-default-agent");
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const customAgentSelection = {
        instanceId,
        model: "default",
        options: [{ id: "agent", value: "example" }],
      } satisfies ModelSelection;
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-acp-empty-default-agent"),
        modelSelection: customAgentSelection,
        runtimePolicy,
      });
      const providerThread = yield* runtime.ensureThread({
        threadId,
        modelSelection: customAgentSelection,
        runtimePolicy,
      });
      assert.deepEqual(agentDescriptor, {
        id: "agent",
        label: "Agent",
        type: "select",
        options: [
          { id: ACP_EMPTY_OPTION_VALUE, label: "Copilot" },
          { id: "example", label: "example" },
        ],
        currentValue: "example",
      });

      yield* runtime.startTurn(
        makeTurnInput({
          threadId,
          providerThread,
          instanceId,
          runtimePolicy,
          modelSelection: {
            instanceId,
            model: "default",
            options: [{ id: "agent", value: ACP_EMPTY_OPTION_VALUE }],
          },
          now: yield* DateTime.now,
        }),
      );
      yield* runtime.events.pipe(
        Stream.filter((event) => event.type === "turn.terminal"),
        Stream.runHead,
      );

      assert.equal(
        agentDescriptor?.type === "select" ? agentDescriptor.currentValue : undefined,
        ACP_EMPTY_OPTION_VALUE,
      );
      const sentAgentValues = Array.from(yield* Queue.takeAll(protocolEvents))
        .filter(
          (event) =>
            event.direction === "outgoing" &&
            rawProtocolMethod(event) === "session/set_config_option" &&
            rawProtocolRequestParam(event, "configId") === "agent",
        )
        .map((event) => rawProtocolRequestParam(event, "value"));
      assert.deepEqual(sentAgentValues, ["example", ""]);
    }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  it.live("terminalizes an empty successful foreground Bash tool when the turn completes", () =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const path = yield* Path.Path;
      const selfInvocation = yield* resolveSelfInvocation();
      const mockAgentPath = yield* path.fromFileUrl(
        new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
      );
      const protocolEvents = yield* Queue.bounded<EffectAcpProtocol.AcpProtocolLogEvent>(256);
      const instanceId = ProviderInstanceId.make("acp-test");
      const adapter = yield* makeAcpAdapterV2({
        instanceId,
        flavor: {
          driver: ACP_TEST_DRIVER,
          capabilities: AcpProviderCapabilitiesV2,
          makeRuntime: makeMockRuntime({
            childProcessSpawner,
            mockAgentPath,
            environment: (runtimeOrdinal) =>
              runtimeOrdinal === 1 ? { T3_ACP_EMIT_EMPTY_SUCCESSFUL_BASH_THEN_HANG: "1" } : {},
            ownDetachedProcessGroup: true,
            protocolEvents,
          }),
          normalizeToolCall: normalizeXAiAcpToolCallState,
          restartRuntimeAfterInterrupt: true,
          terminateRuntimeProcessGroupOnInterrupt: true,
        },
        selfInvocation,
      });
      const threadId = ThreadId.make("thread-acp-empty-successful-bash");
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const modelSelection = { instanceId, model: "default" } as const;
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-acp-empty-successful-bash"),
        modelSelection,
        runtimePolicy,
      });
      const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
      yield* runtime.events.pipe(
        Stream.runForEach((event) => Queue.offer(events, event)),
        Effect.forkScoped,
      );
      const providerThread = yield* runtime.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy,
      });
      const now = yield* DateTime.now;
      yield* runtime.startTurn(
        makeTurnInput({ threadId, providerThread, instanceId, runtimePolicy, now }),
      );

      const statuses: string[] = [];
      let runningStartedAt: DateTime.Utc | null = null;
      let completedStartedAt: DateTime.Utc | null = null;
      let completedAt: DateTime.Utc | null = null;
      let completedInput: string | null = null;
      let completedOutput: string | null | undefined;
      let completedExitCode: number | null | undefined;
      let runningProjectedExitCode: number | undefined = undefined;
      let terminal = false;
      while (!terminal) {
        const event = yield* Queue.take(events);
        if (
          event.type === "turn_item.updated" &&
          event.turnItem.nativeItemRef?.nativeId === "tool-call-empty-success-1"
        ) {
          statuses.push(event.turnItem.status);
          if (event.turnItem.status === "running") {
            runningStartedAt ??= event.turnItem.startedAt;
            if (event.turnItem.type === "command_execution") {
              runningProjectedExitCode = event.turnItem.exitCode;
            }
          }
          if (event.turnItem.status === "completed") {
            completedStartedAt = event.turnItem.startedAt;
            completedAt = event.turnItem.completedAt;
            if (event.turnItem.type === "command_execution") {
              completedInput = event.turnItem.input;
              completedOutput = event.turnItem.output;
              completedExitCode = event.turnItem.exitCode;
            }
          }
        }
        if (event.type === "turn.terminal") terminal = true;
      }

      assert.deepEqual(statuses, ["running", "running", "completed"]);
      assert.deepEqual(completedStartedAt, runningStartedAt);
      assert.isNotNull(completedAt);
      assert.equal(completedInput, "true");
      assert.equal(completedOutput, undefined);
      assert.equal(
        runningProjectedExitCode,
        undefined,
        "mid-stream exit_code must not project until the tool is terminal",
      );
      assert.equal(completedExitCode, 0);

      yield* Queue.takeAll(protocolEvents);
      yield* runtime
        .startTurn(
          makeTurnInput({ threadId, providerThread, instanceId, runtimePolicy, now, ordinal: 2 }),
        )
        .pipe(Effect.forkScoped);
      yield* Stream.fromQueue(protocolEvents).pipe(
        Stream.filter(
          (event) =>
            event.direction === "outgoing" && rawProtocolMethod(event) === "session/prompt",
        ),
        Stream.runHead,
      );
      const secondProviderTurnId = idAllocator.derive.providerTurn({
        driver: ACP_TEST_DRIVER,
        nativeTurnId: acpScopedNativeId(instanceId, "mock-session-1:turn:2"),
      });
      yield* runtime.interruptTurn({
        providerThread,
        providerTurnId: secondProviderTurnId,
        requestRuntimeRestart: true,
      });
      yield* runtime.startTurn(
        makeTurnInput({ threadId, providerThread, instanceId, runtimePolicy, now, ordinal: 3 }),
      );
      const loadAfterRestart = yield* Stream.fromQueue(protocolEvents).pipe(
        Stream.filter(
          (event) =>
            event.direction === "outgoing" && rawProtocolMethod(event) === "session/resume",
        ),
        Stream.runHead,
      );
      assert.isTrue(Option.isSome(loadAfterRestart));
    }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  it.effect("drains native ACP cancellation before admitting the next prompt", () =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const path = yield* Path.Path;
      const selfInvocation = yield* resolveSelfInvocation();
      const protocolEvents = yield* Queue.unbounded<EffectAcpProtocol.AcpProtocolLogEvent>();
      const native: { current?: AcpSessionRuntime.AcpSessionRuntime["Service"] } = {};
      const instanceId = ProviderInstanceId.make("acp-native-cancel");
      const adapter = yield* makeAcpAdapterV2({
        instanceId,
        flavor: {
          driver: ACP_TEST_DRIVER,
          capabilities: AcpProviderCapabilitiesV2,
          makeRuntime: makeMockRuntime({
            childProcessSpawner,
            mockAgentPath: yield* path.fromFileUrl(
              new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
            ),
            environment: { T3_ACP_COMPLETE_FIRST_PROMPT_ON_CANCEL: "1" },
            protocolEvents,
            cancelBehavior: "wait-for-prompt",
            wrapRuntime: (runtime) => {
              native.current = runtime;
              return runtime;
            },
          }),
        },
        selfInvocation,
      });
      const threadId = ThreadId.make("thread-acp-native-cancel");
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const modelSelection = { instanceId, model: "default" } as const;
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("session-acp-native-cancel"),
        modelSelection,
        runtimePolicy,
      });
      const providerThread = yield* runtime.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy,
      });
      const now = yield* DateTime.now;
      yield* runtime.startTurn(
        makeTurnInput({ threadId, providerThread, instanceId, runtimePolicy, now }),
      );
      const started = Option.getOrThrow(
        yield* runtime.events.pipe(
          Stream.filter(
            (event) =>
              event.type === "turn_item.updated" &&
              event.turnItem.nativeItemRef?.nativeId === "native-cancel-tool",
          ),
          Stream.runHead,
        ),
      );
      if (
        started.type !== "turn_item.updated" ||
        started.turnItem.providerTurnId === null ||
        native.current === undefined
      ) {
        return yield* Effect.die("Expected the native cancellable command");
      }
      const providerTurnId = started.turnItem.providerTurnId;
      const interrupt = yield* runtime
        .interruptTurn({ providerThread, providerTurnId })
        .pipe(Effect.forkScoped);
      yield* Stream.fromQueue(protocolEvents).pipe(
        Stream.filter(
          (event) =>
            event.direction === "incoming" &&
            typeof event.payload === "string" &&
            event.payload.includes("native-cancel-received"),
        ),
        Stream.runHead,
      );
      yield* native.current.request("_test/finish-cancel", {});
      yield* Fiber.join(interrupt);
      const terminal = Option.getOrThrow(
        yield* runtime.events.pipe(
          Stream.filter(
            (event) => event.type === "turn.terminal" && event.providerTurnId === providerTurnId,
          ),
          Stream.runHead,
        ),
      );
      assert.equal(terminal.type === "turn.terminal" && terminal.status, "interrupted");
      yield* runtime.startTurn(
        makeTurnInput({ threadId, providerThread, instanceId, runtimePolicy, now, ordinal: 2 }),
      );
      const nextTerminal = Option.getOrThrow(
        yield* runtime.events.pipe(
          Stream.filter(
            (event) => event.type === "turn.terminal" && event.providerTurnId !== providerTurnId,
          ),
          Stream.runHead,
        ),
      );
      assert.equal(nextTerminal.type === "turn.terminal" && nextTerminal.status, "completed");
    }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  it.effect("cancels pending permission requests while interrupting an ACP turn", () =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const path = yield* Path.Path;
      const selfInvocation = yield* resolveSelfInvocation();
      const mockAgentPath = yield* path.fromFileUrl(
        new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
      );
      const releaseCancel = yield* Deferred.make<void>();
      const instanceId = ProviderInstanceId.make("acp-test");
      const adapter = yield* makeAcpAdapterV2({
        instanceId,
        flavor: {
          driver: ACP_TEST_DRIVER,
          capabilities: AcpProviderCapabilitiesV2,
          makeRuntime: makeMockRuntime({
            childProcessSpawner,
            mockAgentPath,
            environment: { T3_ACP_EMIT_TOOL_CALLS: "1" },
            wrapCancel: (cancel) => Deferred.await(releaseCancel).pipe(Effect.andThen(cancel)),
          }),
        },
        selfInvocation,
      });
      const threadId = ThreadId.make("thread-acp-cancel-permission");
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "approval-required",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const modelSelection = { instanceId, model: "default" } as const;
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-acp-cancel-permission"),
        modelSelection,
        runtimePolicy,
      });
      const providerThread = yield* runtime.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy,
      });
      const now = yield* DateTime.now;
      yield* runtime.startTurn(
        makeTurnInput({ threadId, providerThread, instanceId, runtimePolicy, now }),
      );

      const pendingRequest = Option.getOrThrow(
        yield* runtime.events.pipe(
          Stream.filter(
            (event) =>
              event.type === "runtime_request.updated" && event.runtimeRequest.status === "pending",
          ),
          Stream.runHead,
        ),
      );
      if (
        pendingRequest.type !== "runtime_request.updated" ||
        pendingRequest.runtimeRequest.providerTurnId === null
      ) {
        return yield* Effect.die("Expected a pending ACP permission request with a provider turn");
      }

      const interruptFiber = yield* runtime
        .interruptTurn({
          providerThread,
          providerTurnId: pendingRequest.runtimeRequest.providerTurnId,
        })
        .pipe(Effect.forkScoped);

      const cancelledRequest = Option.getOrThrow(
        yield* runtime.events.pipe(
          Stream.filter(
            (event) =>
              event.type === "runtime_request.updated" &&
              event.runtimeRequest.id === pendingRequest.runtimeRequest.id &&
              event.runtimeRequest.status === "cancelled",
          ),
          Stream.runHead,
        ),
      );
      assert.equal(cancelledRequest.type, "runtime_request.updated");
      yield* Deferred.succeed(releaseCancel, undefined);
      yield* Fiber.join(interruptFiber);
      const terminal = Option.getOrThrow(
        yield* runtime.events.pipe(
          Stream.filter((event) => event.type === "turn.terminal"),
          Stream.runHead,
        ),
      );
      assert.equal(terminal.type, "turn.terminal");
    }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  it.live("keeps hard teardown excluded until a permission response is enqueued", () =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const path = yield* Path.Path;
      const selfInvocation = yield* resolveSelfInvocation();
      const mockAgentPath = yield* path.fromFileUrl(
        new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
      );
      const responseEnqueued = yield* Deferred.make<void>();
      const releaseResponseAcknowledgement = yield* Deferred.make<void>();
      const instanceId = ProviderInstanceId.make("acp-test");
      const adapter = yield* makeAcpAdapterV2({
        instanceId,
        flavor: {
          driver: ACP_TEST_DRIVER,
          capabilities: AcpProviderCapabilitiesV2,
          makeRuntime: makeMockRuntime({
            childProcessSpawner,
            mockAgentPath,
            environment: { T3_ACP_EMIT_TOOL_CALLS: "1" },
            wrapOutgoingResponse: (onOutgoingResponse) => (requestId) =>
              Deferred.succeed(responseEnqueued, undefined).pipe(
                Effect.andThen(Deferred.await(releaseResponseAcknowledgement)),
                Effect.andThen(onOutgoingResponse(requestId)),
              ),
          }),
        },
        selfInvocation,
      });
      const threadId = ThreadId.make("thread-acp-response-wins-permission");
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "approval-required",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const modelSelection = { instanceId, model: "default" } as const;
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-acp-response-wins-permission"),
        modelSelection,
        runtimePolicy,
      });
      const providerThread = yield* runtime.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy,
      });
      yield* runtime.startTurn(
        makeTurnInput({
          threadId,
          providerThread,
          instanceId,
          runtimePolicy,
          now: yield* DateTime.now,
        }),
      );
      const pending = Option.getOrThrow(
        yield* runtime.events.pipe(
          Stream.filter(
            (event) =>
              event.type === "runtime_request.updated" && event.runtimeRequest.status === "pending",
          ),
          Stream.runHead,
        ),
      );
      if (
        pending.type !== "runtime_request.updated" ||
        pending.runtimeRequest.providerTurnId === null
      ) {
        return yield* Effect.die("Expected a pending permission request");
      }
      const responseFiber = yield* runtime
        .respondToRuntimeRequest({ requestId: pending.runtimeRequest.id, decision: "accept" })
        .pipe(Effect.forkScoped);
      yield* Deferred.await(responseEnqueued);
      const interruptFiber = yield* runtime
        .interruptTurn({
          providerThread,
          providerTurnId: pending.runtimeRequest.providerTurnId,
          requestRuntimeRestart: true,
        })
        .pipe(Effect.forkScoped);
      yield* Effect.yieldNow;
      assert.isUndefined(responseFiber.pollUnsafe());
      assert.isUndefined(interruptFiber.pollUnsafe());

      yield* Deferred.succeed(releaseResponseAcknowledgement, undefined);
      yield* Fiber.join(responseFiber);
      yield* Fiber.join(interruptFiber);
    }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  it.live("carries elicitation request identity through the completed stdout write", () =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const path = yield* Path.Path;
      const selfInvocation = yield* resolveSelfInvocation();
      const mockAgentPath = yield* path.fromFileUrl(
        new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
      );
      const responseWritten = yield* Deferred.make<void>();
      const releaseResponseAcknowledgement = yield* Deferred.make<void>();
      const instanceId = ProviderInstanceId.make("acp-test-reordered-elicitation");
      const adapter = yield* makeAcpAdapterV2({
        instanceId,
        flavor: {
          driver: ACP_TEST_DRIVER,
          capabilities: AcpProviderCapabilitiesV2,
          makeRuntime: makeMockRuntime({
            childProcessSpawner,
            mockAgentPath,
            environment: { T3_ACP_EMIT_ELICITATION: "1" },
            wrapOutgoingResponse: (onOutgoingResponse) => (requestId) =>
              Deferred.succeed(responseWritten, undefined).pipe(
                Effect.andThen(Deferred.await(releaseResponseAcknowledgement)),
                Effect.andThen(onOutgoingResponse(requestId)),
              ),
          }),
        },
        selfInvocation,
      });
      const threadId = ThreadId.make("thread-acp-reordered-elicitation");
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "approval-required",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const modelSelection = { instanceId, model: "default" } as const;
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-acp-reordered-elicitation"),
        modelSelection,
        runtimePolicy,
      });
      const providerThread = yield* runtime.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy,
      });
      yield* runtime.startTurn(
        makeTurnInput({
          threadId,
          providerThread,
          instanceId,
          runtimePolicy,
          now: yield* DateTime.now,
        }),
      );
      const pending = Option.getOrThrow(
        yield* runtime.events.pipe(
          Stream.filter(
            (event) =>
              event.type === "runtime_request.updated" && event.runtimeRequest.status === "pending",
          ),
          Stream.runHead,
        ),
      );
      if (pending.type !== "runtime_request.updated") {
        return yield* Effect.die("Expected a pending elicitation request");
      }
      const responseFiber = yield* runtime
        .respondToRuntimeRequest({
          requestId: pending.runtimeRequest.id,
          answers: { approved: ["true"] },
        })
        .pipe(Effect.forkScoped);

      yield* Deferred.await(responseWritten);
      assert.isUndefined(responseFiber.pollUnsafe());
      yield* Deferred.succeed(releaseResponseAcknowledgement, undefined);
      yield* Fiber.join(responseFiber);
    }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  const runFormElicitation = (input: {
    readonly name: string;
    readonly allowOther?: boolean;
    readonly antigravity?: boolean;
    readonly requestedSchema: unknown;
    readonly answer: (
      questions: ReadonlyArray<OrchestrationV2UserInputQuestion>,
    ) => ProviderUserInputAnswers | undefined;
  }) =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const crypto = yield* Crypto.Crypto;
      const mockAgentPath = yield* path.fromFileUrl(
        new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
      );
      const directory = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-acp-form-elicitation-",
      });
      const responseLog = path.join(directory, "responses.jsonl");
      const instanceId = ProviderInstanceId.make(`acp-test-form-${input.name}`);
      const environment = {
        T3_ACP_EMIT_ELICITATION: "1",
        ...(input.allowOther ? { T3_ACP_ALLOW_OTHER: "1" } : {}),
        T3_ACP_ELICITATION_SCHEMA: JSON.stringify(input.requestedSchema),
        T3_ACP_ELICITATION_RESPONSE_LOG_PATH: responseLog,
      };
      const selfInvocation = yield* resolveSelfInvocation();
      const adapter = yield* input.antigravity
        ? makeAntigravityAdapterV2({
            instanceId,
            selfInvocation,
            makeRuntime: (runtime) =>
              makeAntigravityAcpRuntime({
                ...runtime,
                childProcessSpawner,
                spawn: {
                  command: process.execPath,
                  args: [mockAgentPath],
                  cwd: runtime.cwd,
                  env: { ...environment, T3_ACP_ANTIGRAVITY: "1" },
                },
              }).pipe(Effect.provideService(Crypto.Crypto, crypto)),
            withProcess: (_stop, task) => task,
            defaultModel: Effect.succeed(undefined),
          })
        : makeAcpAdapterV2({
            instanceId,
            selfInvocation,
            flavor: {
              driver: ACP_TEST_DRIVER,
              capabilities: AcpProviderCapabilitiesV2,
              makeRuntime: makeMockRuntime({ childProcessSpawner, mockAgentPath, environment }),
            },
          });
      const threadId = ThreadId.make(`thread-acp-form-${input.name}`);
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "approval-required",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const modelSelection = {
        instanceId,
        model: input.antigravity ? "gemini-test-low" : "default",
      };
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make(`provider-session-acp-form-${input.name}`),
        modelSelection,
        runtimePolicy,
      });
      const providerThread = yield* runtime.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy,
      });
      yield* runtime.startTurn(
        makeTurnInput({
          threadId,
          providerThread,
          instanceId,
          runtimePolicy,
          modelSelection,
          now: yield* DateTime.now,
        }),
      );
      const first = Option.getOrThrow(
        yield* runtime.events.pipe(
          Stream.filter(
            (event) =>
              event.type === "turn.terminal" ||
              (event.type === "turn_item.updated" && event.turnItem.type === "user_input_request"),
          ),
          Stream.runHead,
        ),
      );
      let questions: ReadonlyArray<OrchestrationV2UserInputQuestion> | undefined;
      if (first.type === "turn_item.updated" && first.turnItem.type === "user_input_request") {
        questions = first.turnItem.questions;
        const answers = input.answer(questions);
        yield* runtime.respondToRuntimeRequest({
          requestId: first.turnItem.requestId,
          ...(answers === undefined ? {} : { answers }),
        });
        yield* runtime.events.pipe(
          Stream.filter((event) => event.type === "turn.terminal"),
          Stream.runHead,
        );
      }
      const responses = (yield* fileSystem.readFileString(responseLog))
        .split("\n")
        .filter((line) => line.length > 0)
        .map((line) => Option.getOrThrow(decodeUnknownJson(line)));
      assert.lengthOf(responses, 1);
      return { questions, response: responses[0] };
    });

  /** Submits like the web and mobile clients: an option's `value`, else its label. */
  const optionValues = (question: OrchestrationV2UserInputQuestion | undefined) =>
    question?.options.map((option) => option.value ?? option.label);

  it.live("delivers typed answers through Devin's allowOther elicitation", () =>
    Effect.gen(function* () {
      const { response } = yield* runFormElicitation({
        name: "devin-other",
        allowOther: true,
        requestedSchema: {
          type: "object",
          properties: { fruit: { type: "string", title: "Fruit", enum: ["Apple", "Banana"] } },
          required: ["fruit"],
        },
        answer: (questions) => {
          assert.notStrictEqual(questions[0]?.allowCustomAnswer, false);
          return { fruit: "Mango" };
        },
      });
      assert.deepStrictEqual(response, { action: "accept", content: { fruit: "Mango" } });
    }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  it.live(
    "shows Antigravity ask_question titles in the question bodies and returns the answers",
    () =>
      Effect.gen(function* () {
        const choice = (title: string) => ({
          type: "string",
          title,
          oneOf: [
            { const: "npm", title: "npm" },
            { const: "pnpm", title: "pnpm" },
          ],
        });
        const { questions, response } = yield* runFormElicitation({
          name: "antigravity-ask-question",
          antigravity: true,
          requestedSchema: {
            type: "object",
            properties: {
              q0: choice("Which package manager should the app use?"),
              q0_other: { type: "string", title: "Other" },
              q1: choice("Which package manager should the docs use?"),
              q1_other: { type: "string", title: "Other" },
            },
          },
          answer: () => ({ q0: "pnpm", q1: "yarn" }),
        });
        assert.deepEqual(
          questions?.map(({ header, question }) => [header, question]),
          [
            ["Question 1", "Which package manager should the app use?"],
            ["Question 2", "Which package manager should the docs use?"],
          ],
        );
        assert.deepEqual(response, { action: "accept", content: { q0: "pnpm", q1_other: "yarn" } });
      }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  it.live("asks form fields with their fixed choices and answers in the declared types", () =>
    Effect.gen(function* () {
      const { questions, response } = yield* runFormElicitation({
        name: "typed",
        requestedSchema: {
          type: "object",
          properties: {
            color: { type: "string", title: "Color", enum: ["red", "green"] },
            size: {
              type: "string",
              oneOf: [
                { const: "m", title: "Medium" },
                { const: "l", title: "Large" },
              ],
            },
            tags: { type: "array", items: { type: "string", enum: ["a", "b", "c"] } },
            areas: {
              type: "array",
              items: {
                anyOf: [
                  { const: "api", title: "API", description: "Server routes" },
                  { const: "ui", title: "Interface" },
                ],
              },
            },
            confirm: { type: "boolean" },
            count: { type: "integer" },
            ratio: { type: "number" },
            limit: { type: "integer" },
            note: { type: "string", enum: null },
          },
          required: ["color", "tags", "confirm", "count"],
        },
        answer: (asked) => {
          const byId = new Map(asked.map((question) => [question.id, question]));
          const areaValues = optionValues(byId.get("areas"));
          return {
            color: optionValues(byId.get("color"))?.[1],
            size: optionValues(byId.get("size"))?.[1],
            tags: ["c", "a", "unknown", "a"],
            areas: areaValues === undefined ? undefined : [...areaValues].reverse(),
            confirm: optionValues(byId.get("confirm"))?.[1],
            count: "3",
            ratio: " 0.5 ",
            // Not an integer: omitted, since the field is optional.
            limit: "3.7",
            note: "hi",
            extra: "not in the form",
          };
        },
      });
      assert.deepStrictEqual(
        questions?.map((question) => ({
          id: question.id,
          labels: question.options.map((option) => option.label),
          values: optionValues(question),
          multiSelect: question.multiSelect,
          allowCustomAnswer: question.allowCustomAnswer,
        })),
        [
          {
            id: "color",
            labels: ["red", "green"],
            values: ["red", "green"],
            multiSelect: undefined,
            allowCustomAnswer: false,
          },
          {
            id: "size",
            labels: ["Medium", "Large"],
            values: ["m", "l"],
            multiSelect: undefined,
            allowCustomAnswer: false,
          },
          {
            id: "tags",
            labels: ["a", "b", "c"],
            values: ["a", "b", "c"],
            multiSelect: true,
            allowCustomAnswer: false,
          },
          {
            id: "areas",
            labels: ["API", "Interface"],
            values: ["api", "ui"],
            multiSelect: true,
            allowCustomAnswer: false,
          },
          {
            id: "confirm",
            labels: ["true", "false"],
            values: ["true", "false"],
            multiSelect: undefined,
            allowCustomAnswer: false,
          },
          ...["count", "ratio", "limit", "note"].map((id) => ({
            id,
            labels: [],
            values: [],
            multiSelect: undefined,
            allowCustomAnswer: undefined,
          })),
        ],
      );
      assert.deepStrictEqual(response, {
        action: "accept",
        content: {
          color: "green",
          size: "l",
          tags: ["c", "a"],
          areas: ["ui", "api"],
          confirm: false,
          count: 3,
          ratio: 0.5,
          note: "hi",
        },
      });
    }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  it.live("keeps explicit empty selections and checks selection counts", () =>
    Effect.gen(function* () {
      const items = { type: "string", enum: ["a", "b", "c"] };
      const requestedSchema = {
        type: "object",
        properties: {
          none: { type: "array", items, default: [] },
          all: { type: "array", items, maxItems: 3 },
          optionalNone: { type: "array", items },
          some: { type: "array", items, minItems: 1 },
          tooMany: { type: "array", items, maxItems: 1 },
          single: { type: "array", items },
          unknownOnly: { type: "array", items },
          omitted: { type: "array", items },
        },
        required: ["none", "all", "some"],
      };
      const accepted = yield* runFormElicitation({
        name: "selection-counts",
        requestedSchema,
        answer: () => ({
          none: [],
          all: ["a", "b", "c"],
          optionalNone: [],
          some: ["b"],
          // Optional and not valid selections, so they are left out.
          tooMany: ["a", "b"],
          single: "a",
          unknownOnly: ["z"],
        }),
      });
      assert.deepStrictEqual(accepted.response, {
        action: "accept",
        content: { none: [], all: ["a", "b", "c"], optionalNone: [], some: ["b"] },
      });
      const belowMinimum = yield* runFormElicitation({
        name: "selection-below-minimum",
        requestedSchema,
        answer: () => ({ none: [], all: ["a"], some: [] }),
      });
      assert.deepStrictEqual(belowMinimum.response, { action: "cancel" });
      const requiredOmitted = yield* runFormElicitation({
        name: "selection-required-omitted",
        requestedSchema,
        answer: () => ({ all: ["a"], some: ["a"] }),
      });
      assert.deepStrictEqual(requiredOmitted.response, { action: "cancel" });
    }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  it.live("answers a field named __proto__ like any other field", () =>
    Effect.gen(function* () {
      const { questions, response } = yield* runFormElicitation({
        name: "proto-field",
        requestedSchema: {
          type: "object",
          properties: {
            ["__proto__"]: { type: "string", enum: ["a", "b"] },
            name: { type: "string" },
          },
          required: ["__proto__", "name"],
        },
        answer: () => ({ ["__proto__"]: "b", name: "hi" }),
      });
      assert.deepStrictEqual(
        questions?.map((question) => question.id),
        ["__proto__", "name"],
      );
      assert.deepStrictEqual(response, {
        action: "accept",
        content: { ["__proto__"]: "b", name: "hi" },
      });
    }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  it.live("declines a form whose selection counts the client cannot answer, without asking", () =>
    Effect.gen(function* () {
      const items = { type: "string", enum: ["a", "b"] };
      for (const [name, bounds] of [
        ["min-above-max", { minItems: 2, maxItems: 1 }],
        ["min-above-options", { minItems: 3 }],
        ["empty-only", { maxItems: 0 }],
      ] as const) {
        const { questions, response } = yield* runFormElicitation({
          name,
          requestedSchema: {
            type: "object",
            properties: { tags: { type: "array", items, ...bounds } },
          },
          answer: () => {
            assert.fail("an impossible form must not reach the user");
            return undefined;
          },
        });
        assert.isUndefined(questions);
        assert.deepStrictEqual(response, { action: "decline" });
      }
    }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  it.live("cancels a form whose required answer does not fit, or that is dismissed", () =>
    Effect.gen(function* () {
      const requestedSchema = {
        type: "object",
        properties: { count: { type: "integer" }, note: { type: "string" } },
        required: ["count"],
      };
      const invalid = yield* runFormElicitation({
        name: "invalid-required",
        requestedSchema,
        answer: () => ({ count: "two", note: "hi" }),
      });
      assert.deepStrictEqual(invalid.response, { action: "cancel" });
      const dismissed = yield* runFormElicitation({
        name: "dismissed",
        requestedSchema,
        answer: () => undefined,
      });
      assert.deepStrictEqual(dismissed.response, { action: "cancel" });
    }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  it.live("declines a form with a field it cannot ask for, without asking", () =>
    Effect.gen(function* () {
      const { questions, response } = yield* runFormElicitation({
        name: "unsupported",
        requestedSchema: {
          type: "object",
          properties: {
            color: { type: "string", enum: ["red"] },
            files: { type: "array", items: { type: "_upload" } },
          },
        },
        answer: () => {
          assert.fail("an unsupported form must not reach the user");
          return undefined;
        },
      });
      assert.isUndefined(questions);
      assert.deepStrictEqual(response, { action: "decline" });
    }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  it.live("auto-approves tagged MCP elicitations under full-access policy", () =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const path = yield* Path.Path;
      const selfInvocation = yield* resolveSelfInvocation();
      const mockAgentPath = yield* path.fromFileUrl(
        new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
      );
      const instanceId = ProviderInstanceId.make("acp-test-mcp-approval-elicitation");
      const adapter = yield* makeAcpAdapterV2({
        instanceId,
        flavor: {
          driver: ACP_TEST_DRIVER,
          capabilities: AcpProviderCapabilitiesV2,
          makeRuntime: makeMockRuntime({
            childProcessSpawner,
            mockAgentPath,
            environment: { T3_ACP_EMIT_MCP_TOOL_APPROVAL_ELICITATION: "1" },
          }),
        },
        selfInvocation,
      });
      const threadId = ThreadId.make("thread-acp-mcp-approval-elicitation");
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const modelSelection = { instanceId, model: "default" } as const;
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-acp-mcp-approval-elicitation"),
        modelSelection,
        runtimePolicy,
      });
      const providerThread = yield* runtime.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy,
      });
      yield* runtime.startTurn(
        makeTurnInput({
          threadId,
          providerThread,
          instanceId,
          runtimePolicy,
          now: yield* DateTime.now,
        }),
      );
      const events = Array.from(
        yield* runtime.events.pipe(
          Stream.takeUntil((event) => event.type === "turn.terminal"),
          Stream.runCollect,
        ),
      );

      assert.isFalse(events.some((event) => event.type === "runtime_request.updated"));
      assert.isTrue(events.some((event) => event.type === "turn.terminal"));
    }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  it.live("fails a held native response acknowledgement before normal session close", () =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const path = yield* Path.Path;
      const selfInvocation = yield* resolveSelfInvocation();
      const mockAgentPath = yield* path.fromFileUrl(
        new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
      );
      const responseWritten = yield* Deferred.make<void>();
      const releaseResponseAcknowledgement = yield* Deferred.make<void>();
      const responseLifecycle: Array<string> = [];
      const instanceId = ProviderInstanceId.make("acp-test-normal-close-held-response");
      const adapter = yield* makeAcpAdapterV2({
        instanceId,
        flavor: {
          driver: ACP_TEST_DRIVER,
          capabilities: AcpProviderCapabilitiesV2,
          makeRuntime: makeMockRuntime({
            childProcessSpawner,
            mockAgentPath,
            environment: { T3_ACP_EMIT_TOOL_CALLS: "1" },
            wrapOutgoingResponse: (onOutgoingResponse) => (requestId) =>
              Deferred.succeed(responseWritten, undefined).pipe(
                Effect.andThen(Deferred.await(releaseResponseAcknowledgement)),
                Effect.andThen(onOutgoingResponse(requestId)),
              ),
          }),
        },
        selfInvocation,
        testHooks: {
          onNativeResponseLifecycle: (event) =>
            Effect.sync(() => {
              responseLifecycle.push(event.type);
            }),
        },
      });
      const threadId = ThreadId.make("thread-acp-normal-close-held-response");
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "approval-required",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const modelSelection = { instanceId, model: "default" } as const;
      const sessionScope = yield* Scope.make();
      const runtime = yield* adapter
        .openSession({
          threadId,
          providerSessionId: ProviderSessionId.make(
            "provider-session-acp-normal-close-held-response",
          ),
          modelSelection,
          runtimePolicy,
        })
        .pipe(Effect.provideService(Scope.Scope, sessionScope));
      const providerThread = yield* runtime.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy,
      });
      yield* runtime.startTurn(
        makeTurnInput({
          threadId,
          providerThread,
          instanceId,
          runtimePolicy,
          now: yield* DateTime.now,
        }),
      );
      const pending = Option.getOrThrow(
        yield* runtime.events.pipe(
          Stream.filter(
            (event) =>
              event.type === "runtime_request.updated" && event.runtimeRequest.status === "pending",
          ),
          Stream.runHead,
        ),
      );
      if (pending.type !== "runtime_request.updated") {
        return yield* Effect.die("Expected a pending permission request");
      }
      const responseFiber = yield* runtime
        .respondToRuntimeRequest({ requestId: pending.runtimeRequest.id, decision: "accept" })
        .pipe(Effect.exit, Effect.forkScoped);
      yield* Deferred.await(responseWritten);

      const closeFiber = yield* Scope.close(sessionScope, Exit.void).pipe(Effect.forkScoped);
      while (!responseLifecycle.includes("failed")) {
        yield* Effect.yieldNow;
      }
      const responseExit = yield* Fiber.join(responseFiber);
      if (Exit.isSuccess(responseExit)) {
        assert.fail("normal close must fail a response whose transport acknowledgement is held");
      }
      assert.include(Cause.pretty(responseExit.cause), "ACP session transport closed");
      assert.include(responseLifecycle, "removed");
      assert.include(responseLifecycle, "failed");
      yield* Deferred.succeed(releaseResponseAcknowledgement, undefined);
      yield* Fiber.join(closeFiber);
    }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  it.live("rejects delayed native response registration when normal close wins the permit", () =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const path = yield* Path.Path;
      const selfInvocation = yield* resolveSelfInvocation();
      const mockAgentPath = yield* path.fromFileUrl(
        new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
      );
      const registrationStarted = yield* Deferred.make<void>();
      const releaseRegistration = yield* Deferred.make<void>();
      const transportClosed = yield* Deferred.make<void>();
      const releaseTransportClose = yield* Deferred.make<void>();
      const responseLifecycle: Array<string> = [];
      const instanceId = ProviderInstanceId.make("acp-test-close-wins-registration");
      const adapter = yield* makeAcpAdapterV2({
        instanceId,
        flavor: {
          driver: ACP_TEST_DRIVER,
          capabilities: AcpProviderCapabilitiesV2,
          makeRuntime: makeMockRuntime({
            childProcessSpawner,
            mockAgentPath,
            environment: { T3_ACP_EMIT_TOOL_CALLS: "1" },
          }),
        },
        selfInvocation,
        testHooks: {
          afterNativeResponseTransportClosed: () =>
            Deferred.succeed(transportClosed, undefined).pipe(
              Effect.andThen(Deferred.await(releaseTransportClose)),
            ),
          beforeNativeResponseAdmissionCheck: () =>
            Deferred.succeed(registrationStarted, undefined).pipe(
              Effect.andThen(Deferred.await(releaseRegistration)),
            ),
          onNativeResponseLifecycle: (event) =>
            Effect.sync(() => {
              responseLifecycle.push(event.type);
            }),
        },
      });
      const threadId = ThreadId.make("thread-acp-close-wins-registration");
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "approval-required",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const modelSelection = { instanceId, model: "default" } as const;
      const sessionScope = yield* Scope.make();
      const runtime = yield* adapter
        .openSession({
          threadId,
          providerSessionId: ProviderSessionId.make("provider-session-acp-close-wins-registration"),
          modelSelection,
          runtimePolicy,
        })
        .pipe(Effect.provideService(Scope.Scope, sessionScope));
      const providerThread = yield* runtime.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy,
      });
      yield* runtime.startTurn(
        makeTurnInput({
          threadId,
          providerThread,
          instanceId,
          runtimePolicy,
          now: yield* DateTime.now,
        }),
      );
      const pending = Option.getOrThrow(
        yield* runtime.events.pipe(
          Stream.filter(
            (event) =>
              event.type === "runtime_request.updated" && event.runtimeRequest.status === "pending",
          ),
          Stream.runHead,
        ),
      );
      if (pending.type !== "runtime_request.updated") {
        return yield* Effect.die("Expected a pending permission request");
      }
      const responseFiber = yield* runtime
        .respondToRuntimeRequest({ requestId: pending.runtimeRequest.id, decision: "accept" })
        .pipe(Effect.exit, Effect.forkScoped);
      yield* Deferred.await(registrationStarted);

      const closeFiber = yield* Scope.close(sessionScope, Exit.void).pipe(Effect.forkScoped);
      yield* Deferred.await(transportClosed);
      yield* Deferred.succeed(releaseRegistration, undefined);
      while (!responseLifecycle.includes("admission_rejected")) {
        yield* Effect.yieldNow;
      }
      const responseExit = yield* Fiber.join(responseFiber);
      if (Exit.isSuccess(responseExit)) {
        assert.fail("normal close must reject a response delayed before transport registration");
      }
      assert.include(Cause.pretty(responseExit.cause), "ACP session transport closed");
      assert.equal(responseLifecycle.filter((event) => event === "registered").length, 1);
      assert.equal(responseLifecycle.filter((event) => event === "removed").length, 1);
      assert.equal(responseLifecycle.filter((event) => event === "admission_rejected").length, 1);
      yield* Deferred.succeed(releaseTransportClose, undefined);
      yield* Fiber.join(closeFiber);
    }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  it.live("bounds a missing pending permission response acknowledgement", () =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const path = yield* Path.Path;
      const selfInvocation = yield* resolveSelfInvocation();
      const mockAgentPath = yield* path.fromFileUrl(
        new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
      );
      const responseEnqueued = yield* Deferred.make<void>();
      const releaseNativeHook = yield* Deferred.make<void>();
      const responseLifecycle: Array<string> = [];
      const lateNoop = yield* Deferred.make<void>();
      const protocolEvents = yield* Queue.bounded<EffectAcpProtocol.AcpProtocolLogEvent>(256);
      const instanceId = ProviderInstanceId.make("acp-test-pending-response-timeout");
      const adapter = yield* makeAcpAdapterV2({
        instanceId,
        flavor: {
          driver: ACP_TEST_DRIVER,
          capabilities: AcpProviderCapabilitiesV2,
          restartRuntimeAfterInterrupt: true,
          terminateRuntimeProcessGroupOnInterrupt: true,
          makeRuntime: makeMockRuntime({
            childProcessSpawner,
            mockAgentPath,
            environment: {
              T3_ACP_EMIT_TOOL_CALLS: "1",
              T3_ACP_HANG_AFTER_PERMISSION: "1",
            },
            ownDetachedProcessGroup: true,
            processGroupPlatform: "win32",
            protocolEvents,
            windowsProcessTreeTerminator: (pid) =>
              Deferred.succeed(releaseNativeHook, undefined).pipe(
                Effect.andThen(
                  Effect.sync(() => {
                    process.kill(pid, "SIGTERM");
                  }),
                ),
              ),
            wrapOutgoingResponse: (onOutgoingResponse) => (requestId) =>
              Deferred.succeed(responseEnqueued, undefined).pipe(
                Effect.andThen(Deferred.await(releaseNativeHook)),
                Effect.andThen(onOutgoingResponse(requestId)),
              ),
          }),
        },
        selfInvocation,
        testHooks: {
          onNativeResponseLifecycle: (event) =>
            Effect.sync(() => {
              responseLifecycle.push(event.type);
              if (event.type === "late_noop") Deferred.doneUnsafe(lateNoop, Effect.void);
            }),
        },
      });
      const threadId = ThreadId.make("thread-acp-pending-response-timeout");
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "approval-required",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const modelSelection = { instanceId, model: "default" } as const;
      const sessionScope = yield* Scope.make();
      const runtime = yield* adapter
        .openSession({
          threadId,
          providerSessionId: ProviderSessionId.make(
            "provider-session-acp-pending-response-timeout",
          ),
          modelSelection,
          runtimePolicy,
        })
        .pipe(Effect.provideService(Scope.Scope, sessionScope));
      yield* pollProtocolMethods(protocolEvents);
      const providerThread = yield* runtime.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy,
      });
      yield* runtime.startTurn(
        makeTurnInput({
          threadId,
          providerThread,
          instanceId,
          runtimePolicy,
          now: yield* DateTime.now,
        }),
      );
      const pending = Option.getOrThrow(
        yield* runtime.events.pipe(
          Stream.filter(
            (event) =>
              event.type === "runtime_request.updated" && event.runtimeRequest.status === "pending",
          ),
          Stream.runHead,
        ),
      );
      if (
        pending.type !== "runtime_request.updated" ||
        pending.runtimeRequest.providerTurnId === null
      ) {
        return yield* Effect.die("Expected a pending permission request");
      }
      const responseExit = yield* runtime
        .respondToRuntimeRequest({ requestId: pending.runtimeRequest.id, decision: "accept" })
        .pipe(Effect.exit);
      if (Exit.isSuccess(responseExit)) {
        assert.fail("missing native response acknowledgement must fail the pending response");
      }
      assert.include(Cause.pretty(responseExit.cause), "Native response acknowledgement timed out");
      assert.isTrue(yield* Deferred.isDone(responseEnqueued));
      assert.isFalse(yield* Deferred.isDone(releaseNativeHook));
      assert.isBelow(responseLifecycle.indexOf("removed"), responseLifecycle.indexOf("failed"));
      assert.includeMembers(responseLifecycle, [
        "registered",
        "removed",
        "failed",
        "timer_exited",
        "timer_started",
        "watcher_exited",
        "watcher_started",
      ]);

      yield* runtime.interruptTurn({
        providerThread,
        providerTurnId: pending.runtimeRequest.providerTurnId,
        requestRuntimeRestart: true,
      });
      assert.isTrue(yield* Deferred.isDone(releaseNativeHook));
      yield* Deferred.await(lateNoop);
      assert.include(responseLifecycle, "late_noop");
      yield* Scope.close(sessionScope, Exit.void);
      assert.notInclude(yield* pollProtocolMethods(protocolEvents), "session/close");
    }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  it.live("defers caller cancellation until a pending response acknowledgement is bounded", () =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const path = yield* Path.Path;
      const selfInvocation = yield* resolveSelfInvocation();
      const mockAgentPath = yield* path.fromFileUrl(
        new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
      );
      const responseEnqueued = yield* Deferred.make<void>();
      const releaseNativeHook = yield* Deferred.make<void>();
      const instanceId = ProviderInstanceId.make("acp-test-pending-response-cancel");
      const adapter = yield* makeAcpAdapterV2({
        instanceId,
        flavor: {
          driver: ACP_TEST_DRIVER,
          capabilities: AcpProviderCapabilitiesV2,
          restartRuntimeAfterInterrupt: true,
          terminateRuntimeProcessGroupOnInterrupt: true,
          makeRuntime: makeMockRuntime({
            childProcessSpawner,
            mockAgentPath,
            environment: {
              T3_ACP_EMIT_TOOL_CALLS: "1",
              T3_ACP_HANG_AFTER_PERMISSION: "1",
            },
            ownDetachedProcessGroup: true,
            processGroupPlatform: "win32",
            windowsProcessTreeTerminator: (pid) =>
              Deferred.succeed(releaseNativeHook, undefined).pipe(
                Effect.andThen(
                  Effect.sync(() => {
                    process.kill(pid, "SIGTERM");
                  }),
                ),
              ),
            wrapOutgoingResponse: (onOutgoingResponse) => (requestId) =>
              Deferred.succeed(responseEnqueued, undefined).pipe(
                Effect.andThen(Deferred.await(releaseNativeHook)),
                Effect.andThen(onOutgoingResponse(requestId)),
              ),
          }),
        },
        selfInvocation,
      });
      const threadId = ThreadId.make("thread-acp-pending-response-cancel");
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "approval-required",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const modelSelection = { instanceId, model: "default" } as const;
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-acp-pending-response-cancel"),
        modelSelection,
        runtimePolicy,
      });
      const providerThread = yield* runtime.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy,
      });
      yield* runtime.startTurn(
        makeTurnInput({
          threadId,
          providerThread,
          instanceId,
          runtimePolicy,
          now: yield* DateTime.now,
        }),
      );
      const pending = Option.getOrThrow(
        yield* runtime.events.pipe(
          Stream.filter(
            (event) =>
              event.type === "runtime_request.updated" && event.runtimeRequest.status === "pending",
          ),
          Stream.runHead,
        ),
      );
      if (
        pending.type !== "runtime_request.updated" ||
        pending.runtimeRequest.providerTurnId === null
      ) {
        return yield* Effect.die("Expected a pending permission request");
      }
      const responseFiber = yield* runtime
        .respondToRuntimeRequest({ requestId: pending.runtimeRequest.id, decision: "accept" })
        .pipe(Effect.forkScoped);
      yield* Deferred.await(responseEnqueued);
      const cancellationFiber = yield* Fiber.interrupt(responseFiber).pipe(Effect.forkScoped);
      const interruptFiber = yield* runtime
        .interruptTurn({
          providerThread,
          providerTurnId: pending.runtimeRequest.providerTurnId,
          requestRuntimeRestart: true,
        })
        .pipe(Effect.forkScoped);
      yield* Effect.sleep("100 millis");
      assert.isUndefined(cancellationFiber.pollUnsafe());
      assert.isUndefined(interruptFiber.pollUnsafe());
      assert.isFalse(yield* Deferred.isDone(releaseNativeHook));

      yield* Fiber.join(cancellationFiber);
      yield* Fiber.join(interruptFiber);
      assert.isTrue(yield* Deferred.isDone(releaseNativeHook));
    }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  it.live("waits for immediate allow and deny permission responses before hard teardown", () =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const path = yield* Path.Path;
      const selfInvocation = yield* resolveSelfInvocation();
      const mockAgentPath = yield* path.fromFileUrl(
        new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
      );

      for (const [name, sandboxPolicy] of [
        ["allow", undefined],
        ["deny", { type: "readOnly" } as const],
      ] as const) {
        yield* Effect.gen(function* () {
          const responseEnqueued = yield* Deferred.make<void>();
          const releaseResponseAcknowledgement = yield* Deferred.make<void>();
          const instanceId = ProviderInstanceId.make(`acp-test-${name}`);
          const adapter = yield* makeAcpAdapterV2({
            instanceId,
            flavor: {
              driver: ACP_TEST_DRIVER,
              capabilities: AcpProviderCapabilitiesV2,
              restartRuntimeAfterInterrupt: true,
              terminateRuntimeProcessGroupOnInterrupt: true,
              makeRuntime: makeMockRuntime({
                childProcessSpawner,
                mockAgentPath,
                environment: { T3_ACP_EMIT_TOOL_CALLS: "1" },
                ownDetachedProcessGroup: true,
                processGroupPlatform: "win32",
                windowsProcessTreeTerminator: (pid) =>
                  Effect.sync(() => {
                    process.kill(pid, "SIGTERM");
                  }),
                wrapOutgoingResponse: (onOutgoingResponse) => (requestId) =>
                  Deferred.succeed(responseEnqueued, undefined).pipe(
                    Effect.andThen(Deferred.await(releaseResponseAcknowledgement)),
                    Effect.andThen(onOutgoingResponse(requestId)),
                  ),
              }),
            },
            selfInvocation,
          });
          const threadId = ThreadId.make(`thread-acp-immediate-permission-${name}`);
          const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
            runtimeMode: "full-access",
            interactionMode: "default",
            approvalPolicy: "never",
            cwd: process.cwd(),
            ...(sandboxPolicy === undefined ? {} : { sandboxPolicy }),
          });
          const modelSelection = { instanceId, model: "default" } as const;
          const runtime = yield* adapter.openSession({
            threadId,
            providerSessionId: ProviderSessionId.make(
              `provider-session-acp-immediate-permission-${name}`,
            ),
            modelSelection,
            runtimePolicy,
          });
          const providerThread = yield* runtime.ensureThread({
            threadId,
            modelSelection,
            runtimePolicy,
          });
          const turnFiber = yield* runtime
            .startTurn(
              makeTurnInput({
                threadId,
                providerThread,
                instanceId,
                runtimePolicy,
                now: yield* DateTime.now,
              }),
            )
            .pipe(Effect.forkDetach);
          yield* Deferred.await(responseEnqueued);
          const interruptFiber = yield* runtime
            .interruptTurn({
              providerThread,
              providerTurnId: idAllocator.derive.providerTurn({
                driver: ACP_TEST_DRIVER,
                nativeTurnId: acpScopedNativeId(instanceId, "mock-session-1:turn:1"),
              }),
              requestRuntimeRestart: true,
            })
            .pipe(Effect.forkScoped);
          yield* Effect.yieldNow;
          assert.isUndefined(interruptFiber.pollUnsafe());

          yield* Deferred.succeed(releaseResponseAcknowledgement, undefined);
          yield* Fiber.join(interruptFiber);
          yield* Fiber.interrupt(turnFiber).pipe(Effect.forkDetach);
        }).pipe(Effect.scoped);
      }
    }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  it.live("waits for immediate URL elicitation responses before hard teardown", () =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const path = yield* Path.Path;
      const selfInvocation = yield* resolveSelfInvocation();
      const mockAgentPath = yield* path.fromFileUrl(
        new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
      );
      const responseEnqueued = yield* Deferred.make<void>();
      const releaseResponseAcknowledgement = yield* Deferred.make<void>();
      const instanceId = ProviderInstanceId.make("acp-test-url-elicitation");
      const adapter = yield* makeAcpAdapterV2({
        instanceId,
        flavor: {
          driver: ACP_TEST_DRIVER,
          capabilities: AcpProviderCapabilitiesV2,
          restartRuntimeAfterInterrupt: true,
          terminateRuntimeProcessGroupOnInterrupt: true,
          makeRuntime: makeMockRuntime({
            childProcessSpawner,
            mockAgentPath,
            environment: { T3_ACP_EMIT_URL_ELICITATION: "1" },
            ownDetachedProcessGroup: true,
            processGroupPlatform: "win32",
            windowsProcessTreeTerminator: (pid) =>
              Effect.sync(() => {
                process.kill(pid, "SIGTERM");
              }),
            wrapOutgoingResponse: (onOutgoingResponse) => (requestId) =>
              Deferred.succeed(responseEnqueued, undefined).pipe(
                Effect.andThen(Deferred.await(releaseResponseAcknowledgement)),
                Effect.andThen(onOutgoingResponse(requestId)),
              ),
          }),
        },
        selfInvocation,
      });
      const threadId = ThreadId.make("thread-acp-immediate-url-elicitation");
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const modelSelection = { instanceId, model: "default" } as const;
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-acp-immediate-url-elicitation"),
        modelSelection,
        runtimePolicy,
      });
      const providerThread = yield* runtime.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy,
      });
      const turnFiber = yield* runtime
        .startTurn(
          makeTurnInput({
            threadId,
            providerThread,
            instanceId,
            runtimePolicy,
            now: yield* DateTime.now,
          }),
        )
        .pipe(Effect.forkDetach);
      yield* Deferred.await(responseEnqueued);
      const interruptFiber = yield* runtime
        .interruptTurn({
          providerThread,
          providerTurnId: idAllocator.derive.providerTurn({
            driver: ACP_TEST_DRIVER,
            nativeTurnId: acpScopedNativeId(instanceId, "mock-session-1:turn:1"),
          }),
          requestRuntimeRestart: true,
        })
        .pipe(Effect.forkScoped);
      yield* Effect.yieldNow;
      assert.isUndefined(interruptFiber.pollUnsafe());

      yield* Deferred.succeed(releaseResponseAcknowledgement, undefined);
      yield* Fiber.join(interruptFiber);
      yield* Fiber.interrupt(turnFiber).pipe(Effect.forkDetach);
    }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  it.live("bounds a missing immediate response acknowledgement before hard teardown", () =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const path = yield* Path.Path;
      const selfInvocation = yield* resolveSelfInvocation();
      const mockAgentPath = yield* path.fromFileUrl(
        new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
      );
      const responseEnqueued = yield* Deferred.make<void>();
      const releaseNativeHook = yield* Deferred.make<void>();
      const instanceId = ProviderInstanceId.make("acp-test-missing-response-ack");
      const adapter = yield* makeAcpAdapterV2({
        instanceId,
        flavor: {
          driver: ACP_TEST_DRIVER,
          capabilities: AcpProviderCapabilitiesV2,
          restartRuntimeAfterInterrupt: true,
          terminateRuntimeProcessGroupOnInterrupt: true,
          makeRuntime: makeMockRuntime({
            childProcessSpawner,
            mockAgentPath,
            environment: { T3_ACP_EMIT_TOOL_CALLS: "1" },
            ownDetachedProcessGroup: true,
            processGroupPlatform: "win32",
            windowsProcessTreeTerminator: (pid) =>
              Deferred.succeed(releaseNativeHook, undefined).pipe(
                Effect.andThen(
                  Effect.sync(() => {
                    process.kill(pid, "SIGTERM");
                  }),
                ),
              ),
            wrapOutgoingResponse: (onOutgoingResponse) => (requestId) =>
              Deferred.succeed(responseEnqueued, undefined).pipe(
                Effect.andThen(Deferred.await(releaseNativeHook)),
                Effect.andThen(onOutgoingResponse(requestId)),
              ),
          }),
        },
        selfInvocation,
      });
      const threadId = ThreadId.make("thread-acp-missing-response-ack");
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        approvalPolicy: "never",
        cwd: process.cwd(),
      });
      const modelSelection = { instanceId, model: "default" } as const;
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-acp-missing-response-ack"),
        modelSelection,
        runtimePolicy,
      });
      const providerThread = yield* runtime.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy,
      });
      const turnFiber = yield* runtime
        .startTurn(
          makeTurnInput({
            threadId,
            providerThread,
            instanceId,
            runtimePolicy,
            now: yield* DateTime.now,
          }),
        )
        .pipe(Effect.forkDetach);
      yield* Deferred.await(responseEnqueued);
      const startedAt = yield* Clock.currentTimeMillis;
      yield* runtime.interruptTurn({
        providerThread,
        providerTurnId: idAllocator.derive.providerTurn({
          driver: ACP_TEST_DRIVER,
          nativeTurnId: acpScopedNativeId(instanceId, "mock-session-1:turn:1"),
        }),
        requestRuntimeRestart: true,
      });
      assert.isAtLeast((yield* Clock.currentTimeMillis) - startedAt, 1_500);
      yield* Fiber.interrupt(turnFiber).pipe(Effect.forkDetach);
    }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  it.live("rejects an elicitation response when hard teardown wins admission", () =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const path = yield* Path.Path;
      const selfInvocation = yield* resolveSelfInvocation();
      const mockAgentPath = yield* path.fromFileUrl(
        new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
      );
      const teardownStarted = yield* Deferred.make<void>();
      const releaseTeardown = yield* Deferred.make<void>();
      const instanceId = ProviderInstanceId.make("acp-test");
      const adapter = yield* makeAcpAdapterV2({
        instanceId,
        flavor: {
          driver: ACP_TEST_DRIVER,
          capabilities: AcpProviderCapabilitiesV2,
          restartRuntimeAfterInterrupt: true,
          terminateRuntimeProcessGroupOnInterrupt: true,
          makeRuntime: makeMockRuntime({
            childProcessSpawner,
            mockAgentPath,
            environment: { T3_ACP_EMIT_ELICITATION: "1" },
            ownDetachedProcessGroup: true,
            processGroupPlatform: "win32",
            windowsProcessTreeTerminator: (pid) =>
              Deferred.succeed(teardownStarted, undefined).pipe(
                Effect.andThen(Deferred.await(releaseTeardown)),
                Effect.andThen(
                  Effect.sync(() => {
                    process.kill(pid, "SIGTERM");
                  }),
                ),
              ),
          }),
        },
        selfInvocation,
      });
      const threadId = ThreadId.make("thread-acp-teardown-wins-elicitation");
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "approval-required",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const modelSelection = { instanceId, model: "default" } as const;
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-acp-teardown-wins-elicitation"),
        modelSelection,
        runtimePolicy,
      });
      const providerThread = yield* runtime.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy,
      });
      yield* runtime.startTurn(
        makeTurnInput({
          threadId,
          providerThread,
          instanceId,
          runtimePolicy,
          now: yield* DateTime.now,
        }),
      );
      const pending = Option.getOrThrow(
        yield* runtime.events.pipe(
          Stream.filter(
            (event) =>
              event.type === "runtime_request.updated" && event.runtimeRequest.status === "pending",
          ),
          Stream.runHead,
        ),
      );
      if (
        pending.type !== "runtime_request.updated" ||
        pending.runtimeRequest.providerTurnId === null
      ) {
        return yield* Effect.die("Expected a pending elicitation request");
      }
      const interruptFiber = yield* runtime
        .interruptTurn({
          providerThread,
          providerTurnId: pending.runtimeRequest.providerTurnId,
          requestRuntimeRestart: true,
        })
        .pipe(Effect.forkScoped);
      yield* Deferred.await(teardownStarted);
      const responseFiber = yield* runtime
        .respondToRuntimeRequest({
          requestId: pending.runtimeRequest.id,
          answers: { approved: ["true"] },
        })
        .pipe(Effect.exit, Effect.forkScoped);
      yield* Effect.yieldNow;
      assert.isUndefined(responseFiber.pollUnsafe());

      yield* Deferred.succeed(releaseTeardown, undefined);
      yield* Fiber.join(interruptFiber);
      const responseExit = yield* Fiber.join(responseFiber);
      if (Exit.isSuccess(responseExit)) {
        assert.fail("teardown winning admission must reject the elicitation response");
      }
      assert.include(Cause.pretty(responseExit.cause), "No pending ACP runtime request");
    }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  it.effect("releases an ACP turn when cancellation times out", () =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const path = yield* Path.Path;
      const selfInvocation = yield* resolveSelfInvocation();
      const mockAgentPath = yield* path.fromFileUrl(
        new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
      );
      const instanceId = ProviderInstanceId.make("acp-test");
      const protocolEvents = yield* Queue.bounded<EffectAcpProtocol.AcpProtocolLogEvent>(256);
      const adapter = yield* makeAcpAdapterV2({
        instanceId,
        flavor: {
          driver: ACP_TEST_DRIVER,
          capabilities: AcpProviderCapabilitiesV2,
          makeRuntime: makeMockRuntime({
            childProcessSpawner,
            mockAgentPath,
            environment: { T3_ACP_PROMPT_DELAY_MS: "5000" },
            protocolEvents,
          }),
        },
        selfInvocation,
      });
      const threadId = ThreadId.make("thread-acp-cancel-timeout");
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const modelSelection = { instanceId, model: "default" } as const;
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-acp-cancel-timeout"),
        modelSelection,
        runtimePolicy,
      });
      const providerThread = yield* runtime.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy,
      });
      const now = yield* DateTime.now;
      const firstTurn = makeTurnInput({
        threadId,
        providerThread,
        instanceId,
        runtimePolicy,
        now,
      });
      yield* runtime.startTurn(firstTurn);
      yield* Stream.fromQueue(protocolEvents).pipe(
        Stream.filter(
          (event) =>
            event.direction === "outgoing" && rawProtocolMethod(event) === "session/prompt",
        ),
        Stream.runHead,
      );
      const providerTurnId = idAllocator.derive.providerTurn({
        driver: ACP_TEST_DRIVER,
        nativeTurnId: acpScopedNativeId(instanceId, "mock-session-1:turn:1"),
      });
      const interruptFiber = yield* runtime
        .interruptTurn({ providerThread, providerTurnId })
        .pipe(Effect.flip, Effect.forkScoped);
      yield* Stream.fromQueue(protocolEvents).pipe(
        Stream.filter(
          (event) =>
            event.direction === "outgoing" && rawProtocolMethod(event) === "session/cancel",
        ),
        Stream.runHead,
      );
      yield* TestClock.adjust("10 seconds");
      const interruptError = yield* Fiber.join(interruptFiber);
      assert.equal(interruptError._tag, "ProviderAdapterInterruptError");

      yield* runtime.startTurn(
        makeTurnInput({
          threadId,
          providerThread,
          instanceId,
          runtimePolicy,
          now,
          ordinal: 2,
        }),
      );
      yield* Stream.fromQueue(protocolEvents).pipe(
        Stream.filter(
          (event) =>
            event.direction === "outgoing" && rawProtocolMethod(event) === "session/prompt",
        ),
        Stream.runHead,
      );
    }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  it.live("treats a second hard Stop as success when the turn is already gone", () =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const path = yield* Path.Path;
      const selfInvocation = yield* resolveSelfInvocation();
      const mockAgentPath = yield* path.fromFileUrl(
        new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
      );
      const protocolEvents = yield* Queue.bounded<EffectAcpProtocol.AcpProtocolLogEvent>(256);
      const instanceId = ProviderInstanceId.make("acp-test");
      const adapter = yield* makeAcpAdapterV2({
        instanceId,
        flavor: {
          driver: ACP_TEST_DRIVER,
          capabilities: AcpProviderCapabilitiesV2,
          interruptPromptOnCancel: false,
          restartRuntimeAfterInterrupt: true,
          terminateRuntimeProcessGroupOnInterrupt: true,
          makeRuntime: makeMockRuntime({
            childProcessSpawner,
            mockAgentPath,
            ownDetachedProcessGroup: true,
            environment: { T3_ACP_HANG_PROMPT_FOREVER: "1" },
            protocolEvents,
          }),
        },
        selfInvocation,
      });
      const threadId = ThreadId.make("thread-acp-double-stop");
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const modelSelection = { instanceId, model: "default" } as const;
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-acp-double-stop"),
        modelSelection,
        runtimePolicy,
      });
      const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
      yield* runtime.events.pipe(
        Stream.runForEach((event) => Queue.offer(events, event)),
        Effect.forkScoped,
      );
      const providerThread = yield* runtime.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy,
      });
      const now = yield* DateTime.now;
      yield* runtime
        .startTurn(makeTurnInput({ threadId, providerThread, instanceId, runtimePolicy, now }))
        .pipe(Effect.forkScoped);
      yield* Stream.fromQueue(protocolEvents).pipe(
        Stream.filter(
          (event) =>
            event.direction === "outgoing" && rawProtocolMethod(event) === "session/prompt",
        ),
        Stream.runHead,
      );
      const providerTurnId = idAllocator.derive.providerTurn({
        driver: ACP_TEST_DRIVER,
        nativeTurnId: acpScopedNativeId(instanceId, "mock-session-1:turn:1"),
      });
      yield* runtime.interruptTurn({
        providerThread,
        providerTurnId,
        requestRuntimeRestart: true,
      });
      // Second durable interrupt after activeTurn is cleared must not fail.
      const second = yield* Effect.exit(
        runtime.interruptTurn({
          providerThread,
          providerTurnId,
          requestRuntimeRestart: true,
        }),
      );
      assert.isTrue(Exit.isSuccess(second), "duplicate hard Stop must be idempotent");
      let terminal: string | null = null;
      while (terminal === null) {
        const event = yield* Queue.take(events);
        if (event.type === "turn.terminal" && event.providerTurnId === providerTurnId) {
          terminal = event.status;
        }
      }
      assert.equal(terminal, "interrupted");
    }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  it.effect("finalizes a settled turn held open for background work when interrupted", () =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const path = yield* Path.Path;
      const selfInvocation = yield* resolveSelfInvocation();
      const mockAgentPath = yield* path.fromFileUrl(
        new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
      );
      const instanceId = ProviderInstanceId.make("acp-test");
      const promptSettled = yield* Deferred.make<void>();
      const adapter = yield* makeAcpAdapterV2({
        testHooks: {
          afterPromptSettledWithBackgroundWork: () =>
            Deferred.succeed(promptSettled, undefined).pipe(Effect.asVoid),
        },
        instanceId,
        flavor: {
          driver: ACP_TEST_DRIVER,
          capabilities: AcpProviderCapabilitiesV2,
          deferFinalizeForBackgroundWork: true,
          extractSubagentUpdate: (toolCall) =>
            toolCall.toolCallId === "tool-call-generic-1"
              ? {
                  nativeTaskId: "task-generic-1",
                  prompt: "background subagent",
                  title: "background subagent",
                  model: null,
                  status: "running",
                  childSessionId: null,
                  result: null,
                }
              : undefined,
          makeRuntime: makeMockRuntime({
            childProcessSpawner,
            mockAgentPath,
            environment: { T3_ACP_EMIT_GENERIC_TOOL_PLACEHOLDERS: "1" },
          }),
        },
        selfInvocation,
      });
      const threadId = ThreadId.make("thread-acp-interrupt-background-hold");
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const modelSelection = { instanceId, model: "default" } as const;
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-acp-interrupt-background"),
        modelSelection,
        runtimePolicy,
      });
      const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
      yield* runtime.events.pipe(
        Stream.runForEach((event) => Queue.offer(events, event)),
        Effect.forkScoped,
      );
      const providerThread = yield* runtime.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy,
      });
      const now = yield* DateTime.now;
      yield* runtime.startTurn(
        makeTurnInput({ threadId, providerThread, instanceId, runtimePolicy, now }),
      );
      // The still-running subagent defers finalize after session/prompt returns.
      yield* Deferred.await(promptSettled);

      const providerTurnId = idAllocator.derive.providerTurn({
        driver: ACP_TEST_DRIVER,
        nativeTurnId: acpScopedNativeId(instanceId, "mock-session-1:turn:1"),
      });
      yield* runtime.interruptTurn({ providerThread, providerTurnId });

      let terminalStatus: string | null = null;
      while (terminalStatus === null) {
        const event = yield* Queue.take(events);
        if (event.type === "turn.terminal" && event.providerTurnId === providerTurnId) {
          terminalStatus = event.status;
        }
      }
      assert.equal(terminalStatus, "interrupted");
    }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  it.effect("fails a settled turn and its background work when the ACP runtime terminates", () =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const path = yield* Path.Path;
      const selfInvocation = yield* resolveSelfInvocation();
      const mockAgentPath = yield* path.fromFileUrl(
        new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
      );
      const instanceId = ProviderInstanceId.make("acp-test");
      const promptSettled = yield* Deferred.make<void>();
      const runtimeInputs: AcpAdapterV2RuntimeInput[] = [];
      const baseMakeRuntime = makeMockRuntime({
        childProcessSpawner,
        mockAgentPath,
        environment: { T3_ACP_EMIT_GENERIC_TOOL_PLACEHOLDERS: "1" },
      });
      const adapter = yield* makeAcpAdapterV2({
        testHooks: {
          afterPromptSettledWithBackgroundWork: () =>
            Deferred.succeed(promptSettled, undefined).pipe(Effect.asVoid),
        },
        instanceId,
        flavor: {
          driver: ACP_TEST_DRIVER,
          capabilities: AcpProviderCapabilitiesV2,
          deferFinalizeForBackgroundWork: true,
          extractSubagentUpdate: (toolCall) =>
            toolCall.toolCallId === "tool-call-generic-1"
              ? {
                  nativeTaskId: "task-generic-1",
                  prompt: "background subagent",
                  title: "background subagent",
                  model: null,
                  status: "running",
                  childSessionId: null,
                  result: null,
                }
              : undefined,
          makeRuntime: (runtimeInput) => {
            runtimeInputs.push(runtimeInput);
            return baseMakeRuntime(runtimeInput);
          },
        },
        selfInvocation,
      });
      const threadId = ThreadId.make("thread-acp-runtime-termination");
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const modelSelection = { instanceId, model: "default" } as const;
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-acp-runtime-termination"),
        modelSelection,
        runtimePolicy,
      });
      const events: ProviderAdapter.ProviderAdapterV2Event[] = [];
      const eventFiber = yield* runtime.events.pipe(
        Stream.runForEach((event) => Effect.sync(() => void events.push(event))),
        Effect.exit,
        Effect.forkChild({ startImmediately: true }),
      );
      const providerThread = yield* runtime.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy,
      });
      const now = yield* DateTime.now;
      yield* runtime.startTurn(
        makeTurnInput({ threadId, providerThread, instanceId, runtimePolicy, now }),
      );
      // The still-running subagent defers finalize after session/prompt returns.
      yield* Deferred.await(promptSettled);

      const error = new EffectAcpErrors.AcpProcessExitedError({ code: 19 });
      yield* runtimeInputs[0]!.onTermination(error);
      yield* Effect.yieldNow;
      const terminals = events.filter((event) => event.type === "turn.terminal");
      assert.lengthOf(terminals, 1);
      assert.equal(terminals[0]?.status, "failed");
      const subagentUpdates = events.filter((event) => event.type === "subagent.updated");
      assert.equal(subagentUpdates.at(-1)?.subagent.status, "failed");
      const toolUpdates = events.filter((event) => event.type === "turn_item.updated");
      assert.equal(toolUpdates.at(-1)?.turnItem.status, "failed");
      const eventExit = eventFiber.pollUnsafe();
      assert.isDefined(eventExit, "the adapter event stream must terminate");
      if (eventExit !== undefined && Exit.isSuccess(eventExit)) {
        assert.isTrue(Exit.isFailure(eventExit.value));
      }
    }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  it.effect(
    "carries a live subagent lineage across an interrupt so the next turn can complete it",
    () =>
      Effect.gen(function* () {
        const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const path = yield* Path.Path;
        const selfInvocation = yield* resolveSelfInvocation();
        const mockAgentPath = yield* path.fromFileUrl(
          new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
        );
        const instanceId = ProviderInstanceId.make("acp-test");
        let subagentPhase: "spawn" | "complete" = "spawn";
        const promptSettled = yield* Deferred.make<void>();
        const adapter = yield* makeAcpAdapterV2({
          testHooks: {
            afterPromptSettledWithBackgroundWork: () =>
              Deferred.succeed(promptSettled, undefined).pipe(Effect.asVoid),
          },
          instanceId,
          flavor: {
            driver: ACP_TEST_DRIVER,
            capabilities: AcpProviderCapabilitiesV2,
            deferFinalizeForBackgroundWork: true,
            extractSubagentUpdate: (toolCall) =>
              toolCall.toolCallId !== "tool-call-generic-1"
                ? undefined
                : subagentPhase === "spawn"
                  ? {
                      nativeTaskId: "task-generic-1",
                      prompt: "background subagent",
                      title: "background subagent",
                      model: null,
                      status: "running",
                      childSessionId: null,
                      result: null,
                    }
                  : // Hydration-only shape (empty prompt, null title): without a
                    // carried-over lineage this update is dropped and the item
                    // stays running forever.
                    {
                      nativeTaskId: "task-generic-1",
                      prompt: "",
                      title: null,
                      model: null,
                      status: "completed",
                      childSessionId: null,
                      result: "SUB_DONE",
                    },
            makeRuntime: makeMockRuntime({
              childProcessSpawner,
              mockAgentPath,
              environment: { T3_ACP_EMIT_GENERIC_TOOL_PLACEHOLDERS: "1" },
            }),
          },
          selfInvocation,
        });
        const threadId = ThreadId.make("thread-acp-subagent-carryover");
        const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: process.cwd(),
        });
        const modelSelection = { instanceId, model: "default" } as const;
        const runtime = yield* adapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make("provider-session-acp-subagent-carryover"),
          modelSelection,
          runtimePolicy,
        });
        const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
        yield* runtime.events.pipe(
          Stream.runForEach((event) => Queue.offer(events, event)),
          Effect.forkScoped,
        );
        const providerThread = yield* runtime.ensureThread({
          threadId,
          modelSelection,
          runtimePolicy,
        });
        const now = yield* DateTime.now;
        yield* runtime.startTurn(
          makeTurnInput({ threadId, providerThread, instanceId, runtimePolicy, now }),
        );
        yield* Deferred.await(promptSettled);

        const firstProviderTurnId = idAllocator.derive.providerTurn({
          driver: ACP_TEST_DRIVER,
          nativeTurnId: acpScopedNativeId(instanceId, "mock-session-1:turn:1"),
        });
        yield* runtime.interruptTurn({ providerThread, providerTurnId: firstProviderTurnId });

        let subagentTurnItemId: string | null = null;
        let firstTerminalStatus: string | null = null;
        while (firstTerminalStatus === null) {
          const event = yield* Queue.take(events);
          if (event.type === "turn_item.updated" && event.turnItem.type === "subagent") {
            subagentTurnItemId = event.turnItem.id;
          }
          if (event.type === "turn.terminal" && event.providerTurnId === firstProviderTurnId) {
            firstTerminalStatus = event.status;
          }
        }
        assert.equal(firstTerminalStatus, "interrupted");
        assert.notEqual(subagentTurnItemId, null);

        subagentPhase = "complete";
        const secondNow = yield* DateTime.now;
        yield* runtime.startTurn(
          makeTurnInput({
            threadId,
            providerThread,
            instanceId,
            runtimePolicy,
            now: secondNow,
            ordinal: 2,
          }),
        );
        const secondProviderTurnId = idAllocator.derive.providerTurn({
          driver: ACP_TEST_DRIVER,
          nativeTurnId: acpScopedNativeId(instanceId, "mock-session-1:turn:2"),
        });
        let carriedItemStatus: string | null = null;
        let secondTerminalStatus: string | null = null;
        while (secondTerminalStatus === null) {
          const event = yield* Queue.take(events);
          if (
            event.type === "turn_item.updated" &&
            event.turnItem.type === "subagent" &&
            event.turnItem.id === subagentTurnItemId
          ) {
            carriedItemStatus = event.turnItem.status;
          }
          if (event.type === "turn.terminal" && event.providerTurnId === secondProviderTurnId) {
            secondTerminalStatus = event.status;
          }
        }
        assert.equal(carriedItemStatus, "completed");
        assert.equal(secondTerminalStatus, "completed");
      }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  it.effect(
    "pins hasPendingBackgroundWork while carryover holds a live subagent after root settle",
    () =>
      Effect.gen(function* () {
        const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const path = yield* Path.Path;
        const selfInvocation = yield* resolveSelfInvocation();
        const mockAgentPath = yield* path.fromFileUrl(
          new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
        );
        const instanceId = ProviderInstanceId.make("acp-test");
        let subagentPhase: "spawn" | "complete" = "spawn";
        const promptSettled = yield* Deferred.make<void>();
        const adapter = yield* makeAcpAdapterV2({
          testHooks: {
            afterPromptSettledWithBackgroundWork: () =>
              Deferred.succeed(promptSettled, undefined).pipe(Effect.asVoid),
          },
          instanceId,
          flavor: {
            driver: ACP_TEST_DRIVER,
            capabilities: AcpProviderCapabilitiesV2,
            deferFinalizeForBackgroundWork: true,
            enablePostSettleContinuation: true,
            extractSubagentUpdate: (toolCall) =>
              toolCall.toolCallId !== "tool-call-generic-1"
                ? undefined
                : subagentPhase === "spawn"
                  ? {
                      nativeTaskId: "task-generic-1",
                      prompt: "background subagent",
                      title: "background subagent",
                      model: null,
                      status: "running",
                      childSessionId: null,
                      result: null,
                    }
                  : {
                      nativeTaskId: "task-generic-1",
                      prompt: "",
                      title: null,
                      model: null,
                      status: "completed",
                      childSessionId: null,
                      result: "SUB_DONE",
                    },
            makeRuntime: makeMockRuntime({
              childProcessSpawner,
              mockAgentPath,
              environment: { T3_ACP_EMIT_GENERIC_TOOL_PLACEHOLDERS: "1" },
            }),
          },
          selfInvocation,
          continuationRequests: { offer: () => Effect.void },
        });
        const threadId = ThreadId.make("thread-acp-carryover-pending-pin");
        const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: process.cwd(),
        });
        const modelSelection = { instanceId, model: "default" } as const;
        const runtime = yield* adapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make("provider-session-acp-carryover-pending-pin"),
          modelSelection,
          runtimePolicy,
        });
        if (runtime.hasPendingBackgroundWork === undefined) {
          return yield* Effect.die(
            "ACP runtime must expose hasPendingBackgroundWork when post-settle continuation is enabled.",
          );
        }
        const hasPendingBackgroundWork = runtime.hasPendingBackgroundWork;
        const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
        yield* runtime.events.pipe(
          Stream.runForEach((event) => Queue.offer(events, event)),
          Effect.forkScoped,
        );
        const providerThread = yield* runtime.ensureThread({
          threadId,
          modelSelection,
          runtimePolicy,
        });
        const now = yield* DateTime.now;
        yield* runtime.startTurn(
          makeTurnInput({ threadId, providerThread, instanceId, runtimePolicy, now }),
        );
        yield* Deferred.await(promptSettled);

        const firstProviderTurnId = idAllocator.derive.providerTurn({
          driver: ACP_TEST_DRIVER,
          nativeTurnId: acpScopedNativeId(instanceId, "mock-session-1:turn:1"),
        });
        yield* runtime.interruptTurn({ providerThread, providerTurnId: firstProviderTurnId });

        let firstTerminalStatus: string | null = null;
        while (firstTerminalStatus === null) {
          const event = yield* Queue.take(events);
          if (event.type === "turn.terminal" && event.providerTurnId === firstProviderTurnId) {
            firstTerminalStatus = event.status;
          }
        }
        assert.equal(firstTerminalStatus, "interrupted");
        // Root settled with a live projected subagent in carryover: pin idle release.
        assert.isTrue(
          yield* hasPendingBackgroundWork,
          "carryover live subagent must pin hasPendingBackgroundWork after root settle",
        );

        subagentPhase = "complete";
        const secondNow = yield* DateTime.now;
        yield* runtime.startTurn(
          makeTurnInput({
            threadId,
            providerThread,
            instanceId,
            runtimePolicy,
            now: secondNow,
            ordinal: 2,
          }),
        );
        const secondProviderTurnId = idAllocator.derive.providerTurn({
          driver: ACP_TEST_DRIVER,
          nativeTurnId: acpScopedNativeId(instanceId, "mock-session-1:turn:2"),
        });
        let secondTerminalStatus: string | null = null;
        while (secondTerminalStatus === null) {
          const event = yield* Queue.take(events);
          if (event.type === "turn.terminal" && event.providerTurnId === secondProviderTurnId) {
            secondTerminalStatus = event.status;
          }
        }
        assert.equal(secondTerminalStatus, "completed");
        // Carryover is consumed into the next turn and terminalized; pin clears.
        assert.isFalse(
          yield* hasPendingBackgroundWork,
          "hasPendingBackgroundWork must clear after carryover subagent terminals",
        );
      }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  it.effect("handles a child terminal after carryover rehydrate", () =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const path = yield* Path.Path;
      const selfInvocation = yield* resolveSelfInvocation();
      const mockAgentPath = yield* path.fromFileUrl(
        new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
      );
      const secondPromptWireReturned = yield* Deferred.make<void>();
      const releaseSecondPromptCompletion = yield* Deferred.make<void>();
      const instanceId = ProviderInstanceId.make("acp-test");
      const childSessionId = "mock-child-session-active-carryover";
      let promptCount = 0;
      let subagentPhase: "spawn" | "complete" = "spawn";
      type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
      let sessionUpdateHandler: Parameters<RuntimeService["handleSessionUpdate"]>[0] | undefined;
      const promptSettled = yield* Deferred.make<void>();
      const adapter = yield* makeAcpAdapterV2({
        testHooks: {
          afterPromptSettledWithBackgroundWork: () =>
            Deferred.succeed(promptSettled, undefined).pipe(Effect.asVoid),
        },
        instanceId,
        flavor: {
          driver: ACP_TEST_DRIVER,
          capabilities: AcpProviderCapabilitiesV2,
          deferFinalizeForBackgroundWork: true,
          enablePostSettleContinuation: true,
          extractSubagentUpdate: (toolCall) =>
            toolCall.toolCallId !== "tool-call-generic-1"
              ? undefined
              : subagentPhase === "spawn"
                ? {
                    nativeTaskId: "task-generic-1",
                    prompt: "background subagent",
                    title: "background subagent",
                    model: null,
                    status: "running",
                    childSessionId,
                    result: null,
                  }
                : {
                    nativeTaskId: "task-generic-1",
                    prompt: "",
                    title: null,
                    model: null,
                    status: "completed",
                    childSessionId,
                    result: "SUB_DONE",
                  },
          makeRuntime: makeMockRuntime({
            childProcessSpawner,
            mockAgentPath,
            environment: { T3_ACP_EMIT_GENERIC_TOOL_PLACEHOLDERS: "1" },
            wrapRuntime: (runtime) => ({
              ...runtime,
              handleSessionUpdate: (handler) =>
                Effect.sync(() => {
                  sessionUpdateHandler = handler;
                }).pipe(Effect.andThen(runtime.handleSessionUpdate(handler))),
              prompt: (payload) =>
                Effect.gen(function* () {
                  const currentPrompt = ++promptCount;
                  const result = yield* runtime.prompt(payload);
                  if (currentPrompt === 2) {
                    yield* Deferred.succeed(secondPromptWireReturned, undefined);
                    yield* Deferred.await(releaseSecondPromptCompletion);
                  }
                  return result;
                }),
            }),
          }),
        },
        selfInvocation,
        continuationRequests: { offer: () => Effect.void },
      });
      const threadId = ThreadId.make("thread-acp-active-carryover-pending-pin");
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const modelSelection = { instanceId, model: "default" } as const;
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make(
          "provider-session-acp-active-carryover-pending-pin",
        ),
        modelSelection,
        runtimePolicy,
      });
      if (runtime.hasPendingBackgroundWork === undefined) {
        return yield* Effect.die(
          "ACP runtime must expose hasPendingBackgroundWork when post-settle continuation is enabled.",
        );
      }
      const hasPendingBackgroundWork = runtime.hasPendingBackgroundWork;
      const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
      yield* runtime.events.pipe(
        Stream.runForEach((event) => Queue.offer(events, event)),
        Effect.forkScoped,
      );
      const providerThread = yield* runtime.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy,
      });
      const now = yield* DateTime.now;
      yield* runtime.startTurn(
        makeTurnInput({ threadId, providerThread, instanceId, runtimePolicy, now }),
      );
      yield* Deferred.await(promptSettled);

      const firstProviderTurnId = idAllocator.derive.providerTurn({
        driver: ACP_TEST_DRIVER,
        nativeTurnId: acpScopedNativeId(instanceId, "mock-session-1:turn:1"),
      });
      yield* runtime.interruptTurn({ providerThread, providerTurnId: firstProviderTurnId });

      let firstTerminalStatus: string | null = null;
      while (firstTerminalStatus === null) {
        const event = yield* Queue.take(events);
        if (event.type === "turn.terminal" && event.providerTurnId === firstProviderTurnId) {
          firstTerminalStatus = event.status;
        }
      }
      assert.equal(firstTerminalStatus, "interrupted");
      assert.isTrue(yield* hasPendingBackgroundWork);
      assert.isDefined(sessionUpdateHandler, "session update handler must be wired");

      const secondNow = yield* DateTime.now;
      const secondTurnFiber = yield* runtime
        .startTurn(
          makeTurnInput({
            threadId,
            providerThread,
            instanceId,
            runtimePolicy,
            now: secondNow,
            ordinal: 2,
          }),
        )
        .pipe(Effect.forkScoped);
      yield* Deferred.await(secondPromptWireReturned);
      assert.isTrue(
        yield* hasPendingBackgroundWork,
        "rehydrated live subagent must pin from activeTurn",
      );
      while (Option.isSome(yield* Queue.poll(events))) {
        // Discard setup events so the assertions below cover only child-session
        // tool traffic after rehydration.
      }

      subagentPhase = "complete";
      yield* sessionUpdateHandler!({
        sessionId: childSessionId,
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "tool-call-generic-1",
          title: "background subagent",
          kind: "other",
          status: "completed",
          rawOutput: { content: "SUB_DONE" },
        },
      });
      // Duplicate terminal replay is harmless, and an older running frame cannot
      // resurrect the completed lineage.
      yield* sessionUpdateHandler!({
        sessionId: childSessionId,
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "tool-call-generic-1",
          title: "background subagent",
          kind: "other",
          status: "completed",
          rawOutput: { content: "SUB_DONE" },
        },
      });
      subagentPhase = "spawn";
      yield* sessionUpdateHandler!({
        sessionId: childSessionId,
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "tool-call-generic-1",
          title: "background subagent",
          kind: "other",
          status: "in_progress",
          rawOutput: {},
        },
      });
      yield* Effect.yieldNow;
      yield* Effect.yieldNow;
      assert.isFalse(
        yield* hasPendingBackgroundWork,
        "active-turn pin must clear after the child-session terminal is projected",
      );
      let completedSubagentUpdates = 0;
      let resurrectedSubagentUpdates = 0;
      let normalChildToolUpdates = 0;
      let polled = yield* Queue.poll(events);
      while (Option.isSome(polled)) {
        const event = polled.value;
        if (event.type === "turn_item.updated") {
          if (event.turnItem.type === "subagent") {
            if (event.turnItem.status === "completed") {
              completedSubagentUpdates += 1;
            }
            if (
              event.turnItem.status === "running" &&
              event.turnItem.nativeItemRef?.nativeId === "task-generic-1"
            ) {
              resurrectedSubagentUpdates += 1;
            }
          } else if (event.turnItem.nativeItemRef?.nativeId === "tool-call-generic-1") {
            normalChildToolUpdates += 1;
          }
        }
        polled = yield* Queue.poll(events);
      }
      assert.equal(completedSubagentUpdates, 1);
      assert.equal(resurrectedSubagentUpdates, 0);
      assert.equal(normalChildToolUpdates, 0);

      yield* Deferred.succeed(releaseSecondPromptCompletion, undefined);
      yield* Fiber.join(secondTurnFiber);
    }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  it.effect(
    "projects a child terminal in the completed-root finalization window exactly once",
    () =>
      Effect.gen(function* () {
        const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const path = yield* Path.Path;
        const selfInvocation = yield* resolveSelfInvocation();
        const mockAgentPath = yield* path.fromFileUrl(
          new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
        );
        const baseClock = yield* Clock.Clock;
        const finalizationClockRead = yield* Deferred.make<void>();
        const releaseFinalizationClockRead = yield* Deferred.make<void>();
        let blockNextClockRead = false;
        const blockingClock: Clock.Clock = {
          ...baseClock,
          currentTimeMillis: Effect.suspend(() => {
            if (!blockNextClockRead) return baseClock.currentTimeMillis;
            blockNextClockRead = false;
            return Deferred.succeed(finalizationClockRead, undefined).pipe(
              Effect.andThen(Deferred.await(releaseFinalizationClockRead)),
              Effect.andThen(baseClock.currentTimeMillis),
            );
          }),
        };
        yield* Effect.gen(function* () {
          const instanceId = ProviderInstanceId.make("acp-test");
          const firstChildSessionId = "mock-child-session-finalize-window-first";
          const secondChildSessionId = "mock-child-session-finalize-window-second";
          let firstSubagentStatus: "running" | "completed" = "running";
          // Keep the pending-work pin without blocking the deferred-finalize
          // timer, so the test can stop inside finalizeTurn deterministically.
          let secondSubagentStatus: "waiting" | "completed" = "waiting";
          type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
          let sessionUpdateHandler:
            | Parameters<RuntimeService["handleSessionUpdate"]>[0]
            | undefined;
          const promptSettled = yield* Deferred.make<void>();
          const adapter = yield* makeAcpAdapterV2({
            testHooks: {
              afterPromptSettledWithBackgroundWork: () =>
                Deferred.succeed(promptSettled, undefined).pipe(Effect.asVoid),
            },
            instanceId,
            flavor: {
              driver: ACP_TEST_DRIVER,
              capabilities: AcpProviderCapabilitiesV2,
              deferFinalizeForBackgroundWork: true,
              enablePostSettleContinuation: true,
              extractSubagentUpdate: (toolCall) => {
                if (toolCall.toolCallId === "tool-call-generic-1") {
                  return {
                    nativeTaskId: "task-finalize-window-first",
                    prompt: "first background subagent",
                    title: "first background subagent",
                    model: null,
                    status: firstSubagentStatus,
                    childSessionId: firstChildSessionId,
                    result: firstSubagentStatus === "completed" ? "FIRST_DONE" : null,
                    suppressNormalTool: true,
                  };
                }
                if (toolCall.toolCallId === "tool-call-generic-2") {
                  return {
                    nativeTaskId: "task-finalize-window-second",
                    prompt: "second background subagent",
                    title: "second background subagent",
                    model: null,
                    status: secondSubagentStatus,
                    childSessionId: secondChildSessionId,
                    result: secondSubagentStatus === "completed" ? "SECOND_DONE" : null,
                    suppressNormalTool: true,
                  } as AcpAdapterV2SubagentUpdate;
                }
                return undefined;
              },
              makeRuntime: makeMockRuntime({
                childProcessSpawner,
                mockAgentPath,
                environment: { T3_ACP_EMIT_GENERIC_TOOL_PLACEHOLDERS: "1" },
                wrapRuntime: (runtime) => ({
                  ...runtime,
                  handleSessionUpdate: (handler) =>
                    Effect.sync(() => {
                      sessionUpdateHandler = handler;
                    }).pipe(Effect.andThen(runtime.handleSessionUpdate(handler))),
                }),
              }),
            },
            selfInvocation,
            continuationRequests: { offer: () => Effect.void },
          });
          const threadId = ThreadId.make("thread-acp-subagent-finalize-window");
          const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
            runtimeMode: "full-access",
            interactionMode: "default",
            cwd: process.cwd(),
          });
          const modelSelection = { instanceId, model: "default" } as const;
          const runtime = yield* adapter.openSession({
            threadId,
            providerSessionId: ProviderSessionId.make(
              "provider-session-acp-subagent-finalize-window",
            ),
            modelSelection,
            runtimePolicy,
          });
          if (runtime.hasPendingBackgroundWork === undefined) {
            return yield* Effect.die(
              "ACP runtime must expose hasPendingBackgroundWork when post-settle continuation is enabled.",
            );
          }
          const hasPendingBackgroundWork = runtime.hasPendingBackgroundWork;
          const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
          yield* runtime.events.pipe(
            Stream.runForEach((event) => Queue.offer(events, event)),
            Effect.forkScoped,
          );
          const providerThread = yield* runtime.ensureThread({
            threadId,
            modelSelection,
            runtimePolicy,
          });
          const now = yield* DateTime.now;
          yield* runtime.startTurn(
            makeTurnInput({ threadId, providerThread, instanceId, runtimePolicy, now }),
          );
          yield* Deferred.await(promptSettled);
          yield* TestClock.adjust("1 second");
          assert.isDefined(sessionUpdateHandler, "session update handler must be wired");

          firstSubagentStatus = "completed";
          yield* sessionUpdateHandler!({
            sessionId: "mock-session-1",
            update: {
              sessionUpdate: "tool_call_update",
              toolCallId: "tool-call-generic-1",
              title: "first background subagent",
              kind: "other",
              status: "completed",
              rawOutput: { content: "FIRST_DONE" },
            },
          }).pipe(Effect.provideService(Clock.Clock, blockingClock));
          for (let attempt = 0; attempt < 10; attempt += 1) {
            yield* Effect.yieldNow;
          }

          yield* sessionUpdateHandler!({
            sessionId: "mock-session-1",
            update: {
              sessionUpdate: "tool_call_update",
              toolCallId: "tool-call-generic-2",
              title: "second background subagent",
              kind: "other",
              status: "in_progress",
              rawOutput: {},
            },
          });
          assert.isTrue(yield* hasPendingBackgroundWork);

          while (Option.isSome(yield* Queue.poll(events))) {
            // Discard setup and first-subagent events.
          }

          blockNextClockRead = true;
          const adjustFiber = yield* TestClock.adjust("3 seconds").pipe(Effect.forkScoped);
          yield* Deferred.await(finalizationClockRead);
          secondSubagentStatus = "completed";
          yield* sessionUpdateHandler!({
            sessionId: secondChildSessionId,
            update: {
              sessionUpdate: "tool_call_update",
              toolCallId: "tool-call-generic-2",
              title: "second background subagent",
              kind: "other",
              status: "completed",
              rawOutput: { content: "SECOND_DONE" },
            },
          });
          yield* Deferred.succeed(releaseFinalizationClockRead, undefined);
          yield* Fiber.join(adjustFiber);
          yield* Effect.yieldNow;
          yield* Effect.yieldNow;

          const providerTurnId = idAllocator.derive.providerTurn({
            driver: ACP_TEST_DRIVER,
            nativeTurnId: acpScopedNativeId(instanceId, "mock-session-1:turn:1"),
          });
          let completedSubagentUpdates = 0;
          let rootTerminalStatus: string | null = null;
          let polled = yield* Queue.poll(events);
          while (Option.isSome(polled)) {
            const event = polled.value;
            if (
              event.type === "turn_item.updated" &&
              event.turnItem.type === "subagent" &&
              event.turnItem.nativeItemRef?.nativeId === "task-finalize-window-second" &&
              event.turnItem.status === "completed"
            ) {
              completedSubagentUpdates += 1;
            }
            if (event.type === "turn.terminal" && event.providerTurnId === providerTurnId) {
              rootTerminalStatus = event.status;
            }
            polled = yield* Queue.poll(events);
          }
          assert.equal(rootTerminalStatus, "completed");
          assert.equal(completedSubagentUpdates, 1);
          assert.isFalse(
            yield* hasPendingBackgroundWork,
            "finalize-window terminal must clear the carryover pin",
          );
        }).pipe(Effect.provideService(Clock.Clock, blockingClock));
      }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  it.effect(
    "defers an interrupted pending-spawn carryover terminal until the next observable attach",
    () =>
      Effect.gen(function* () {
        const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const path = yield* Path.Path;
        const selfInvocation = yield* resolveSelfInvocation();
        const mockAgentPath = yield* path.fromFileUrl(
          new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
        );
        const protocolEvents = yield* Queue.bounded<EffectAcpProtocol.AcpProtocolLogEvent>(256);
        const continuationRequests: Array<ProviderContinuationRequests.ProviderContinuationRequest> =
          [];
        const promptSettled = yield* Deferred.make<void>();
        const instanceId = ProviderInstanceId.make("acp-test");
        const childSessionId = "mock-child-session-post-settle";
        let subagentPhase: "spawn" | "complete" = "spawn";
        type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
        let sessionUpdateHandler: Parameters<RuntimeService["handleSessionUpdate"]>[0] | undefined;
        const adapter = yield* makeAcpAdapterV2({
          testHooks: {
            afterPromptSettledWithBackgroundWork: () =>
              Deferred.succeed(promptSettled, undefined).pipe(Effect.asVoid),
          },
          instanceId,
          flavor: {
            driver: ACP_TEST_DRIVER,
            capabilities: AcpProviderCapabilitiesV2,
            deferFinalizeForBackgroundWork: true,
            enablePostSettleContinuation: true,
            extractSubagentUpdate: (toolCall) =>
              toolCall.toolCallId !== "tool-call-generic-1"
                ? undefined
                : subagentPhase === "spawn"
                  ? {
                      nativeTaskId: "task-generic-1",
                      prompt: "background subagent",
                      title: "background subagent",
                      model: null,
                      status: "pending",
                      childSessionId,
                      result: null,
                    }
                  : {
                      nativeTaskId: "task-generic-1",
                      prompt: "",
                      title: null,
                      model: null,
                      status: "completed",
                      childSessionId,
                      result: "SUB_DONE",
                    },
            makeRuntime: makeMockRuntime({
              childProcessSpawner,
              mockAgentPath,
              environment: { T3_ACP_EMIT_GENERIC_TOOL_PLACEHOLDERS: "1" },
              protocolEvents,
              wrapRuntime: (runtime) => ({
                ...runtime,
                handleSessionUpdate: (handler) =>
                  Effect.sync(() => {
                    sessionUpdateHandler = handler;
                  }).pipe(Effect.andThen(runtime.handleSessionUpdate(handler))),
              }),
            }),
          },
          selfInvocation,
          continuationRequests: {
            offer: (request) =>
              Effect.sync(() => {
                continuationRequests.push(request);
              }),
          },
        });
        const threadId = ThreadId.make("thread-acp-carryover-child-session-post-settle");
        const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: process.cwd(),
        });
        const modelSelection = { instanceId, model: "default" } as const;
        const runtime = yield* adapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make(
            "provider-session-acp-carryover-child-session-post-settle",
          ),
          modelSelection,
          runtimePolicy,
        });
        if (runtime.hasPendingBackgroundWork === undefined) {
          return yield* Effect.die(
            "ACP runtime must expose hasPendingBackgroundWork when post-settle continuation is enabled.",
          );
        }
        const hasPendingBackgroundWork = runtime.hasPendingBackgroundWork;
        const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
        yield* runtime.events.pipe(
          Stream.runForEach((event) => Queue.offer(events, event)),
          Effect.forkScoped,
        );
        const providerThread = yield* runtime.ensureThread({
          threadId,
          modelSelection,
          runtimePolicy,
        });
        const now = yield* DateTime.now;
        yield* runtime.startTurn(
          makeTurnInput({ threadId, providerThread, instanceId, runtimePolicy, now }),
        );
        yield* Deferred.await(promptSettled);

        const firstProviderTurnId = idAllocator.derive.providerTurn({
          driver: ACP_TEST_DRIVER,
          nativeTurnId: acpScopedNativeId(instanceId, "mock-session-1:turn:1"),
        });
        yield* runtime.interruptTurn({ providerThread, providerTurnId: firstProviderTurnId });

        let firstTerminalStatus: string | null = null;
        while (firstTerminalStatus === null) {
          const event = yield* Queue.take(events);
          if (event.type === "turn.terminal" && event.providerTurnId === firstProviderTurnId) {
            firstTerminalStatus = event.status;
          }
        }
        assert.equal(firstTerminalStatus, "interrupted");
        assert.isTrue(
          yield* hasPendingBackgroundWork,
          "carryover live subagent must pin hasPendingBackgroundWork after root settle",
        );
        assert.isDefined(sessionUpdateHandler, "session update handler must be wired");

        // The interrupted root's subscription is already closed in execution
        // service, so the adapter must retain this terminal without claiming it
        // reached the projection.
        subagentPhase = "complete";
        yield* sessionUpdateHandler!({
          sessionId: childSessionId,
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: "tool-call-generic-1",
            title: "background subagent",
            kind: "other",
            status: "completed",
            rawOutput: { content: "SUB_DONE" },
          },
        });
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;
        let completedBeforeAttach = 0;
        let polled = yield* Queue.poll(events);
        while (Option.isSome(polled)) {
          const event = polled.value;
          if (
            event.type === "turn_item.updated" &&
            event.turnItem.type === "subagent" &&
            event.turnItem.status === "completed"
          ) {
            completedBeforeAttach += 1;
          }
          polled = yield* Queue.poll(events);
        }
        assert.equal(
          completedBeforeAttach,
          0,
          "closed interrupted subscription must not be treated as projected",
        );
        assert.isTrue(
          yield* hasPendingBackgroundWork,
          "terminal carryover must stay pinned until an attach can project it",
        );
        assert.lengthOf(
          continuationRequests,
          0,
          "child-session completion must not open a root continuation",
        );

        const attachNow = yield* DateTime.now;
        yield* runtime.startTurn(
          makeTurnInput({
            threadId,
            providerThread,
            instanceId,
            runtimePolicy,
            now: attachNow,
            ordinal: 2,
            messageCreatedBy: "agent",
            messageCreationSource: "provider",
            messageText: "Attach deferred completion.",
          }),
        );
        const attachProviderTurnId = idAllocator.derive.providerTurn({
          driver: ACP_TEST_DRIVER,
          nativeTurnId: acpScopedNativeId(instanceId, "mock-session-1:turn:2"),
        });
        let attachTerminal: string | null = null;
        let completedAfterAttach = 0;
        while (attachTerminal === null) {
          const event = yield* Queue.take(events);
          if (
            event.type === "turn_item.updated" &&
            event.turnItem.type === "subagent" &&
            event.turnItem.status === "completed"
          ) {
            completedAfterAttach += 1;
          }
          if (event.type === "turn.terminal" && event.providerTurnId === attachProviderTurnId) {
            attachTerminal = event.status;
          }
        }
        assert.equal(attachTerminal, "completed");
        assert.equal(completedAfterAttach, 1);
        assert.isFalse(yield* hasPendingBackgroundWork);
      }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  it.effect("finishes a settled root's carryover subagent from its structured end", () =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const path = yield* Path.Path;
      const selfInvocation = yield* resolveSelfInvocation();
      const mockAgentPath = yield* path.fromFileUrl(
        new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
      );
      const protocolEvents = yield* Queue.bounded<EffectAcpProtocol.AcpProtocolLogEvent>(256);
      const instanceId = ProviderInstanceId.make("acp-test");
      const childSessionId = "019f44a6-4820-7402-925d-bc862ee711dd";
      let finishSubagent: AcpAdapterV2ExtensionContext["finishSubagent"] | undefined;
      const adapter = yield* makeAcpAdapterV2({
        instanceId,
        flavor: {
          driver: ACP_TEST_DRIVER,
          capabilities: AcpProviderCapabilitiesV2,
          enablePostSettleContinuation: true,
          // The spawn tool reports a background subagent that keeps running.
          extractSubagentUpdate: (toolCall) =>
            toolCall.toolCallId !== "tool-call-generic-1"
              ? undefined
              : {
                  nativeTaskId: "task-generic-1",
                  prompt: "background subagent",
                  title: "background subagent",
                  model: null,
                  status: "running",
                  childSessionId,
                  result: null,
                },
          registerExtensions: (context) =>
            Effect.sync(() => {
              finishSubagent = context.finishSubagent;
            }),
          makeRuntime: makeMockRuntime({
            childProcessSpawner,
            mockAgentPath,
            environment: { T3_ACP_EMIT_GENERIC_TOOL_PLACEHOLDERS: "1" },
            protocolEvents,
          }),
        },
        selfInvocation,
        continuationRequests: { offer: () => Effect.void },
      });
      const threadId = ThreadId.make("thread-acp-carryover-subagent-finished");
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const modelSelection = { instanceId, model: "default" } as const;
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-acp-carryover-finished"),
        modelSelection,
        runtimePolicy,
      });
      if (runtime.hasPendingBackgroundWork === undefined) {
        return yield* Effect.die("post-settle continuation must expose hasPendingBackgroundWork");
      }
      const hasPendingBackgroundWork = runtime.hasPendingBackgroundWork;
      const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
      yield* runtime.events.pipe(
        Stream.runForEach((event) => Queue.offer(events, event)),
        Effect.forkScoped,
      );
      const providerThread = yield* runtime.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy,
      });
      yield* runtime.startTurn(
        makeTurnInput({
          threadId,
          providerThread,
          instanceId,
          runtimePolicy,
          now: yield* DateTime.now,
        }),
      );
      const providerTurnId = idAllocator.derive.providerTurn({
        driver: ACP_TEST_DRIVER,
        nativeTurnId: acpScopedNativeId(instanceId, "mock-session-1:turn:1"),
      });
      let rootStatus: string | null = null;
      while (rootStatus === null) {
        const event = yield* Queue.take(events);
        if (event.type === "turn.terminal" && event.providerTurnId === providerTurnId) {
          rootStatus = event.status;
        }
      }
      // The root completed with the subagent still running: it is carryover.
      assert.equal(rootStatus, "completed");
      assert.isTrue(yield* hasPendingBackgroundWork);
      assert.isDefined(finishSubagent);
      const subagentStatuses = Effect.gen(function* () {
        // Adapter events reach this queue through the events stream fiber.
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;
        const statuses: Array<[string, string | null]> = [];
        let polled = yield* Queue.poll(events);
        while (Option.isSome(polled)) {
          const event = polled.value;
          if (event.type === "turn_item.updated" && event.turnItem.type === "subagent") {
            statuses.push([event.turnItem.status, event.turnItem.result]);
          }
          polled = yield* Queue.poll(events);
        }
        return statuses;
      });
      yield* subagentStatuses;

      // A nested subagent reports to its own parent session, not the root.
      yield* finishSubagent!({
        sessionId: "some-other-session",
        childSessionId,
        status: "completed",
        result: "WRONG_PARENT",
      });
      assert.deepEqual(yield* subagentStatuses, [], "non-root notices must be dropped");
      assert.isTrue(yield* hasPendingBackgroundWork);

      yield* finishSubagent!({
        sessionId: "mock-session-1",
        childSessionId,
        status: "failed",
        result: "tool crashed",
      });
      assert.deepEqual(
        yield* subagentStatuses,
        [["failed", "tool crashed"]],
        "the completed root still owns the run, so the carryover end projects at once",
      );
      assert.isFalse(
        yield* hasPendingBackgroundWork,
        "a finished carryover subagent stops pinning",
      );
    }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  it.effect("session/load replay does not leave post-settle background work pending", () =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const selfInvocation = yield* resolveSelfInvocation();
      const path = yield* Path.Path;
      const mockAgentPath = yield* path.fromFileUrl(
        new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
      );
      const instanceId = ProviderInstanceId.make("acp-test");
      type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
      let sessionUpdateHandler: Parameters<RuntimeService["handleSessionUpdate"]>[0] | undefined;
      const adapter = yield* makeAcpAdapterV2({
        instanceId,
        selfInvocation,
        flavor: {
          driver: ACP_TEST_DRIVER,
          capabilities: AcpProviderCapabilitiesV2,
          enablePostSettleContinuation: true,
          normalizeToolCall: normalizeXAiAcpToolCallState,
          extractContextUsage: (source) =>
            typeof source._meta?.totalTokens === "number"
              ? { usedTokens: source._meta.totalTokens }
              : undefined,
          makeRuntime: makeMockRuntime({
            childProcessSpawner,
            mockAgentPath,
            wrapRuntime: (runtime) => ({
              ...runtime,
              loadSession: (sessionId, options) =>
                runtime.loadSession(sessionId, options).pipe(
                  Effect.tap(() =>
                    Effect.forEach([5, 100, 0], (totalTokens) =>
                      sessionUpdateHandler!({
                        sessionId,
                        _meta: { isReplay: true, totalTokens },
                        update: {
                          sessionUpdate: "agent_message_chunk",
                          content: { type: "text", text: "history" },
                        },
                      }),
                    ),
                  ),
                ),
              handleSessionUpdate: (handler) =>
                Effect.sync(() => {
                  sessionUpdateHandler = handler;
                }).pipe(Effect.andThen(runtime.handleSessionUpdate(handler))),
            }),
          }),
        },
        continuationRequests: { offer: () => Effect.void },
      });
      const threadId = ThreadId.make("thread-acp-load-replay-background");
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const modelSelection = { instanceId, model: "default" } as const;
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-acp-load-replay-background"),
        modelSelection,
        runtimePolicy,
      });
      if (runtime.hasPendingBackgroundWork === undefined) {
        return yield* Effect.die("ACP runtime must expose hasPendingBackgroundWork.");
      }
      const providerThread = yield* runtime.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy,
      });
      assert.isFalse(yield* runtime.hasPendingBackgroundWork);
      assert.isDefined(sessionUpdateHandler, "session update handler must be wired");

      // A large session/load replays its tail after the session is active.
      yield* sessionUpdateHandler!({
        sessionId: "mock-session-1",
        _meta: { isReplay: true },
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "old reply from history" },
        },
      });
      yield* sessionUpdateHandler!({
        sessionId: "mock-session-1",
        _meta: { isReplay: true },
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "replayed-tool-1",
          title: "run_command",
          kind: "execute",
          status: "completed",
          rawInput: { command: "echo old" },
        },
      });

      assert.isFalse(
        yield* runtime.hasPendingBackgroundWork,
        "replayed history must not pin background work",
      );
      const snapshot = yield* runtime.readThreadSnapshot({ providerThread });
      assert.deepEqual(
        snapshot.messages.map((message) => message.text),
        ["old reply from history"],
      );
      for (const previous of [null, { usedTokens: 400 }]) {
        const restored = yield* runtime.resumeThread({
          providerThread: {
            ...providerThread,
            nativeThreadRef: {
              driver: ACP_TEST_DRIVER,
              nativeId: previous ? "saved" : "blank",
              strength: "strong",
            },
            contextUsage: previous,
          },
          modelSelection,
          runtimePolicy,
        });
        assert.equal(restored.contextUsage?.usedTokens, previous?.usedTokens ?? 100);
      }
      assert.isFalse(yield* runtime.hasPendingBackgroundWork);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("projects completed-root carryover eagerly and drain cannot resurrect it", () =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const path = yield* Path.Path;
      const selfInvocation = yield* resolveSelfInvocation();
      const mockAgentPath = yield* path.fromFileUrl(
        new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
      );
      const protocolEvents = yield* Queue.bounded<EffectAcpProtocol.AcpProtocolLogEvent>(256);
      const continuationRequests: Array<ProviderContinuationRequests.ProviderContinuationRequest> =
        [];
      const instanceId = ProviderInstanceId.make("acp-test");
      const childSessionId = "019f44a6-4820-7402-925d-bc862ee711dd";
      let subagentPhase: "spawn" | "complete" = "spawn";
      type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
      let sessionUpdateHandler: Parameters<RuntimeService["handleSessionUpdate"]>[0] | undefined;
      const adapter = yield* makeAcpAdapterV2({
        instanceId,
        flavor: {
          driver: ACP_TEST_DRIVER,
          capabilities: AcpProviderCapabilitiesV2,
          enablePostSettleContinuation: true,
          normalizeToolCall: normalizeXAiAcpToolCallState,
          extractSubagentUpdate: (toolCall) =>
            extractXAiAcpSubagentUpdate(toolCall) ??
            (toolCall.toolCallId !== "tool-call-generic-1"
              ? undefined
              : subagentPhase === "spawn"
                ? {
                    nativeTaskId: "task-generic-1",
                    prompt: "background subagent",
                    title: "background subagent",
                    model: null,
                    status: "running",
                    childSessionId,
                    result: null,
                  }
                : {
                    nativeTaskId: "task-generic-1",
                    prompt: "",
                    title: null,
                    model: null,
                    status: "completed",
                    childSessionId,
                    result: "SUB_DONE",
                  }),
          makeRuntime: makeMockRuntime({
            childProcessSpawner,
            mockAgentPath,
            environment: { T3_ACP_EMIT_GENERIC_TOOL_PLACEHOLDERS: "1" },
            protocolEvents,
            wrapRuntime: (runtime) => ({
              ...runtime,
              handleSessionUpdate: (handler) =>
                Effect.sync(() => {
                  sessionUpdateHandler = handler;
                }).pipe(Effect.andThen(runtime.handleSessionUpdate(handler))),
            }),
          }),
        },
        selfInvocation,
        continuationRequests: {
          offer: (request) =>
            Effect.sync(() => {
              continuationRequests.push(request);
            }),
        },
      });
      const threadId = ThreadId.make("thread-acp-completed-root-eager-carryover");
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const modelSelection = { instanceId, model: "default" } as const;
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make(
          "provider-session-acp-completed-root-eager-carryover",
        ),
        modelSelection,
        runtimePolicy,
      });
      if (runtime.hasPendingBackgroundWork === undefined) {
        return yield* Effect.die(
          "ACP runtime must expose hasPendingBackgroundWork when post-settle continuation is enabled.",
        );
      }
      const hasPendingBackgroundWork = runtime.hasPendingBackgroundWork;
      const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
      yield* runtime.events.pipe(
        Stream.runForEach((event) => Queue.offer(events, event)),
        Effect.forkScoped,
      );
      const providerThread = yield* runtime.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy,
      });
      const now = yield* DateTime.now;
      yield* runtime.startTurn(
        makeTurnInput({ threadId, providerThread, instanceId, runtimePolicy, now }),
      );
      yield* Stream.fromQueue(protocolEvents).pipe(
        Stream.filter(
          (event) =>
            event.direction === "incoming" &&
            event.stage === "raw" &&
            typeof event.payload === "string" &&
            event.payload.includes('"stopReason"'),
        ),
        Stream.runHead,
      );
      yield* Effect.yieldNow;
      yield* Effect.yieldNow;
      yield* TestClock.adjust("1 second");

      const firstProviderTurnId = idAllocator.derive.providerTurn({
        driver: ACP_TEST_DRIVER,
        nativeTurnId: acpScopedNativeId(instanceId, "mock-session-1:turn:1"),
      });
      let firstTerminalStatus: string | null = null;
      while (firstTerminalStatus === null) {
        const event = yield* Queue.take(events);
        if (event.type === "turn.terminal" && event.providerTurnId === firstProviderTurnId) {
          firstTerminalStatus = event.status;
        }
      }
      assert.equal(firstTerminalStatus, "completed");
      assert.isTrue(yield* hasPendingBackgroundWork);
      assert.isDefined(sessionUpdateHandler, "session update handler must be wired");

      // A production Grok spawn ACK has raw tool status completed but extracts
      // as a running subagent with its original non-empty prompt. It buffers and
      // offers a continuation after root settlement.
      yield* sessionUpdateHandler!({
        sessionId: "mock-session-1",
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "tool-call-generic-1",
          title: "spawn_subagent",
          kind: "other",
          status: "completed",
          rawInput: {
            description: "background subagent",
            prompt: "background subagent",
            subagent_type: "general-purpose",
          },
          rawOutput: {
            type: "Text",
            text: [
              "Subagent started in background.",
              `subagent_id: ${childSessionId}`,
              "type: general-purpose",
              "description: background subagent",
              "",
              `Use get_command_or_subagent_output with task_ids=["${childSessionId}"] and timeout_ms to wait for results.`,
            ].join("\n"),
          },
        },
      });

      // The child-session terminal bypasses the root wake buffer and projects
      // eagerly through the still-observable completed-root subscriber.
      subagentPhase = "complete";
      yield* sessionUpdateHandler!({
        sessionId: childSessionId,
        update: {
          sessionUpdate: "tool_call_update" as const,
          toolCallId: "tool-call-generic-1",
          title: "background subagent",
          kind: "other" as const,
          status: "completed" as const,
          rawOutput: { content: "SUB_DONE" },
        },
      });
      yield* Effect.yieldNow;
      yield* Effect.yieldNow;

      let eagerCompletedUpdates = 0;
      let eagerRunningUpdates = 0;
      let polled = yield* Queue.poll(events);
      while (Option.isSome(polled)) {
        const event = polled.value;
        if (event.type === "turn_item.updated" && event.turnItem.type === "subagent") {
          if (event.turnItem.status === "completed") eagerCompletedUpdates += 1;
          if (event.turnItem.status === "running") eagerRunningUpdates += 1;
        }
        polled = yield* Queue.poll(events);
      }
      assert.equal(eagerCompletedUpdates, 1, "completed root must project before any attach");
      assert.equal(eagerRunningUpdates, 0);
      assert.lengthOf(continuationRequests, 1);
      assert.isTrue(yield* hasPendingBackgroundWork, "buffered spawn ACK still requires a drain");

      const continuationNow = yield* DateTime.now;
      const continuationInput = makeTurnInput({
        threadId,
        providerThread,
        instanceId,
        runtimePolicy,
        now: continuationNow,
        ordinal: 2,
        messageCreatedBy: "agent",
        messageCreationSource: "provider",
        messageText: "Background task completed.",
      });
      yield* runtime.startTurn(continuationInput);
      yield* Effect.yieldNow;
      let replayedLineages = 0;
      let replayedSubagentUpdates = 0;
      let replayedTurnItems = 0;
      polled = yield* Queue.poll(events);
      while (Option.isSome(polled)) {
        const event = polled.value;
        if (event.type === "app_thread.created") {
          replayedLineages += 1;
        }
        if (event.type === "subagent.updated" && event.subagent.runId === continuationInput.runId) {
          replayedSubagentUpdates += 1;
        }
        if (
          event.type === "turn_item.updated" &&
          event.turnItem.runId === continuationInput.runId
        ) {
          replayedTurnItems += 1;
        }
        polled = yield* Queue.poll(events);
      }
      assert.equal(replayedLineages, 0, "buffered spawn ACK must not create a second lineage");
      assert.equal(
        replayedSubagentUpdates,
        0,
        "buffered spawn ACK must not re-open the terminal subagent",
      );
      assert.equal(
        replayedTurnItems,
        0,
        "buffered spawn ACK must not create a continuation-owned turn item",
      );
      assert.isFalse(yield* hasPendingBackgroundWork);
    }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  it.effect(
    "user attach flushes a deferred terminal but leaves wake traffic for its continuation",
    () =>
      Effect.gen(function* () {
        const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const path = yield* Path.Path;
        const selfInvocation = yield* resolveSelfInvocation();
        const mockAgentPath = yield* path.fromFileUrl(
          new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
        );
        const continuationRequests: Array<ProviderContinuationRequests.ProviderContinuationRequest> =
          [];
        const bufferedAssistantText = "BUFFERED_WAKE_AFTER_USER_ATTACH";
        const instanceId = ProviderInstanceId.make("acp-test");
        let subagentPhase: "spawn" | "complete" = "spawn";
        type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
        let sessionUpdateHandler: Parameters<RuntimeService["handleSessionUpdate"]>[0] | undefined;
        const promptSettled = yield* Deferred.make<void>();
        const adapter = yield* makeAcpAdapterV2({
          testHooks: {
            afterPromptSettledWithBackgroundWork: () =>
              Deferred.succeed(promptSettled, undefined).pipe(Effect.asVoid),
          },
          instanceId,
          flavor: {
            driver: ACP_TEST_DRIVER,
            capabilities: AcpProviderCapabilitiesV2,
            deferFinalizeForBackgroundWork: true,
            enablePostSettleContinuation: true,
            extractSubagentUpdate: (toolCall) =>
              toolCall.toolCallId !== "tool-call-generic-1"
                ? undefined
                : subagentPhase === "spawn"
                  ? {
                      nativeTaskId: "task-generic-1",
                      prompt: "background subagent",
                      title: "background subagent",
                      model: null,
                      status: "running",
                      childSessionId: null,
                      result: null,
                    }
                  : {
                      nativeTaskId: "task-generic-1",
                      prompt: "",
                      title: null,
                      model: null,
                      status: "completed",
                      childSessionId: null,
                      result: "SUB_DONE",
                    },
            makeRuntime: makeMockRuntime({
              childProcessSpawner,
              mockAgentPath,
              environment: { T3_ACP_EMIT_GENERIC_TOOL_PLACEHOLDERS: "1" },
              wrapRuntime: (runtime) => ({
                ...runtime,
                handleSessionUpdate: (handler) =>
                  Effect.sync(() => {
                    sessionUpdateHandler = handler;
                  }).pipe(Effect.andThen(runtime.handleSessionUpdate(handler))),
              }),
            }),
          },
          selfInvocation,
          continuationRequests: {
            offer: (request) =>
              Effect.sync(() => {
                continuationRequests.push(request);
              }),
          },
        });
        const threadId = ThreadId.make("thread-acp-carryover-root-session-continuation");
        const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: process.cwd(),
        });
        const modelSelection = { instanceId, model: "default" } as const;
        const runtime = yield* adapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make(
            "provider-session-acp-carryover-root-session-continuation",
          ),
          modelSelection,
          runtimePolicy,
        });
        if (runtime.hasPendingBackgroundWork === undefined) {
          return yield* Effect.die(
            "ACP runtime must expose hasPendingBackgroundWork when post-settle continuation is enabled.",
          );
        }
        const hasPendingBackgroundWork = runtime.hasPendingBackgroundWork;
        const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
        yield* runtime.events.pipe(
          Stream.runForEach((event) => Queue.offer(events, event)),
          Effect.forkScoped,
        );
        const providerThread = yield* runtime.ensureThread({
          threadId,
          modelSelection,
          runtimePolicy,
        });
        const now = yield* DateTime.now;
        yield* runtime.startTurn(
          makeTurnInput({ threadId, providerThread, instanceId, runtimePolicy, now }),
        );
        yield* Deferred.await(promptSettled);

        const firstProviderTurnId = idAllocator.derive.providerTurn({
          driver: ACP_TEST_DRIVER,
          nativeTurnId: acpScopedNativeId(instanceId, "mock-session-1:turn:1"),
        });
        yield* runtime.interruptTurn({ providerThread, providerTurnId: firstProviderTurnId });

        let firstTerminalStatus: string | null = null;
        while (firstTerminalStatus === null) {
          const event = yield* Queue.take(events);
          if (event.type === "turn.terminal" && event.providerTurnId === firstProviderTurnId) {
            firstTerminalStatus = event.status;
          }
        }
        assert.equal(firstTerminalStatus, "interrupted");
        assert.isTrue(
          yield* hasPendingBackgroundWork,
          "carryover live subagent must pin hasPendingBackgroundWork after root settle",
        );
        assert.isDefined(sessionUpdateHandler, "session update handler must be wired");

        // Root-session terminal tool is wake evidence and will buffer: in-memory
        // only so the continuation drain projects exactly once.
        subagentPhase = "complete";
        yield* sessionUpdateHandler!({
          sessionId: "mock-session-1",
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: "tool-call-generic-1",
            title: "background subagent",
            kind: "other",
            status: "completed",
            rawOutput: { content: "SUB_DONE" },
          },
        });
        yield* sessionUpdateHandler!({
          sessionId: "mock-session-1",
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: bufferedAssistantText },
          },
        });
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;

        let completedBeforeDrain = 0;
        let polled = yield* Queue.poll(events);
        while (Option.isSome(polled)) {
          const event = polled.value;
          if (
            event.type === "turn_item.updated" &&
            event.turnItem.type === "subagent" &&
            event.turnItem.status === "completed"
          ) {
            completedBeforeDrain += 1;
          }
          polled = yield* Queue.poll(events);
        }
        assert.equal(
          completedBeforeDrain,
          0,
          "interrupted root-session terminal must wait for an observable attach",
        );
        assert.lengthOf(
          continuationRequests,
          1,
          "root-session post-settle subagent terminal must offer a continuation",
        );
        assert.isTrue(
          yield* hasPendingBackgroundWork,
          "interrupted unprojected terminal must pin hasPendingBackgroundWork until attach",
        );

        const userTurnNow = yield* DateTime.now;
        yield* runtime.startTurn(
          makeTurnInput({
            threadId,
            providerThread,
            instanceId,
            runtimePolicy,
            now: userTurnNow,
            ordinal: 2,
            messageText: "What finished while the prior turn was settling?",
          }),
        );
        yield* TestClock.adjust("3 seconds");
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;

        const userProviderTurnId = idAllocator.derive.providerTurn({
          driver: ACP_TEST_DRIVER,
          nativeTurnId: acpScopedNativeId(instanceId, "mock-session-1:turn:2"),
        });
        let userTurnTerminal: string | null = null;
        let completedSubagentTurnItems = 0;
        let bufferedTextSeenInUserTurn = false;
        while (userTurnTerminal === null) {
          const event = yield* Queue.take(events);
          if (
            event.type === "turn_item.updated" &&
            event.turnItem.type === "subagent" &&
            event.turnItem.status === "completed"
          ) {
            completedSubagentTurnItems += 1;
          }
          if (
            event.type === "message.updated" &&
            event.message.role === "assistant" &&
            event.message.text.includes(bufferedAssistantText)
          ) {
            bufferedTextSeenInUserTurn = true;
          }
          if (event.type === "turn.terminal" && event.providerTurnId === userProviderTurnId) {
            userTurnTerminal = event.status;
          }
        }
        assert.equal(userTurnTerminal, "completed");
        assert.equal(
          completedSubagentTurnItems,
          1,
          "user attach must project the deferred terminal subagent turn item once",
        );
        assert.isFalse(bufferedTextSeenInUserTurn, "user attach must not drain wake traffic");
        assert.isTrue(
          yield* hasPendingBackgroundWork,
          "wake traffic must remain pinned for the already-dispatched continuation",
        );

        const continuationNow = yield* DateTime.now;
        yield* runtime.startTurn(
          makeTurnInput({
            threadId,
            providerThread,
            instanceId,
            runtimePolicy,
            now: continuationNow,
            ordinal: 3,
            messageCreatedBy: "agent",
            messageCreationSource: "provider",
            messageText: "Background task completed.",
          }),
        );
        yield* TestClock.adjust("3 seconds");
        const continuationProviderTurnId = idAllocator.derive.providerTurn({
          driver: ACP_TEST_DRIVER,
          nativeTurnId: acpScopedNativeId(instanceId, "mock-session-1:turn:3"),
        });
        let continuationTerminal: string | null = null;
        let bufferedTextSeenInContinuation = false;
        while (continuationTerminal === null) {
          const event = yield* Queue.take(events);
          if (
            event.type === "message.updated" &&
            event.message.role === "assistant" &&
            event.message.text.includes(bufferedAssistantText)
          ) {
            bufferedTextSeenInContinuation = true;
          }
          if (
            event.type === "turn.terminal" &&
            event.providerTurnId === continuationProviderTurnId
          ) {
            continuationTerminal = event.status;
          }
        }
        assert.equal(continuationTerminal, "completed");
        assert.isTrue(
          bufferedTextSeenInContinuation,
          "queued continuation must drain the wake content after the user run",
        );
        assert.isFalse(yield* hasPendingBackgroundWork);
      }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  it.effect(
    "projects a carryover terminal when an in-turn-handled tool is re-reported post-settle",
    () =>
      Effect.gen(function* () {
        const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const path = yield* Path.Path;
        const selfInvocation = yield* resolveSelfInvocation();
        const mockAgentPath = yield* path.fromFileUrl(
          new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
        );
        const continuationRequests: Array<ProviderContinuationRequests.ProviderContinuationRequest> =
          [];
        const promptWireReturned = yield* Deferred.make<void>();
        const releasePromptCompletion = yield* Deferred.make<void>();
        const instanceId = ProviderInstanceId.make("acp-test");
        let subagentPhase: "spawn" | "complete" = "spawn";
        type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
        let sessionUpdateHandler: Parameters<RuntimeService["handleSessionUpdate"]>[0] | undefined;
        const promptSettled = yield* Deferred.make<void>();
        const adapter = yield* makeAcpAdapterV2({
          testHooks: {
            afterPromptSettledWithBackgroundWork: () =>
              Deferred.succeed(promptSettled, undefined).pipe(Effect.asVoid),
          },
          instanceId,
          flavor: {
            driver: ACP_TEST_DRIVER,
            capabilities: AcpProviderCapabilitiesV2,
            deferFinalizeForBackgroundWork: true,
            enablePostSettleContinuation: true,
            extractBackgroundTaskId: (toolCall) =>
              toolCall.toolCallId === "tool-call-generic-1" ? "task-generic-1" : undefined,
            extractSubagentUpdate: (toolCall) =>
              toolCall.toolCallId !== "tool-call-generic-1"
                ? undefined
                : subagentPhase === "spawn"
                  ? {
                      nativeTaskId: "task-generic-1",
                      prompt: "background subagent",
                      title: "background subagent",
                      model: null,
                      status: "running",
                      childSessionId: null,
                      result: null,
                    }
                  : {
                      nativeTaskId: "task-generic-1",
                      prompt: "",
                      title: null,
                      model: null,
                      status: "completed",
                      childSessionId: null,
                      result: "SUB_DONE",
                    },
            makeRuntime: makeMockRuntime({
              childProcessSpawner,
              mockAgentPath,
              environment: { T3_ACP_EMIT_GENERIC_TOOL_PLACEHOLDERS: "1" },
              wrapRuntime: (runtime) => ({
                ...runtime,
                handleSessionUpdate: (handler) =>
                  Effect.sync(() => {
                    sessionUpdateHandler = handler;
                  }).pipe(Effect.andThen(runtime.handleSessionUpdate(handler))),
                prompt: (payload) =>
                  Effect.gen(function* () {
                    const result = yield* runtime.prompt(payload);
                    yield* Deferred.succeed(promptWireReturned, undefined);
                    yield* Deferred.await(releasePromptCompletion);
                    return result;
                  }),
              }),
            }),
          },
          selfInvocation,
          continuationRequests: {
            offer: (request) =>
              Effect.sync(() => {
                continuationRequests.push(request);
              }),
          },
        });
        const threadId = ThreadId.make("thread-acp-carryover-already-handled-re-report");
        const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: process.cwd(),
        });
        const modelSelection = { instanceId, model: "default" } as const;
        const runtime = yield* adapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make(
            "provider-session-acp-carryover-already-handled-re-report",
          ),
          modelSelection,
          runtimePolicy,
        });
        if (runtime.hasPendingBackgroundWork === undefined) {
          return yield* Effect.die(
            "ACP runtime must expose hasPendingBackgroundWork when post-settle continuation is enabled.",
          );
        }
        const hasPendingBackgroundWork = runtime.hasPendingBackgroundWork;
        const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
        yield* runtime.events.pipe(
          Stream.runForEach((event) => Queue.offer(events, event)),
          Effect.forkScoped,
        );
        const providerThread = yield* runtime.ensureThread({
          threadId,
          modelSelection,
          runtimePolicy,
        });
        const now = yield* DateTime.now;
        yield* runtime.startTurn(
          makeTurnInput({ threadId, providerThread, instanceId, runtimePolicy, now }),
        );
        yield* Deferred.await(promptWireReturned);
        assert.isDefined(sessionUpdateHandler, "session update handler must be wired");

        // The root turn consumes a terminal re-report while the native prompt is
        // still open. The subagent flavor keeps its carried lineage running.
        yield* sessionUpdateHandler!({
          sessionId: "mock-session-1",
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: "tool-call-generic-1",
            title: "background subagent",
            kind: "other",
            status: "completed",
            rawOutput: { content: "IN_TURN_RESULT" },
          },
        });
        yield* Deferred.succeed(releasePromptCompletion, undefined);
        yield* Deferred.await(promptSettled);

        const firstProviderTurnId = idAllocator.derive.providerTurn({
          driver: ACP_TEST_DRIVER,
          nativeTurnId: acpScopedNativeId(instanceId, "mock-session-1:turn:1"),
        });
        yield* runtime.interruptTurn({ providerThread, providerTurnId: firstProviderTurnId });

        let firstTerminalStatus: string | null = null;
        while (firstTerminalStatus === null) {
          const event = yield* Queue.take(events);
          if (event.type === "turn.terminal" && event.providerTurnId === firstProviderTurnId) {
            firstTerminalStatus = event.status;
          }
        }
        assert.equal(firstTerminalStatus, "interrupted");
        assert.isTrue(
          yield* hasPendingBackgroundWork,
          "live carryover must remain pending after the superseded root settles",
        );

        // The same tool is now a terminal carryover update. Since it was handled
        // in-turn, bufferPostSettleWake drops it instead of offering a drain.
        subagentPhase = "complete";
        yield* sessionUpdateHandler!({
          sessionId: "mock-session-1",
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: "tool-call-generic-1",
            title: "background subagent",
            kind: "other",
            status: "completed",
            rawOutput: { content: "SUB_DONE" },
          },
        });
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;

        let completedSubagentTurnItems = 0;
        let polled = yield* Queue.poll(events);
        while (Option.isSome(polled)) {
          const event = polled.value;
          if (
            event.type === "turn_item.updated" &&
            event.turnItem.type === "subagent" &&
            event.turnItem.status === "completed"
          ) {
            completedSubagentTurnItems += 1;
          }
          polled = yield* Queue.poll(events);
        }
        assert.equal(
          completedSubagentTurnItems,
          0,
          "an interrupted root's non-buffered re-report must wait for an observable attach",
        );
        assert.lengthOf(
          continuationRequests,
          0,
          "an in-turn-handled re-report must not offer a continuation",
        );
        assert.isTrue(
          yield* hasPendingBackgroundWork,
          "the unprojected terminal carryover must remain pinned",
        );

        const attachNow = yield* DateTime.now;
        yield* runtime.startTurn(
          makeTurnInput({
            threadId,
            providerThread,
            instanceId,
            runtimePolicy,
            now: attachNow,
            ordinal: 2,
            messageCreatedBy: "agent",
            messageCreationSource: "provider",
            messageText: "Attach deferred completion.",
          }),
        );
        const attachProviderTurnId = idAllocator.derive.providerTurn({
          driver: ACP_TEST_DRIVER,
          nativeTurnId: acpScopedNativeId(instanceId, "mock-session-1:turn:2"),
        });
        let attachTerminal: string | null = null;
        while (attachTerminal === null) {
          const event = yield* Queue.take(events);
          if (
            event.type === "turn_item.updated" &&
            event.turnItem.type === "subagent" &&
            event.turnItem.status === "completed"
          ) {
            completedSubagentTurnItems += 1;
          }
          if (event.type === "turn.terminal" && event.providerTurnId === attachProviderTurnId) {
            attachTerminal = event.status;
          }
        }
        assert.equal(completedSubagentTurnItems, 1);
        assert.isFalse(yield* hasPendingBackgroundWork);
      }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  it.effect("projects an interrupted root-session end notice at the next attach", () =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const path = yield* Path.Path;
      const selfInvocation = yield* resolveSelfInvocation();
      const mockAgentPath = yield* path.fromFileUrl(
        new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
      );
      const protocolEvents = yield* Queue.bounded<EffectAcpProtocol.AcpProtocolLogEvent>(256);
      const continuationRequests: Array<ProviderContinuationRequests.ProviderContinuationRequest> =
        [];
      const promptSettled = yield* Deferred.make<void>();
      const instanceId = ProviderInstanceId.make("acp-test");
      const childSessionId = "019f5470-bf92-7a90-afb3-5a6cea5b34a3";
      let subagentPhase: "spawn" | "complete" = "spawn";
      type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
      let sessionUpdateHandler: Parameters<RuntimeService["handleSessionUpdate"]>[0] | undefined;
      const adapter = yield* makeAcpAdapterV2({
        testHooks: {
          afterPromptSettledWithBackgroundWork: () =>
            Deferred.succeed(promptSettled, undefined).pipe(Effect.asVoid),
        },
        instanceId,
        flavor: {
          driver: ACP_TEST_DRIVER,
          capabilities: AcpProviderCapabilitiesV2,
          deferFinalizeForBackgroundWork: true,
          enablePostSettleContinuation: true,
          extractSubagentEndNotice: (text) => {
            // Prefer the production parser; fall back only if the harness text
            // is too short for its UUID + outcome rules.
            const parsed = extractXAiAcpSubagentEndNotice(text);
            if (parsed !== undefined) return parsed;
            if (!text.includes(childSessionId)) return undefined;
            if (/completed successfully/i.test(text)) {
              return { childSessionId, status: "completed" as const };
            }
            return undefined;
          },
          extractSubagentUpdate: (toolCall) =>
            toolCall.toolCallId !== "tool-call-generic-1"
              ? undefined
              : subagentPhase === "spawn"
                ? {
                    nativeTaskId: "task-generic-1",
                    prompt: "background subagent",
                    title: "background subagent",
                    model: null,
                    status: "running",
                    childSessionId,
                    result: null,
                  }
                : {
                    nativeTaskId: "task-generic-1",
                    prompt: "",
                    title: null,
                    model: null,
                    status: "completed",
                    childSessionId,
                    result: "SUB_DONE",
                  },
          makeRuntime: makeMockRuntime({
            childProcessSpawner,
            mockAgentPath,
            environment: { T3_ACP_EMIT_GENERIC_TOOL_PLACEHOLDERS: "1" },
            protocolEvents,
            wrapRuntime: (runtime) => ({
              ...runtime,
              handleSessionUpdate: (handler) =>
                Effect.sync(() => {
                  sessionUpdateHandler = handler;
                }).pipe(Effect.andThen(runtime.handleSessionUpdate(handler))),
            }),
          }),
        },
        selfInvocation,
        continuationRequests: {
          offer: (request) =>
            Effect.sync(() => {
              continuationRequests.push(request);
            }),
        },
      });
      const threadId = ThreadId.make("thread-acp-carryover-root-end-notice");
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const modelSelection = { instanceId, model: "default" } as const;
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-acp-carryover-root-end-notice"),
        modelSelection,
        runtimePolicy,
      });
      if (runtime.hasPendingBackgroundWork === undefined) {
        return yield* Effect.die(
          "ACP runtime must expose hasPendingBackgroundWork when post-settle continuation is enabled.",
        );
      }
      const hasPendingBackgroundWork = runtime.hasPendingBackgroundWork;
      const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
      yield* runtime.events.pipe(
        Stream.runForEach((event) => Queue.offer(events, event)),
        Effect.forkScoped,
      );
      const providerThread = yield* runtime.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy,
      });
      const now = yield* DateTime.now;
      yield* runtime.startTurn(
        makeTurnInput({ threadId, providerThread, instanceId, runtimePolicy, now }),
      );
      yield* Deferred.await(promptSettled);

      const firstProviderTurnId = idAllocator.derive.providerTurn({
        driver: ACP_TEST_DRIVER,
        nativeTurnId: acpScopedNativeId(instanceId, "mock-session-1:turn:1"),
      });
      yield* runtime.interruptTurn({ providerThread, providerTurnId: firstProviderTurnId });

      let firstTerminalStatus: string | null = null;
      while (firstTerminalStatus === null) {
        const event = yield* Queue.take(events);
        if (event.type === "turn.terminal" && event.providerTurnId === firstProviderTurnId) {
          firstTerminalStatus = event.status;
        }
      }
      assert.equal(firstTerminalStatus, "interrupted");
      assert.isTrue(
        yield* hasPendingBackgroundWork,
        "carryover live subagent must pin hasPendingBackgroundWork after root settle",
      );
      assert.isDefined(sessionUpdateHandler, "session update handler must be wired");

      // End notices are root user_message_chunk text and never buffer. The
      // interrupted root still cannot project them until the next subscription
      // attaches.
      yield* sessionUpdateHandler!({
        sessionId: "mock-session-1",
        update: {
          sessionUpdate: "user_message_chunk",
          content: {
            type: "text",
            text: `Background subagent "${childSessionId}" (general-purpose: "background subagent") completed successfully.`,
          },
        },
      });
      // Do not use Effect.timeout under TestClock; poll after yielding so a
      // missed projection fails the assertion instead of hanging the suite.
      yield* Effect.yieldNow;
      yield* Effect.yieldNow;

      let completedSubagentTurnItems = 0;
      let polled = yield* Queue.poll(events);
      while (Option.isSome(polled)) {
        const event = polled.value;
        if (
          event.type === "turn_item.updated" &&
          event.turnItem.type === "subagent" &&
          event.turnItem.status === "completed"
        ) {
          completedSubagentTurnItems += 1;
        }
        polled = yield* Queue.poll(events);
      }
      assert.equal(
        completedSubagentTurnItems,
        0,
        "root-session end notice must remain memory-only after interrupted settle",
      );
      assert.lengthOf(
        continuationRequests,
        0,
        "root-session end notice must not open a continuation",
      );
      assert.isTrue(
        yield* hasPendingBackgroundWork,
        "hasPendingBackgroundWork must retain the unprojected end notice",
      );

      const attachNow = yield* DateTime.now;
      yield* runtime.startTurn(
        makeTurnInput({
          threadId,
          providerThread,
          instanceId,
          runtimePolicy,
          now: attachNow,
          ordinal: 2,
          messageCreatedBy: "agent",
          messageCreationSource: "provider",
          messageText: "Attach deferred completion.",
        }),
      );
      const attachProviderTurnId = idAllocator.derive.providerTurn({
        driver: ACP_TEST_DRIVER,
        nativeTurnId: acpScopedNativeId(instanceId, "mock-session-1:turn:2"),
      });
      let attachTerminal: string | null = null;
      while (attachTerminal === null) {
        const event = yield* Queue.take(events);
        if (
          event.type === "turn_item.updated" &&
          event.turnItem.type === "subagent" &&
          event.turnItem.status === "completed"
        ) {
          completedSubagentTurnItems += 1;
        }
        if (event.type === "turn.terminal" && event.providerTurnId === attachProviderTurnId) {
          attachTerminal = event.status;
        }
      }
      assert.equal(completedSubagentTurnItems, 1);
      assert.isFalse(yield* hasPendingBackgroundWork);
    }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  it.effect(
    "preserves wakeBuffer when a child-session completes while a continuation is pending",
    () =>
      Effect.gen(function* () {
        const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const path = yield* Path.Path;
        const selfInvocation = yield* resolveSelfInvocation();
        const mockAgentPath = yield* path.fromFileUrl(
          new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
        );
        const continuationRequests: Array<ProviderContinuationRequests.ProviderContinuationRequest> =
          [];
        const instanceId = ProviderInstanceId.make("acp-test");
        const childSessionId = "mock-child-session-pending-continuation";
        const bufferedAssistantText = "POST_SETTLE_BUFFERED_ASSISTANT_TEXT";
        let subagentPhase: "spawn" | "complete" = "spawn";
        type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
        let sessionUpdateHandler: Parameters<RuntimeService["handleSessionUpdate"]>[0] | undefined;
        const promptSettled = yield* Deferred.make<void>();
        const adapter = yield* makeAcpAdapterV2({
          testHooks: {
            afterPromptSettledWithBackgroundWork: () =>
              Deferred.succeed(promptSettled, undefined).pipe(Effect.asVoid),
          },
          instanceId,
          flavor: {
            driver: ACP_TEST_DRIVER,
            capabilities: AcpProviderCapabilitiesV2,
            deferFinalizeForBackgroundWork: true,
            enablePostSettleContinuation: true,
            extractSubagentUpdate: (toolCall) =>
              toolCall.toolCallId !== "tool-call-generic-1"
                ? undefined
                : subagentPhase === "spawn"
                  ? {
                      nativeTaskId: "task-generic-1",
                      prompt: "background subagent",
                      title: "background subagent",
                      model: null,
                      status: "running",
                      childSessionId,
                      result: null,
                    }
                  : {
                      nativeTaskId: "task-generic-1",
                      prompt: "",
                      title: null,
                      model: null,
                      status: "completed",
                      childSessionId,
                      result: "SUB_DONE",
                    },
            makeRuntime: makeMockRuntime({
              childProcessSpawner,
              mockAgentPath,
              environment: { T3_ACP_EMIT_GENERIC_TOOL_PLACEHOLDERS: "1" },
              wrapRuntime: (runtime) => ({
                ...runtime,
                handleSessionUpdate: (handler) =>
                  Effect.sync(() => {
                    sessionUpdateHandler = handler;
                  }).pipe(Effect.andThen(runtime.handleSessionUpdate(handler))),
              }),
            }),
          },
          selfInvocation,
          continuationRequests: {
            offer: (request) =>
              Effect.sync(() => {
                continuationRequests.push(request);
              }),
          },
        });
        const threadId = ThreadId.make("thread-acp-carryover-child-pending-continuation");
        const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: process.cwd(),
        });
        const modelSelection = { instanceId, model: "default" } as const;
        const runtime = yield* adapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make(
            "provider-session-acp-carryover-child-pending-continuation",
          ),
          modelSelection,
          runtimePolicy,
        });
        if (runtime.hasPendingBackgroundWork === undefined) {
          return yield* Effect.die(
            "ACP runtime must expose hasPendingBackgroundWork when post-settle continuation is enabled.",
          );
        }
        const hasPendingBackgroundWork = runtime.hasPendingBackgroundWork;
        const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
        yield* runtime.events.pipe(
          Stream.runForEach((event) => Queue.offer(events, event)),
          Effect.forkScoped,
        );
        const providerThread = yield* runtime.ensureThread({
          threadId,
          modelSelection,
          runtimePolicy,
        });
        const now = yield* DateTime.now;
        yield* runtime.startTurn(
          makeTurnInput({ threadId, providerThread, instanceId, runtimePolicy, now }),
        );
        yield* Deferred.await(promptSettled);

        const firstProviderTurnId = idAllocator.derive.providerTurn({
          driver: ACP_TEST_DRIVER,
          nativeTurnId: acpScopedNativeId(instanceId, "mock-session-1:turn:1"),
        });
        yield* runtime.interruptTurn({ providerThread, providerTurnId: firstProviderTurnId });

        let firstTerminalStatus: string | null = null;
        while (firstTerminalStatus === null) {
          const event = yield* Queue.take(events);
          if (event.type === "turn.terminal" && event.providerTurnId === firstProviderTurnId) {
            firstTerminalStatus = event.status;
          }
        }
        assert.equal(firstTerminalStatus, "interrupted");
        assert.isTrue(
          yield* hasPendingBackgroundWork,
          "carryover live subagent must pin hasPendingBackgroundWork after root settle",
        );
        assert.isDefined(sessionUpdateHandler, "session update handler must be wired");

        // Root-session terminal + distinctive assistant text: both enter wakeBuffer
        // and the terminal offers a continuation that will drain them.
        subagentPhase = "complete";
        yield* sessionUpdateHandler!({
          sessionId: "mock-session-1",
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: "tool-call-generic-1",
            title: "background subagent",
            kind: "other",
            status: "completed",
            rawOutput: { content: "SUB_DONE" },
          },
        });
        yield* sessionUpdateHandler!({
          sessionId: "mock-session-1",
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: bufferedAssistantText },
          },
        });
        assert.lengthOf(
          continuationRequests,
          1,
          "root-session terminal must offer a continuation before child completion",
        );
        assert.isTrue(
          yield* hasPendingBackgroundWork,
          "pending continuation must keep hasPendingBackgroundWork pinned",
        );

        // Child path must not wipe wakeBuffer or clear the sticky continuation pin.
        yield* sessionUpdateHandler!({
          sessionId: childSessionId,
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: "tool-call-generic-1",
            title: "background subagent",
            kind: "other",
            status: "completed",
            rawOutput: { content: "SUB_DONE" },
          },
        });
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;

        let completedBeforeDrain = 0;
        let polled = yield* Queue.poll(events);
        while (Option.isSome(polled)) {
          const event = polled.value;
          if (
            event.type === "turn_item.updated" &&
            event.turnItem.type === "subagent" &&
            event.turnItem.status === "completed"
          ) {
            completedBeforeDrain += 1;
          }
          polled = yield* Queue.poll(events);
        }
        assert.equal(
          completedBeforeDrain,
          0,
          "interrupted child-session terminal must wait for the continuation attach",
        );
        assert.isTrue(
          yield* hasPendingBackgroundWork,
          "child-session must not clear the pin while wakeBuffer still has delivery",
        );

        // Continuation attach drains the preserved buffer and projects it.
        const continuationNow = yield* DateTime.now;
        yield* runtime.startTurn(
          makeTurnInput({
            threadId,
            providerThread,
            instanceId,
            runtimePolicy,
            now: continuationNow,
            ordinal: 2,
            messageCreatedBy: "agent",
            messageCreationSource: "provider",
            messageText: "Background task completed.",
          }),
        );
        yield* TestClock.adjust("3 seconds");
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;

        const continuationProviderTurnId = idAllocator.derive.providerTurn({
          driver: ACP_TEST_DRIVER,
          nativeTurnId: acpScopedNativeId(instanceId, "mock-session-1:turn:2"),
        });
        let continuationTerminal: string | null = null;
        let completedSubagentTurnItems = 0;
        let bufferedTextSeen = false;
        while (continuationTerminal === null) {
          const event = yield* Queue.take(events);
          if (
            event.type === "turn_item.updated" &&
            event.turnItem.type === "subagent" &&
            event.turnItem.status === "completed"
          ) {
            completedSubagentTurnItems += 1;
          }
          if (
            event.type === "message.updated" &&
            event.message.role === "assistant" &&
            event.message.text.includes(bufferedAssistantText)
          ) {
            bufferedTextSeen = true;
          }
          if (
            event.type === "turn.terminal" &&
            event.providerTurnId === continuationProviderTurnId
          ) {
            continuationTerminal = event.status;
          }
        }
        assert.equal(continuationTerminal, "completed");
        assert.isTrue(
          bufferedTextSeen,
          "continuation drain must project buffered post-settle assistant text (buffer not wiped)",
        );
        assert.equal(
          completedSubagentTurnItems,
          1,
          "continuation drain must project the terminal subagent turn item once",
        );
        assert.isFalse(
          yield* hasPendingBackgroundWork,
          "pin must clear after the continuation drains, not when the child session completed",
        );
      }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  it.effect(
    "projects once when root-session then child-session complete the same carryover subagent",
    () =>
      Effect.gen(function* () {
        const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const path = yield* Path.Path;
        const selfInvocation = yield* resolveSelfInvocation();
        const mockAgentPath = yield* path.fromFileUrl(
          new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
        );
        const continuationRequests: Array<ProviderContinuationRequests.ProviderContinuationRequest> =
          [];
        const instanceId = ProviderInstanceId.make("acp-test");
        const childSessionId = "mock-child-session-root-then-child";
        let subagentPhase: "spawn" | "complete" = "spawn";
        type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
        let sessionUpdateHandler: Parameters<RuntimeService["handleSessionUpdate"]>[0] | undefined;
        const promptSettled = yield* Deferred.make<void>();
        const adapter = yield* makeAcpAdapterV2({
          testHooks: {
            afterPromptSettledWithBackgroundWork: () =>
              Deferred.succeed(promptSettled, undefined).pipe(Effect.asVoid),
          },
          instanceId,
          flavor: {
            driver: ACP_TEST_DRIVER,
            capabilities: AcpProviderCapabilitiesV2,
            deferFinalizeForBackgroundWork: true,
            enablePostSettleContinuation: true,
            extractSubagentUpdate: (toolCall) =>
              toolCall.toolCallId !== "tool-call-generic-1"
                ? undefined
                : subagentPhase === "spawn"
                  ? {
                      nativeTaskId: "task-generic-1",
                      prompt: "background subagent",
                      title: "background subagent",
                      model: null,
                      status: "running",
                      childSessionId,
                      result: null,
                    }
                  : {
                      nativeTaskId: "task-generic-1",
                      prompt: "",
                      title: null,
                      model: null,
                      status: "completed",
                      childSessionId,
                      result: "SUB_DONE",
                    },
            makeRuntime: makeMockRuntime({
              childProcessSpawner,
              mockAgentPath,
              environment: { T3_ACP_EMIT_GENERIC_TOOL_PLACEHOLDERS: "1" },
              wrapRuntime: (runtime) => ({
                ...runtime,
                handleSessionUpdate: (handler) =>
                  Effect.sync(() => {
                    sessionUpdateHandler = handler;
                  }).pipe(Effect.andThen(runtime.handleSessionUpdate(handler))),
              }),
            }),
          },
          selfInvocation,
          continuationRequests: {
            offer: (request) =>
              Effect.sync(() => {
                continuationRequests.push(request);
              }),
          },
        });
        const threadId = ThreadId.make("thread-acp-carryover-root-then-child");
        const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: process.cwd(),
        });
        const modelSelection = { instanceId, model: "default" } as const;
        const runtime = yield* adapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make(
            "provider-session-acp-carryover-root-then-child",
          ),
          modelSelection,
          runtimePolicy,
        });
        if (runtime.hasPendingBackgroundWork === undefined) {
          return yield* Effect.die(
            "ACP runtime must expose hasPendingBackgroundWork when post-settle continuation is enabled.",
          );
        }
        const hasPendingBackgroundWork = runtime.hasPendingBackgroundWork;
        const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
        yield* runtime.events.pipe(
          Stream.runForEach((event) => Queue.offer(events, event)),
          Effect.forkScoped,
        );
        const providerThread = yield* runtime.ensureThread({
          threadId,
          modelSelection,
          runtimePolicy,
        });
        const now = yield* DateTime.now;
        yield* runtime.startTurn(
          makeTurnInput({ threadId, providerThread, instanceId, runtimePolicy, now }),
        );
        yield* Deferred.await(promptSettled);

        const firstProviderTurnId = idAllocator.derive.providerTurn({
          driver: ACP_TEST_DRIVER,
          nativeTurnId: acpScopedNativeId(instanceId, "mock-session-1:turn:1"),
        });
        yield* runtime.interruptTurn({ providerThread, providerTurnId: firstProviderTurnId });

        let firstTerminalStatus: string | null = null;
        while (firstTerminalStatus === null) {
          const event = yield* Queue.take(events);
          if (event.type === "turn.terminal" && event.providerTurnId === firstProviderTurnId) {
            firstTerminalStatus = event.status;
          }
        }
        assert.equal(firstTerminalStatus, "interrupted");
        assert.isTrue(
          yield* hasPendingBackgroundWork,
          "carryover live subagent must pin hasPendingBackgroundWork after root settle",
        );
        assert.isDefined(sessionUpdateHandler, "session update handler must be wired");

        // The interrupted root-session completion advances in-memory carryover
        // without projecting and offers a continuation. Child-session replay
        // must not project a second copy before that observable attach.
        subagentPhase = "complete";
        yield* sessionUpdateHandler!({
          sessionId: "mock-session-1",
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: "tool-call-generic-1",
            title: "background subagent",
            kind: "other",
            status: "completed",
            rawOutput: { content: "SUB_DONE" },
          },
        });
        assert.lengthOf(
          continuationRequests,
          1,
          "root-session terminal must still offer a continuation",
        );

        yield* sessionUpdateHandler!({
          sessionId: childSessionId,
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: "tool-call-generic-1",
            title: "background subagent",
            kind: "other",
            status: "completed",
            rawOutput: { content: "SUB_DONE" },
          },
        });
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;

        let completedBeforeDrain = 0;
        let polled = yield* Queue.poll(events);
        while (Option.isSome(polled)) {
          const event = polled.value;
          if (
            event.type === "turn_item.updated" &&
            event.turnItem.type === "subagent" &&
            event.turnItem.status === "completed"
          ) {
            completedBeforeDrain += 1;
          }
          polled = yield* Queue.poll(events);
        }
        assert.equal(
          completedBeforeDrain,
          0,
          "interrupted root-then-child completion must defer to the continuation attach",
        );

        const continuationNow = yield* DateTime.now;
        yield* runtime.startTurn(
          makeTurnInput({
            threadId,
            providerThread,
            instanceId,
            runtimePolicy,
            now: continuationNow,
            ordinal: 2,
            messageCreatedBy: "agent",
            messageCreationSource: "provider",
            messageText: "Background task completed.",
          }),
        );
        yield* TestClock.adjust("3 seconds");
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;

        const continuationProviderTurnId = idAllocator.derive.providerTurn({
          driver: ACP_TEST_DRIVER,
          nativeTurnId: acpScopedNativeId(instanceId, "mock-session-1:turn:2"),
        });
        let continuationTerminal: string | null = null;
        let completedSubagentTurnItems = 0;
        while (continuationTerminal === null) {
          const event = yield* Queue.take(events);
          if (
            event.type === "turn_item.updated" &&
            event.turnItem.type === "subagent" &&
            event.turnItem.status === "completed"
          ) {
            completedSubagentTurnItems += 1;
          }
          if (
            event.type === "turn.terminal" &&
            event.providerTurnId === continuationProviderTurnId
          ) {
            continuationTerminal = event.status;
          }
        }
        assert.equal(continuationTerminal, "completed");
        assert.equal(
          completedSubagentTurnItems,
          1,
          "root-then-child completion must project the terminal subagent turn item exactly once",
        );
        assert.isFalse(
          yield* hasPendingBackgroundWork,
          "hasPendingBackgroundWork must end false after the continuation drains",
        );
      }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  it.effect(
    "preserveRuntimeOnSettledInterrupt keeps the process alive and carries subagents through a settled steering interrupt",
    () =>
      Effect.gen(function* () {
        const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const path = yield* Path.Path;
        const selfInvocation = yield* resolveSelfInvocation();
        const mockAgentPath = yield* path.fromFileUrl(
          new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
        );
        const instanceId = ProviderInstanceId.make("acp-test");
        let subagentPhase: "spawn" | "complete" = "spawn";
        let cancelCalled = false;
        let runtimeOrdinalSeen = 0;
        const promptSettled = yield* Deferred.make<void>();
        const adapter = yield* makeAcpAdapterV2({
          testHooks: {
            afterPromptSettledWithBackgroundWork: () =>
              Deferred.succeed(promptSettled, undefined).pipe(Effect.asVoid),
          },
          instanceId,
          flavor: {
            driver: ACP_TEST_DRIVER,
            capabilities: AcpProviderCapabilitiesV2,
            deferFinalizeForBackgroundWork: true,
            // Hard interrupt flags (stricter than production Grok, which no
            // longer sets restartRuntimeOnEveryInterrupt): every interrupt
            // would hard-kill the process group without the settled-soft gate
            // under test.
            restartRuntimeAfterInterrupt: true,
            restartRuntimeOnEveryInterrupt: true,
            terminateRuntimeProcessGroupOnInterrupt: true,
            preserveRuntimeOnSettledInterrupt: true,
            extractSubagentUpdate: (toolCall) =>
              toolCall.toolCallId !== "tool-call-generic-1"
                ? undefined
                : subagentPhase === "spawn"
                  ? {
                      nativeTaskId: "task-generic-1",
                      prompt: "background subagent",
                      title: "background subagent",
                      model: null,
                      status: "running",
                      childSessionId: null,
                      result: null,
                    }
                  : {
                      nativeTaskId: "task-generic-1",
                      prompt: "",
                      title: null,
                      model: null,
                      status: "completed",
                      childSessionId: null,
                      result: "SUB_DONE",
                    },
            // No ownDetachedProcessGroup: if the interrupt wrongly takes the
            // hard path, terminateProcessGroup is missing and the interrupt
            // fails loudly with a poisoned session.
            makeRuntime: makeMockRuntime({
              childProcessSpawner,
              mockAgentPath,
              environment: (runtimeOrdinal) => {
                runtimeOrdinalSeen = Math.max(runtimeOrdinalSeen, runtimeOrdinal);
                return { T3_ACP_EMIT_GENERIC_TOOL_PLACEHOLDERS: "1" };
              },
              wrapCancel: (cancel) =>
                Effect.sync(() => {
                  cancelCalled = true;
                }).pipe(Effect.andThen(cancel)),
            }),
          },
          selfInvocation,
        });
        const threadId = ThreadId.make("thread-acp-settled-soft-steer");
        const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: process.cwd(),
        });
        const modelSelection = { instanceId, model: "default" } as const;
        const runtime = yield* adapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make("provider-session-acp-settled-soft-steer"),
          modelSelection,
          runtimePolicy,
        });
        const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
        yield* runtime.events.pipe(
          Stream.runForEach((event) => Queue.offer(events, event)),
          Effect.forkScoped,
        );
        const providerThread = yield* runtime.ensureThread({
          threadId,
          modelSelection,
          runtimePolicy,
        });
        const now = yield* DateTime.now;
        yield* runtime.startTurn(
          makeTurnInput({ threadId, providerThread, instanceId, runtimePolicy, now }),
        );
        // The still-running subagent defers finalize after session/prompt returns,
        // so the interrupt below hits a settled turn held open for background work.
        yield* Deferred.await(promptSettled);

        const firstProviderTurnId = idAllocator.derive.providerTurn({
          driver: ACP_TEST_DRIVER,
          nativeTurnId: acpScopedNativeId(instanceId, "mock-session-1:turn:1"),
        });
        yield* runtime.interruptTurn({ providerThread, providerTurnId: firstProviderTurnId });
        assert.isFalse(
          cancelCalled,
          "settled soft steer must not send session/cancel (the real Grok CLI kills background subagents on cancel)",
        );

        let subagentTurnItemId: string | null = null;
        let firstTerminalStatus: string | null = null;
        while (firstTerminalStatus === null) {
          const event = yield* Queue.take(events);
          if (event.type === "turn_item.updated" && event.turnItem.type === "subagent") {
            subagentTurnItemId = event.turnItem.id;
          }
          if (event.type === "turn.terminal" && event.providerTurnId === firstProviderTurnId) {
            firstTerminalStatus = event.status;
          }
        }
        assert.equal(firstTerminalStatus, "interrupted");
        assert.notEqual(subagentTurnItemId, null);

        subagentPhase = "complete";
        const secondNow = yield* DateTime.now;
        yield* runtime.startTurn(
          makeTurnInput({
            threadId,
            providerThread,
            instanceId,
            runtimePolicy,
            now: secondNow,
            ordinal: 2,
          }),
        );
        // Same runtime process (mock-session-1): a respawn would start
        // mock-session-2 and drop the carryover on the session mismatch.
        const secondProviderTurnId = idAllocator.derive.providerTurn({
          driver: ACP_TEST_DRIVER,
          nativeTurnId: acpScopedNativeId(instanceId, "mock-session-1:turn:2"),
        });
        let carriedItemStatus: string | null = null;
        let secondTerminalStatus: string | null = null;
        while (secondTerminalStatus === null) {
          const event = yield* Queue.take(events);
          if (
            event.type === "turn_item.updated" &&
            event.turnItem.type === "subagent" &&
            event.turnItem.id === subagentTurnItemId
          ) {
            carriedItemStatus = event.turnItem.status;
          }
          if (event.type === "turn.terminal" && event.providerTurnId === secondProviderTurnId) {
            secondTerminalStatus = event.status;
          }
        }
        assert.equal(carriedItemStatus, "completed");
        assert.equal(secondTerminalStatus, "completed");
        assert.equal(
          runtimeOrdinalSeen,
          1,
          "settled soft steer must not respawn the ACP runtime process",
        );
      }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  it.live("preserveRuntimeOnSettledInterrupt does not soften a mid-prompt steering interrupt", () =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const path = yield* Path.Path;
      const selfInvocation = yield* resolveSelfInvocation();
      const mockAgentPath = yield* path.fromFileUrl(
        new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
      );
      const protocolEvents = yield* Queue.bounded<EffectAcpProtocol.AcpProtocolLogEvent>(256);
      const instanceId = ProviderInstanceId.make("acp-test");
      const adapter = yield* makeAcpAdapterV2({
        instanceId,
        flavor: {
          driver: ACP_TEST_DRIVER,
          capabilities: AcpProviderCapabilitiesV2,
          restartRuntimeAfterInterrupt: true,
          // Local hard-flavor gate: production Grok no longer sets
          // restartRuntimeOnEveryInterrupt, but when a flavor does, the
          // settled-soft gate must not leak onto an unsettled prompt.
          restartRuntimeOnEveryInterrupt: true,
          terminateRuntimeProcessGroupOnInterrupt: true,
          preserveRuntimeOnSettledInterrupt: true,
          // No ownDetachedProcessGroup: the expected hard path fails loudly
          // on the missing terminateProcessGroup, proving the settled-soft
          // gate did not apply to an unsettled prompt.
          makeRuntime: makeMockRuntime({
            childProcessSpawner,
            mockAgentPath,
            environment: { T3_ACP_HANG_PROMPT_FOREVER: "1" },
            protocolEvents,
          }),
        },
        selfInvocation,
      });
      const threadId = ThreadId.make("thread-acp-unsettled-steer-stays-hard");
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const modelSelection = { instanceId, model: "default" } as const;
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make(
          "provider-session-acp-unsettled-steer-stays-hard",
        ),
        modelSelection,
        runtimePolicy,
      });
      const providerThread = yield* runtime.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy,
      });
      const now = yield* DateTime.now;
      yield* runtime
        .startTurn(
          makeTurnInput({ threadId, providerThread, instanceId, runtimePolicy, now, ordinal: 1 }),
        )
        .pipe(Effect.forkScoped);
      yield* Stream.fromQueue(protocolEvents).pipe(
        Stream.filter(
          (event) =>
            event.direction === "outgoing" && rawProtocolMethod(event) === "session/prompt",
        ),
        Stream.runHead,
      );
      const providerTurnId = idAllocator.derive.providerTurn({
        driver: ACP_TEST_DRIVER,
        nativeTurnId: acpScopedNativeId(instanceId, "mock-session-1:turn:1"),
      });
      const interruptExit = yield* runtime
        .interruptTurn({ providerThread, providerTurnId })
        .pipe(Effect.exit);
      if (Exit.isSuccess(interruptExit)) {
        assert.fail("mid-prompt steering interrupt must still take the hard teardown path");
      }
      assert.include(Cause.pretty(interruptExit.cause), "session is poisoned");
    }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  it.live(
    "soft mid-prompt interrupt cancels in place, reuses the runtime, and tracks cancel-backgrounded work",
    () =>
      Effect.gen(function* () {
        const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const path = yield* Path.Path;
        const selfInvocation = yield* resolveSelfInvocation();
        const mockAgentPath = yield* path.fromFileUrl(
          new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
        );
        const protocolEvents = yield* Queue.bounded<EffectAcpProtocol.AcpProtocolLogEvent>(256);
        const continuationRequests: Array<ProviderContinuationRequests.ProviderContinuationRequest> =
          [];
        const instanceId = ProviderInstanceId.make("acp-test");
        let cancelCalled = false;
        let runtimeOrdinalSeen = 0;
        const adapter = yield* makeAcpAdapterV2({
          instanceId,
          flavor: {
            driver: ACP_TEST_DRIVER,
            capabilities: AcpProviderCapabilitiesV2,
            enablePostSettleContinuation: true,
            // Production Grok interrupt flags: hard teardown only with
            // requestRuntimeRestart (user Stop). Without
            // restartRuntimeOnEveryInterrupt a mid-prompt steering interrupt
            // stays soft: session/cancel, same process, session reuse.
            restartRuntimeAfterInterrupt: true,
            terminateRuntimeProcessGroupOnInterrupt: true,
            preserveRuntimeOnSettledInterrupt: true,
            registerExtensions: ({ runtime: extensionRuntime, applyBackgroundTaskMutation }) =>
              registerXAiBackgroundTaskTracking(extensionRuntime, applyBackgroundTaskMutation),
            // No ownDetachedProcessGroup: if the interrupt wrongly takes the
            // hard path, terminateProcessGroup is missing and the interrupt
            // fails loudly with a poisoned session.
            makeRuntime: makeMockRuntime({
              childProcessSpawner,
              mockAgentPath,
              environment: (runtimeOrdinal) => {
                runtimeOrdinalSeen = Math.max(runtimeOrdinalSeen, runtimeOrdinal);
                return {
                  T3_ACP_EMIT_RUNNING_COMMAND_THEN_HANG_FIRST_PROMPT: "1",
                  T3_ACP_EMIT_TASK_BACKGROUNDED_AFTER_CANCEL: "1",
                };
              },
              protocolEvents,
              wrapCancel: (cancel) =>
                Effect.sync(() => {
                  cancelCalled = true;
                }).pipe(Effect.andThen(cancel)),
            }),
          },
          selfInvocation,
          continuationRequests: {
            offer: (request) =>
              Effect.sync(() => {
                continuationRequests.push(request);
              }),
          },
        });
        const threadId = ThreadId.make("thread-acp-soft-mid-prompt-steer");
        const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: process.cwd(),
        });
        const modelSelection = { instanceId, model: "default" } as const;
        const runtime = yield* adapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make("provider-session-acp-soft-mid-prompt-steer"),
          modelSelection,
          runtimePolicy,
        });
        if (runtime.hasPendingBackgroundWork === undefined) {
          return yield* Effect.die(
            "ACP runtime must expose hasPendingBackgroundWork when post-settle continuation is enabled.",
          );
        }
        const hasPendingBackgroundWork = runtime.hasPendingBackgroundWork;
        const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
        yield* runtime.events.pipe(
          Stream.runForEach((event) => Queue.offer(events, event)),
          Effect.forkScoped,
        );
        const providerThread = yield* runtime.ensureThread({
          threadId,
          modelSelection,
          runtimePolicy,
        });
        const now = yield* DateTime.now;
        yield* runtime
          .startTurn(
            makeTurnInput({ threadId, providerThread, instanceId, runtimePolicy, now, ordinal: 1 }),
          )
          .pipe(Effect.forkScoped);
        // Wait for the running command tool so the interrupt lands mid-prompt.
        yield* Stream.fromQueue(protocolEvents).pipe(
          Stream.filter(
            (event) =>
              event.direction === "incoming" &&
              event.stage === "raw" &&
              typeof event.payload === "string" &&
              event.payload.includes("tool-call-running-1"),
          ),
          Stream.runHead,
        );

        const firstProviderTurnId = idAllocator.derive.providerTurn({
          driver: ACP_TEST_DRIVER,
          nativeTurnId: acpScopedNativeId(instanceId, "mock-session-1:turn:1"),
        });
        // No requestRuntimeRestart: a steering interrupt, not a user Stop.
        yield* runtime.interruptTurn({ providerThread, providerTurnId: firstProviderTurnId });
        assert.isTrue(
          cancelCalled,
          "soft mid-prompt interrupt must send session/cancel to detach the running work",
        );

        let firstTerminalStatus: string | null = null;
        while (firstTerminalStatus === null) {
          const event = yield* Queue.take(events);
          if (event.type === "turn.terminal" && event.providerTurnId === firstProviderTurnId) {
            firstTerminalStatus = event.status;
          }
        }
        assert.equal(firstTerminalStatus, "interrupted");
        // The cancel handler emitted _x.ai/task_backgrounded for the detached
        // command; the tracked task must report as pending background work.
        let backgroundTracked = false;
        for (let attempt = 0; attempt < 80 && !backgroundTracked; attempt += 1) {
          backgroundTracked = yield* hasPendingBackgroundWork;
          if (!backgroundTracked) {
            yield* Effect.sleep("25 millis");
          }
        }
        assert.isTrue(
          backgroundTracked,
          "cancel-backgrounded task must be tracked as running background work",
        );

        // The second prompt reuses the same process and session.
        const secondNow = yield* DateTime.now;
        yield* runtime.startTurn(
          makeTurnInput({
            threadId,
            providerThread,
            instanceId,
            runtimePolicy,
            now: secondNow,
            ordinal: 2,
          }),
        );
        const secondProviderTurnId = idAllocator.derive.providerTurn({
          driver: ACP_TEST_DRIVER,
          nativeTurnId: acpScopedNativeId(instanceId, "mock-session-1:turn:2"),
        });
        let secondTerminalStatus: string | null = null;
        while (secondTerminalStatus === null) {
          const event = yield* Queue.take(events);
          if (event.type === "turn.terminal" && event.providerTurnId === secondProviderTurnId) {
            secondTerminalStatus = event.status;
          }
        }
        assert.equal(secondTerminalStatus, "completed");
        assert.equal(
          runtimeOrdinalSeen,
          1,
          "soft mid-prompt interrupt must not respawn the ACP runtime process",
        );

        // _x.ai/task_completed lands ~1.2s after the cancel and clears the
        // tracked task without opening a synthetic continuation run.
        let backgroundPending = true;
        for (let attempt = 0; attempt < 50 && backgroundPending; attempt += 1) {
          backgroundPending = yield* hasPendingBackgroundWork;
          if (backgroundPending) {
            yield* Effect.sleep("100 millis");
          }
        }
        assert.isFalse(
          backgroundPending,
          "tracked background task must clear after _x.ai/task_completed",
        );
        assert.lengthOf(
          continuationRequests,
          0,
          "a cancel-backgrounded task completion must not wake a synthetic continuation run",
        );
      }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  it.live("direct Stop quarantine drops late background task mutations from the stopped run", () =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const path = yield* Path.Path;
      const selfInvocation = yield* resolveSelfInvocation();
      const mockAgentPath = yield* path.fromFileUrl(
        new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
      );
      const protocolEvents = yield* Queue.bounded<EffectAcpProtocol.AcpProtocolLogEvent>(256);
      const instanceId = ProviderInstanceId.make("acp-test");
      const capturedMutation: {
        current:
          | ((mutation: {
              readonly sessionId: string;
              readonly taskId: string;
              readonly status: "running" | "completed" | "failed";
            }) => Effect.Effect<void>)
          | null;
      } = { current: null };
      const adapter = yield* makeAcpAdapterV2({
        instanceId,
        flavor: {
          driver: ACP_TEST_DRIVER,
          capabilities: AcpProviderCapabilitiesV2,
          enablePostSettleContinuation: true,
          restartRuntimeAfterInterrupt: true,
          terminateRuntimeProcessGroupOnInterrupt: true,
          preserveRuntimeOnSettledInterrupt: true,
          registerExtensions: (context) =>
            Effect.sync(() => {
              capturedMutation.current = context.applyBackgroundTaskMutation;
            }),
          makeRuntime: makeMockRuntime({
            childProcessSpawner,
            mockAgentPath,
            environment: { T3_ACP_HANG_PROMPT_FOREVER: "1" },
            ownDetachedProcessGroup: true,
            protocolEvents,
          }),
        },
        selfInvocation,
        continuationRequests: { offer: () => Effect.void },
      });
      const threadId = ThreadId.make("thread-acp-stop-quarantine-late-task");
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const modelSelection = { instanceId, model: "default" } as const;
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-acp-stop-quarantine-late-task"),
        modelSelection,
        runtimePolicy,
      });
      if (runtime.hasPendingBackgroundWork === undefined) {
        return yield* Effect.die(
          "ACP runtime must expose hasPendingBackgroundWork when post-settle continuation is enabled.",
        );
      }
      const hasPendingBackgroundWork = runtime.hasPendingBackgroundWork;
      const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
      yield* runtime.events.pipe(
        Stream.runForEach((event) => Queue.offer(events, event)),
        Effect.forkScoped,
      );
      const providerThread = yield* runtime.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy,
      });
      const now = yield* DateTime.now;
      yield* runtime
        .startTurn(
          makeTurnInput({ threadId, providerThread, instanceId, runtimePolicy, now, ordinal: 1 }),
        )
        .pipe(Effect.forkScoped);
      yield* Stream.fromQueue(protocolEvents).pipe(
        Stream.filter(
          (event) =>
            event.direction === "outgoing" && rawProtocolMethod(event) === "session/prompt",
        ),
        Stream.runHead,
      );
      const applyMutation = capturedMutation.current;
      if (applyMutation === null) {
        return yield* Effect.die("registerExtensions must capture applyBackgroundTaskMutation");
      }
      // Plumbing sanity: pre-Stop mutations on the root session track and
      // clear pending background work through the extension callback.
      yield* applyMutation({
        sessionId: "mock-session-1",
        taskId: "task-pre-stop",
        status: "running",
      });
      assert.isTrue(
        yield* hasPendingBackgroundWork,
        "a running background task mutation on the root session must track before Stop",
      );
      yield* applyMutation({
        sessionId: "mock-session-1",
        taskId: "task-pre-stop",
        status: "completed",
      });
      assert.isFalse(
        yield* hasPendingBackgroundWork,
        "a completed background task mutation must clear pending background work",
      );

      const providerTurnId = idAllocator.derive.providerTurn({
        driver: ACP_TEST_DRIVER,
        nativeTurnId: acpScopedNativeId(instanceId, "mock-session-1:turn:1"),
      });
      yield* runtime.interruptTurn({ providerThread, providerTurnId, requestRuntimeRestart: true });
      let terminalStatus: string | null = null;
      while (terminalStatus === null) {
        const event = yield* Queue.take(events);
        if (event.type === "turn.terminal" && event.providerTurnId === providerTurnId) {
          terminalStatus = event.status;
        }
      }
      assert.equal(terminalStatus, "interrupted");

      // Residual lifecycle from the stopped run: activeSessionId still points
      // at the stopped session until the next turn respawns the runtime, so
      // only the direct Stop quarantine stands between this mutation and the
      // wake machinery.
      yield* applyMutation({
        sessionId: "mock-session-1",
        taskId: "task-late-after-stop",
        status: "running",
      });
      assert.isFalse(
        yield* hasPendingBackgroundWork,
        "direct Stop quarantine must drop residual background task mutations from the stopped run",
      );
    }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  it.live("production Grok interrupt flags still hard-kill and respawn on user Stop", () =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const path = yield* Path.Path;
      const selfInvocation = yield* resolveSelfInvocation();
      const mockAgentPath = yield* path.fromFileUrl(
        new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
      );
      const protocolEvents = yield* Queue.bounded<EffectAcpProtocol.AcpProtocolLogEvent>(256);
      const instanceId = ProviderInstanceId.make("acp-test");
      let runtimeOrdinalSeen = 0;
      const adapter = yield* makeAcpAdapterV2({
        instanceId,
        flavor: {
          driver: ACP_TEST_DRIVER,
          capabilities: AcpProviderCapabilitiesV2,
          enablePostSettleContinuation: true,
          // The full production Grok interrupt flag set after the non-Stop
          // softening: no restartRuntimeOnEveryInterrupt. User Stop
          // (requestRuntimeRestart) must still take the hard teardown and
          // respawn path, not the soft cancel path.
          restartRuntimeAfterInterrupt: true,
          terminateRuntimeProcessGroupOnInterrupt: true,
          preserveRuntimeOnSettledInterrupt: true,
          registerExtensions: ({ runtime: extensionRuntime, applyBackgroundTaskMutation }) =>
            registerXAiBackgroundTaskTracking(extensionRuntime, applyBackgroundTaskMutation),
          makeRuntime: makeMockRuntime({
            childProcessSpawner,
            mockAgentPath,
            // Only hang the interrupted first turn. The replacement process must
            // complete normally so startTurn / session-load assertions can finish.
            environment: (runtimeOrdinal) => {
              runtimeOrdinalSeen = Math.max(runtimeOrdinalSeen, runtimeOrdinal);
              return runtimeOrdinal === 1 ? { T3_ACP_HANG_PROMPT_FOREVER: "1" } : {};
            },
            ownDetachedProcessGroup: true,
            protocolEvents,
          }),
        },
        selfInvocation,
        continuationRequests: { offer: () => Effect.void },
      });
      const threadId = ThreadId.make("thread-acp-production-stop-hard-kill");
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const modelSelection = { instanceId, model: "default" } as const;
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-acp-production-stop-hard-kill"),
        modelSelection,
        runtimePolicy,
      });
      const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
      yield* runtime.events.pipe(
        Stream.runForEach((event) => Queue.offer(events, event)),
        Effect.forkScoped,
      );
      const providerThread = yield* runtime.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy,
      });
      const now = yield* DateTime.now;
      yield* runtime
        .startTurn(
          makeTurnInput({ threadId, providerThread, instanceId, runtimePolicy, now, ordinal: 1 }),
        )
        .pipe(Effect.forkScoped);
      yield* Stream.fromQueue(protocolEvents).pipe(
        Stream.filter(
          (event) =>
            event.direction === "outgoing" && rawProtocolMethod(event) === "session/prompt",
        ),
        Stream.runHead,
      );
      const providerTurnId = idAllocator.derive.providerTurn({
        driver: ACP_TEST_DRIVER,
        nativeTurnId: acpScopedNativeId(instanceId, "mock-session-1:turn:1"),
      });
      yield* runtime.interruptTurn({ providerThread, providerTurnId, requestRuntimeRestart: true });
      let terminalStatus: string | null = null;
      while (terminalStatus === null) {
        const event = yield* Queue.take(events);
        if (event.type === "turn.terminal" && event.providerTurnId === providerTurnId) {
          terminalStatus = event.status;
        }
      }
      assert.equal(terminalStatus, "interrupted");

      // Effect 4 Queue.takeAll waits for at least one element when empty. After
      // the session/prompt stream drain the protocol queue is often empty, so
      // takeAll would hang forever. Use clear (non-blocking drain) instead so
      // the session/resume wait cannot match residual pre-restart traffic.
      yield* Queue.clear(protocolEvents);
      yield* runtime.startTurn(
        makeTurnInput({ threadId, providerThread, instanceId, runtimePolicy, now, ordinal: 2 }),
      );
      const loadAfterRestart = yield* Stream.fromQueue(protocolEvents).pipe(
        Stream.filter(
          (event) =>
            event.direction === "outgoing" && rawProtocolMethod(event) === "session/resume",
        ),
        Stream.runHead,
      );
      assert.isTrue(
        Option.isSome(loadAfterRestart),
        "user Stop must respawn the runtime and reload the session on the next turn",
      );
      assert.equal(
        runtimeOrdinalSeen,
        2,
        "user Stop with production Grok flags must replace the ACP runtime process",
      );
    }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  // it.live: ownDetachedProcessGroup teardown uses wall-clock sleeps; under
  // it.effect the interrupt timeout on context.completed still needs real time
  // after the soft steer clears the turn.
  it.live(
    "Stop after settled soft steer contains the orphan runtime and respawns without subagent carryover",
    () =>
      Effect.gen(function* () {
        const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const path = yield* Path.Path;
        const selfInvocation = yield* resolveSelfInvocation();
        const mockAgentPath = yield* path.fromFileUrl(
          new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
        );
        const protocolEvents = yield* Queue.bounded<EffectAcpProtocol.AcpProtocolLogEvent>(256);
        const instanceId = ProviderInstanceId.make("acp-test");
        let subagentPhase: "spawn" | "complete" = "spawn";
        let cancelCalled = false;
        let runtimeOrdinalSeen = 0;
        const childSessionId = "mock-child-session-1";
        const authoritativeSubagentText = "authoritative subagent carryover text";
        type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
        let sessionUpdateHandler: Parameters<RuntimeService["handleSessionUpdate"]>[0] | undefined;
        const promptSettled = yield* Deferred.make<void>();
        const adapter = yield* makeAcpAdapterV2({
          testHooks: {
            afterPromptSettledWithBackgroundWork: () =>
              Deferred.succeed(promptSettled, undefined).pipe(Effect.asVoid),
          },
          instanceId,
          flavor: {
            driver: ACP_TEST_DRIVER,
            capabilities: AcpProviderCapabilitiesV2,
            deferFinalizeForBackgroundWork: true,
            // Production Grok interrupt flags: soft settle keeps the process;
            // only requestRuntimeRestart (user Stop) hard-kills.
            restartRuntimeAfterInterrupt: true,
            terminateRuntimeProcessGroupOnInterrupt: true,
            preserveRuntimeOnSettledInterrupt: true,
            extractSubagentUpdate: (toolCall) =>
              toolCall.toolCallId !== "tool-call-generic-1"
                ? undefined
                : subagentPhase === "spawn"
                  ? {
                      nativeTaskId: "task-generic-1",
                      prompt: "background subagent",
                      title: "background subagent",
                      model: null,
                      status: "running",
                      childSessionId,
                      result: null,
                    }
                  : {
                      nativeTaskId: "task-generic-1",
                      prompt: "",
                      title: null,
                      model: null,
                      status: "completed",
                      childSessionId: null,
                      result: "SUB_DONE",
                    },
            makeRuntime: makeMockRuntime({
              childProcessSpawner,
              mockAgentPath,
              environment: (runtimeOrdinal) => {
                runtimeOrdinalSeen = Math.max(runtimeOrdinalSeen, runtimeOrdinal);
                return { T3_ACP_EMIT_GENERIC_TOOL_PLACEHOLDERS: "1" };
              },
              ownDetachedProcessGroup: true,
              protocolEvents,
              wrapCancel: (cancel) =>
                Effect.sync(() => {
                  cancelCalled = true;
                }).pipe(Effect.andThen(cancel)),
              wrapRuntime: (runtime) => ({
                ...runtime,
                handleSessionUpdate: (handler) =>
                  Effect.sync(() => {
                    sessionUpdateHandler = handler;
                  }).pipe(Effect.andThen(runtime.handleSessionUpdate(handler))),
              }),
            }),
          },
          selfInvocation,
        });
        const threadId = ThreadId.make("thread-acp-stop-after-soft-steer-orphan");
        const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: process.cwd(),
        });
        const modelSelection = { instanceId, model: "default" } as const;
        const runtime = yield* adapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make(
            "provider-session-acp-stop-after-soft-steer-orphan",
          ),
          modelSelection,
          runtimePolicy,
        });
        const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
        yield* runtime.events.pipe(
          Stream.runForEach((event) => Queue.offer(events, event)),
          Effect.forkScoped,
        );
        const providerThread = yield* runtime.ensureThread({
          threadId,
          modelSelection,
          runtimePolicy,
        });
        const now = yield* DateTime.now;
        yield* runtime.startTurn(
          makeTurnInput({ threadId, providerThread, instanceId, runtimePolicy, now }),
        );
        yield* Deferred.await(promptSettled);

        // Project an authoritative v2 assistant-message upsert onto the carryover
        // subagent while the deferred turn is still active.
        assert.isDefined(sessionUpdateHandler, "session update handler must be wired");
        yield* sessionUpdateHandler!({
          sessionId: childSessionId,
          update: {
            sessionUpdate: "agent_message",
            messageId: "child-message-1",
            content: [{ type: "text", text: authoritativeSubagentText }],
          },
        });
        let subagentTurnItemId: string | null = null;
        let authoritativeTextSeen = false;
        for (let attempt = 0; attempt < 64; attempt += 1) {
          const maybeEvent = yield* Queue.take(events).pipe(Effect.timeoutOption("50 millis"));
          if (Option.isNone(maybeEvent)) break;
          const event = maybeEvent.value;
          if (event.type === "turn_item.updated" && event.turnItem.type === "subagent") {
            subagentTurnItemId = event.turnItem.id;
          }
          if (
            event.type === "message.updated" &&
            event.message.text.includes(authoritativeSubagentText)
          ) {
            authoritativeTextSeen = true;
            break;
          }
        }
        assert.isTrue(
          authoritativeTextSeen,
          "pre-steer child session upsert must project as subagent assistant text",
        );

        const firstProviderTurnId = idAllocator.derive.providerTurn({
          driver: ACP_TEST_DRIVER,
          nativeTurnId: acpScopedNativeId(instanceId, "mock-session-1:turn:1"),
        });
        // Soft steer first: clears the turn, leaves the process alive.
        yield* runtime.interruptTurn({ providerThread, providerTurnId: firstProviderTurnId });
        assert.isFalse(
          cancelCalled,
          "settled soft steer must not send session/cancel before the later Stop",
        );

        let firstTerminalStatus: string | null = null;
        while (firstTerminalStatus === null) {
          const event = yield* Queue.take(events);
          if (event.type === "turn_item.updated" && event.turnItem.type === "subagent") {
            subagentTurnItemId = event.turnItem.id;
          }
          if (event.type === "turn.terminal" && event.providerTurnId === firstProviderTurnId) {
            firstTerminalStatus = event.status;
          }
        }
        assert.equal(firstTerminalStatus, "interrupted");
        assert.notEqual(subagentTurnItemId, null);
        assert.equal(
          runtimeOrdinalSeen,
          1,
          "soft steer must leave the original ACP runtime process alive",
        );

        // User Stop against the already-cleared turn: contain the orphan runtime.
        const stopExit = yield* runtime
          .interruptTurn({
            providerThread,
            providerTurnId: firstProviderTurnId,
            requestRuntimeRestart: true,
          })
          .pipe(Effect.exit);
        if (Exit.isFailure(stopExit)) {
          assert.fail(
            `cleared-turn Stop must contain the orphan runtime, not fail: ${Cause.pretty(stopExit.cause)}`,
          );
        }

        // Orphan Stop must terminalize carried-over subagents (soft steer left them
        // running on purpose; quarantine alone would leave them stuck "running").
        let subagentStopStatus: string | null = null;
        let subagentStopResult: string | null | undefined;
        let subagentStopProviderThreadId: string | null | undefined;
        let subagentUpdatedResult: string | null | undefined;
        for (let attempt = 0; attempt < 64; attempt += 1) {
          const maybeEvent = yield* Queue.take(events).pipe(Effect.timeoutOption("50 millis"));
          if (Option.isNone(maybeEvent)) break;
          const event = maybeEvent.value;
          if (
            event.type === "turn_item.updated" &&
            event.turnItem.type === "subagent" &&
            event.turnItem.id === subagentTurnItemId
          ) {
            subagentStopStatus = event.turnItem.status;
            subagentStopResult = event.turnItem.result;
            subagentStopProviderThreadId = event.turnItem.providerThreadId;
            if (subagentStopStatus === "interrupted") break;
          }
          if (
            event.type === "subagent.updated" &&
            event.subagent.status === "interrupted" &&
            event.subagent.result === authoritativeSubagentText
          ) {
            subagentUpdatedResult = event.subagent.result;
          }
        }
        assert.equal(
          subagentStopStatus,
          "interrupted",
          "orphan Stop must emit interrupted terminal for turn-1 carryover subagent",
        );
        assert.equal(
          subagentStopResult,
          authoritativeSubagentText,
          "orphan Stop must merge authoritative assistant text into the interrupted result",
        );
        assert.equal(
          subagentStopProviderThreadId,
          providerThread.id,
          "orphan Stop parent-level events must use the spawn-time parent provider thread id",
        );
        assert.equal(
          subagentUpdatedResult,
          authoritativeSubagentText,
          "orphan Stop subagent.updated must also carry the authoritative result",
        );

        yield* Queue.clear(protocolEvents);
        const secondNow = yield* DateTime.now;
        yield* runtime.startTurn(
          makeTurnInput({
            threadId,
            providerThread,
            instanceId,
            runtimePolicy,
            now: secondNow,
            ordinal: 2,
          }),
        );
        const loadAfterRestart = yield* Stream.fromQueue(protocolEvents).pipe(
          Stream.filter(
            (event) =>
              event.direction === "outgoing" &&
              (rawProtocolMethod(event) === "session/resume" ||
                rawProtocolMethod(event) === "session/new"),
          ),
          Stream.runHead,
        );
        assert.isTrue(
          Option.isSome(loadAfterRestart),
          "orphan containment must force a runtime respawn before the next turn",
        );
        assert.equal(
          runtimeOrdinalSeen,
          2,
          "Stop after soft steer must replace the orphan ACP runtime process",
        );

        // nativeTurnId is `${sessionId}:turn:${ordinal}`. The mock always uses
        // mock-session-1; ordinal 2 yields turn:2 on the replacement process.
        // Carryover was quarantined by Stop, so turn-1's subagent must not re-attach.
        subagentPhase = "complete";
        const secondProviderTurnId = idAllocator.derive.providerTurn({
          driver: ACP_TEST_DRIVER,
          nativeTurnId: acpScopedNativeId(instanceId, "mock-session-1:turn:2"),
        });
        let carriedItemStatus: string | null = null;
        let secondTerminalStatus: string | null = null;
        while (secondTerminalStatus === null) {
          const event = yield* Queue.take(events);
          if (
            event.type === "turn_item.updated" &&
            event.turnItem.type === "subagent" &&
            event.turnItem.id === subagentTurnItemId
          ) {
            carriedItemStatus = event.turnItem.status;
          }
          if (event.type === "turn.terminal" && event.providerTurnId === secondProviderTurnId) {
            secondTerminalStatus = event.status;
          }
        }
        assert.isNull(
          carriedItemStatus,
          "Stop quarantine must drop turn-1 subagent carryover on the respawned runtime",
        );
        assert.equal(secondTerminalStatus, "completed");
      }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  it.live("Direct Stop projects an interrupt-deferred terminal exactly once", () =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const path = yield* Path.Path;
      const selfInvocation = yield* resolveSelfInvocation();
      const mockAgentPath = yield* path.fromFileUrl(
        new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
      );
      const protocolEvents = yield* Queue.bounded<EffectAcpProtocol.AcpProtocolLogEvent>(256);
      const instanceId = ProviderInstanceId.make("acp-test");
      const childSessionId = "mock-child-session-direct-stop-deferred-terminal";
      let subagentPhase: "spawn" | "complete" = "spawn";
      type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
      let sessionUpdateHandler: Parameters<RuntimeService["handleSessionUpdate"]>[0] | undefined;
      const adapter = yield* makeAcpAdapterV2({
        instanceId,
        flavor: {
          driver: ACP_TEST_DRIVER,
          capabilities: AcpProviderCapabilitiesV2,
          deferFinalizeForBackgroundWork: true,
          enablePostSettleContinuation: true,
          restartRuntimeAfterInterrupt: true,
          terminateRuntimeProcessGroupOnInterrupt: true,
          preserveRuntimeOnSettledInterrupt: true,
          extractSubagentUpdate: (toolCall) =>
            toolCall.toolCallId !== "tool-call-generic-1"
              ? undefined
              : subagentPhase === "spawn"
                ? {
                    nativeTaskId: "task-generic-1",
                    prompt: "background subagent",
                    title: "background subagent",
                    model: null,
                    status: "running",
                    childSessionId,
                    result: null,
                  }
                : {
                    nativeTaskId: "task-generic-1",
                    prompt: "",
                    title: null,
                    model: null,
                    status: "completed",
                    childSessionId,
                    result: "SUB_DONE",
                  },
          makeRuntime: makeMockRuntime({
            childProcessSpawner,
            mockAgentPath,
            environment: { T3_ACP_EMIT_GENERIC_TOOL_PLACEHOLDERS: "1" },
            ownDetachedProcessGroup: true,
            protocolEvents,
            wrapRuntime: (runtime) => ({
              ...runtime,
              handleSessionUpdate: (handler) =>
                Effect.sync(() => {
                  sessionUpdateHandler = handler;
                }).pipe(Effect.andThen(runtime.handleSessionUpdate(handler))),
            }),
          }),
        },
        selfInvocation,
        continuationRequests: { offer: () => Effect.void },
      });
      const threadId = ThreadId.make("thread-acp-direct-stop-deferred-terminal");
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const modelSelection = { instanceId, model: "default" } as const;
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make(
          "provider-session-acp-direct-stop-deferred-terminal",
        ),
        modelSelection,
        runtimePolicy,
      });
      if (runtime.hasPendingBackgroundWork === undefined) {
        return yield* Effect.die(
          "ACP runtime must expose hasPendingBackgroundWork when post-settle continuation is enabled.",
        );
      }
      const hasPendingBackgroundWork = runtime.hasPendingBackgroundWork;
      const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
      yield* runtime.events.pipe(
        Stream.runForEach((event) => Queue.offer(events, event)),
        Effect.forkScoped,
      );
      const providerThread = yield* runtime.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy,
      });
      const now = yield* DateTime.now;
      yield* runtime.startTurn(
        makeTurnInput({ threadId, providerThread, instanceId, runtimePolicy, now }),
      );
      yield* Stream.fromQueue(protocolEvents).pipe(
        Stream.filter(
          (event) =>
            event.direction === "incoming" &&
            event.stage === "raw" &&
            typeof event.payload === "string" &&
            event.payload.includes('"stopReason"'),
        ),
        Stream.runHead,
      );
      yield* Effect.yieldNow;
      yield* Effect.yieldNow;

      const providerTurnId = idAllocator.derive.providerTurn({
        driver: ACP_TEST_DRIVER,
        nativeTurnId: acpScopedNativeId(instanceId, "mock-session-1:turn:1"),
      });
      yield* runtime.interruptTurn({ providerThread, providerTurnId });
      let rootTerminal: string | null = null;
      while (rootTerminal === null) {
        const event = yield* Queue.take(events);
        if (event.type === "turn.terminal" && event.providerTurnId === providerTurnId) {
          rootTerminal = event.status;
        }
      }
      assert.equal(rootTerminal, "interrupted");
      assert.isDefined(sessionUpdateHandler, "session update handler must be wired");

      subagentPhase = "complete";
      yield* sessionUpdateHandler!({
        sessionId: childSessionId,
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "tool-call-generic-1",
          title: "background subagent",
          kind: "other",
          status: "completed",
          rawOutput: { content: "SUB_DONE" },
        },
      });
      yield* Effect.yieldNow;
      let completedBeforeStop = 0;
      let polled = yield* Queue.poll(events);
      while (Option.isSome(polled)) {
        const event = polled.value;
        if (
          event.type === "turn_item.updated" &&
          event.turnItem.type === "subagent" &&
          event.turnItem.status === "completed"
        ) {
          completedBeforeStop += 1;
        }
        polled = yield* Queue.poll(events);
      }
      assert.equal(completedBeforeStop, 0);
      assert.isTrue(
        yield* hasPendingBackgroundWork,
        "interrupt-deferred terminal must pin until hard-stop projection",
      );

      const stopExit = yield* runtime
        .interruptTurn({
          providerThread,
          providerTurnId,
          requestRuntimeRestart: true,
        })
        .pipe(Effect.exit);
      if (Exit.isFailure(stopExit)) {
        assert.fail(`Direct Stop must contain the orphan runtime: ${Cause.pretty(stopExit.cause)}`);
      }

      let completedAfterStop = 0;
      for (let attempt = 0; attempt < 64; attempt += 1) {
        const maybeEvent = yield* Queue.take(events).pipe(Effect.timeoutOption("50 millis"));
        if (Option.isNone(maybeEvent)) break;
        const event = maybeEvent.value;
        if (
          event.type === "turn_item.updated" &&
          event.turnItem.type === "subagent" &&
          event.turnItem.status === "completed"
        ) {
          completedAfterStop += 1;
        }
      }
      assert.equal(completedAfterStop, 1);
      assert.isFalse(yield* hasPendingBackgroundWork);
    }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  it.effect(
    "settled soft interrupt skips cancel when prompt wire is settled before completion callback",
    () =>
      Effect.gen(function* () {
        const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const path = yield* Path.Path;
        const selfInvocation = yield* resolveSelfInvocation();
        const mockAgentPath = yield* path.fromFileUrl(
          new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
        );
        const protocolEvents = yield* Queue.bounded<EffectAcpProtocol.AcpProtocolLogEvent>(256);
        const instanceId = ProviderInstanceId.make("acp-test");
        let subagentPhase: "spawn" | "complete" = "spawn";
        let cancelCalled = false;
        const promptPhases: Array<string> = [];
        // Gate adapter-visible prompt return so we can open the race window after
        // the native stopReason is on the wire. Release lets Effect.tap mark
        // promptWireSettled before the completion callback requests the permit;
        // interrupt then ORs wire-done with promptSettled under the permit.
        const promptWireReturned = yield* Deferred.make<void>();
        const releasePromptCompletion = yield* Deferred.make<void>();
        const adapter = yield* makeAcpAdapterV2({
          instanceId,
          flavor: {
            driver: ACP_TEST_DRIVER,
            capabilities: AcpProviderCapabilitiesV2,
            deferFinalizeForBackgroundWork: true,
            // Production Grok flags: without settled-soft, a steer soft-cancels.
            restartRuntimeAfterInterrupt: true,
            terminateRuntimeProcessGroupOnInterrupt: true,
            preserveRuntimeOnSettledInterrupt: true,
            extractSubagentUpdate: (toolCall) =>
              toolCall.toolCallId !== "tool-call-generic-1"
                ? undefined
                : subagentPhase === "spawn"
                  ? {
                      nativeTaskId: "task-generic-1",
                      prompt: "background subagent",
                      title: "background subagent",
                      model: null,
                      status: "running",
                      childSessionId: null,
                      result: null,
                    }
                  : {
                      nativeTaskId: "task-generic-1",
                      prompt: "",
                      title: null,
                      model: null,
                      status: "completed",
                      childSessionId: null,
                      result: "SUB_DONE",
                    },
            makeRuntime: makeMockRuntime({
              childProcessSpawner,
              mockAgentPath,
              environment: { T3_ACP_EMIT_GENERIC_TOOL_PLACEHOLDERS: "1" },
              protocolEvents,
              wrapCancel: (cancel) =>
                Effect.sync(() => {
                  cancelCalled = true;
                }).pipe(Effect.andThen(cancel)),
              wrapRuntime: (runtime) => ({
                ...runtime,
                prompt: (payload) =>
                  Effect.gen(function* () {
                    promptPhases.push("prompt-start");
                    const result = yield* runtime.prompt(payload);
                    promptPhases.push("wire-returned");
                    yield* Deferred.succeed(promptWireReturned, undefined);
                    yield* Deferred.await(releasePromptCompletion);
                    promptPhases.push("completion-released");
                    return result;
                  }),
              }),
            }),
          },
          selfInvocation,
        });
        const threadId = ThreadId.make("thread-acp-settled-soft-admission-race");
        const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: process.cwd(),
        });
        const modelSelection = { instanceId, model: "default" } as const;
        const runtime = yield* adapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make(
            "provider-session-acp-settled-soft-admission-race",
          ),
          modelSelection,
          runtimePolicy,
        });
        const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
        yield* runtime.events.pipe(
          Stream.runForEach((event) => Queue.offer(events, event)),
          Effect.forkScoped,
        );
        const providerThread = yield* runtime.ensureThread({
          threadId,
          modelSelection,
          runtimePolicy,
        });
        const now = yield* DateTime.now;
        yield* runtime.startTurn(
          makeTurnInput({ threadId, providerThread, instanceId, runtimePolicy, now }),
        );
        yield* Deferred.await(promptWireReturned);
        yield* Stream.fromQueue(protocolEvents).pipe(
          Stream.filter(
            (event) =>
              event.direction === "incoming" &&
              event.stage === "raw" &&
              typeof event.payload === "string" &&
              event.payload.includes('"stopReason"'),
          ),
          Stream.runHead,
        );
        assert.deepEqual(promptPhases, ["prompt-start", "wire-returned"]);

        const firstProviderTurnId = idAllocator.derive.providerTurn({
          driver: ACP_TEST_DRIVER,
          nativeTurnId: acpScopedNativeId(instanceId, "mock-session-1:turn:1"),
        });
        // Fork interrupt while the adapter-side return is still gated. Release so
        // promptWireSettled completes (Effect.tap) before/while the completion
        // callback contends for runtimeCallbackPermit. Holding the gate forever
        // would also block the wire signal (same Effect resolution), so release
        // is required; the assertion is cancel skipped after that race window.
        const interruptFiber = yield* runtime
          .interruptTurn({ providerThread, providerTurnId: firstProviderTurnId })
          .pipe(Effect.forkScoped);
        yield* Deferred.succeed(releasePromptCompletion, undefined);
        for (let attempt = 0; attempt < 20; attempt += 1) {
          if (promptPhases.includes("completion-released")) break;
          yield* Effect.yieldNow;
        }
        yield* TestClock.adjust("10 seconds");
        yield* Fiber.join(interruptFiber);

        assert.includeMembers(promptPhases, [
          "prompt-start",
          "wire-returned",
          "completion-released",
        ]);
        assert.isFalse(
          cancelCalled,
          "settled soft steer must skip session/cancel once the prompt wire has settled",
        );

        let firstTerminalStatus: string | null = null;
        while (firstTerminalStatus === null) {
          const event = yield* Queue.take(events);
          if (event.type === "turn.terminal" && event.providerTurnId === firstProviderTurnId) {
            firstTerminalStatus = event.status;
          }
        }
        assert.equal(firstTerminalStatus, "interrupted");
        assert.equal(subagentPhase, "spawn");
      }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  it.effect(
    "does not pin hasPendingBackgroundWork when a late TaskOutput re-reports an in-turn-handled task",
    () =>
      Effect.gen(function* () {
        const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const path = yield* Path.Path;
        const selfInvocation = yield* resolveSelfInvocation();
        const mockAgentPath = yield* path.fromFileUrl(
          new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
        );
        const protocolEvents = yield* Queue.bounded<EffectAcpProtocol.AcpProtocolLogEvent>(256);
        const continuationRequests: Array<ProviderContinuationRequests.ProviderContinuationRequest> =
          [];
        const instanceId = ProviderInstanceId.make("acp-test");
        const adapter = yield* makeAcpAdapterV2({
          instanceId,
          flavor: {
            driver: ACP_TEST_DRIVER,
            capabilities: AcpProviderCapabilitiesV2,
            enablePostSettleContinuation: true,
            extractBackgroundTaskId: (toolCall) =>
              toolCall.toolCallId === "tool-call-monitor-1" ? "task-monitor-1" : undefined,
            extractBackgroundTaskCompletion: (toolCall) =>
              toolCall.toolCallId === "tool-call-fetch-1"
                ? [
                    {
                      taskId: "task-monitor-1",
                      status: toolCall.status === "completed" ? "completed" : "running",
                      appendOutput: toolCall.status === "completed" ? "MONITOR_LISTING_TOKEN" : "",
                    },
                  ]
                : [],
            makeRuntime: makeMockRuntime({
              childProcessSpawner,
              mockAgentPath,
              environment: {
                T3_ACP_EMIT_IN_TURN_TASKOUTPUT_THEN_LATE_DUPLICATE: "1",
              },
              protocolEvents,
            }),
          },
          selfInvocation,
          continuationRequests: {
            offer: (request) =>
              Effect.sync(() => {
                continuationRequests.push(request);
              }),
          },
        });
        const threadId = ThreadId.make("thread-acp-already-handled-wake-pin");
        const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: process.cwd(),
        });
        const modelSelection = { instanceId, model: "default" } as const;
        const runtime = yield* adapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make(
            "provider-session-acp-already-handled-wake-pin",
          ),
          modelSelection,
          runtimePolicy,
        });
        if (runtime.hasPendingBackgroundWork === undefined) {
          return yield* Effect.die(
            "ACP runtime must expose hasPendingBackgroundWork when post-settle continuation is enabled.",
          );
        }
        const hasPendingBackgroundWork = runtime.hasPendingBackgroundWork;
        const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
        yield* runtime.events.pipe(
          Stream.runForEach((event) => Queue.offer(events, event)),
          Effect.forkScoped,
        );
        const providerThread = yield* runtime.ensureThread({
          threadId,
          modelSelection,
          runtimePolicy,
        });
        const now = yield* DateTime.now;
        yield* runtime.startTurn(
          makeTurnInput({ threadId, providerThread, instanceId, runtimePolicy, now }),
        );
        const providerTurnId = idAllocator.derive.providerTurn({
          driver: ACP_TEST_DRIVER,
          nativeTurnId: acpScopedNativeId(instanceId, "mock-session-1:turn:1"),
        });

        let terminalStatus: string | null = null;
        while (terminalStatus === null) {
          const event = yield* Queue.take(events);
          if (event.type === "turn.terminal" && event.providerTurnId === providerTurnId) {
            terminalStatus = event.status;
          }
        }
        assert.equal(terminalStatus, "completed");

        // Wait for the late post-finalize duplicate TaskOutput frame.
        yield* Stream.fromQueue(protocolEvents).pipe(
          Stream.filter(
            (event) =>
              event.direction === "incoming" &&
              event.stage === "raw" &&
              typeof event.payload === "string" &&
              event.payload.includes("MONITOR_LISTING_TOKEN_LATE"),
          ),
          Stream.runHead,
        );
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;

        assert.lengthOf(
          continuationRequests,
          0,
          "already-handled late TaskOutput must not open a continuation run",
        );
        assert.isFalse(
          yield* hasPendingBackgroundWork,
          "wake buffer must not stay non-empty and pin idle release after an already-handled re-report",
        );
      }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  it.effect(
    "keeps a dispatched continuation offer sticky until a turn starts or the worker drops it",
    () =>
      Effect.gen(function* () {
        const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const path = yield* Path.Path;
        const selfInvocation = yield* resolveSelfInvocation();
        const mockAgentPath = yield* path.fromFileUrl(
          new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
        );
        const continuationRequests: Array<ProviderContinuationRequests.ProviderContinuationRequest> =
          [];
        type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
        let sessionUpdateHandler: Parameters<RuntimeService["handleSessionUpdate"]>[0] | undefined;
        const instanceId = ProviderInstanceId.make("acp-test");
        const adapter = yield* makeAcpAdapterV2({
          instanceId,
          flavor: {
            driver: ACP_TEST_DRIVER,
            capabilities: AcpProviderCapabilitiesV2,
            enablePostSettleContinuation: true,
            makeRuntime: makeMockRuntime({
              childProcessSpawner,
              mockAgentPath,
              wrapRuntime: (runtime) => ({
                ...runtime,
                handleSessionUpdate: (handler) =>
                  Effect.sync(() => {
                    sessionUpdateHandler = handler;
                  }).pipe(Effect.andThen(runtime.handleSessionUpdate(handler))),
              }),
            }),
          },
          selfInvocation,
          continuationRequests: {
            offer: (request) =>
              Effect.sync(() => {
                continuationRequests.push(request);
              }),
          },
        });
        const threadId = ThreadId.make("thread-acp-sticky-continuation-dispatch");
        const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: process.cwd(),
        });
        const modelSelection = { instanceId, model: "default" } as const;
        const runtime = yield* adapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make(
            "provider-session-acp-sticky-continuation-dispatch",
          ),
          modelSelection,
          runtimePolicy,
        });
        const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
        yield* runtime.events.pipe(
          Stream.runForEach((event) => Queue.offer(events, event)),
          Effect.forkScoped,
        );
        const providerThread = yield* runtime.ensureThread({
          threadId,
          modelSelection,
          runtimePolicy,
        });
        const now = yield* DateTime.now;
        yield* runtime.startTurn(
          makeTurnInput({ threadId, providerThread, instanceId, runtimePolicy, now }),
        );
        const providerTurnId = idAllocator.derive.providerTurn({
          driver: ACP_TEST_DRIVER,
          nativeTurnId: acpScopedNativeId(instanceId, "mock-session-1:turn:1"),
        });
        let terminalStatus: string | null = null;
        while (terminalStatus === null) {
          const event = yield* Queue.take(events);
          if (event.type === "turn.terminal" && event.providerTurnId === providerTurnId) {
            terminalStatus = event.status;
          }
        }
        assert.equal(terminalStatus, "completed");
        assert.isDefined(sessionUpdateHandler, "session update handler must be wired");

        const lateTool = (toolCallId: string) =>
          sessionUpdateHandler!({
            sessionId: "mock-session-1",
            update: {
              sessionUpdate: "tool_call_update",
              toolCallId,
              title: "Late tool result",
              kind: "other",
              status: "completed",
              rawOutput: { output: toolCallId },
            },
          });
        yield* lateTool("first-late-result");
        assert.lengthOf(continuationRequests, 1);
        const first = continuationRequests[0]!;
        assert.isDefined(first.dispatchIfCurrent);
        assert.isTrue(Option.isSome(yield* first.dispatchIfCurrent!(Effect.void)));

        yield* lateTool("second-frame-before-dispatched-turn-starts");
        assert.lengthOf(
          continuationRequests,
          1,
          "late frames must not enqueue duplicate continuations during dispatch-to-start",
        );

        assert.isDefined(first.clearIfCurrent);
        yield* first.clearIfCurrent!();
        yield* lateTool("new-result-after-worker-drop");
        assert.lengthOf(continuationRequests, 2);
      }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  it.effect("keeps a buffered continuation current when a user turn starts before dispatch", () =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const path = yield* Path.Path;
      const selfInvocation = yield* resolveSelfInvocation();
      const mockAgentPath = yield* path.fromFileUrl(
        new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
      );
      const continuationRequests: Array<ProviderContinuationRequests.ProviderContinuationRequest> =
        [];
      const userPromptStarted = yield* Deferred.make<void>();
      const releaseUserPrompt = yield* Deferred.make<void>();
      const bufferedAssistantText = "BUFFERED_WAKE_QUEUED_AFTER_USER";
      let promptOrdinal = 0;
      type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
      let sessionUpdateHandler: Parameters<RuntimeService["handleSessionUpdate"]>[0] | undefined;
      const instanceId = ProviderInstanceId.make("acp-test");
      const adapter = yield* makeAcpAdapterV2({
        instanceId,
        flavor: {
          driver: ACP_TEST_DRIVER,
          capabilities: AcpProviderCapabilitiesV2,
          deferFinalizeForBackgroundWork: true,
          enablePostSettleContinuation: true,
          makeRuntime: makeMockRuntime({
            childProcessSpawner,
            mockAgentPath,
            wrapRuntime: (runtime) => ({
              ...runtime,
              handleSessionUpdate: (handler) =>
                Effect.sync(() => {
                  sessionUpdateHandler = handler;
                }).pipe(Effect.andThen(runtime.handleSessionUpdate(handler))),
              prompt: (payload) =>
                Effect.gen(function* () {
                  promptOrdinal += 1;
                  const currentPromptOrdinal = promptOrdinal;
                  const result = yield* runtime.prompt(payload);
                  if (currentPromptOrdinal === 2) {
                    yield* Deferred.succeed(userPromptStarted, undefined);
                    yield* Deferred.await(releaseUserPrompt);
                  }
                  return result;
                }),
            }),
          }),
        },
        selfInvocation,
        continuationRequests: {
          offer: (request) =>
            Effect.sync(() => {
              continuationRequests.push(request);
            }),
        },
      });
      const threadId = ThreadId.make("thread-acp-buffered-continuation-user-race");
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const modelSelection = { instanceId, model: "default" } as const;
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make(
          "provider-session-acp-buffered-continuation-user-race",
        ),
        modelSelection,
        runtimePolicy,
      });
      if (runtime.hasPendingBackgroundWork === undefined) {
        return yield* Effect.die(
          "ACP runtime must expose hasPendingBackgroundWork when post-settle continuation is enabled.",
        );
      }
      const hasPendingBackgroundWork = runtime.hasPendingBackgroundWork;
      const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
      yield* runtime.events.pipe(
        Stream.runForEach((event) => Queue.offer(events, event)),
        Effect.forkScoped,
      );
      const providerThread = yield* runtime.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy,
      });
      yield* runtime.startTurn(
        makeTurnInput({
          threadId,
          providerThread,
          instanceId,
          runtimePolicy,
          now: yield* DateTime.now,
        }),
      );
      const firstProviderTurnId = idAllocator.derive.providerTurn({
        driver: ACP_TEST_DRIVER,
        nativeTurnId: acpScopedNativeId(instanceId, "mock-session-1:turn:1"),
      });
      let firstTerminalStatus: string | null = null;
      while (firstTerminalStatus === null) {
        const event = yield* Queue.take(events);
        if (event.type === "turn.terminal" && event.providerTurnId === firstProviderTurnId) {
          firstTerminalStatus = event.status;
        }
      }
      assert.equal(firstTerminalStatus, "completed");
      assert.isDefined(sessionUpdateHandler, "session update handler must be wired");

      yield* sessionUpdateHandler!({
        sessionId: "mock-session-1",
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: bufferedAssistantText },
        },
      });
      assert.lengthOf(continuationRequests, 1);
      const continuationRequest = continuationRequests[0]!;
      assert.isDefined(continuationRequest.dispatchIfCurrent);

      yield* runtime.startTurn(
        makeTurnInput({
          threadId,
          providerThread,
          instanceId,
          runtimePolicy,
          now: yield* DateTime.now,
          ordinal: 2,
          messageText: "User turn won the continuation dispatch race.",
        }),
      );
      yield* Deferred.await(userPromptStarted);
      let continuationDispatched = false;
      const dispatchOutcome = yield* continuationRequest.dispatchIfCurrent!(
        Effect.sync(() => {
          continuationDispatched = true;
        }),
      );
      assert.isTrue(
        Option.isSome(dispatchOutcome),
        "queue_after_active dispatch must remain current while the user run is active",
      );
      assert.isTrue(continuationDispatched);
      yield* Deferred.succeed(releaseUserPrompt, undefined);

      const userProviderTurnId = idAllocator.derive.providerTurn({
        driver: ACP_TEST_DRIVER,
        nativeTurnId: acpScopedNativeId(instanceId, "mock-session-1:turn:2"),
      });
      let userTerminalStatus: string | null = null;
      while (userTerminalStatus === null) {
        const event = yield* Queue.take(events);
        if (event.type === "turn.terminal" && event.providerTurnId === userProviderTurnId) {
          userTerminalStatus = event.status;
        }
      }
      assert.equal(userTerminalStatus, "completed");
      assert.isTrue(
        yield* hasPendingBackgroundWork,
        "the queued continuation must retain ownership of its buffered wake traffic",
      );

      yield* runtime.startTurn(
        makeTurnInput({
          threadId,
          providerThread,
          instanceId,
          runtimePolicy,
          now: yield* DateTime.now,
          ordinal: 3,
          messageCreatedBy: "agent",
          messageCreationSource: "provider",
          messageText: "Background task completed.",
        }),
      );
      yield* TestClock.adjust("3 seconds");
      const continuationProviderTurnId = idAllocator.derive.providerTurn({
        driver: ACP_TEST_DRIVER,
        nativeTurnId: acpScopedNativeId(instanceId, "mock-session-1:turn:3"),
      });
      let continuationTerminalStatus: string | null = null;
      let bufferedTextSeen = false;
      while (continuationTerminalStatus === null) {
        const event = yield* Queue.take(events);
        if (
          event.type === "message.updated" &&
          event.message.role === "assistant" &&
          event.message.text.includes(bufferedAssistantText)
        ) {
          bufferedTextSeen = true;
        }
        if (event.type === "turn.terminal" && event.providerTurnId === continuationProviderTurnId) {
          continuationTerminalStatus = event.status;
        }
      }
      assert.equal(continuationTerminalStatus, "completed");
      assert.isTrue(bufferedTextSeen, "continuation must drain the wake buffer after the user run");
      assert.isFalse(yield* hasPendingBackgroundWork);
    }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  it.effect(
    "holds a settled turn until the injected monitor report streams instead of finalizing into it",
    () =>
      Effect.gen(function* () {
        const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const fileSystem = yield* FileSystem.FileSystem;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const path = yield* Path.Path;
        const selfInvocation = yield* resolveSelfInvocation();
        const mockAgentPath = yield* path.fromFileUrl(
          new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
        );
        const triggerDir = yield* fileSystem.makeTempDirectoryScoped();
        const triggerPath = path.join(triggerDir, "report-trigger");
        const protocolEvents = yield* Queue.bounded<EffectAcpProtocol.AcpProtocolLogEvent>(256);
        const instanceId = ProviderInstanceId.make("acp-test");
        const adapter = yield* makeAcpAdapterV2({
          instanceId,
          flavor: {
            driver: ACP_TEST_DRIVER,
            capabilities: AcpProviderCapabilitiesV2,
            deferFinalizeForBackgroundWork: true,
            extractBackgroundTaskId: (toolCall) =>
              toolCall.toolCallId === "tool-call-monitor-1" ? "task-monitor-1" : undefined,
            extractBackgroundToolMutation: (text) =>
              text.includes('Monitor "task-monitor-1" ended')
                ? [{ taskId: "task-monitor-1", status: "completed", appendOutput: "" }]
                : [],
            extractBackgroundTaskCompletion: (toolCall) =>
              toolCall.toolCallId === "tool-call-fetch-1"
                ? [
                    {
                      taskId: "task-monitor-1",
                      status: toolCall.status === "completed" ? "completed" : "running",
                      appendOutput: toolCall.status === "completed" ? "MONITOR_LISTING_TOKEN" : "",
                    },
                  ]
                : [],
            makeRuntime: makeMockRuntime({
              childProcessSpawner,
              mockAgentPath,
              environment: {
                T3_ACP_EMIT_POST_SETTLE_MONITOR_FLOW: "1",
                T3_ACP_INJECTED_REPORT_TRIGGER_PATH: triggerPath,
              },
              protocolEvents,
            }),
          },
          selfInvocation,
        });
        const threadId = ThreadId.make("thread-acp-injected-report-hold");
        const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: process.cwd(),
        });
        const modelSelection = { instanceId, model: "default" } as const;
        const runtime = yield* adapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make("provider-session-acp-injected-report"),
          modelSelection,
          runtimePolicy,
        });
        const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
        yield* runtime.events.pipe(
          Stream.runForEach((event) => Queue.offer(events, event)),
          Effect.forkScoped,
        );
        const providerThread = yield* runtime.ensureThread({
          threadId,
          modelSelection,
          runtimePolicy,
        });
        const now = yield* DateTime.now;
        yield* runtime.startTurn(
          makeTurnInput({ threadId, providerThread, instanceId, runtimePolicy, now }),
        );
        const providerTurnId = idAllocator.derive.providerTurn({
          driver: ACP_TEST_DRIVER,
          nativeTurnId: acpScopedNativeId(instanceId, "mock-session-1:turn:1"),
        });

        // Wait (real time) until the post-settle end notice and TaskOutput
        // hydration are ingested: the hydrated monitor card carries the
        // fetched listing.
        let reportSeen = false;
        const trackReport = (event: ProviderAdapter.ProviderAdapterV2Event): void => {
          if (
            event.type === "turn_item.updated" &&
            event.turnItem.type === "assistant_message" &&
            event.turnItem.text.includes("MONITOR_REPORT_TOKEN")
          ) {
            reportSeen = true;
          }
        };
        let hydrated = false;
        while (!hydrated) {
          const event = yield* Queue.take(events);
          if (
            event.type === "turn_item.updated" &&
            event.turnItem.type === "command_execution" &&
            event.turnItem.status === "completed" &&
            (event.turnItem.output ?? "").includes("MONITOR_LISTING_TOKEN")
          ) {
            hydrated = true;
          }
        }
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;

        // Pre-fix the 2s deferred-finalize debounce fires here and the report
        // streamed by the injected turn afterwards is dropped on the floor.
        yield* TestClock.adjust("3 seconds");
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;
        let drained = yield* Queue.poll(events);
        while (Option.isSome(drained)) {
          trackReport(drained.value);
          assert.notEqual(
            drained.value.type,
            "turn.terminal",
            "deferred finalize must hold while the injected-turn report is owed",
          );
          drained = yield* Queue.poll(events);
        }

        // Release the report, then the normal debounce finalizes the turn.
        yield* fileSystem.writeFileString(triggerPath, "go");
        yield* Stream.fromQueue(protocolEvents).pipe(
          Stream.filter(
            (event) =>
              event.direction === "incoming" &&
              event.stage === "raw" &&
              typeof event.payload === "string" &&
              event.payload.includes("MONITOR_REPORT_TOKEN"),
          ),
          Stream.runHead,
        );
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;
        yield* TestClock.adjust("3 seconds");

        let terminalStatus: string | null = null;
        while (terminalStatus === null) {
          const event = yield* Queue.take(events);
          trackReport(event);
          if (event.type === "turn.terminal" && event.providerTurnId === providerTurnId) {
            terminalStatus = event.status;
          }
        }
        assert.equal(terminalStatus, "completed");
        assert.isTrue(
          reportSeen,
          "the injected-turn report must project before the turn finalizes",
        );
      }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  it.effect(
    "settle-without-report held turn with mid-hold ext completion does not open a wake after the injected report",
    () =>
      Effect.gen(function* () {
        const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const fileSystem = yield* FileSystem.FileSystem;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const path = yield* Path.Path;
        const selfInvocation = yield* resolveSelfInvocation();
        const mockAgentPath = yield* path.fromFileUrl(
          new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
        );
        const triggerDir = yield* fileSystem.makeTempDirectoryScoped();
        const triggerPath = path.join(triggerDir, "report-trigger");
        const protocolEvents = yield* Queue.bounded<EffectAcpProtocol.AcpProtocolLogEvent>(256);
        const continuationRequests: Array<ProviderContinuationRequests.ProviderContinuationRequest> =
          [];
        const capturedMutation: {
          current:
            | ((mutation: {
                readonly sessionId: string;
                readonly taskId: string;
                readonly status: "running" | "completed" | "failed";
              }) => Effect.Effect<void>)
            | null;
        } = { current: null };
        const instanceId = ProviderInstanceId.make("acp-test");
        const adapter = yield* makeAcpAdapterV2({
          instanceId,
          flavor: {
            driver: ACP_TEST_DRIVER,
            capabilities: AcpProviderCapabilitiesV2,
            deferFinalizeForBackgroundWork: true,
            enablePostSettleContinuation: true,
            extractBackgroundTaskId: (toolCall) =>
              toolCall.toolCallId === "tool-call-monitor-1" ? "task-monitor-1" : undefined,
            extractBackgroundToolMutation: (text) =>
              text.includes('Monitor "task-monitor-1" ended')
                ? [{ taskId: "task-monitor-1", status: "completed", appendOutput: "" }]
                : [],
            extractBackgroundTaskCompletion: (toolCall) =>
              toolCall.toolCallId === "tool-call-fetch-1"
                ? [
                    {
                      taskId: "task-monitor-1",
                      status: toolCall.status === "completed" ? "completed" : "running",
                      appendOutput: toolCall.status === "completed" ? "MONITOR_LISTING_TOKEN" : "",
                    },
                  ]
                : [],
            registerExtensions: (context) =>
              Effect.sync(() => {
                capturedMutation.current = context.applyBackgroundTaskMutation;
              }),
            makeRuntime: makeMockRuntime({
              childProcessSpawner,
              mockAgentPath,
              environment: {
                T3_ACP_EMIT_POST_SETTLE_MONITOR_FLOW: "1",
                T3_ACP_INJECTED_REPORT_TRIGGER_PATH: triggerPath,
              },
              protocolEvents,
            }),
          },
          selfInvocation,
          continuationRequests: {
            offer: (request) =>
              Effect.sync(() => {
                continuationRequests.push(request);
              }),
          },
        });
        const threadId = ThreadId.make("thread-acp-settle-hold-ext-complete-no-wake");
        const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: process.cwd(),
        });
        const modelSelection = { instanceId, model: "default" } as const;
        const runtime = yield* adapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make(
            "provider-session-acp-settle-hold-ext-complete-no-wake",
          ),
          modelSelection,
          runtimePolicy,
        });
        const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
        yield* runtime.events.pipe(
          Stream.runForEach((event) => Queue.offer(events, event)),
          Effect.forkScoped,
        );
        const providerThread = yield* runtime.ensureThread({
          threadId,
          modelSelection,
          runtimePolicy,
        });
        const now = yield* DateTime.now;
        yield* runtime.startTurn(
          makeTurnInput({ threadId, providerThread, instanceId, runtimePolicy, now }),
        );
        const providerTurnId = idAllocator.derive.providerTurn({
          driver: ACP_TEST_DRIVER,
          nativeTurnId: acpScopedNativeId(instanceId, "mock-session-1:turn:1"),
        });

        let reportSeen = false;
        const trackReport = (event: ProviderAdapter.ProviderAdapterV2Event): void => {
          if (
            event.type === "turn_item.updated" &&
            event.turnItem.type === "assistant_message" &&
            event.turnItem.text.includes("MONITOR_REPORT_TOKEN")
          ) {
            reportSeen = true;
          }
        };
        let hydrated = false;
        while (!hydrated) {
          const event = yield* Queue.take(events);
          if (
            event.type === "turn_item.updated" &&
            event.turnItem.type === "command_execution" &&
            event.turnItem.status === "completed" &&
            (event.turnItem.output ?? "").includes("MONITOR_LISTING_TOKEN")
          ) {
            hydrated = true;
          }
        }
        // Settled-held window: prompt returned, deferred finalize is holding for
        // the injected report. An x.ai/task_completed ext mutation must not arm
        // midTurnUnreported and open a wake after the report streams.
        const applyMutation = capturedMutation.current;
        if (applyMutation === null) {
          return yield* Effect.die("registerExtensions must capture applyBackgroundTaskMutation");
        }
        yield* applyMutation({
          sessionId: "mock-session-1",
          taskId: "task-monitor-1",
          status: "completed",
        });
        assert.lengthOf(
          continuationRequests,
          0,
          "ext completion during the settled-held window must not offer mid-hold",
        );

        yield* TestClock.adjust("3 seconds");
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;
        let drained = yield* Queue.poll(events);
        while (Option.isSome(drained)) {
          trackReport(drained.value);
          assert.notEqual(
            drained.value.type,
            "turn.terminal",
            "deferred finalize must hold while the injected-turn report is owed",
          );
          drained = yield* Queue.poll(events);
        }

        yield* fileSystem.writeFileString(triggerPath, "go");
        yield* Stream.fromQueue(protocolEvents).pipe(
          Stream.filter(
            (event) =>
              event.direction === "incoming" &&
              event.stage === "raw" &&
              typeof event.payload === "string" &&
              event.payload.includes("MONITOR_REPORT_TOKEN"),
          ),
          Stream.runHead,
        );
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;
        yield* TestClock.adjust("3 seconds");

        let terminalStatus: string | null = null;
        while (terminalStatus === null) {
          const event = yield* Queue.take(events);
          trackReport(event);
          if (event.type === "turn.terminal" && event.providerTurnId === providerTurnId) {
            terminalStatus = event.status;
          }
        }
        assert.equal(terminalStatus, "completed");
        assert.isTrue(
          reportSeen,
          "the injected-turn report must project before the turn finalizes",
        );
        assert.lengthOf(
          continuationRequests,
          0,
          "settle-without-report with mid-hold ext completion must not open a wake after the report streams",
        );
      }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  it.effect(
    "pre-settle ext completion arm is cleared when the report precedes its end notice",
    () =>
      Effect.gen(function* () {
        const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const path = yield* Path.Path;
        const selfInvocation = yield* resolveSelfInvocation();
        const mockAgentPath = yield* path.fromFileUrl(
          new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
        );
        const protocolEvents = yield* Queue.bounded<EffectAcpProtocol.AcpProtocolLogEvent>(256);
        const continuationRequests: Array<ProviderContinuationRequests.ProviderContinuationRequest> =
          [];
        type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
        let sessionUpdateHandler: Parameters<RuntimeService["handleSessionUpdate"]>[0] | undefined;
        const promptGate = yield* Deferred.make<EffectAcpSchema.PromptResponse>();
        const capturedMutation: {
          current:
            | ((mutation: {
                readonly sessionId: string;
                readonly taskId: string;
                readonly status: "running" | "completed" | "failed";
              }) => Effect.Effect<void>)
            | null;
        } = { current: null };
        const instanceId = ProviderInstanceId.make("acp-test");
        const adapter = yield* makeAcpAdapterV2({
          instanceId,
          flavor: {
            driver: ACP_TEST_DRIVER,
            capabilities: AcpProviderCapabilitiesV2,
            deferFinalizeForBackgroundWork: true,
            enablePostSettleContinuation: true,
            extractBackgroundTaskId: (toolCall) =>
              toolCall.toolCallId === "tool-call-monitor-1" ? "task-monitor-1" : undefined,
            extractBackgroundToolMutation: (text) =>
              text.includes('Monitor "task-monitor-1" ended')
                ? [{ taskId: "task-monitor-1", status: "completed", appendOutput: "" }]
                : [],
            registerExtensions: (context) =>
              Effect.sync(() => {
                capturedMutation.current = context.applyBackgroundTaskMutation;
              }),
            makeRuntime: makeMockRuntime({
              childProcessSpawner,
              mockAgentPath,
              environment: { T3_ACP_HANG_PROMPT_FOREVER: "1" },
              protocolEvents,
              wrapRuntime: (runtime) => ({
                ...runtime,
                handleSessionUpdate: (handler) =>
                  Effect.sync(() => {
                    sessionUpdateHandler = handler;
                  }).pipe(Effect.andThen(runtime.handleSessionUpdate(handler))),
                prompt: () => Deferred.await(promptGate),
              }),
            }),
          },
          selfInvocation,
          continuationRequests: {
            offer: (request) =>
              Effect.sync(() => {
                continuationRequests.push(request);
              }),
          },
        });
        const threadId = ThreadId.make("thread-acp-pre-settle-arm-cleared-by-report");
        const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: process.cwd(),
        });
        const modelSelection = { instanceId, model: "default" } as const;
        const runtime = yield* adapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make(
            "provider-session-acp-pre-settle-arm-cleared-by-report",
          ),
          modelSelection,
          runtimePolicy,
        });
        const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
        yield* runtime.events.pipe(
          Stream.runForEach((event) => Queue.offer(events, event)),
          Effect.forkScoped,
        );
        const providerThread = yield* runtime.ensureThread({
          threadId,
          modelSelection,
          runtimePolicy,
        });
        const now = yield* DateTime.now;
        yield* runtime
          .startTurn(
            makeTurnInput({ threadId, providerThread, instanceId, runtimePolicy, now, ordinal: 1 }),
          )
          .pipe(Effect.forkScoped);
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;
        assert.isDefined(sessionUpdateHandler);
        const applyMutation = capturedMutation.current;
        if (applyMutation === null) {
          return yield* Effect.die("registerExtensions must capture applyBackgroundTaskMutation");
        }

        // Start a monitor mid-turn; leave it unhandled (no get_command).
        yield* sessionUpdateHandler!({
          sessionId: "mock-session-1",
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "tool-call-monitor-1",
            title: "Monitor: pre-settle complete",
            kind: "execute",
            status: "pending",
            rawInput: {},
          },
        });
        yield* sessionUpdateHandler!({
          sessionId: "mock-session-1",
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: "tool-call-monitor-1",
            status: "in_progress",
          },
        });
        yield* applyMutation({
          sessionId: "mock-session-1",
          taskId: "task-monitor-1",
          status: "running",
        });
        // Completion ext PRE-settle: arms midTurnUnreportedCompletedTaskIds.
        yield* applyMutation({
          sessionId: "mock-session-1",
          taskId: "task-monitor-1",
          status: "completed",
        });
        assert.lengthOf(
          continuationRequests,
          0,
          "pre-settle unhandled completion must not offer while the turn is active",
        );

        // Settle without reporting. Tool stays in_progress so deferred finalize
        // holds the turn open for the injected report.
        yield* Deferred.succeed(promptGate, { stopReason: "end_turn" });
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;
        assert.lengthOf(
          continuationRequests,
          0,
          "settle must hold for deferred background work; midTurn alone must not offer mid-hold",
        );

        // The injected report can race ahead of the end notice. It must be
        // remembered so the later notice consumes the pre-settle arm.
        yield* sessionUpdateHandler!({
          sessionId: "mock-session-1",
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "Monitor finished. MONITOR_REPORT_TOKEN" },
          },
        });
        yield* sessionUpdateHandler!({
          sessionId: "mock-session-1",
          update: {
            sessionUpdate: "user_message_chunk",
            content: {
              type: "text",
              text: 'Monitor "task-monitor-1" ended: [monitor ended: exit 0]',
            },
          },
        });
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;

        let reportSeen = false;
        const trackReport = (event: ProviderAdapter.ProviderAdapterV2Event): void => {
          if (
            event.type === "turn_item.updated" &&
            event.turnItem.type === "assistant_message" &&
            event.turnItem.text.includes("MONITOR_REPORT_TOKEN")
          ) {
            reportSeen = true;
          }
          if (
            event.type === "message.updated" &&
            event.message.text.includes("MONITOR_REPORT_TOKEN")
          ) {
            reportSeen = true;
          }
        };
        let drained = yield* Queue.poll(events);
        while (Option.isSome(drained)) {
          trackReport(drained.value);
          assert.notEqual(
            drained.value.type,
            "turn.terminal",
            "turn must stay open while hydration hold / quiet window remain",
          );
          drained = yield* Queue.poll(events);
        }
        assert.isTrue(reportSeen, "injected report must project into the held turn");

        // Hydration safety (60s) force-completes the monitor tool, then the 3s
        // quiet window finalizes. No TaskOutput path: that would also clear
        // midTurn and hide the agent_message_chunk consumption site under test.
        yield* TestClock.adjust("60 seconds");
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;
        yield* TestClock.adjust("3 seconds");

        const providerTurnId = idAllocator.derive.providerTurn({
          driver: ACP_TEST_DRIVER,
          nativeTurnId: acpScopedNativeId(instanceId, "mock-session-1:turn:1"),
        });
        let terminalStatus: string | null = null;
        while (terminalStatus === null) {
          const event = yield* Queue.take(events);
          trackReport(event);
          if (event.type === "turn.terminal" && event.providerTurnId === providerTurnId) {
            terminalStatus = event.status;
          }
        }
        assert.equal(terminalStatus, "completed");
        assert.lengthOf(
          continuationRequests,
          0,
          "pre-settle arm must be cleared when the injected report streams; no duplicate wake",
        );
      }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  it.effect.each(["unpolled", "polled"] as const)(
    "staggered pre-settle completion waits for native wake output when task B is %s",
    (taskB) =>
      Effect.gen(function* () {
        const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const selfInvocation = yield* resolveSelfInvocation();
        const path = yield* Path.Path;
        const mockAgentPath = yield* path.fromFileUrl(
          new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
        );
        const protocolEvents = yield* Queue.bounded<EffectAcpProtocol.AcpProtocolLogEvent>(256);
        const continuationRequests: Array<ProviderContinuationRequests.ProviderContinuationRequest> =
          [];
        type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
        let sessionUpdateHandler: Parameters<RuntimeService["handleSessionUpdate"]>[0] | undefined;
        const promptGate = yield* Deferred.make<EffectAcpSchema.PromptResponse>();
        const capturedMutation: {
          current:
            | ((mutation: {
                readonly sessionId: string;
                readonly taskId: string;
                readonly status: "running" | "completed" | "failed";
              }) => Effect.Effect<void>)
            | null;
        } = { current: null };
        const instanceId = ProviderInstanceId.make("acp-test");
        const adapter = yield* makeAcpAdapterV2({
          instanceId,
          flavor: {
            driver: ACP_TEST_DRIVER,
            capabilities: AcpProviderCapabilitiesV2,
            enablePostSettleContinuation: true,
            waitForWakeOutput: true,
            extractBackgroundTaskId: (toolCall) => {
              if (toolCall.toolCallId === "tool-call-monitor-a") return "task-monitor-a";
              if (toolCall.toolCallId === "tool-call-monitor-b") return "task-monitor-b";
              return undefined;
            },
            extractBackgroundToolMutation: (text) => {
              if (text.includes('Monitor "task-monitor-a" ended')) {
                return [{ taskId: "task-monitor-a", status: "completed", appendOutput: "" }];
              }
              if (text.includes('Monitor "task-monitor-b" ended')) {
                return [{ taskId: "task-monitor-b", status: "completed", appendOutput: "" }];
              }
              return [];
            },
            registerExtensions: (context) =>
              Effect.sync(() => {
                capturedMutation.current = context.applyBackgroundTaskMutation;
              }),
            makeRuntime: makeMockRuntime({
              childProcessSpawner,
              mockAgentPath,
              environment: { T3_ACP_HANG_PROMPT_FOREVER: "1" },
              protocolEvents,
              wrapRuntime: (runtime) => ({
                ...runtime,
                handleSessionUpdate: (handler) =>
                  Effect.sync(() => {
                    sessionUpdateHandler = handler;
                  }).pipe(Effect.andThen(runtime.handleSessionUpdate(handler))),
                prompt: () => Deferred.await(promptGate),
              }),
            }),
          },
          selfInvocation,
          continuationRequests: {
            offer: (request) =>
              Effect.sync(() => {
                continuationRequests.push(request);
              }),
          },
        });
        const threadId = ThreadId.make("thread-acp-staggered-midturn-keep-until-last");
        const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: process.cwd(),
        });
        const modelSelection = { instanceId, model: "default" } as const;
        const runtime = yield* adapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make(
            "provider-session-acp-staggered-midturn-keep-until-last",
          ),
          modelSelection,
          runtimePolicy,
        });
        const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
        yield* runtime.events.pipe(
          Stream.runForEach((event) => Queue.offer(events, event)),
          Effect.forkScoped,
        );
        const providerThread = yield* runtime.ensureThread({
          threadId,
          modelSelection,
          runtimePolicy,
        });
        const now = yield* DateTime.now;
        yield* runtime
          .startTurn(
            makeTurnInput({ threadId, providerThread, instanceId, runtimePolicy, now, ordinal: 1 }),
          )
          .pipe(Effect.forkScoped);
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;
        assert.isDefined(sessionUpdateHandler);
        const applyMutation = capturedMutation.current;
        if (applyMutation === null) {
          return yield* Effect.die("registerExtensions must capture applyBackgroundTaskMutation");
        }

        for (const [toolCallId, title] of [
          ["tool-call-monitor-a", "Monitor: staggered A"],
          ["tool-call-monitor-b", "Monitor: staggered B"],
        ] as const) {
          yield* sessionUpdateHandler!({
            sessionId: "mock-session-1",
            update: {
              sessionUpdate: "tool_call",
              toolCallId,
              title,
              kind: "execute",
              status: "pending",
              rawInput: {},
            },
          });
          yield* sessionUpdateHandler!({
            sessionId: "mock-session-1",
            update: {
              sessionUpdate: "tool_call_update",
              toolCallId,
              status: "in_progress",
            },
          });
        }
        yield* applyMutation({
          sessionId: "mock-session-1",
          taskId: "task-monitor-a",
          status: "running",
        });
        yield* applyMutation({
          sessionId: "mock-session-1",
          taskId: "task-monitor-b",
          status: "running",
        });
        yield* applyMutation({
          sessionId: "mock-session-1",
          taskId: "task-monitor-a",
          status: "completed",
        });
        assert.lengthOf(
          continuationRequests,
          0,
          "pre-settle unhandled completion must not offer while the turn is active",
        );
        if (taskB === "polled") {
          yield* sessionUpdateHandler!({
            sessionId: "mock-session-1",
            update: {
              sessionUpdate: "tool_call_update",
              toolCallId: "tool-call-monitor-b",
              status: "completed",
            },
          });
        }

        yield* Deferred.succeed(promptGate, { stopReason: "end_turn" });
        const providerTurnId = idAllocator.derive.providerTurn({
          driver: ACP_TEST_DRIVER,
          nativeTurnId: acpScopedNativeId(instanceId, "mock-session-1:turn:1"),
        });
        let terminalStatus: string | null = null;
        while (terminalStatus === null) {
          const event = yield* Queue.take(events);
          if (event.type === "turn.terminal" && event.providerTurnId === providerTurnId) {
            terminalStatus = event.status;
          }
        }
        assert.equal(terminalStatus, "completed");
        assert.lengthOf(
          continuationRequests,
          0,
          "finalize must not offer without native wake output",
        );

        if (taskB === "unpolled") {
          const bEndNotice = {
            sessionId: "mock-session-1",
            update: {
              sessionUpdate: "user_message_chunk" as const,
              content: {
                type: "text" as const,
                text: 'Monitor "task-monitor-b" ended: [monitor ended: exit 0]',
              },
            },
          };
          assert.isFalse(
            acpPostSettleWakeEvidence(bEndNotice, {
              extractBackgroundToolMutation: (text) =>
                text.includes('Monitor "task-monitor-b" ended')
                  ? [{ taskId: "task-monitor-b", status: "completed", appendOutput: "" }]
                  : [],
            }),
            "mutation-only end-notice must not count as post-settle wake evidence",
          );
          yield* sessionUpdateHandler!(bEndNotice);
          assert.lengthOf(continuationRequests, 0, "a task end notice alone cannot start a wake");
        }
        assert.isTrue(yield* runtime.hasPendingBackgroundWork!);
        yield* sessionUpdateHandler!({
          sessionId: "mock-session-1",
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "Both background tasks finished." },
          },
        });
        assert.lengthOf(
          continuationRequests,
          1,
          "the native report must start exactly one continuation",
        );
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect(
    "staggered pre-settle completion does not keep midTurn marks when the turn is interrupted",
    () =>
      Effect.gen(function* () {
        const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const path = yield* Path.Path;
        const selfInvocation = yield* resolveSelfInvocation();
        const mockAgentPath = yield* path.fromFileUrl(
          new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
        );
        const protocolEvents = yield* Queue.bounded<EffectAcpProtocol.AcpProtocolLogEvent>(256);
        const continuationRequests: Array<ProviderContinuationRequests.ProviderContinuationRequest> =
          [];
        type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
        let sessionUpdateHandler: Parameters<RuntimeService["handleSessionUpdate"]>[0] | undefined;
        const promptGate = yield* Deferred.make<EffectAcpSchema.PromptResponse>();
        const capturedMutation: {
          current:
            | ((mutation: {
                readonly sessionId: string;
                readonly taskId: string;
                readonly status: "running" | "completed" | "failed";
              }) => Effect.Effect<void>)
            | null;
        } = { current: null };
        const instanceId = ProviderInstanceId.make("acp-test");
        const adapter = yield* makeAcpAdapterV2({
          instanceId,
          flavor: {
            driver: ACP_TEST_DRIVER,
            capabilities: AcpProviderCapabilitiesV2,
            // Hold finalize after prompt settle while monitor tools stay open so
            // interrupt lands on the settled-soft path (cancel need not race the
            // hang prompt).
            deferFinalizeForBackgroundWork: true,
            enablePostSettleContinuation: true,
            extractBackgroundTaskId: (toolCall) => {
              if (toolCall.toolCallId === "tool-call-monitor-a") return "task-monitor-a";
              if (toolCall.toolCallId === "tool-call-monitor-b") return "task-monitor-b";
              return undefined;
            },
            extractBackgroundToolMutation: (text) => {
              if (text.includes('Monitor "task-monitor-a" ended')) {
                return [{ taskId: "task-monitor-a", status: "completed", appendOutput: "" }];
              }
              if (text.includes('Monitor "task-monitor-b" ended')) {
                return [{ taskId: "task-monitor-b", status: "completed", appendOutput: "" }];
              }
              return [];
            },
            registerExtensions: (context) =>
              Effect.sync(() => {
                capturedMutation.current = context.applyBackgroundTaskMutation;
              }),
            makeRuntime: makeMockRuntime({
              childProcessSpawner,
              mockAgentPath,
              environment: { T3_ACP_HANG_PROMPT_FOREVER: "1" },
              protocolEvents,
              wrapRuntime: (runtime) => ({
                ...runtime,
                handleSessionUpdate: (handler) =>
                  Effect.sync(() => {
                    sessionUpdateHandler = handler;
                  }).pipe(Effect.andThen(runtime.handleSessionUpdate(handler))),
                prompt: () => Deferred.await(promptGate),
              }),
            }),
          },
          selfInvocation,
          continuationRequests: {
            offer: (request) =>
              Effect.sync(() => {
                continuationRequests.push(request);
              }),
          },
        });
        const threadId = ThreadId.make("thread-acp-staggered-midturn-clear-on-interrupt");
        const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: process.cwd(),
        });
        const modelSelection = { instanceId, model: "default" } as const;
        const runtime = yield* adapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make(
            "provider-session-acp-staggered-midturn-clear-on-interrupt",
          ),
          modelSelection,
          runtimePolicy,
        });
        const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
        yield* runtime.events.pipe(
          Stream.runForEach((event) => Queue.offer(events, event)),
          Effect.forkScoped,
        );
        const providerThread = yield* runtime.ensureThread({
          threadId,
          modelSelection,
          runtimePolicy,
        });
        const now = yield* DateTime.now;
        yield* runtime
          .startTurn(
            makeTurnInput({ threadId, providerThread, instanceId, runtimePolicy, now, ordinal: 1 }),
          )
          .pipe(Effect.forkScoped);
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;
        assert.isDefined(sessionUpdateHandler);
        const applyMutation = capturedMutation.current;
        if (applyMutation === null) {
          return yield* Effect.die("registerExtensions must capture applyBackgroundTaskMutation");
        }

        for (const [toolCallId, title] of [
          ["tool-call-monitor-a", "Monitor: staggered interrupt A"],
          ["tool-call-monitor-b", "Monitor: staggered interrupt B"],
        ] as const) {
          yield* sessionUpdateHandler!({
            sessionId: "mock-session-1",
            update: {
              sessionUpdate: "tool_call",
              toolCallId,
              title,
              kind: "execute",
              status: "pending",
              rawInput: {},
            },
          });
          yield* sessionUpdateHandler!({
            sessionId: "mock-session-1",
            update: {
              sessionUpdate: "tool_call_update",
              toolCallId,
              status: "in_progress",
            },
          });
        }
        yield* applyMutation({
          sessionId: "mock-session-1",
          taskId: "task-monitor-a",
          status: "running",
        });
        yield* applyMutation({
          sessionId: "mock-session-1",
          taskId: "task-monitor-b",
          status: "running",
        });
        yield* applyMutation({
          sessionId: "mock-session-1",
          taskId: "task-monitor-a",
          status: "completed",
        });
        assert.lengthOf(continuationRequests, 0);

        // Settle while B's tool row still open: deferred finalize holds the
        // turn. Interrupt then takes the settled-soft path.
        yield* Deferred.succeed(promptGate, { stopReason: "end_turn" });
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;
        assert.lengthOf(
          continuationRequests,
          0,
          "settle must hold for deferred background tools; no mid-hold offer",
        );

        const providerTurnId = idAllocator.derive.providerTurn({
          driver: ACP_TEST_DRIVER,
          nativeTurnId: acpScopedNativeId(instanceId, "mock-session-1:turn:1"),
        });
        yield* runtime.interruptTurn({ providerThread, providerTurnId });

        let terminalStatus: string | null = null;
        while (terminalStatus === null) {
          const event = yield* Queue.take(events);
          if (event.type === "turn.terminal" && event.providerTurnId === providerTurnId) {
            terminalStatus = event.status;
          }
        }
        assert.equal(terminalStatus, "interrupted");
        assert.lengthOf(
          continuationRequests,
          0,
          "interrupted finalize must not offer a continuation",
        );

        yield* sessionUpdateHandler!({
          sessionId: "mock-session-1",
          update: {
            sessionUpdate: "user_message_chunk",
            content: {
              type: "text",
              text: 'Monitor "task-monitor-b" ended: [monitor ended: exit 0]',
            },
          },
        });
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;
        assert.lengthOf(
          continuationRequests,
          0,
          "interrupted turns must clear midTurn marks; B ending post-finalize must not offer",
        );
      }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  it.effect(
    "two-turn in-turn monitors never open a wake run or retain turn-1 injected-turn ack chatter",
    () =>
      Effect.gen(function* () {
        const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const path = yield* Path.Path;
        const selfInvocation = yield* resolveSelfInvocation();
        const mockAgentPath = yield* path.fromFileUrl(
          new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
        );
        const protocolEvents = yield* Queue.bounded<EffectAcpProtocol.AcpProtocolLogEvent>(256);
        const continuationRequests: Array<ProviderContinuationRequests.ProviderContinuationRequest> =
          [];
        type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
        let sessionUpdateHandler: Parameters<RuntimeService["handleSessionUpdate"]>[0] | undefined;
        const promptGates: Array<Deferred.Deferred<EffectAcpSchema.PromptResponse, never>> = [];
        const capturedMutation: {
          current:
            | ((mutation: {
                readonly sessionId: string;
                readonly taskId: string;
                readonly status: "running" | "completed" | "failed";
              }) => Effect.Effect<void>)
            | null;
        } = { current: null };
        const instanceId = ProviderInstanceId.make("acp-test");
        const adapter = yield* makeAcpAdapterV2({
          instanceId,
          flavor: {
            driver: ACP_TEST_DRIVER,
            capabilities: AcpProviderCapabilitiesV2,
            enablePostSettleContinuation: true,
            extractBackgroundTaskId: (toolCall) => {
              if (toolCall.toolCallId === "tool-call-monitor-1") return "task-monitor-1";
              if (toolCall.toolCallId === "tool-call-monitor-2") return "task-monitor-2";
              return undefined;
            },
            extractBackgroundToolMutation: (text) => {
              if (text.includes('Monitor "task-monitor-1" ended')) {
                return [{ taskId: "task-monitor-1", status: "completed", appendOutput: "" }];
              }
              if (text.includes('Monitor "task-monitor-2" ended')) {
                return [{ taskId: "task-monitor-2", status: "completed", appendOutput: "" }];
              }
              return [];
            },
            extractBackgroundTaskCompletion: (toolCall) => {
              if (toolCall.toolCallId === "tool-call-fetch-1") {
                return [
                  {
                    taskId: "task-monitor-1",
                    status: toolCall.status === "completed" ? "completed" : "running",
                    appendOutput: toolCall.status === "completed" ? "MONITOR_LISTING_TOKEN" : "",
                  },
                ];
              }
              if (toolCall.toolCallId === "tool-call-fetch-2") {
                return [
                  {
                    taskId: "task-monitor-2",
                    status: toolCall.status === "completed" ? "completed" : "running",
                    appendOutput: toolCall.status === "completed" ? "MONITOR_LISTING_TOKEN_2" : "",
                  },
                ];
              }
              return [];
            },
            registerExtensions: (context) =>
              Effect.sync(() => {
                capturedMutation.current = context.applyBackgroundTaskMutation;
              }),
            makeRuntime: makeMockRuntime({
              childProcessSpawner,
              mockAgentPath,
              environment: { T3_ACP_HANG_PROMPT_FOREVER: "1" },
              protocolEvents,
              wrapRuntime: (runtime) => ({
                ...runtime,
                handleSessionUpdate: (handler) =>
                  Effect.sync(() => {
                    sessionUpdateHandler = handler;
                  }).pipe(Effect.andThen(runtime.handleSessionUpdate(handler))),
                prompt: () =>
                  Effect.gen(function* () {
                    const gate = yield* Deferred.make<EffectAcpSchema.PromptResponse>();
                    promptGates.push(gate);
                    return yield* Deferred.await(gate);
                  }),
              }),
            }),
          },
          selfInvocation,
          continuationRequests: {
            offer: (request) =>
              Effect.sync(() => {
                continuationRequests.push(request);
              }),
          },
        });
        const threadId = ThreadId.make("thread-acp-multiturn-in-turn-monitor-no-wake");
        const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: process.cwd(),
        });
        const modelSelection = { instanceId, model: "default" } as const;
        const runtime = yield* adapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make(
            "provider-session-acp-multiturn-in-turn-monitor-no-wake",
          ),
          modelSelection,
          runtimePolicy,
        });
        if (runtime.hasPendingBackgroundWork === undefined) {
          return yield* Effect.die(
            "ACP runtime must expose hasPendingBackgroundWork when post-settle continuation is enabled.",
          );
        }
        const hasPendingBackgroundWork = runtime.hasPendingBackgroundWork;
        const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
        yield* runtime.events.pipe(
          Stream.runForEach((event) => Queue.offer(events, event)),
          Effect.forkScoped,
        );
        const providerThread = yield* runtime.ensureThread({
          threadId,
          modelSelection,
          runtimePolicy,
        });
        const now = yield* DateTime.now;
        yield* runtime
          .startTurn(
            makeTurnInput({ threadId, providerThread, instanceId, runtimePolicy, now, ordinal: 1 }),
          )
          .pipe(Effect.forkScoped);
        while (promptGates.length < 1) {
          yield* Effect.yieldNow;
        }
        assert.isDefined(sessionUpdateHandler, "session update handler must be wired");
        const applyMutation = capturedMutation.current;
        if (applyMutation === null) {
          return yield* Effect.die("registerExtensions must capture applyBackgroundTaskMutation");
        }

        // Turn 1: in-turn monitor + get_command hydrate + report.
        yield* sessionUpdateHandler!({
          sessionId: "mock-session-1",
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "tool-call-monitor-1",
            title: "Monitor: first turn",
            kind: "execute",
            status: "pending",
            rawInput: {},
          },
        });
        yield* sessionUpdateHandler!({
          sessionId: "mock-session-1",
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: "tool-call-monitor-1",
            status: "in_progress",
          },
        });
        yield* applyMutation({
          sessionId: "mock-session-1",
          taskId: "task-monitor-1",
          status: "running",
        });
        yield* sessionUpdateHandler!({
          sessionId: "mock-session-1",
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "tool-call-fetch-1",
            title: "get_command_or_subagent_output",
            kind: "other",
            status: "pending",
            rawInput: { task_id: "task-monitor-1" },
          },
        });
        yield* sessionUpdateHandler!({
          sessionId: "mock-session-1",
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: "tool-call-fetch-1",
            status: "completed",
            rawOutput: { output: "MONITOR_LISTING_TOKEN" },
          },
        });
        yield* sessionUpdateHandler!({
          sessionId: "mock-session-1",
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "Monitor listing ready in-turn." },
          },
        });
        yield* applyMutation({
          sessionId: "mock-session-1",
          taskId: "task-monitor-1",
          status: "completed",
        });
        assert.lengthOf(continuationRequests, 0);

        yield* Deferred.succeed(promptGates[0]!, { stopReason: "end_turn" });
        const firstProviderTurnId = idAllocator.derive.providerTurn({
          driver: ACP_TEST_DRIVER,
          nativeTurnId: acpScopedNativeId(instanceId, "mock-session-1:turn:1"),
        });
        let firstTerminal: string | null = null;
        while (firstTerminal === null) {
          const event = yield* Queue.take(events);
          if (event.type === "turn.terminal" && event.providerTurnId === firstProviderTurnId) {
            firstTerminal = event.status;
          }
        }
        assert.equal(firstTerminal, "completed");

        // Post-finalize injected monitor-event + ack chatter (live Grok CLI path).
        yield* sessionUpdateHandler!({
          sessionId: "mock-session-1",
          update: {
            sessionUpdate: "user_message_chunk",
            content: {
              type: "text",
              text: '<monitor-event taskId="task-monitor-1">Monitor "task-monitor-1" ended</monitor-event>',
            },
          },
        });
        yield* sessionUpdateHandler!({
          sessionId: "mock-session-1",
          update: {
            sessionUpdate: "agent_thought_chunk",
            content: {
              type: "text",
              text: "That monitor event is the same run I already summarized.",
            },
          },
        });
        yield* sessionUpdateHandler!({
          sessionId: "mock-session-1",
          update: {
            sessionUpdate: "agent_message_chunk",
            content: {
              type: "text",
              text: "That monitor event is the same run I already summarized above.",
            },
          },
        });
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;
        assert.lengthOf(
          continuationRequests,
          0,
          "turn-1 injected-turn acks must not open a continuation",
        );
        assert.isFalse(
          yield* hasPendingBackgroundWork,
          "turn-1 injected-turn ack chatter must not remain as wake buffer evidence",
        );

        // Turn 2: second in-turn monitor; mid-turn lifecycle must not wake.
        yield* runtime
          .startTurn(
            makeTurnInput({
              threadId,
              providerThread,
              instanceId,
              runtimePolicy,
              now: yield* DateTime.now,
              ordinal: 2,
            }),
          )
          .pipe(Effect.forkScoped);
        while (promptGates.length < 2) {
          yield* Effect.yieldNow;
        }
        if (sessionUpdateHandler === undefined || capturedMutation.current === null) {
          return yield* Effect.die("extensions and session handler must be wired for turn 2");
        }

        yield* sessionUpdateHandler({
          sessionId: "mock-session-1",
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "tool-call-monitor-2",
            title: "Monitor: second turn",
            kind: "execute",
            status: "pending",
            rawInput: {},
          },
        });
        yield* sessionUpdateHandler({
          sessionId: "mock-session-1",
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: "tool-call-monitor-2",
            status: "in_progress",
          },
        });
        yield* capturedMutation.current({
          sessionId: "mock-session-1",
          taskId: "task-monitor-2",
          status: "running",
        });
        yield* sessionUpdateHandler({
          sessionId: "mock-session-1",
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "tool-call-fetch-2",
            title: "get_command_or_subagent_output",
            kind: "other",
            status: "pending",
            rawInput: { task_id: "task-monitor-2" },
          },
        });
        yield* sessionUpdateHandler({
          sessionId: "mock-session-1",
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: "tool-call-fetch-2",
            status: "completed",
            rawOutput: { output: "MONITOR_LISTING_TOKEN_2" },
          },
        });
        yield* sessionUpdateHandler({
          sessionId: "mock-session-1",
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "Second monitor listing ready in-turn." },
          },
        });
        yield* capturedMutation.current({
          sessionId: "mock-session-1",
          taskId: "task-monitor-2",
          status: "completed",
        });
        assert.lengthOf(
          continuationRequests,
          0,
          "mid-turn task_completed for an in-turn-handled monitor must not open a wake run",
        );

        yield* Deferred.succeed(promptGates[1]!, { stopReason: "end_turn" });
        const secondProviderTurnId = idAllocator.derive.providerTurn({
          driver: ACP_TEST_DRIVER,
          nativeTurnId: acpScopedNativeId(instanceId, "mock-session-1:turn:2"),
        });
        let secondTerminal: string | null = null;
        while (secondTerminal === null) {
          const event = yield* Queue.take(events);
          if (event.type === "turn.terminal" && event.providerTurnId === secondProviderTurnId) {
            secondTerminal = event.status;
          }
        }
        assert.equal(secondTerminal, "completed");
        assert.lengthOf(
          continuationRequests,
          0,
          "no continuation must be offered across the multiturn in-turn monitor sequence",
        );
        assert.isFalse(
          yield* hasPendingBackgroundWork,
          "wake buffer must not retain turn-1 or turn-2 in-turn-handled ack residue",
        );
      }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  it.effect("a wake names work that ended while the previous wake was queued", () =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const path = yield* Path.Path;
      const selfInvocation = yield* resolveSelfInvocation();
      const mockAgentPath = yield* path.fromFileUrl(
        new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
      );
      const continuationRequests: Array<ProviderContinuationRequests.ProviderContinuationRequest> =
        [];
      type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
      let sessionUpdateHandler: Parameters<RuntimeService["handleSessionUpdate"]>[0] | undefined;
      let applyMutation: AcpAdapterV2ExtensionContext["applyBackgroundTaskMutation"] | undefined;
      const promptGate = yield* Deferred.make<EffectAcpSchema.PromptResponse>();
      const promptStarted = yield* Deferred.make<void>();
      const instanceId = ProviderInstanceId.make("acp-test");
      const adapter = yield* makeAcpAdapterV2({
        instanceId,
        flavor: {
          driver: ACP_TEST_DRIVER,
          capabilities: AcpProviderCapabilitiesV2,
          enablePostSettleContinuation: true,
          deferFinalizeForBackgroundWork: true,
          registerExtensions: (context) =>
            Effect.sync(() => {
              applyMutation = context.applyBackgroundTaskMutation;
            }),
          makeRuntime: makeMockRuntime({
            childProcessSpawner,
            mockAgentPath,
            environment: { T3_ACP_HANG_PROMPT_FOREVER: "1" },
            wrapRuntime: (runtime) => ({
              ...runtime,
              handleSessionUpdate: (handler) =>
                Effect.sync(() => {
                  sessionUpdateHandler = handler;
                }).pipe(Effect.andThen(runtime.handleSessionUpdate(handler))),
              prompt: () =>
                Deferred.succeed(promptStarted, undefined).pipe(
                  Effect.andThen(Deferred.await(promptGate)),
                ),
            }),
          }),
        },
        selfInvocation,
        continuationRequests: {
          offer: (request) =>
            Effect.sync(() => {
              continuationRequests.push(request);
            }),
        },
      });
      const threadId = ThreadId.make("thread-acp-wake-report-while-queued");
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const modelSelection = { instanceId, model: "default" } as const;
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-acp-wake-report-while-queued"),
        modelSelection,
        runtimePolicy,
      });
      const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
      yield* runtime.events.pipe(
        Stream.runForEach((event) => Queue.offer(events, event)),
        Effect.forkScoped,
      );
      const providerThread = yield* runtime.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy,
      });
      const awaitTerminal = (ordinal: number) =>
        Effect.gen(function* () {
          const providerTurnId = idAllocator.derive.providerTurn({
            driver: ACP_TEST_DRIVER,
            nativeTurnId: acpScopedNativeId(instanceId, `mock-session-1:turn:${ordinal}`),
          });
          while (true) {
            const event = yield* Queue.take(events);
            if (event.type === "turn.terminal" && event.providerTurnId === providerTurnId) {
              return event.status;
            }
          }
        });
      yield* runtime
        .startTurn(
          makeTurnInput({
            threadId,
            providerThread,
            instanceId,
            runtimePolicy,
            now: yield* DateTime.now,
          }),
        )
        .pipe(Effect.forkScoped);
      yield* Deferred.await(promptStarted);
      yield* sessionUpdateHandler!({
        sessionId: "mock-session-1",
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "OK" } },
      });
      yield* Deferred.succeed(promptGate, { stopReason: "end_turn" });
      assert.equal(yield* awaitTerminal(1), "completed");
      if (applyMutation === undefined || sessionUpdateHandler === undefined) {
        return yield* Effect.die("extensions and session handler must be wired");
      }
      const endCommand = (taskId: string, label: string) =>
        applyMutation!({
          sessionId: "mock-session-1",
          taskId,
          status: "completed",
          report: { kind: "command", label },
        });
      const agentText = (text: string) =>
        sessionUpdateHandler!({
          sessionId: "mock-session-1",
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } },
        });

      yield* endCommand("task-a", "sleep a");
      yield* agentText("A_DONE");
      assert.lengthOf(continuationRequests, 1);
      assert.equal(continuationRequests[0]?.notification?.summary, 'Command "sleep a" finished');
      // B ends while A's wake waits for its turn; that wake is already named.
      yield* endCommand("task-b", "sleep b");
      assert.lengthOf(continuationRequests, 1);

      yield* runtime.startTurn(
        makeTurnInput({
          threadId,
          providerThread,
          instanceId,
          runtimePolicy,
          now: yield* DateTime.now,
          ordinal: 2,
          messageCreatedBy: "agent",
          messageCreationSource: "provider",
          messageText: "Background task completed.",
        }),
      );
      yield* TestClock.adjust("3 seconds");
      assert.equal(yield* awaitTerminal(2), "completed");

      // B's own wake names it.
      yield* agentText("B_DONE");
      assert.lengthOf(continuationRequests, 2);
      assert.deepEqual(continuationRequests[1]?.notification, {
        source: { kind: "command" },
        outcome: "completed",
        summary: 'Command "sleep b" finished',
      });
    }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  it.effect("mid-turn completed mutation defers offer until finalize only when unhandled", () =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const path = yield* Path.Path;
      const selfInvocation = yield* resolveSelfInvocation();
      const mockAgentPath = yield* path.fromFileUrl(
        new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
      );
      const protocolEvents = yield* Queue.bounded<EffectAcpProtocol.AcpProtocolLogEvent>(256);
      const continuationRequests: Array<ProviderContinuationRequests.ProviderContinuationRequest> =
        [];
      type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
      let sessionUpdateHandler: Parameters<RuntimeService["handleSessionUpdate"]>[0] | undefined;
      const promptGates: Array<Deferred.Deferred<EffectAcpSchema.PromptResponse, never>> = [];
      const capturedMutation: {
        current:
          | ((mutation: {
              readonly sessionId: string;
              readonly taskId: string;
              readonly status: "running" | "completed" | "failed";
            }) => Effect.Effect<void>)
          | null;
      } = { current: null };
      const instanceId = ProviderInstanceId.make("acp-test");
      const adapter = yield* makeAcpAdapterV2({
        instanceId,
        flavor: {
          driver: ACP_TEST_DRIVER,
          capabilities: AcpProviderCapabilitiesV2,
          enablePostSettleContinuation: true,
          extractBackgroundTaskId: (toolCall) =>
            toolCall.toolCallId === "tool-call-monitor-unhandled"
              ? "task-monitor-unhandled"
              : toolCall.toolCallId === "tool-call-monitor-handled"
                ? "task-monitor-handled"
                : undefined,
          extractBackgroundTaskCompletion: (toolCall) =>
            toolCall.toolCallId === "tool-call-fetch-handled"
              ? [
                  {
                    taskId: "task-monitor-handled",
                    status: toolCall.status === "completed" ? "completed" : "running",
                    appendOutput: toolCall.status === "completed" ? "HANDLED_LISTING" : "",
                  },
                ]
              : [],
          registerExtensions: (context) =>
            Effect.sync(() => {
              capturedMutation.current = context.applyBackgroundTaskMutation;
            }),
          makeRuntime: makeMockRuntime({
            childProcessSpawner,
            mockAgentPath,
            environment: { T3_ACP_HANG_PROMPT_FOREVER: "1" },
            protocolEvents,
            wrapRuntime: (runtime) => ({
              ...runtime,
              handleSessionUpdate: (handler) =>
                Effect.sync(() => {
                  sessionUpdateHandler = handler;
                }).pipe(Effect.andThen(runtime.handleSessionUpdate(handler))),
              prompt: () =>
                Effect.gen(function* () {
                  const gate = yield* Deferred.make<EffectAcpSchema.PromptResponse>();
                  promptGates.push(gate);
                  return yield* Deferred.await(gate);
                }),
            }),
          }),
        },
        selfInvocation,
        continuationRequests: {
          offer: (request) =>
            Effect.sync(() => {
              continuationRequests.push(request);
            }),
        },
      });
      const threadId = ThreadId.make("thread-acp-mid-turn-dirty-wake-buffer");
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const modelSelection = { instanceId, model: "default" } as const;
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make(
          "provider-session-acp-mid-turn-dirty-wake-buffer",
        ),
        modelSelection,
        runtimePolicy,
      });
      if (runtime.hasPendingBackgroundWork === undefined) {
        return yield* Effect.die(
          "ACP runtime must expose hasPendingBackgroundWork when post-settle continuation is enabled.",
        );
      }
      const hasPendingBackgroundWork = runtime.hasPendingBackgroundWork;
      const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
      yield* runtime.events.pipe(
        Stream.runForEach((event) => Queue.offer(events, event)),
        Effect.forkScoped,
      );
      const providerThread = yield* runtime.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy,
      });
      const now = yield* DateTime.now;
      // Seed turn: complete promptly, then dirty the wake buffer with a
      // thought-only frame (buffers, no offer).
      yield* runtime
        .startTurn(
          makeTurnInput({ threadId, providerThread, instanceId, runtimePolicy, now, ordinal: 1 }),
        )
        .pipe(Effect.forkScoped);
      while (promptGates.length < 1) {
        yield* Effect.yieldNow;
      }
      yield* sessionUpdateHandler!({
        sessionId: "mock-session-1",
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "OK" } },
      });
      yield* Deferred.succeed(promptGates[0]!, { stopReason: "end_turn" });
      const firstProviderTurnId = idAllocator.derive.providerTurn({
        driver: ACP_TEST_DRIVER,
        nativeTurnId: acpScopedNativeId(instanceId, "mock-session-1:turn:1"),
      });
      let firstTerminal: string | null = null;
      while (firstTerminal === null) {
        const event = yield* Queue.take(events);
        if (event.type === "turn.terminal" && event.providerTurnId === firstProviderTurnId) {
          firstTerminal = event.status;
        }
      }
      assert.equal(firstTerminal, "completed");
      assert.isDefined(sessionUpdateHandler);
      yield* sessionUpdateHandler!({
        sessionId: "mock-session-1",
        update: {
          sessionUpdate: "agent_thought_chunk",
          content: { type: "text", text: "stale wake residue from prior turn" },
        },
      });
      assert.isTrue(yield* hasPendingBackgroundWork, "thought residue must dirty the wake buffer");
      assert.lengthOf(continuationRequests, 0);

      // Active un-finalized turn 2: user-turn start clears prior residue.
      yield* runtime
        .startTurn(
          makeTurnInput({
            threadId,
            providerThread,
            instanceId,
            runtimePolicy,
            now: yield* DateTime.now,
            ordinal: 2,
          }),
        )
        .pipe(Effect.forkScoped);
      while (promptGates.length < 2) {
        yield* Effect.yieldNow;
      }
      assert.isFalse(
        yield* hasPendingBackgroundWork,
        "user-turn start must drop prior-turn wake residue",
      );
      const applyMutation = capturedMutation.current;
      if (applyMutation === null || sessionUpdateHandler === undefined) {
        return yield* Effect.die("extensions and session handler must be wired for turn 2");
      }

      // Unhandled monitor: mid-turn complete must not offer while active.
      yield* sessionUpdateHandler({
        sessionId: "mock-session-1",
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "tool-call-monitor-unhandled",
          title: "Monitor: unhandled",
          kind: "execute",
          status: "pending",
          rawInput: {},
        },
      });
      yield* sessionUpdateHandler({
        sessionId: "mock-session-1",
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "tool-call-monitor-unhandled",
          status: "in_progress",
        },
      });
      yield* applyMutation({
        sessionId: "mock-session-1",
        taskId: "task-monitor-unhandled",
        status: "running",
      });
      // Re-seed dirty wakeBuffer while the turn is still active by routing a
      // post-settle-style frame is impossible (active context). Defect B is
      // covered by the mid-turn unreported set: completion lands mid-turn
      // with empty buffer and must still not offer until finalize.
      yield* applyMutation({
        sessionId: "mock-session-1",
        taskId: "task-monitor-unhandled",
        status: "completed",
      });
      assert.lengthOf(
        continuationRequests,
        0,
        "mid-turn completed mutation must not offer while the root turn is active",
      );

      yield* Deferred.succeed(promptGates[1]!, { stopReason: "end_turn" });
      const secondProviderTurnId = idAllocator.derive.providerTurn({
        driver: ACP_TEST_DRIVER,
        nativeTurnId: acpScopedNativeId(instanceId, "mock-session-1:turn:2"),
      });
      let secondTerminal: string | null = null;
      while (secondTerminal === null) {
        const event = yield* Queue.take(events);
        if (event.type === "turn.terminal" && event.providerTurnId === secondProviderTurnId) {
          secondTerminal = event.status;
        }
      }
      assert.equal(secondTerminal, "completed");
      assert.lengthOf(
        continuationRequests,
        1,
        "post-finalize must offer when mid-turn completion was never handled in-turn",
      );

      // Third turn: hydrate in-turn before lifecycle complete; no offer.
      const firstOffer = continuationRequests[0]!;
      if (firstOffer.clearIfCurrent !== undefined) {
        yield* firstOffer.clearIfCurrent();
      }
      continuationRequests.length = 0;
      yield* runtime
        .startTurn(
          makeTurnInput({
            threadId,
            providerThread,
            instanceId,
            runtimePolicy,
            now: yield* DateTime.now,
            ordinal: 3,
          }),
        )
        .pipe(Effect.forkScoped);
      while (promptGates.length < 3) {
        yield* Effect.yieldNow;
      }
      if (sessionUpdateHandler === undefined || capturedMutation.current === null) {
        return yield* Effect.die("handler must remain wired for turn 3");
      }
      yield* sessionUpdateHandler({
        sessionId: "mock-session-1",
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "tool-call-monitor-handled",
          title: "Monitor: handled",
          kind: "execute",
          status: "pending",
          rawInput: {},
        },
      });
      yield* sessionUpdateHandler({
        sessionId: "mock-session-1",
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "tool-call-monitor-handled",
          status: "in_progress",
        },
      });
      yield* capturedMutation.current({
        sessionId: "mock-session-1",
        taskId: "task-monitor-handled",
        status: "running",
      });
      yield* sessionUpdateHandler({
        sessionId: "mock-session-1",
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "tool-call-fetch-handled",
          title: "get_command_or_subagent_output",
          kind: "other",
          status: "pending",
          rawInput: {},
        },
      });
      yield* sessionUpdateHandler({
        sessionId: "mock-session-1",
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "tool-call-fetch-handled",
          status: "completed",
          rawOutput: { output: "HANDLED_LISTING" },
        },
      });
      yield* capturedMutation.current({
        sessionId: "mock-session-1",
        taskId: "task-monitor-handled",
        status: "completed",
      });
      assert.lengthOf(continuationRequests, 0, "handled mid-turn completion must not offer");
      yield* Deferred.succeed(promptGates[2]!, { stopReason: "end_turn" });
      const thirdProviderTurnId = idAllocator.derive.providerTurn({
        driver: ACP_TEST_DRIVER,
        nativeTurnId: acpScopedNativeId(instanceId, "mock-session-1:turn:3"),
      });
      let thirdTerminal: string | null = null;
      while (thirdTerminal === null) {
        const event = yield* Queue.take(events);
        if (event.type === "turn.terminal" && event.providerTurnId === thirdProviderTurnId) {
          thirdTerminal = event.status;
        }
      }
      assert.equal(thirdTerminal, "completed");
      assert.lengthOf(
        continuationRequests,
        0,
        "post-finalize must not offer when the mid-turn completion was handled in-turn",
      );
    }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  it.effect(
    "mid-turn unhandled background completion still offers exactly one continuation after finalize",
    () =>
      Effect.gen(function* () {
        const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const path = yield* Path.Path;
        const selfInvocation = yield* resolveSelfInvocation();
        const mockAgentPath = yield* path.fromFileUrl(
          new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
        );
        const protocolEvents = yield* Queue.bounded<EffectAcpProtocol.AcpProtocolLogEvent>(256);
        const continuationRequests: Array<ProviderContinuationRequests.ProviderContinuationRequest> =
          [];
        type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
        let sessionUpdateHandler: Parameters<RuntimeService["handleSessionUpdate"]>[0] | undefined;
        const promptGate = yield* Deferred.make<EffectAcpSchema.PromptResponse>();
        const capturedMutation: {
          current:
            | ((mutation: {
                readonly sessionId: string;
                readonly taskId: string;
                readonly status: "running" | "completed" | "failed";
              }) => Effect.Effect<void>)
            | null;
        } = { current: null };
        const instanceId = ProviderInstanceId.make("acp-test");
        const adapter = yield* makeAcpAdapterV2({
          instanceId,
          flavor: {
            driver: ACP_TEST_DRIVER,
            capabilities: AcpProviderCapabilitiesV2,
            enablePostSettleContinuation: true,
            extractBackgroundTaskId: (toolCall) =>
              toolCall.toolCallId === "tool-call-monitor-late" ? "task-monitor-late" : undefined,
            registerExtensions: (context) =>
              Effect.sync(() => {
                capturedMutation.current = context.applyBackgroundTaskMutation;
              }),
            makeRuntime: makeMockRuntime({
              childProcessSpawner,
              mockAgentPath,
              environment: { T3_ACP_HANG_PROMPT_FOREVER: "1" },
              protocolEvents,
              wrapRuntime: (runtime) => ({
                ...runtime,
                handleSessionUpdate: (handler) =>
                  Effect.sync(() => {
                    sessionUpdateHandler = handler;
                  }).pipe(Effect.andThen(runtime.handleSessionUpdate(handler))),
                prompt: () => Deferred.await(promptGate),
              }),
            }),
          },
          selfInvocation,
          continuationRequests: {
            offer: (request) =>
              Effect.sync(() => {
                continuationRequests.push(request);
              }),
          },
        });
        const threadId = ThreadId.make("thread-acp-mid-turn-unhandled-offers-after-finalize");
        const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: process.cwd(),
        });
        const modelSelection = { instanceId, model: "default" } as const;
        const runtime = yield* adapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make(
            "provider-session-acp-mid-turn-unhandled-offers-after-finalize",
          ),
          modelSelection,
          runtimePolicy,
        });
        const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
        yield* runtime.events.pipe(
          Stream.runForEach((event) => Queue.offer(events, event)),
          Effect.forkScoped,
        );
        const providerThread = yield* runtime.ensureThread({
          threadId,
          modelSelection,
          runtimePolicy,
        });
        const now = yield* DateTime.now;
        yield* runtime
          .startTurn(
            makeTurnInput({ threadId, providerThread, instanceId, runtimePolicy, now, ordinal: 1 }),
          )
          .pipe(Effect.forkScoped);
        // Wait until the wrapped prompt is awaiting the gate.
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;
        assert.isDefined(sessionUpdateHandler);
        const applyMutation = capturedMutation.current;
        if (applyMutation === null) {
          return yield* Effect.die("registerExtensions must capture applyBackgroundTaskMutation");
        }

        // Start a monitor mid-turn; do not hydrate via get_command (unhandled).
        yield* sessionUpdateHandler!({
          sessionId: "mock-session-1",
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "tool-call-monitor-late",
            title: "Monitor: late complete",
            kind: "execute",
            status: "pending",
            rawInput: {},
          },
        });
        yield* sessionUpdateHandler!({
          sessionId: "mock-session-1",
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: "tool-call-monitor-late",
            status: "in_progress",
          },
        });
        yield* applyMutation({
          sessionId: "mock-session-1",
          taskId: "task-monitor-late",
          status: "running",
        });
        yield* applyMutation({
          sessionId: "mock-session-1",
          taskId: "task-monitor-late",
          status: "completed",
        });
        assert.lengthOf(
          continuationRequests,
          0,
          "mid-turn unhandled completion must not offer while the turn is active",
        );

        yield* Deferred.succeed(promptGate, { stopReason: "end_turn" });
        const providerTurnId = idAllocator.derive.providerTurn({
          driver: ACP_TEST_DRIVER,
          nativeTurnId: acpScopedNativeId(instanceId, "mock-session-1:turn:1"),
        });
        let terminalStatus: string | null = null;
        while (terminalStatus === null) {
          const event = yield* Queue.take(events);
          if (event.type === "turn.terminal" && event.providerTurnId === providerTurnId) {
            terminalStatus = event.status;
          }
        }
        assert.equal(terminalStatus, "completed");
        assert.lengthOf(
          continuationRequests,
          1,
          "exactly one continuation must be offered after finalize for mid-turn unhandled completion",
        );
        const beforeWhitespace = yield* runtime.readThreadSnapshot({ providerThread });
        yield* Queue.clear(events);
        yield* sessionUpdateHandler!({
          sessionId: "mock-session-1",
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: " \n\t " },
          },
        });
        const lateEvents: Array<ProviderAdapter.ProviderAdapterV2Event> = [];
        let lateEvent = yield* Queue.poll(events);
        while (Option.isSome(lateEvent)) {
          lateEvents.push(lateEvent.value);
          lateEvent = yield* Queue.poll(events);
        }
        assert.isFalse(
          lateEvents.some((event) => event.type === "message.updated"),
          "whitespace-only late chunks must not append assistant history",
        );
        const afterWhitespace = yield* runtime.readThreadSnapshot({ providerThread });
        assert.deepEqual(
          afterWhitespace.messages,
          beforeWhitespace.messages,
          "whitespace-only late chunks must not mutate the loaded history snapshot",
        );
      }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  it.effect.each([
    { status: "completed" as const, exitCode: 0 },
    { status: "failed" as const, exitCode: 1 },
  ])(
    "retains early Grok $status command completion across sparse notifications and replayed ACKs",
    ({ status, exitCode }) =>
      Effect.gen(function* () {
        const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const selfInvocation = yield* resolveSelfInvocation();
        const path = yield* Path.Path;
        const mockAgentPath = yield* path.fromFileUrl(
          new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
        );
        type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
        let sessionUpdateHandler: Parameters<RuntimeService["handleSessionUpdate"]>[0] | undefined;
        let taskCompleted:
          | ((payload: unknown) => Effect.Effect<void, EffectAcpErrors.AcpError>)
          | undefined;
        const promptStarted = yield* Deferred.make<void>();
        const promptGate = yield* Deferred.make<EffectAcpSchema.PromptResponse>();
        const continuationOffered = yield* Deferred.make<void>();
        const continuationRequests: Array<ProviderContinuationRequests.ProviderContinuationRequest> =
          [];
        const instanceId = ProviderInstanceId.make("acp-test");
        const grokFlavor = makeGrokAcpAdapterFlavor(
          {
            instanceId,
            settings: DEFAULT_GROK_SETTINGS,
            environment: {},
            hostPlatform: yield* HostProcess.Platform,
            selfInvocation,
          },
          yield* HostProcess.HomeDirectory,
        );
        const adapter = yield* makeAcpAdapterV2({
          instanceId,
          selfInvocation,
          flavor: {
            driver: ACP_TEST_DRIVER,
            capabilities: AcpProviderCapabilitiesV2,
            enablePostSettleContinuation: true,
            waitForWakeOutput: true,
            deferFinalizeForBackgroundWork: true,
            normalizeToolCall: grokFlavor.normalizeToolCall!,
            extractBackgroundTaskId: grokFlavor.extractBackgroundTaskId!,
            isBackgroundCommandTool: grokFlavor.isBackgroundCommandTool!,
            registerExtensions: ({ runtime, applyBackgroundTaskMutation }) =>
              registerXAiBackgroundTaskTracking(runtime, applyBackgroundTaskMutation),
            makeRuntime: makeMockRuntime({
              childProcessSpawner,
              mockAgentPath,
              wrapRuntime: (runtime) => ({
                ...runtime,
                handleSessionUpdate: (handler) =>
                  Effect.sync(() => {
                    sessionUpdateHandler = handler;
                  }).pipe(Effect.andThen(runtime.handleSessionUpdate(handler))),
                handleExtNotification: (method, schema, handler) =>
                  Effect.sync(() => {
                    if (method === "x.ai/task_completed") {
                      taskCompleted = (payload) =>
                        handler(Schema.decodeUnknownSync(schema)(payload));
                    }
                  }).pipe(Effect.andThen(runtime.handleExtNotification(method, schema, handler))),
                prompt: () =>
                  Deferred.succeed(promptStarted, undefined).pipe(
                    Effect.andThen(Deferred.await(promptGate)),
                  ),
              }),
            }),
          },
          continuationRequests: {
            offer: (request) =>
              Effect.sync(() => continuationRequests.push(request)).pipe(
                Effect.andThen(Deferred.succeed(continuationOffered, undefined)),
                Effect.asVoid,
              ),
          },
        });
        const threadId = ThreadId.make("thread-acp-early-command");
        const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: process.cwd(),
        });
        const modelSelection = { instanceId, model: "default" } as const;
        const runtime = yield* adapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make("provider-session-acp-early-command"),
          modelSelection,
          runtimePolicy,
        });
        const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
        yield* runtime.events.pipe(
          Stream.runForEach((event) => Queue.offer(events, event)),
          Effect.forkScoped,
        );
        const providerThread = yield* runtime.ensureThread({
          threadId,
          modelSelection,
          runtimePolicy,
        });
        const now = yield* DateTime.now;
        const turnInput = makeTurnInput({
          threadId,
          providerThread,
          instanceId,
          runtimePolicy,
          now,
          ordinal: 1,
        });
        yield* runtime.startTurn(turnInput).pipe(Effect.forkScoped);
        yield* Deferred.await(promptStarted);
        assert.isDefined(sessionUpdateHandler);
        assert.isDefined(taskCompleted);
        const update = (update: EffectAcpSchema.SessionUpdate) =>
          sessionUpdateHandler!({ sessionId: "mock-session-1", update });
        const complete = (taskId: string, snapshot?: { output?: string; exit_code?: number }) =>
          taskCompleted!({
            sessionId: "mock-session-1",
            update: { sessionUpdate: "task_completed", task_id: taskId, task_snapshot: snapshot },
          });
        for (const taskId of ["early", "blocker"]) {
          yield* update({
            sessionUpdate: "tool_call",
            toolCallId: taskId,
            title: `Run ${taskId}`,
            kind: "execute",
            status: "completed",
            rawInput: { command: `echo ${taskId}` },
            rawOutput: { type: "BackgroundTaskStarted", task_id: taskId },
          });
        }
        // Progress removes the ACK carrying the task identity before a reportless completion.
        yield* update({
          sessionUpdate: "tool_call_update",
          toolCallId: "early",
          status: "in_progress",
          rawOutput: { type: "Text", text: "Command progress" },
        });
        yield* complete("early", { exit_code: exitCode, output: "EARLY_BG_DONE\n" });
        // The real decoder treats this exit-code-free duplicate as completed, even after failure.
        yield* complete("early");
        assert.lengthOf(continuationRequests, 0);

        yield* update({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "EARLY_SUCCESS_DONE" },
        });

        let backgroundItem: ProviderAdapter.ProviderAdapterV2Event | undefined;
        let checkpoint = 0;
        const assertCommand = Effect.fnUntraced(function* (expectedStatus: string, output: string) {
          const title = `Checkpoint ${++checkpoint}`;
          // A later tool event fences the emitted updates without waiting for a terminal that may never come.
          yield* update({ sessionUpdate: "tool_call_update", toolCallId: "blocker", title });
          while (true) {
            const event = yield* Queue.take(events);
            if (event.type !== "turn_item.updated") continue;
            if (event.turnItem.nativeItemRef?.nativeId === "early") backgroundItem = event;
            if (
              event.turnItem.nativeItemRef?.nativeId === "blocker" &&
              event.turnItem.title === title
            )
              break;
          }
          assert.equal(backgroundItem?.type, "turn_item.updated");
          if (backgroundItem?.type !== "turn_item.updated") return;
          assert.equal(backgroundItem.turnItem.status, expectedStatus);
          assert.equal(backgroundItem.turnItem.type, "command_execution");
          if (backgroundItem.turnItem.type === "command_execution") {
            assert.equal(backgroundItem.turnItem.output ?? "", output);
          }
        });
        yield* Deferred.succeed(promptGate, { stopReason: "end_turn" });
        while (true) {
          const event = yield* Queue.take(events);
          if (
            event.type === "turn_item.updated" &&
            event.turnItem.nativeItemRef?.nativeId === "early"
          )
            backgroundItem = event;
          if (event.type !== "turn.terminal") continue;
          assert.equal(event.status, "completed", "the running blocker does not hold the root");
          break;
        }
        yield* assertCommand(status, "EARLY_BG_DONE\n");
        assert.lengthOf(continuationRequests, 0, "the running blocker defers the wake");

        const replayAck = () =>
          update({
            sessionUpdate: "tool_call_update",
            toolCallId: "early",
            status: "completed",
            rawOutput: { type: "BackgroundTaskStarted", task_id: "early" },
          });
        yield* replayAck();
        yield* assertCommand(status, "EARLY_BG_DONE\n");
        // Sparse ACP updates must retain the command result after projection replaces the ACK.
        for (const sparseStatus of ["completed", "in_progress"] as const) {
          yield* update({
            sessionUpdate: "tool_call_update",
            toolCallId: "early",
            status: sparseStatus,
          });
          yield* assertCommand(status, "EARLY_BG_DONE\n");
        }
        if (status === "completed") {
          for (const output of ["", "UPDATED_OUTPUT\n"]) {
            yield* complete("early", { output });
            yield* replayAck();
            yield* assertCommand(status, output);
          }
        }
        yield* complete("blocker", { exit_code: 0, output: "BLOCKER_DONE\n" });
        while (true) {
          const event = yield* Queue.take(events);
          if (event.type !== "turn_item.updated") continue;
          if (event.turnItem.nativeItemRef?.nativeId !== "blocker") continue;
          if (event.turnItem.status !== "completed") continue;
          assert.equal(event.turnItem.runId, turnInput.runId, "the row stays on its run");
          if (event.turnItem.type === "command_execution") {
            assert.equal(event.turnItem.output, "BLOCKER_DONE\n");
          }
          break;
        }
        yield* complete("early");
        yield* complete("blocker");
        assert.lengthOf(
          continuationRequests,
          0,
          "a task completion without native wake output must not replace the root answer",
        );
        assert.isTrue(yield* runtime.hasPendingBackgroundWork!);

        yield* update({
          sessionUpdate: "agent_thought_chunk",
          content: { type: "text", text: "Preparing the background report" },
        });
        yield* complete("early");
        assert.lengthOf(continuationRequests, 0, "reasoning alone is not a result-bearing wake");
        yield* update({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "LATE_NATIVE_ANSWER" },
        });
        yield* Deferred.await(continuationOffered);
        assert.lengthOf(
          continuationRequests,
          1,
          "duplicate completions must not offer another continuation",
        );
      }).pipe(Effect.provide(layerTest)),
  );

  // A dev server started as a background shell never exits, so it must not hold the root turn.
  const startGrokBackgroundShellTurn = Effect.fnUntraced(function* (name: string) {
    const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const path = yield* Path.Path;
    const selfInvocation = yield* resolveSelfInvocation();
    const mockAgentPath = yield* path.fromFileUrl(
      new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
    );
    type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
    let sessionUpdateHandler: Parameters<RuntimeService["handleSessionUpdate"]>[0] | undefined;
    let taskCompleted:
      | ((payload: unknown) => Effect.Effect<void, EffectAcpErrors.AcpError>)
      | undefined;
    const promptStarted = yield* Deferred.make<void>();
    const promptGate = yield* Deferred.make<EffectAcpSchema.PromptResponse>();
    const promptHeld = yield* Deferred.make<void>();
    const finalizeScheduled = yield* Deferred.make<Duration.Input>();
    const instanceId = ProviderInstanceId.make("acp-test");
    const grokFlavor = makeGrokAcpAdapterFlavor(
      {
        instanceId,
        settings: DEFAULT_GROK_SETTINGS,
        environment: {},
        hostPlatform: yield* HostProcess.Platform,
        selfInvocation,
      },
      yield* HostProcess.HomeDirectory,
    );
    const runtimeInputs: AcpAdapterV2RuntimeInput[] = [];
    const makeRuntime = makeMockRuntime({
      childProcessSpawner,
      mockAgentPath,
      wrapRuntime: (runtime) => ({
        ...runtime,
        terminateProcessGroup: Effect.void,
        handleSessionUpdate: (handler) =>
          Effect.sync(() => {
            sessionUpdateHandler = handler;
          }).pipe(Effect.andThen(runtime.handleSessionUpdate(handler))),
        handleExtNotification: (method, schema, handler) =>
          Effect.sync(() => {
            if (method === "x.ai/task_completed") {
              taskCompleted = (payload) => handler(Schema.decodeUnknownSync(schema)(payload));
            }
          }).pipe(Effect.andThen(runtime.handleExtNotification(method, schema, handler))),
        prompt: () =>
          Deferred.succeed(promptStarted, undefined).pipe(
            Effect.andThen(Deferred.await(promptGate)),
          ),
      }),
    });
    const adapter = yield* makeAcpAdapterV2({
      instanceId,
      selfInvocation,
      testHooks: {
        afterPromptSettledWithBackgroundWork: () =>
          Deferred.succeed(promptHeld, undefined).pipe(Effect.asVoid),
        onDeferredFinalizeScheduled: (debounce) =>
          Deferred.succeed(finalizeScheduled, debounce).pipe(Effect.asVoid),
      },
      flavor: {
        driver: ACP_TEST_DRIVER,
        capabilities: AcpProviderCapabilitiesV2,
        enablePostSettleContinuation: true,
        deferFinalizeForBackgroundWork: grokFlavor.deferFinalizeForBackgroundWork!,
        normalizeToolCall: grokFlavor.normalizeToolCall!,
        extractBackgroundTaskId: grokFlavor.extractBackgroundTaskId!,
        isBackgroundCommandTool: grokFlavor.isBackgroundCommandTool!,
        isPersistentBackgroundTool: grokFlavor.isPersistentBackgroundTool!,
        registerExtensions: ({ runtime, applyBackgroundTaskMutation }) =>
          registerXAiBackgroundTaskTracking(runtime, applyBackgroundTaskMutation),
        terminateRuntimeProcessGroupOnInterrupt: true,
        makeRuntime: (input) => {
          runtimeInputs.push(input);
          return makeRuntime(input);
        },
      },
    });
    const threadId = ThreadId.make(`thread-acp-${name}`);
    const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
      runtimeMode: "full-access",
      interactionMode: "default",
      cwd: process.cwd(),
    });
    const modelSelection = { instanceId, model: "default" } as const;
    const runtime = yield* adapter.openSession({
      threadId,
      providerSessionId: ProviderSessionId.make(`provider-session-acp-${name}`),
      modelSelection,
      runtimePolicy,
    });
    const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
    const pump = yield* runtime.events.pipe(
      Stream.runForEach((event) => Queue.offer(events, event)),
      Effect.forkScoped,
    );
    const providerThread = yield* runtime.ensureThread({
      threadId,
      modelSelection,
      runtimePolicy,
    });
    const turnInput = makeTurnInput({
      threadId,
      providerThread,
      instanceId,
      runtimePolicy,
      now: yield* DateTime.now,
    });
    yield* runtime.startTurn(turnInput).pipe(Effect.forkScoped);
    yield* Deferred.await(promptStarted);
    assert.isDefined(sessionUpdateHandler);
    assert.isDefined(taskCompleted);
    const update = (update: EffectAcpSchema.SessionUpdate) =>
      sessionUpdateHandler!({ sessionId: "mock-session-1", update });
    const complete = (taskId: string, snapshot?: { output?: string; exit_code?: number }) =>
      taskCompleted!({
        sessionId: "mock-session-1",
        update: { sessionUpdate: "task_completed", task_id: taskId, task_snapshot: snapshot },
      });
    const startDevServer = Effect.gen(function* () {
      yield* update({
        sessionUpdate: "tool_call",
        toolCallId: "call-dev-server",
        title: "run_terminal_command",
        kind: "execute",
        status: "in_progress",
        rawInput: { command: "vp run dev" },
      });
      yield* update({
        sessionUpdate: "tool_call_update",
        toolCallId: "call-dev-server",
        status: "completed",
        rawOutput: {
          type: "BackgroundTaskStarted",
          task_id: "call-dev-server",
          task_type: "bash",
          status: "running",
          command: "vp run dev",
        },
      });
    });
    /** Settles the prompt and returns the dev server rows emitted up to the turn terminal. */
    let providerTurnId: ProviderTurnId | undefined;
    const settle = Effect.gen(function* () {
      const rows: Array<OrchestrationV2TurnItem> = [];
      const takeTerminal = Effect.gen(function* () {
        while (true) {
          const event = yield* Queue.take(events);
          if (
            event.type === "turn_item.updated" &&
            event.turnItem.nativeItemRef?.nativeId === "call-dev-server"
          )
            rows.push(event.turnItem);
          if (event.type === "turn.terminal") {
            providerTurnId = event.providerTurnId;
            return event.status;
          }
        }
      });
      yield* Deferred.succeed(promptGate, { stopReason: "end_turn" });
      const status = yield* Effect.raceAll([
        takeTerminal,
        Deferred.await(finalizeScheduled).pipe(
          Effect.flatMap(TestClock.adjust),
          Effect.andThen(takeTerminal),
        ),
        // The hold never ends on its own, so report it instead of waiting forever.
        Deferred.await(promptHeld).pipe(Effect.as("held open by the background shell")),
      ]);
      return { status, rows };
    });
    /** Dev server rows emitted before a usage update fences them. */
    const takeRows = Effect.gen(function* () {
      yield* update({ sessionUpdate: "usage_update", used: 10, size: 100 });
      const rows: Array<OrchestrationV2TurnItem> = [];
      while (true) {
        const event = yield* Queue.take(events);
        if (event.type === "provider_thread.updated") return rows;
        if (
          event.type === "turn_item.updated" &&
          event.turnItem.nativeItemRef?.nativeId === "call-dev-server"
        )
          rows.push(event.turnItem);
      }
    });
    const exit = Effect.gen(function* () {
      yield* runtimeInputs[0]!.onTermination(
        new EffectAcpErrors.AcpProcessExitedError({ code: 19 }),
      );
      yield* Fiber.await(pump);
      return (yield* Queue.clear(events)).filter(
        (event) =>
          event.type === "turn_item.updated" &&
          event.turnItem.nativeItemRef?.nativeId === "call-dev-server",
      );
    });
    const stop = Effect.gen(function* () {
      yield* runtime.interruptTurn({
        providerThread,
        providerTurnId: providerTurnId!,
        requestRuntimeRestart: true,
      });
      while (true) {
        const event = yield* Queue.take(events);
        if (
          event.type === "turn_item.updated" &&
          event.turnItem.nativeItemRef?.nativeId === "call-dev-server"
        )
          return event;
      }
    });
    return {
      update,
      complete,
      startDevServer,
      settle,
      takeRows,
      runId: turnInput.runId,
      exit,
      stop,
    };
  });

  it.effect("fails a settled Grok shell on its original run when the runtime exits", () =>
    Effect.gen(function* () {
      const harness = yield* startGrokBackgroundShellTurn("grok-exit");
      yield* harness.startDevServer;
      assert.equal((yield* harness.settle).status, "completed");
      const rows = yield* harness.exit;
      assert.deepEqual(
        rows.flatMap((event) =>
          event.type === "turn_item.updated"
            ? [[event.turnItem.runId, event.turnItem.status, event.sessionScoped]]
            : [],
        ),
        [[harness.runId, "failed", true]],
      );
    }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  it.effect("Stop interrupts a detached Grok shell after the prompt settled", () =>
    Effect.gen(function* () {
      const harness = yield* startGrokBackgroundShellTurn("grok-stop-shell");
      yield* harness.startDevServer;
      assert.equal((yield* harness.settle).status, "completed");
      const event = yield* harness.stop;
      assert.equal(event.turnItem.status, "interrupted");
      assert.equal(event.turnItem.runId, harness.runId);
      assert.isTrue(event.sessionScoped);
    }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  it.effect("keeps a finished Grok shell's result when the runtime exits", () =>
    Effect.gen(function* () {
      const harness = yield* startGrokBackgroundShellTurn("grok-exit-done");
      yield* harness.startDevServer;
      assert.equal((yield* harness.settle).status, "completed");
      yield* harness.complete("call-dev-server", { exit_code: 0, output: "done" });
      assert.equal((yield* harness.takeRows).at(-1)?.status, "completed");
      assert.deepEqual(yield* harness.exit, []);
    }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  it.effect("completes a settled Grok turn while a background shell keeps running", () =>
    Effect.gen(function* () {
      const harness = yield* startGrokBackgroundShellTurn("grok-dev-server");
      yield* harness.startDevServer;
      yield* harness.update({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "The dev server is running." },
      });
      assert.equal((yield* harness.settle).status, "completed");
    }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  it.effect("keeps a streaming Grok background shell running on its run after settling", () =>
    Effect.gen(function* () {
      const harness = yield* startGrokBackgroundShellTurn("grok-dev-server-progress");
      yield* harness.startDevServer;
      // Progress replaces the BackgroundTaskStarted output that carried the task identity.
      yield* harness.update({
        sessionUpdate: "tool_call_update",
        toolCallId: "call-dev-server",
        status: "in_progress",
        rawOutput: { type: "Text", text: "VITE ready\n" },
      });
      const settled = yield* harness.settle;
      assert.equal(settled.status, "completed");
      assert.notInclude(
        settled.rows.map((row) => row.status),
        "completed",
        "the running dev server was finalized as a foreground tool",
      );

      yield* harness.update({
        sessionUpdate: "tool_call_update",
        toolCallId: "call-dev-server",
        status: "in_progress",
        rawOutput: { type: "Text", text: "VITE ready\nhmr update\n" },
      });
      yield* harness.complete("call-dev-server", { exit_code: 0, output: "DEV_SERVER_DONE\n" });
      const row = (yield* harness.takeRows).at(-1);
      assert.equal(row?.status, "completed");
      assert.equal(row?.runId, harness.runId);
      assert.equal(row?.type === "command_execution" ? row.output : undefined, "DEV_SERVER_DONE\n");
    }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  it.effect("applies a richer Grok background shell failure after a sparse completion", () =>
    Effect.gen(function* () {
      const harness = yield* startGrokBackgroundShellTurn("grok-dev-server-failure");
      yield* harness.startDevServer;
      assert.equal((yield* harness.settle).status, "completed");

      yield* harness.complete("call-dev-server");
      yield* harness.complete("call-dev-server", { exit_code: 1, output: "EADDRINUSE\n" });
      const row = (yield* harness.takeRows).at(-1);
      assert.equal(row?.status, "failed");
      assert.equal(row?.runId, harness.runId);
      assert.equal(row?.type === "command_execution" ? row.output : undefined, "EADDRINUSE\n");
    }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  it.effect("empty-drain continuation turn waits the quiet window so late frames can attach", () =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const path = yield* Path.Path;
      const selfInvocation = yield* resolveSelfInvocation();
      const mockAgentPath = yield* path.fromFileUrl(
        new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
      );
      const protocolEvents = yield* Queue.bounded<EffectAcpProtocol.AcpProtocolLogEvent>(256);
      const continuationRequests: Array<ProviderContinuationRequests.ProviderContinuationRequest> =
        [];
      type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
      let sessionUpdateHandler: Parameters<RuntimeService["handleSessionUpdate"]>[0] | undefined;
      const promptGate = yield* Deferred.make<EffectAcpSchema.PromptResponse>();
      const capturedMutation: {
        current:
          | ((mutation: {
              readonly sessionId: string;
              readonly taskId: string;
              readonly status: "running" | "completed" | "failed";
            }) => Effect.Effect<void>)
          | null;
      } = { current: null };
      const instanceId = ProviderInstanceId.make("acp-test");
      const adapter = yield* makeAcpAdapterV2({
        instanceId,
        flavor: {
          driver: ACP_TEST_DRIVER,
          capabilities: AcpProviderCapabilitiesV2,
          // Quiet window on empty-drain continuation; persistent so the root
          // monitor does not pin deferred finalize after mid-turn complete.
          deferFinalizeForBackgroundWork: true,
          enablePostSettleContinuation: true,
          extractBackgroundTaskId: (toolCall) =>
            toolCall.toolCallId === "tool-call-monitor-late" ? "task-monitor-late" : undefined,
          isPersistentBackgroundTool: () => true,
          registerExtensions: (context) =>
            Effect.sync(() => {
              capturedMutation.current = context.applyBackgroundTaskMutation;
            }),
          makeRuntime: makeMockRuntime({
            childProcessSpawner,
            mockAgentPath,
            environment: { T3_ACP_HANG_PROMPT_FOREVER: "1" },
            protocolEvents,
            wrapRuntime: (runtime) => ({
              ...runtime,
              handleSessionUpdate: (handler) =>
                Effect.sync(() => {
                  sessionUpdateHandler = handler;
                }).pipe(Effect.andThen(runtime.handleSessionUpdate(handler))),
              prompt: () => Deferred.await(promptGate),
            }),
          }),
        },
        selfInvocation,
        continuationRequests: {
          offer: (request) =>
            Effect.sync(() => {
              continuationRequests.push(request);
            }),
        },
      });
      const threadId = ThreadId.make("thread-acp-empty-drain-continuation-quiet");
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const modelSelection = { instanceId, model: "default" } as const;
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make(
          "provider-session-acp-empty-drain-continuation-quiet",
        ),
        modelSelection,
        runtimePolicy,
      });
      const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
      yield* runtime.events.pipe(
        Stream.runForEach((event) => Queue.offer(events, event)),
        Effect.forkScoped,
      );
      const providerThread = yield* runtime.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy,
      });
      const now = yield* DateTime.now;
      yield* runtime
        .startTurn(
          makeTurnInput({ threadId, providerThread, instanceId, runtimePolicy, now, ordinal: 1 }),
        )
        .pipe(Effect.forkScoped);
      yield* Effect.yieldNow;
      yield* Effect.yieldNow;
      assert.isDefined(sessionUpdateHandler);
      const applyMutation = capturedMutation.current;
      if (applyMutation === null) {
        return yield* Effect.die("registerExtensions must capture applyBackgroundTaskMutation");
      }

      // Mid-turn unhandled completion arms midTurn and offers after finalize
      // with an empty wakeBuffer (midTurn-only offer).
      yield* sessionUpdateHandler!({
        sessionId: "mock-session-1",
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "tool-call-monitor-late",
          title: "Monitor: late complete",
          kind: "execute",
          status: "pending",
          rawInput: {},
        },
      });
      yield* sessionUpdateHandler!({
        sessionId: "mock-session-1",
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "tool-call-monitor-late",
          status: "in_progress",
        },
      });
      yield* applyMutation({
        sessionId: "mock-session-1",
        taskId: "task-monitor-late",
        status: "running",
      });
      yield* applyMutation({
        sessionId: "mock-session-1",
        taskId: "task-monitor-late",
        status: "completed",
      });
      yield* Deferred.succeed(promptGate, { stopReason: "end_turn" });
      const rootProviderTurnId = idAllocator.derive.providerTurn({
        driver: ACP_TEST_DRIVER,
        nativeTurnId: acpScopedNativeId(instanceId, "mock-session-1:turn:1"),
      });
      let rootTerminal: string | null = null;
      while (rootTerminal === null) {
        const event = yield* Queue.take(events);
        if (event.type === "turn.terminal" && event.providerTurnId === rootProviderTurnId) {
          rootTerminal = event.status;
        }
      }
      assert.equal(rootTerminal, "completed");
      assert.lengthOf(continuationRequests, 1, "midTurn-only evidence must offer one continuation");

      // Continuation attach with empty wakeBuffer: must schedule the quiet
      // window rather than finalizing immediately blank.
      const rootInput = makeTurnInput({
        threadId,
        providerThread,
        instanceId,
        runtimePolicy,
        now: yield* DateTime.now,
        ordinal: 2,
      });
      yield* runtime
        .startTurn({
          ...rootInput,
          message: {
            ...rootInput.message,
            createdBy: "agent",
            creationSource: "provider",
            text: "Background task completed.",
          },
        })
        .pipe(Effect.forkScoped);
      yield* Effect.yieldNow;
      yield* Effect.yieldNow;
      yield* Effect.yieldNow;

      const continuationProviderTurnId = idAllocator.derive.providerTurn({
        driver: ACP_TEST_DRIVER,
        nativeTurnId: acpScopedNativeId(instanceId, "mock-session-1:turn:2"),
      });
      // Still open: no terminal yet (quiet window).
      let polled = yield* Queue.poll(events);
      while (Option.isSome(polled)) {
        assert.notEqual(
          polled.value.type === "turn.terminal" &&
            polled.value.providerTurnId === continuationProviderTurnId
            ? "turn.terminal"
            : "",
          "turn.terminal",
          "empty-drain continuation must not finalize immediately",
        );
        polled = yield* Queue.poll(events);
      }

      // Late wake frame during the quiet window attaches to this run.
      assert.isDefined(sessionUpdateHandler);
      yield* sessionUpdateHandler!({
        sessionId: "mock-session-1",
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "LATE_WAKE_FRAME_TOKEN" },
        },
      });
      yield* Effect.yieldNow;
      yield* Effect.yieldNow;

      // Partial advance keeps the window open; full 3s after rearm finalizes.
      yield* TestClock.adjust("1 second");
      yield* Effect.yieldNow;
      polled = yield* Queue.poll(events);
      let lateFrameSeen = false;
      while (Option.isSome(polled)) {
        if (
          polled.value.type === "turn_item.updated" &&
          polled.value.turnItem.type === "assistant_message" &&
          polled.value.turnItem.text.includes("LATE_WAKE_FRAME_TOKEN")
        ) {
          lateFrameSeen = true;
        }
        if (
          polled.value.type === "turn.terminal" &&
          polled.value.providerTurnId === continuationProviderTurnId
        ) {
          assert.fail("continuation must not finalize before the quiet window elapses");
        }
        polled = yield* Queue.poll(events);
      }
      assert.isTrue(lateFrameSeen, "late wake frame must attach to the continuation run");

      yield* TestClock.adjust("3 seconds");
      let continuationTerminal: string | null = null;
      while (continuationTerminal === null) {
        const event = yield* Queue.take(events);
        if (event.type === "turn.terminal" && event.providerTurnId === continuationProviderTurnId) {
          continuationTerminal = event.status;
        }
      }
      assert.equal(continuationTerminal, "completed");
    }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  it.effect("empty-drain continuation turn finalizes after the quiet window with no frames", () =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const path = yield* Path.Path;
      const selfInvocation = yield* resolveSelfInvocation();
      const mockAgentPath = yield* path.fromFileUrl(
        new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
      );
      const protocolEvents = yield* Queue.bounded<EffectAcpProtocol.AcpProtocolLogEvent>(256);
      const continuationRequests: Array<ProviderContinuationRequests.ProviderContinuationRequest> =
        [];
      type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
      let sessionUpdateHandler: Parameters<RuntimeService["handleSessionUpdate"]>[0] | undefined;
      const promptGate = yield* Deferred.make<EffectAcpSchema.PromptResponse>();
      const capturedMutation: {
        current:
          | ((mutation: {
              readonly sessionId: string;
              readonly taskId: string;
              readonly status: "running" | "completed" | "failed";
            }) => Effect.Effect<void>)
          | null;
      } = { current: null };
      const instanceId = ProviderInstanceId.make("acp-test");
      const adapter = yield* makeAcpAdapterV2({
        instanceId,
        flavor: {
          driver: ACP_TEST_DRIVER,
          capabilities: AcpProviderCapabilitiesV2,
          deferFinalizeForBackgroundWork: true,
          enablePostSettleContinuation: true,
          extractBackgroundTaskId: (toolCall) =>
            toolCall.toolCallId === "tool-call-monitor-late" ? "task-monitor-late" : undefined,
          isPersistentBackgroundTool: () => true,
          registerExtensions: (context) =>
            Effect.sync(() => {
              capturedMutation.current = context.applyBackgroundTaskMutation;
            }),
          makeRuntime: makeMockRuntime({
            childProcessSpawner,
            mockAgentPath,
            environment: { T3_ACP_HANG_PROMPT_FOREVER: "1" },
            protocolEvents,
            wrapRuntime: (runtime) => ({
              ...runtime,
              handleSessionUpdate: (handler) =>
                Effect.sync(() => {
                  sessionUpdateHandler = handler;
                }).pipe(Effect.andThen(runtime.handleSessionUpdate(handler))),
              prompt: () => Deferred.await(promptGate),
            }),
          }),
        },
        selfInvocation,
        continuationRequests: {
          offer: (request) =>
            Effect.sync(() => {
              continuationRequests.push(request);
            }),
        },
      });
      const threadId = ThreadId.make("thread-acp-empty-drain-continuation-no-wedge");
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const modelSelection = { instanceId, model: "default" } as const;
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make(
          "provider-session-acp-empty-drain-continuation-no-wedge",
        ),
        modelSelection,
        runtimePolicy,
      });
      const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
      yield* runtime.events.pipe(
        Stream.runForEach((event) => Queue.offer(events, event)),
        Effect.forkScoped,
      );
      const providerThread = yield* runtime.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy,
      });
      const now = yield* DateTime.now;
      yield* runtime
        .startTurn(
          makeTurnInput({ threadId, providerThread, instanceId, runtimePolicy, now, ordinal: 1 }),
        )
        .pipe(Effect.forkScoped);
      yield* Effect.yieldNow;
      yield* Effect.yieldNow;
      assert.isDefined(sessionUpdateHandler);
      const applyMutation = capturedMutation.current;
      if (applyMutation === null) {
        return yield* Effect.die("registerExtensions must capture applyBackgroundTaskMutation");
      }

      yield* sessionUpdateHandler!({
        sessionId: "mock-session-1",
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "tool-call-monitor-late",
          title: "Monitor: late complete",
          kind: "execute",
          status: "pending",
          rawInput: {},
        },
      });
      yield* sessionUpdateHandler!({
        sessionId: "mock-session-1",
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "tool-call-monitor-late",
          status: "in_progress",
        },
      });
      yield* applyMutation({
        sessionId: "mock-session-1",
        taskId: "task-monitor-late",
        status: "running",
      });
      yield* applyMutation({
        sessionId: "mock-session-1",
        taskId: "task-monitor-late",
        status: "completed",
      });
      yield* Deferred.succeed(promptGate, { stopReason: "end_turn" });
      const rootProviderTurnId = idAllocator.derive.providerTurn({
        driver: ACP_TEST_DRIVER,
        nativeTurnId: acpScopedNativeId(instanceId, "mock-session-1:turn:1"),
      });
      let rootTerminal: string | null = null;
      while (rootTerminal === null) {
        const event = yield* Queue.take(events);
        if (event.type === "turn.terminal" && event.providerTurnId === rootProviderTurnId) {
          rootTerminal = event.status;
        }
      }
      assert.equal(rootTerminal, "completed");
      assert.lengthOf(continuationRequests, 1);

      const rootInput = makeTurnInput({
        threadId,
        providerThread,
        instanceId,
        runtimePolicy,
        now: yield* DateTime.now,
        ordinal: 2,
      });
      yield* runtime
        .startTurn({
          ...rootInput,
          message: {
            ...rootInput.message,
            createdBy: "agent",
            creationSource: "provider",
            text: "Background task completed.",
          },
        })
        .pipe(Effect.forkScoped);
      yield* Effect.yieldNow;
      yield* Effect.yieldNow;
      yield* Effect.yieldNow;

      const continuationProviderTurnId = idAllocator.derive.providerTurn({
        driver: ACP_TEST_DRIVER,
        nativeTurnId: acpScopedNativeId(instanceId, "mock-session-1:turn:2"),
      });
      // No frames: quiet window must still finalize (no wedge).
      yield* TestClock.adjust("3 seconds");
      let continuationTerminal: string | null = null;
      while (continuationTerminal === null) {
        const event = yield* Queue.take(events);
        if (event.type === "turn.terminal" && event.providerTurnId === continuationProviderTurnId) {
          continuationTerminal = event.status;
        }
      }
      assert.equal(continuationTerminal, "completed");
    }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  it.effect.each([
    { label: "configured restart", configuredRestart: true, steer: false, resumes: true },
    { label: "native steer then Stop", configuredRestart: false, steer: true, resumes: true },
    { label: "Stop alone", configuredRestart: false, steer: false, resumes: false },
  ])(
    "dispatches through the correct ACP session after $label",
    ({ configuredRestart, steer, resumes }) =>
      Effect.gen(function* () {
        const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const path = yield* Path.Path;
        const selfInvocation = yield* resolveSelfInvocation();
        const mockAgentPath = yield* path.fromFileUrl(
          new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
        );
        const protocolEvents = yield* Queue.bounded<EffectAcpProtocol.AcpProtocolLogEvent>(256);
        const instanceId = ProviderInstanceId.make("acp-test");
        const adapter = yield* makeAcpAdapterV2({
          instanceId,
          flavor: {
            driver: ACP_TEST_DRIVER,
            capabilities: AcpProviderCapabilitiesV2,
            restartRuntimeAfterInterrupt: configuredRestart,
            makeRuntime: makeMockRuntime({
              childProcessSpawner,
              mockAgentPath,
              protocolEvents,
              cancelBehavior: "wait-for-prompt",
              wrapRuntime: (peer) => ({
                ...peer,
                start: () =>
                  peer.start().pipe(
                    Effect.map((started) => ({
                      ...started,
                      initializeResult: {
                        ...started.initializeResult,
                        _meta: { ...started.initializeResult._meta, steering: { supported: true } },
                      },
                    })),
                  ),
                request: (method, payload) =>
                  method === "_session/steering"
                    ? Effect.succeed({ outcome: "injected" })
                    : peer.request(method, payload),
              }),
            }),
          },
          selfInvocation,
        });
        const threadId = ThreadId.make("thread-acp-restart-after-interrupt");
        const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: process.cwd(),
        });
        const modelSelection = { instanceId, model: "default" } as const;
        const runtime = yield* adapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make("provider-session-acp-restart-after-interrupt"),
          modelSelection,
          runtimePolicy,
        });
        const providerThread = yield* runtime.ensureThread({
          threadId,
          modelSelection,
          runtimePolicy,
        });
        const now = yield* DateTime.now;
        const first = makeTurnInput({
          threadId,
          providerThread,
          instanceId,
          runtimePolicy,
          now,
          ordinal: 1,
        });
        yield* runtime.startTurn(first);
        yield* Stream.fromQueue(protocolEvents).pipe(
          Stream.filter(
            (event) =>
              event.direction === "outgoing" && rawProtocolMethod(event) === "session/prompt",
          ),
          Stream.runHead,
        );
        const providerTurnId = idAllocator.derive.providerTurn({
          driver: ACP_TEST_DRIVER,
          nativeTurnId: acpScopedNativeId(
            instanceId,
            `${providerThread.nativeThreadRef?.nativeId}:turn:1`,
          ),
        });
        if (steer) {
          yield* runtime.steerTurn!({
            threadId,
            runId: first.runId,
            providerThread,
            providerTurnId,
            message: { ...first.message, text: "Steer the running turn." },
          });
        }
        yield* runtime.interruptTurn({
          providerThread,
          providerTurnId,
          requestRuntimeRestart: true,
        });
        yield* Stream.fromQueue(protocolEvents).pipe(
          Stream.filter(
            (event) =>
              event.direction === "outgoing" && rawProtocolMethod(event) === "session/cancel",
          ),
          Stream.runHead,
        );

        yield* runtime.startTurn(
          makeTurnInput({ threadId, providerThread, instanceId, runtimePolicy, now, ordinal: 2 }),
        );
        const nextPrompt = yield* Stream.fromQueue(protocolEvents).pipe(
          Stream.filter((event) => event.direction === "outgoing"),
          Stream.map(rawProtocolMethod),
          Stream.takeUntil((method) => method === "session/prompt"),
          Stream.runCollect,
        );
        assert.equal(nextPrompt.includes("session/resume"), resumes);
      }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  it.effect("Windows teardown is one-shot explicitly with independent finalizer cleanup", () =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const path = yield* Path.Path;
      const mockAgentPath = yield* path.fromFileUrl(
        new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
      );
      const runtimeScope = yield* Scope.make();
      const taskkillCommands: Array<{
        readonly command: string;
        readonly args: ReadonlyArray<string>;
      }> = [];
      const taskkillSpawner = makeTaskkillSpawner({ exitCode: 0, commands: taskkillCommands });
      const spawner = ChildProcessSpawner.make((command) => {
        const value = command as unknown as { readonly command: string };
        return value.command === "taskkill"
          ? taskkillSpawner.spawn(command)
          : childProcessSpawner.spawn(command);
      });
      const context = yield* Layer.build(
        AcpSessionRuntime.layer({
          spawn: {
            command: process.execPath,
            args: [mockAgentPath],
            cwd: process.cwd(),
            env: { T3_ACP_SESSION_LIFECYCLE: "1" },
          },
          cwd: process.cwd(),
          clientInfo: { name: "t3-acp-test", version: "0.0.0" },
          ownDetachedProcessGroup: true,
          processGroupPlatform: "win32",
        }).pipe(Layer.provide(Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner))),
      ).pipe(Effect.provideService(Scope.Scope, runtimeScope));
      const runtime = yield* Effect.service(AcpSessionRuntime.AcpSessionRuntime).pipe(
        Effect.provide(context),
      );
      assert.isDefined(runtime.terminateProcessGroup);
      yield* Effect.all([runtime.terminateProcessGroup!, runtime.terminateProcessGroup!], {
        concurrency: "unbounded",
      });
      assert.equal(taskkillCommands.length, 1);
      yield* Scope.close(runtimeScope, Exit.void);
      // The scope finalizer picks its kill path from the host, not processGroupPlatform,
      // so only a Windows host sends it through taskkill a second time.
      const finalizerTaskkills = (yield* HostProcess.Platform) === "win32" ? 1 : 0;
      assert.equal(taskkillCommands.length, 1 + finalizerTaskkills);
      assert.deepEqual(taskkillCommands.at(-1), taskkillCommands[0]);
    }).pipe(Effect.provide(layerTest)),
  );

  it("accepts only taskkill exit code zero as successful tree termination", () => {
    assert.isTrue(AcpSessionRuntime.windowsTaskkillResultIsSuccess(0, ""));
    assert.isFalse(
      AcpSessionRuntime.windowsTaskkillResultIsSuccess(
        128,
        "FEHLER: Der Prozess wurde nicht gefunden.",
      ),
    );
    assert.isFalse(AcpSessionRuntime.windowsTaskkillResultIsSuccess(128, ""));
    assert.isFalse(AcpSessionRuntime.windowsTaskkillResultIsSuccess(1, "localized failure"));
    assert.isFalse(AcpSessionRuntime.windowsTaskkillResultIsSuccess(255, ""));
  });

  it.effect("runs the default taskkill path and preserves every failure mode", () =>
    Effect.gen(function* () {
      const commands: Array<{ readonly command: string; readonly args: ReadonlyArray<string> }> =
        [];
      yield* AcpSessionRuntime.terminateWindowsProcessTreeWithTaskkill(4321).pipe(
        Effect.provideService(
          ChildProcessSpawner.ChildProcessSpawner,
          makeTaskkillSpawner({ exitCode: 0, commands }),
        ),
      );
      assert.deepEqual(commands, [{ command: "taskkill", args: ["/PID", "4321", "/T", "/F"] }]);

      for (const fixture of [
        { exitCode: 128, output: 'ERROR: The process "4321" not found.' },
        { exitCode: 128, output: "FEHLER: Prozess nicht gefunden." },
        { exitCode: 128, output: "" },
        { exitCode: 128, output: "ERROR: Access is denied." },
        { exitCode: 1, output: "generic failure" },
      ]) {
        const failed = yield* AcpSessionRuntime.terminateWindowsProcessTreeWithTaskkill(4321).pipe(
          Effect.provideService(
            ChildProcessSpawner.ChildProcessSpawner,
            makeTaskkillSpawner(fixture),
          ),
          Effect.exit,
        );
        if (Exit.isSuccess(failed)) assert.fail(`taskkill ${fixture.exitCode} must fail`);
        const error = Cause.squash(failed.cause);
        assert.instanceOf(error, AcpSessionRuntime.AcpProcessGroupTerminationError);
        const termination = error as AcpSessionRuntime.AcpProcessGroupTerminationError;
        assert.equal(
          termination.detail,
          `taskkill exited ${fixture.exitCode} for ACP process tree 4321`,
        );
        assert.equal(termination.pid, 4321);
        assert.equal(termination.exitCode, fixture.exitCode);
        if (fixture.output.length > 0) {
          assert.equal(termination.cause, fixture.output);
        }
      }

      for (const fixture of [
        { spawnFailure: true },
        { outputFailure: true },
        { exitFailure: true },
      ]) {
        const failed = yield* AcpSessionRuntime.terminateWindowsProcessTreeWithTaskkill(4321).pipe(
          Effect.provideService(
            ChildProcessSpawner.ChildProcessSpawner,
            makeTaskkillSpawner(fixture),
          ),
          Effect.exit,
        );
        if (Exit.isSuccess(failed)) assert.fail("taskkill infrastructure failure must fail");
        const error = Cause.squash(failed.cause);
        assert.instanceOf(error, AcpSessionRuntime.AcpProcessGroupTerminationError);
        assert.equal(
          (error as AcpSessionRuntime.AcpProcessGroupTerminationError).detail,
          "Failed to run taskkill for ACP process tree 4321",
        );
      }
    }),
  );

  it.effect("Windows process-tree teardown surfaces taskkill failure", () =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const path = yield* Path.Path;
      const mockAgentPath = yield* path.fromFileUrl(
        new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
      );
      const context = yield* Layer.build(
        AcpSessionRuntime.layer({
          spawn: { command: process.execPath, args: [mockAgentPath], cwd: process.cwd() },
          cwd: process.cwd(),
          clientInfo: { name: "t3-acp-test", version: "0.0.0" },
          ownDetachedProcessGroup: true,
          processGroupPlatform: "win32",
          windowsProcessTreeTerminator: () =>
            Effect.fail(
              new AcpSessionRuntime.AcpProcessGroupTerminationError({
                detail: "mock taskkill failure",
              }),
            ),
        }).pipe(
          Layer.provide(
            Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, childProcessSpawner),
          ),
        ),
      );
      const runtime = yield* Effect.service(AcpSessionRuntime.AcpSessionRuntime).pipe(
        Effect.provide(context),
      );
      const error = yield* Effect.flip(runtime.terminateProcessGroup!);
      assert.equal(error.detail, "mock taskkill failure");
    }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  it.live("poisons the session when hard teardown defects and blocks replacement work", () =>
    Effect.gen(function* () {
      if ((yield* HostProcess.Platform) !== "linux") return;
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const fileSystem = yield* FileSystem.FileSystem;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const path = yield* Path.Path;
      const selfInvocation = yield* resolveSelfInvocation();
      const mockAgentPath = yield* path.fromFileUrl(
        new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
      );
      const commandPidPath = yield* fileSystem.makeTempFileScoped({
        prefix: "t3-acp-failed-teardown-command-",
      });
      const residualCallbackDir = yield* fileSystem.makeTempDirectoryScoped();
      const residualCallbackResponseLogPath = path.join(residualCallbackDir, "responses.log");
      const residualCallbackTriggerPath = path.join(residualCallbackDir, "trigger");
      const protocolEvents = yield* Queue.bounded<EffectAcpProtocol.AcpProtocolLogEvent>(256);
      const continuationRequests: Array<ProviderContinuationRequests.ProviderContinuationRequest> =
        [];
      const teardownStarted = yield* Deferred.make<void>();
      const releaseTeardown = yield* Deferred.make<void>();
      let terminatorCallCount = 0;
      const instanceId = ProviderInstanceId.make("acp-test");
      const adapter = yield* makeAcpAdapterV2({
        instanceId,
        flavor: {
          driver: ACP_TEST_DRIVER,
          capabilities: AcpProviderCapabilitiesV2,
          enablePostSettleContinuation: true,
          restartRuntimeAfterInterrupt: true,
          terminateRuntimeProcessGroupOnInterrupt: true,
          makeRuntime: makeMockRuntime({
            childProcessSpawner,
            mockAgentPath,
            ownDetachedProcessGroup: true,
            processGroupPlatform: "win32",
            windowsProcessTreeTerminator: () =>
              Effect.gen(function* () {
                terminatorCallCount += 1;
                yield* Deferred.succeed(teardownStarted, undefined);
                yield* Deferred.await(releaseTeardown);
                return yield* Effect.die("mock taskkill defect");
              }),
            environment: {
              T3_ACP_EMIT_RUNNING_COMMAND_THEN_HANG: "1",
              T3_ACP_RESIDUAL_CALLBACK_RESPONSE_LOG_PATH: residualCallbackResponseLogPath,
              T3_ACP_RESIDUAL_CALLBACK_TRIGGER_PATH: residualCallbackTriggerPath,
              T3_ACP_RUNNING_COMMAND_PID_PATH: commandPidPath,
            },
            protocolEvents,
          }),
        },
        selfInvocation,
        continuationRequests: {
          offer: (request) =>
            Effect.sync(() => {
              continuationRequests.push(request);
            }),
        },
      });
      const threadId = ThreadId.make("thread-acp-failed-hard-teardown");
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const modelSelection = { instanceId, model: "default" } as const;
      const sessionScope = yield* Scope.make();
      const runtime = yield* adapter
        .openSession({
          threadId,
          providerSessionId: ProviderSessionId.make("provider-session-acp-failed-hard-teardown"),
          modelSelection,
          runtimePolicy,
        })
        .pipe(Effect.provideService(Scope.Scope, sessionScope));
      const adapterEvents = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
      yield* runtime.events.pipe(
        Stream.runForEach((event) => Queue.offer(adapterEvents, event)),
        Effect.forkIn(sessionScope),
      );
      const providerThread = yield* runtime.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy,
      });
      const now = yield* DateTime.now;
      yield* runtime
        .startTurn(
          makeTurnInput({ threadId, providerThread, instanceId, runtimePolicy, now, ordinal: 1 }),
        )
        .pipe(Effect.forkScoped);
      while ((yield* fileSystem.readFileString(commandPidPath)).trim().length === 0) {
        yield* Effect.yieldNow;
      }
      const [commandRootPid, commandSleepPid] = (yield* fileSystem.readFileString(commandPidPath))
        .trim()
        .split(/\s+/)
        .map(Number);
      assert.isTrue(
        Option.isSome(yield* waitForProcesses([commandRootPid!, commandSleepPid!])),
        "declared failed-teardown Bash and sleep PIDs must both become live",
      );
      yield* pollProtocolMethods(protocolEvents);

      const providerTurnId = idAllocator.derive.providerTurn({
        driver: ACP_TEST_DRIVER,
        nativeTurnId: acpScopedNativeId(instanceId, "mock-session-1:turn:1"),
      });
      const interruptFiber = yield* runtime
        .interruptTurn({ providerThread, providerTurnId, requestRuntimeRestart: true })
        .pipe(Effect.exit, Effect.forkScoped);
      yield* Deferred.await(teardownStarted);
      const startFiber = yield* runtime
        .startTurn(
          makeTurnInput({ threadId, providerThread, instanceId, runtimePolicy, now, ordinal: 2 }),
        )
        .pipe(Effect.exit, Effect.forkScoped);
      yield* Effect.yieldNow;
      yield* Effect.yieldNow;
      assert.isUndefined(startFiber.pollUnsafe());
      const methodsDuringTeardown = yield* pollProtocolMethods(protocolEvents);
      yield* Deferred.succeed(releaseTeardown, undefined);
      assert.notInclude(methodsDuringTeardown, "session/resume");
      assert.notInclude(methodsDuringTeardown, "session/prompt");

      const interruptExit = yield* Fiber.join(interruptFiber);
      if (Exit.isSuccess(interruptExit)) assert.fail("hard teardown failure must fail interrupt");
      assert.include(Cause.pretty(interruptExit.cause), "session is poisoned");
      assert.isTrue(
        Option.isSome(yield* waitForProcesses([commandRootPid!, commandSleepPid!])),
        "failed teardown must leave both declared Bash and sleep PIDs live",
      );

      while (Option.isSome(yield* Queue.poll(adapterEvents))) {
        // Discard the interrupted turn's expected projection before residual traffic.
      }
      yield* fileSystem.writeFileString(residualCallbackTriggerPath, "go");
      yield* Stream.fromQueue(protocolEvents).pipe(
        Stream.filter(
          (event) =>
            event.direction === "incoming" &&
            event.stage === "raw" &&
            typeof event.payload === "string" &&
            event.payload.includes('"method":"session/request_permission"'),
        ),
        Stream.runHead,
      );
      assert.isTrue(
        Option.isNone(yield* Queue.poll(adapterEvents)),
        "residual callbacks must not mutate or emit adapter projection after poison",
      );
      assert.isFalse(
        yield* fileSystem.exists(residualCallbackResponseLogPath),
        "permission and elicitation callbacks must remain unresolved after poison",
      );
      assert.lengthOf(
        continuationRequests,
        0,
        "residual callbacks must not offer a continuation after poison",
      );

      const startExit = yield* Fiber.join(startFiber);
      if (Exit.isSuccess(startExit)) assert.fail("poisoned session must reject startTurn");
      assert.include(Cause.pretty(startExit.cause), "session is poisoned");
      const resumeExit = yield* runtime
        .resumeThread({ providerThread, modelSelection, runtimePolicy })
        .pipe(Effect.exit);
      if (Exit.isSuccess(resumeExit)) assert.fail("poisoned session must reject resumeThread");
      assert.include(Cause.pretty(resumeExit.cause), "session is poisoned");
      const snapshotExit = yield* runtime.readThreadSnapshot({ providerThread }).pipe(Effect.exit);
      if (Exit.isSuccess(snapshotExit)) {
        assert.fail("poisoned session must reject readThreadSnapshot");
      }
      assert.include(Cause.pretty(snapshotExit.cause), "session is poisoned");
      const forkExit = yield* runtime
        .forkThread({
          sourceProviderThread: providerThread,
          targetThreadId: ThreadId.make("thread-acp-poisoned-fork"),
        })
        .pipe(Effect.exit);
      if (Exit.isSuccess(forkExit)) assert.fail("poisoned session must reject forkThread");
      assert.include(Cause.pretty(forkExit.cause), "session is poisoned");
      yield* pollProtocolMethods(protocolEvents);
      const retryInterruptExit = yield* runtime
        .interruptTurn({ providerThread, providerTurnId, requestRuntimeRestart: true })
        .pipe(Effect.exit);
      if (Exit.isSuccess(retryInterruptExit)) {
        assert.fail("poisoned session must reject a repeated hard interrupt");
      }
      const firstInterruptError = Cause.squash(interruptExit.cause) as Error;
      const retryInterruptError = Cause.squash(retryInterruptExit.cause) as Error;
      assert.strictEqual(retryInterruptError.cause, firstInterruptError.cause);
      assert.equal(terminatorCallCount, 1);
      const methodsAfterPoison = yield* pollProtocolMethods(protocolEvents);
      assert.notInclude(methodsAfterPoison, "initialize");
      assert.notInclude(methodsAfterPoison, "session/cancel");
      assert.notInclude(methodsAfterPoison, "session/fork");
      assert.notInclude(methodsAfterPoison, "session/resume");
      assert.notInclude(methodsAfterPoison, "session/prompt");
      assert.isTrue(processExists(commandRootPid!));
      assert.isTrue(processExists(commandSleepPid!));
      yield* Scope.close(sessionScope, Exit.void);
      assert.isTrue(
        Option.isSome(yield* waitForProcessesToExit([commandRootPid!, commandSleepPid!])),
        "finalizer cleanup must reap both declared Bash and sleep PIDs",
      );
      assert.isFalse(processExists(commandRootPid!));
      assert.isFalse(processExists(commandSleepPid!));
      const finalizerMethods = yield* pollProtocolMethods(protocolEvents);
      assert.notInclude(finalizerMethods, "session/close");
    }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  it.live(
    "attaches an image block to a Grok interjection without cancelling the running tool",
    () =>
      Effect.gen(function* () {
        const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const fileSystem = yield* FileSystem.FileSystem;
        const host = yield* ProviderHost.ProviderHost;
        const selfInvocation = yield* resolveSelfInvocation();
        const path = yield* Path.Path;
        const mockAgentPath = yield* path.fromFileUrl(
          new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
        );
        const calls: unknown[] = [];
        const release = yield* Deferred.make<void>();
        const instanceId = ProviderInstanceId.make("grok-image");
        const threadId = ThreadId.make("grok-steer");
        const adapter = yield* makeGrokAdapterV2({
          instanceId,
          settings: DEFAULT_GROK_SETTINGS,
          environment: {},
          hostPlatform: yield* HostProcess.Platform,
          selfInvocation,
          makeRuntime: makeMockRuntime({
            childProcessSpawner,
            mockAgentPath,
            wrapRuntime: (runtime) => ({
              ...runtime,
              prompt: (_request, options) =>
                Effect.gen(function* () {
                  if (options?.dispatched) yield* Deferred.succeed(options.dispatched, undefined);
                  yield* Deferred.await(release);
                  return { stopReason: "end_turn" as const };
                }),
              request: (method, payload) =>
                method === "_x.ai/interject"
                  ? Effect.sync(() => {
                      calls.push(payload);
                      return { status: "queued" };
                    })
                  : runtime.request(method, payload),
            }),
          }),
        });
        const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: process.cwd(),
        });
        const modelSelection = { instanceId, model: "grok-build" } as const;
        const runtime = yield* adapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make("provider-session-grok-interjection"),
          modelSelection,
          runtimePolicy,
        });
        const providerThread = yield* runtime.ensureThread({
          threadId,
          modelSelection,
          runtimePolicy,
        });
        const screenshot = {
          type: "image",
          id: "screenshot-1",
          name: "screenshot.png",
          mimeType: "image/png",
          sizeBytes: 8,
        } as const;
        const screenshotPath = host.resolveAttachmentPath(screenshot);
        if (screenshotPath === null) return assert.fail("expected a screenshot path");
        yield* fileSystem.writeFile(
          screenshotPath,
          Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a),
        );
        const base = makeTurnInput({
          threadId,
          providerThread,
          instanceId,
          runtimePolicy,
          now: yield* DateTime.now,
          modelSelection,
        });

        yield* runtime.startTurn(base);
        const turn = yield* runtime.events.pipe(
          Stream.filter((event) => event.type === "provider_turn.updated"),
          Stream.runHead,
        );
        const messageId = MessageId.make("grok-image-followup");
        yield* runtime.steerTurn({
          threadId,
          runId: base.runId,
          providerThread,
          providerTurnId: Option.getOrThrow(turn).providerTurn.id,
          message: { ...base.message, messageId, text: "What is here?", attachments: [screenshot] },
        });
        yield* Deferred.succeed(release, undefined);
        assert.deepInclude(calls[0], {
          interjectionId: messageId,
          content: [{ type: "image", data: "iVBORw0KGgo=", mimeType: "image/png" }],
        });
        assert.lengthOf(calls, 1);
      }).pipe(Effect.provide(layerTest)),
  );

  it.live("sends an image to an agent without image prompts as a file path", () =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const fileSystem = yield* FileSystem.FileSystem;
      const host = yield* ProviderHost.ProviderHost;
      const selfInvocation = yield* resolveSelfInvocation();
      const path = yield* Path.Path;
      const mockAgentPath = yield* path.fromFileUrl(
        new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
      );
      const sent: Array<EffectAcpSchema.PromptRequest["prompt"]> = [];
      const instanceId = ProviderInstanceId.make("acp-test-image-without-image-prompts");
      const threadId = ThreadId.make("thread-acp-image-without-image-prompts");
      const adapter = yield* makeAcpAdapterV2({
        instanceId,
        selfInvocation,
        flavor: {
          driver: ACP_TEST_DRIVER,
          capabilities: AcpProviderCapabilitiesV2,
          makeRuntime: makeMockRuntime({
            childProcessSpawner,
            mockAgentPath,
            wrapRuntime: (runtime) => ({
              ...runtime,
              prompt: (payload, promptOptions) =>
                Effect.sync(() => void sent.push(payload.prompt)).pipe(
                  Effect.andThen(runtime.prompt(payload, promptOptions)),
                ),
            }),
          }),
        },
      });
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const modelSelection = { instanceId, model: "default" } as const;
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-acp-image-without-prompts"),
        modelSelection,
        runtimePolicy,
      });
      const providerThread = yield* runtime.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy,
      });
      const screenshot = {
        type: "image",
        id: "screenshot-1",
        name: "screenshot.png",
        mimeType: "image/png",
        sizeBytes: 8,
      } as const;
      const screenshotPath = host.resolveAttachmentPath(screenshot);
      if (screenshotPath === null) return assert.fail("expected a screenshot path");
      yield* fileSystem.writeFile(
        screenshotPath,
        Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a),
      );
      const base = makeTurnInput({
        threadId,
        providerThread,
        instanceId,
        runtimePolicy,
        now: yield* DateTime.now,
        messageText: "What is in this screenshot?",
      });

      yield* runtime.startTurn({
        ...base,
        message: { ...base.message, attachments: [screenshot] },
      });
      const terminal = yield* runtime.events.pipe(
        Stream.filter((event) => event.type === "turn.terminal"),
        Stream.runHead,
      );

      assert.equal(Option.getOrThrow(terminal).status, "completed");
      const blocks = sent[0] ?? [];
      assert.deepEqual(
        blocks.filter((block) => block.type !== "text"),
        [],
      );
      assert.include(
        blocks.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("\n"),
        `[Attached image "screenshot.png" is saved at: ${screenshotPath}]`,
      );
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("leaves command_execution input empty when the tool call carries no command", () =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const selfInvocation = yield* resolveSelfInvocation();
      const path = yield* Path.Path;
      const mockAgentPath = yield* path.fromFileUrl(
        new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
      );
      type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
      let sessionUpdateHandler: Parameters<RuntimeService["handleSessionUpdate"]>[0] | undefined;
      const promptStarted = yield* Deferred.make<void>();
      const promptGate = yield* Deferred.make<EffectAcpSchema.PromptResponse>();
      const instanceId = ProviderInstanceId.make("acp-test-empty-command-input");
      const adapter = yield* makeAcpAdapterV2({
        instanceId,
        flavor: {
          driver: ACP_TEST_DRIVER,
          capabilities: AcpProviderCapabilitiesV2,
          makeRuntime: makeMockRuntime({
            childProcessSpawner,
            mockAgentPath,
            wrapRuntime: (runtime) => ({
              ...runtime,
              handleSessionUpdate: (handler) =>
                Effect.sync(() => {
                  sessionUpdateHandler = handler;
                }).pipe(Effect.andThen(runtime.handleSessionUpdate(handler))),
              prompt: () =>
                Deferred.succeed(promptStarted, undefined).pipe(
                  Effect.andThen(Deferred.await(promptGate)),
                ),
            }),
          }),
        },
        selfInvocation,
      });
      const threadId = ThreadId.make("thread-acp-empty-command-input");
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const modelSelection = { instanceId, model: "default" } as const;
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-acp-empty-command-input"),
        modelSelection,
        runtimePolicy,
      });
      const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
      yield* runtime.events.pipe(
        Stream.runForEach((event) => Queue.offer(events, event)),
        Effect.forkScoped,
      );
      const providerThread = yield* runtime.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy,
      });
      const now = yield* DateTime.now;
      yield* runtime.startTurn(
        makeTurnInput({ threadId, providerThread, instanceId, runtimePolicy, now }),
      );
      yield* Deferred.await(promptStarted);

      const sessionId = "mock-session-1";
      yield* sessionUpdateHandler!({
        sessionId,
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "call-exec-no-cmd",
          title: "Run command",
          kind: "execute",
          status: "in_progress",
          rawInput: {},
        },
      });
      yield* sessionUpdateHandler!({
        sessionId,
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "call-monitor-no-cmd",
          title: "Monitor",
          kind: "other",
          status: "in_progress",
          rawInput: { variant: "monitor" },
        },
      });
      yield* Deferred.succeed(promptGate, { stopReason: "end_turn" });

      const commandItems: Array<{
        readonly nativeId: string | null | undefined;
        readonly status: string;
        readonly input: string;
      }> = [];
      let terminal = false;
      while (!terminal) {
        const event = yield* Queue.take(events);
        if (event.type === "turn_item.updated" && event.turnItem.type === "command_execution") {
          commandItems.push({
            nativeId: event.turnItem.nativeItemRef?.nativeId,
            status: event.turnItem.status,
            input: event.turnItem.input,
          });
        }
        if (event.type === "turn.terminal") {
          terminal = true;
        }
      }

      assert.deepEqual(commandItems, [
        { nativeId: "call-exec-no-cmd", status: "running", input: "" },
        { nativeId: "call-monitor-no-cmd", status: "running", input: "" },
        { nativeId: "call-exec-no-cmd", status: "completed", input: "" },
        { nativeId: "call-monitor-no-cmd", status: "completed", input: "" },
      ]);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("persists context usage the agent reports after its prompt settles", () =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const path = yield* Path.Path;
      const selfInvocation = yield* resolveSelfInvocation();
      const mockAgentPath = yield* path.fromFileUrl(
        new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
      );
      type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
      let sessionUpdateHandler: Parameters<RuntimeService["handleSessionUpdate"]>[0] | undefined;
      const promptStarted = yield* Deferred.make<void>();
      const promptGate = yield* Deferred.make<EffectAcpSchema.PromptResponse>();
      const instanceId = ProviderInstanceId.make("acp-test");
      const adapter = yield* makeAcpAdapterV2({
        instanceId,
        selfInvocation,
        flavor: {
          driver: ACP_TEST_DRIVER,
          capabilities: AcpProviderCapabilitiesV2,
          makeRuntime: makeMockRuntime({
            childProcessSpawner,
            mockAgentPath,
            wrapRuntime: (runtime) => ({
              ...runtime,
              handleSessionUpdate: (handler) =>
                Effect.sync(() => {
                  sessionUpdateHandler = handler;
                }).pipe(Effect.andThen(runtime.handleSessionUpdate(handler))),
              prompt: () =>
                Deferred.succeed(promptStarted, undefined).pipe(
                  Effect.andThen(Deferred.await(promptGate)),
                ),
            }),
          }),
        },
      });
      const threadId = ThreadId.make("thread-acp-late-usage");
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const modelSelection = { instanceId, model: "default" } as const;
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-acp-late-usage"),
        modelSelection,
        runtimePolicy,
      });
      const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
      yield* runtime.events.pipe(
        Stream.runForEach((event) => Queue.offer(events, event)),
        Effect.forkScoped,
      );
      const providerThread = yield* runtime.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy,
      });
      yield* runtime
        .startTurn(
          makeTurnInput({
            threadId,
            providerThread,
            instanceId,
            runtimePolicy,
            now: yield* DateTime.now,
          }),
        )
        .pipe(Effect.forkScoped);
      yield* Deferred.await(promptStarted);
      const update = (update: EffectAcpSchema.SessionUpdate) =>
        sessionUpdateHandler!({ sessionId: "mock-session-1", update });
      yield* update({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "OK" },
      });
      yield* Deferred.succeed(promptGate, { stopReason: "end_turn" });
      let closingTime = providerThread.updatedAt;
      while (true) {
        const event = yield* Queue.take(events);
        if (event.type === "provider_thread.updated") closingTime = event.providerThread.updatedAt;
        if (event.type === "turn.terminal") break;
      }

      // Kimi Code 2.6.2 sends its usage_update just after answering session/prompt.
      yield* update({ sessionUpdate: "usage_update", used: 13101, size: 1048576 });
      let late: ProviderAdapter.ProviderAdapterV2Event;
      do late = yield* Queue.take(events);
      while (late.type !== "provider_thread.updated");
      assert.deepInclude(late.providerThread.contextUsage, { usedTokens: 13101 });
      // With no run left to receive it, only a session-scoped update reaches the projection.
      assert.isTrue(late.sessionScoped);
      assert.isTrue(DateTime.isGreaterThan(late.providerThread.updatedAt, closingTime));
    }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  it.live("durably poisons start and resume when required hard teardown is unavailable", () =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const path = yield* Path.Path;
      const selfInvocation = yield* resolveSelfInvocation();
      const mockAgentPath = yield* path.fromFileUrl(
        new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
      );
      const protocolEvents = yield* Queue.bounded<EffectAcpProtocol.AcpProtocolLogEvent>(256);
      const instanceId = ProviderInstanceId.make("acp-test");
      const adapter = yield* makeAcpAdapterV2({
        instanceId,
        flavor: {
          driver: ACP_TEST_DRIVER,
          capabilities: AcpProviderCapabilitiesV2,
          restartRuntimeAfterInterrupt: true,
          terminateRuntimeProcessGroupOnInterrupt: true,
          makeRuntime: makeMockRuntime({
            childProcessSpawner,
            mockAgentPath,
            environment: { T3_ACP_HANG_PROMPT_FOREVER: "1" },
            protocolEvents,
          }),
        },
        selfInvocation,
      });
      const threadId = ThreadId.make("thread-acp-missing-hard-teardown");
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const modelSelection = { instanceId, model: "default" } as const;
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-acp-missing-hard-teardown"),
        modelSelection,
        runtimePolicy,
      });
      const providerThread = yield* runtime.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy,
      });
      const now = yield* DateTime.now;
      yield* runtime
        .startTurn(
          makeTurnInput({ threadId, providerThread, instanceId, runtimePolicy, now, ordinal: 1 }),
        )
        .pipe(Effect.forkScoped);
      yield* Stream.fromQueue(protocolEvents).pipe(
        Stream.filter(
          (event) =>
            event.direction === "outgoing" && rawProtocolMethod(event) === "session/prompt",
        ),
        Stream.runHead,
      );
      const providerTurnId = idAllocator.derive.providerTurn({
        driver: ACP_TEST_DRIVER,
        nativeTurnId: acpScopedNativeId(instanceId, "mock-session-1:turn:1"),
      });
      const interruptExit = yield* runtime
        .interruptTurn({ providerThread, providerTurnId, requestRuntimeRestart: true })
        .pipe(Effect.exit);
      if (Exit.isSuccess(interruptExit)) assert.fail("missing hard teardown must fail interrupt");
      assert.include(Cause.pretty(interruptExit.cause), "session is poisoned");

      const startExit = yield* runtime
        .startTurn(
          makeTurnInput({ threadId, providerThread, instanceId, runtimePolicy, now, ordinal: 2 }),
        )
        .pipe(Effect.exit);
      if (Exit.isSuccess(startExit)) assert.fail("poisoned session must reject startTurn");
      assert.include(Cause.pretty(startExit.cause), "session is poisoned");
      const resumeExit = yield* runtime
        .resumeThread({ providerThread, modelSelection, runtimePolicy })
        .pipe(Effect.exit);
      if (Exit.isSuccess(resumeExit)) assert.fail("poisoned session must reject resumeThread");
      assert.include(Cause.pretty(resumeExit.cause), "session is poisoned");
    }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  it.live("holds concurrent startTurn behind successful hard teardown and reloads once", () =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const path = yield* Path.Path;
      const selfInvocation = yield* resolveSelfInvocation();
      const mockAgentPath = yield* path.fromFileUrl(
        new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
      );
      const protocolEvents = yield* Queue.bounded<EffectAcpProtocol.AcpProtocolLogEvent>(256);
      const teardownStarted = yield* Deferred.make<void>();
      const releaseTeardown = yield* Deferred.make<void>();
      let runtimeOrdinalSeen = 0;
      const instanceId = ProviderInstanceId.make("acp-test");
      const adapter = yield* makeAcpAdapterV2({
        instanceId,
        flavor: {
          driver: ACP_TEST_DRIVER,
          capabilities: AcpProviderCapabilitiesV2,
          interruptPromptOnCancel: true,
          restartRuntimeAfterInterrupt: true,
          terminateRuntimeProcessGroupOnInterrupt: true,
          makeRuntime: makeMockRuntime({
            childProcessSpawner,
            mockAgentPath,
            ownDetachedProcessGroup: true,
            processGroupPlatform: "win32",
            windowsProcessTreeTerminator: () =>
              Deferred.succeed(teardownStarted, undefined).pipe(
                Effect.andThen(Deferred.await(releaseTeardown)),
              ),
            environment: (runtimeOrdinal) => {
              runtimeOrdinalSeen = runtimeOrdinal;
              return runtimeOrdinal === 1 ? { T3_ACP_HANG_PROMPT_FOREVER: "1" } : {};
            },
            protocolEvents,
          }),
        },
        selfInvocation,
      });
      const threadId = ThreadId.make("thread-acp-concurrent-hard-teardown");
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const modelSelection = { instanceId, model: "default" } as const;
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-acp-concurrent-hard-teardown"),
        modelSelection,
        runtimePolicy,
      });
      const providerThread = yield* runtime.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy,
      });
      const now = yield* DateTime.now;
      yield* runtime
        .startTurn(
          makeTurnInput({ threadId, providerThread, instanceId, runtimePolicy, now, ordinal: 1 }),
        )
        .pipe(Effect.forkScoped);
      yield* Effect.yieldNow;
      yield* Effect.yieldNow;
      yield* Effect.yieldNow;
      const providerTurnId = idAllocator.derive.providerTurn({
        driver: ACP_TEST_DRIVER,
        nativeTurnId: acpScopedNativeId(instanceId, "mock-session-1:turn:1"),
      });
      yield* pollProtocolMethods(protocolEvents);
      const interruptFiber = yield* runtime
        .interruptTurn({ providerThread, providerTurnId, requestRuntimeRestart: true })
        .pipe(Effect.forkScoped);
      yield* Deferred.await(teardownStarted);
      const startFiber = yield* runtime
        .startTurn(
          makeTurnInput({ threadId, providerThread, instanceId, runtimePolicy, now, ordinal: 2 }),
        )
        .pipe(Effect.forkScoped);
      yield* Effect.yieldNow;
      yield* Effect.yieldNow;
      assert.isUndefined(startFiber.pollUnsafe());
      assert.equal(runtimeOrdinalSeen, 1);
      const methodsDuringTeardown = yield* pollProtocolMethods(protocolEvents);
      assert.notInclude(methodsDuringTeardown, "session/resume");
      assert.notInclude(methodsDuringTeardown, "session/prompt");

      yield* Deferred.succeed(releaseTeardown, undefined);
      yield* Fiber.join(interruptFiber);
      yield* Fiber.join(startFiber);
      assert.equal(runtimeOrdinalSeen, 2);
      const replacementMethods = yield* pollProtocolMethods(protocolEvents);
      assert.equal(replacementMethods.filter((method) => method === "session/resume").length, 1);
      if (!replacementMethods.includes("session/prompt")) {
        yield* Stream.fromQueue(protocolEvents).pipe(
          Stream.filter(
            (event) =>
              event.direction === "outgoing" && rawProtocolMethod(event) === "session/prompt",
          ),
          Stream.runHead,
        );
      }
    }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  it.live("quarantines old-runtime callbacks after successful hard teardown", () =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const path = yield* Path.Path;
      const selfInvocation = yield* resolveSelfInvocation();
      const mockAgentPath = yield* path.fromFileUrl(
        new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
      );
      const protocolEvents = yield* Queue.bounded<EffectAcpProtocol.AcpProtocolLogEvent>(256);
      const continuationRequests: Array<ProviderContinuationRequests.ProviderContinuationRequest> =
        [];
      const responseLifecycle: Array<string> = [];
      type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
      type HandlerRecord = {
        sessionUpdate?: Parameters<RuntimeService["handleSessionUpdate"]>[0];
        permission?: Parameters<RuntimeService["handleRequestPermission"]>[0];
        elicitation?: Parameters<RuntimeService["handleElicitation"]>[0];
        requestUserInput?: AcpAdapterV2ExtensionContext["requestUserInput"];
      };
      const handlerRecords: HandlerRecord[] = [];
      const runtimeInputs: AcpAdapterV2RuntimeInput[] = [];
      const oldPromptCompletion = yield* Deferred.make<EffectAcpSchema.PromptResponse>();
      const transportDrained = yield* Deferred.make<void>();
      const releaseTransportDrain = yield* Deferred.make<void>();
      let extensionOrdinal = 0;
      let runtimeOrdinalSeen = 0;
      const instanceId = ProviderInstanceId.make("acp-test");
      const makeRuntime = makeMockRuntime({
        childProcessSpawner,
        mockAgentPath,
        ownDetachedProcessGroup: true,
        processGroupPlatform: "win32",
        windowsProcessTreeTerminator: () => Effect.void,
        environment: (runtimeOrdinal) => {
          runtimeOrdinalSeen = runtimeOrdinal;
          return { T3_ACP_HANG_PROMPT_FOREVER: "1" };
        },
        protocolEvents,
        wrapRuntime: (runtime, runtimeOrdinal) => {
          const record: HandlerRecord = {};
          handlerRecords[runtimeOrdinal - 1] = record;
          return {
            ...runtime,
            handleSessionUpdate: (handler) =>
              Effect.sync(() => {
                record.sessionUpdate = handler;
              }).pipe(Effect.andThen(runtime.handleSessionUpdate(handler))),
            handleRequestPermission: (handler) =>
              Effect.sync(() => {
                record.permission = handler;
              }).pipe(Effect.andThen(runtime.handleRequestPermission(handler))),
            handleElicitation: (handler) =>
              Effect.sync(() => {
                record.elicitation = handler;
              }).pipe(Effect.andThen(runtime.handleElicitation(handler))),
            ...(runtimeOrdinal === 1
              ? {
                  prompt: (payload) =>
                    Effect.gen(function* () {
                      yield* runtime.prompt(payload).pipe(Effect.ignore, Effect.forkDetach);
                      return yield* Deferred.await(oldPromptCompletion);
                    }),
                }
              : {}),
          };
        },
      });
      const adapter = yield* makeAcpAdapterV2({
        instanceId,
        flavor: {
          driver: ACP_TEST_DRIVER,
          capabilities: AcpProviderCapabilitiesV2,
          enablePostSettleContinuation: true,
          registerExtensions: ({ requestUserInput }) =>
            Effect.sync(() => {
              handlerRecords[extensionOrdinal++]!.requestUserInput = requestUserInput;
            }),
          restartRuntimeAfterInterrupt: true,
          terminateRuntimeProcessGroupOnInterrupt: true,
          makeRuntime: (runtimeInput) =>
            Effect.sync(() => {
              runtimeInputs.push(runtimeInput);
            }).pipe(Effect.andThen(makeRuntime(runtimeInput))),
        },
        selfInvocation,
        testHooks: {
          afterHardTeardownTransportDrained: () =>
            Deferred.succeed(transportDrained, undefined).pipe(
              Effect.andThen(Deferred.await(releaseTransportDrain)),
            ),
          onNativeResponseLifecycle: (event) =>
            Effect.sync(() => {
              responseLifecycle.push(event.type);
            }),
        },
        continuationRequests: {
          offer: (request) =>
            Effect.sync(() => {
              continuationRequests.push(request);
            }),
        },
      });
      const threadId = ThreadId.make("thread-acp-successful-teardown-callback-quarantine");
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const modelSelection = { instanceId, model: "default" } as const;
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make(
          "provider-session-acp-successful-teardown-callback-quarantine",
        ),
        modelSelection,
        runtimePolicy,
      });
      const adapterEvents = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
      yield* runtime.events.pipe(
        Stream.runForEach((event) => Queue.offer(adapterEvents, event)),
        Effect.forkScoped,
      );
      const providerThread = yield* runtime.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy,
      });
      const now = yield* DateTime.now;
      yield* runtime
        .startTurn(
          makeTurnInput({ threadId, providerThread, instanceId, runtimePolicy, now, ordinal: 1 }),
        )
        .pipe(Effect.forkScoped);
      yield* Stream.fromQueue(protocolEvents).pipe(
        Stream.filter(
          (event) =>
            event.direction === "outgoing" && rawProtocolMethod(event) === "session/prompt",
        ),
        Stream.runHead,
      );
      const providerTurnId = idAllocator.derive.providerTurn({
        driver: ACP_TEST_DRIVER,
        nativeTurnId: acpScopedNativeId(instanceId, "mock-session-1:turn:1"),
      });
      const permissionRequest = {
        sessionId: "mock-session-1",
        toolCall: {
          toolCallId: "stale-generation-1-permission",
          title: "Stale generation 1 permission",
        },
        options: [{ optionId: "allow", name: "Allow", kind: "allow_once" as const }],
      };
      const interruptFiber = yield* runtime
        .interruptTurn({
          providerThread,
          providerTurnId,
          requestRuntimeRestart: true,
        })
        .pipe(Effect.forkScoped);
      yield* Deferred.await(transportDrained);
      const oldHandlers = handlerRecords[0]!;
      assert.isDefined(oldHandlers.permission);
      const heldInboundFiber = yield* oldHandlers.permission!(permissionRequest, {
        requestId: "post-drain-stale-permission-id",
        method: "session/request_permission",
      }).pipe(Effect.forkScoped);
      yield* Effect.yieldNow;
      assert.isUndefined(heldInboundFiber.pollUnsafe());
      yield* Deferred.succeed(releaseTransportDrain, undefined);
      yield* Fiber.join(interruptFiber);
      yield* Effect.yieldNow;
      assert.isUndefined(heldInboundFiber.pollUnsafe());
      assert.notInclude(responseLifecycle, "registered");
      assert.notInclude(responseLifecycle, "watcher_started");
      assert.isFalse(
        (yield* Queue.takeAll(adapterEvents)).some(
          (event) => event.type === "runtime_request.updated",
        ),
        "post-drain inbound callback must not emit a runtime request",
      );
      assert.equal(runtimeOrdinalSeen, 1);
      yield* runtime.startTurn(
        makeTurnInput({ threadId, providerThread, instanceId, runtimePolicy, now, ordinal: 2 }),
      );
      yield* Stream.fromQueue(protocolEvents).pipe(
        Stream.filter(
          (event) =>
            event.direction === "outgoing" && rawProtocolMethod(event) === "session/prompt",
        ),
        Stream.runHead,
      );
      assert.equal(runtimeOrdinalSeen, 2);
      const replacementHandlers = handlerRecords[1]!;
      assert.isDefined(oldHandlers.sessionUpdate);
      assert.isDefined(oldHandlers.permission);
      assert.isDefined(oldHandlers.elicitation);
      assert.isDefined(oldHandlers.requestUserInput);
      assert.isDefined(replacementHandlers.sessionUpdate);
      assert.isDefined(replacementHandlers.permission);
      assert.isDefined(replacementHandlers.elicitation);
      assert.isDefined(replacementHandlers.requestUserInput);
      assert.lengthOf(runtimeInputs, 2);
      while (Option.isSome(yield* Queue.poll(adapterEvents))) {
        // Discard generation 1 terminal and generation 2 startup projection.
      }

      yield* oldHandlers.sessionUpdate!({
        sessionId: "mock-session-1",
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "stale generation 1 assistant" },
        },
      });
      yield* oldHandlers.sessionUpdate!({
        sessionId: "mock-session-1",
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "stale-generation-1-tool",
          title: "Stale generation 1 tool",
          kind: "other",
          status: "completed",
          rawOutput: { output: "stale continuation evidence" },
        },
      });
      const oldPermissionFiber = yield* oldHandlers.permission!(permissionRequest, {
        requestId: "stale-generation-1-permission-id",
        method: "session/request_permission",
      }).pipe(Effect.exit, Effect.forkScoped);
      const oldElicitationFiber = yield* oldHandlers.elicitation!(
        {
          sessionId: "mock-session-1",
          message: "Stale generation 1 elicitation",
          mode: "form",
          requestedSchema: {
            type: "object",
            properties: { approved: { type: "boolean", title: "Approved" } },
          },
        },
        {
          requestId: "stale-generation-1-elicitation-id",
          method: "session/elicitation",
        },
      ).pipe(Effect.exit, Effect.forkScoped);
      const oldXAiUserInputFiber = yield* oldHandlers.requestUserInput!(
        {
          nativeItemId: "stale-generation-1-xai-item",
          nativeRequestId: "stale-generation-1-xai-request",
          questions: [
            {
              id: "approved",
              header: "Approve",
              question: "Approve stale generation 1?",
              options: [{ label: "yes", description: "Approve" }],
            },
          ],
        },
        {
          requestId: "stale-generation-1-xai-transport-id",
          method: "_x.ai/ask_user_question",
        },
      ).pipe(Effect.exit, Effect.forkScoped);
      yield* Deferred.succeed(oldPromptCompletion, { stopReason: "end_turn" });
      yield* Effect.sleep("100 millis");
      assert.isTrue(Option.isNone(yield* Queue.poll(adapterEvents)));
      assert.isUndefined(oldPermissionFiber.pollUnsafe());
      assert.isUndefined(oldElicitationFiber.pollUnsafe());
      assert.isUndefined(oldXAiUserInputFiber.pollUnsafe());
      assert.lengthOf(continuationRequests, 0);

      yield* replacementHandlers.sessionUpdate!({
        sessionId: "mock-session-1",
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "live generation 2 assistant" },
        },
      });
      let replacementMessageSeen = false;
      while (!replacementMessageSeen) {
        const event = yield* Queue.take(adapterEvents);
        replacementMessageSeen =
          event.type === "message.updated" && event.message.text.includes("live generation 2");
      }
      const replacementPermission = yield* replacementHandlers.permission!(permissionRequest, {
        requestId: "live-generation-2-permission-id",
        method: "session/request_permission",
      });
      assert.equal(replacementPermission.outcome.outcome, "selected");
      yield* runtimeInputs[1]!.onOutgoingResponse!("live-generation-2-permission-id");
      const urlElicitation = {
        elicitationId: "replacement-url-id",
        message: "Open replacement URL",
        mode: "url" as const,
        sessionId: "mock-session-1",
        url: "https://example.com/replacement",
      };
      yield* replacementHandlers.elicitation!(urlElicitation, {
        requestId: "live-generation-2-url-id",
        method: "session/elicitation",
      });
      yield* runtimeInputs[1]!.onOutgoingResponse!("live-generation-2-url-id");

      const replacementUserInputFiber = yield* replacementHandlers.requestUserInput!(
        {
          nativeItemId: "live-generation-2-xai-item",
          nativeRequestId: "shared-request-id",
          questions: [
            {
              id: "approved",
              header: "Approve",
              question: "Approve live generation 2?",
              options: [{ label: "yes", description: "Approve" }],
            },
          ],
        },
        {
          requestId: "live-generation-2-transport-id",
          method: "_x.ai/ask_user_question",
        },
      ).pipe(Effect.forkScoped);
      let replacementRequest: ProviderAdapter.ProviderAdapterV2Event | undefined;
      while (replacementRequest === undefined) {
        const event = yield* Queue.take(adapterEvents);
        if (event.type === "runtime_request.updated" && event.runtimeRequest.status === "pending") {
          replacementRequest = event;
        }
      }
      if (replacementRequest.type !== "runtime_request.updated") {
        return yield* Effect.die("Expected generation 2 xAI user input request");
      }
      const responseFiber = yield* runtime
        .respondToRuntimeRequest({
          requestId: replacementRequest.runtimeRequest.id,
          answers: { approved: ["yes"] },
        })
        .pipe(Effect.forkScoped);
      const replacementUserInput = yield* Fiber.join(replacementUserInputFiber);
      assert.deepEqual(replacementUserInput.answers, { approved: ["yes"] });
      yield* replacementUserInput.acknowledgeNativeResponse;
      yield* runtimeInputs[0]!.onOutgoingResponse!("stale-generation-1-transport-id");
      yield* runtimeInputs[1]!.onOutgoingResponse!("live-generation-2-wrong-method-id");
      yield* Effect.yieldNow;
      assert.isUndefined(responseFiber.pollUnsafe());
      yield* runtimeInputs[1]!.onOutgoingResponse!("live-generation-2-transport-id");
      yield* Fiber.join(responseFiber);

      yield* runtime.interruptTurn({
        providerThread,
        providerTurnId: idAllocator.derive.providerTurn({
          driver: ACP_TEST_DRIVER,
          nativeTurnId: acpScopedNativeId(instanceId, "mock-session-1:turn:2"),
        }),
        requestRuntimeRestart: true,
      });
    }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  it.live("keeps stale deferred cleanup inert while replacement requests remain live", () =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const path = yield* Path.Path;
      const selfInvocation = yield* resolveSelfInvocation();
      const mockAgentPath = yield* path.fromFileUrl(
        new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
      );
      const protocolEvents = yield* Queue.bounded<EffectAcpProtocol.AcpProtocolLogEvent>(256);
      const instanceId = ProviderInstanceId.make("acp-test");
      const adapter = yield* makeAcpAdapterV2({
        instanceId,
        flavor: {
          driver: ACP_TEST_DRIVER,
          capabilities: AcpProviderCapabilitiesV2,
          restartRuntimeAfterInterrupt: true,
          terminateRuntimeProcessGroupOnInterrupt: true,
          makeRuntime: makeMockRuntime({
            childProcessSpawner,
            mockAgentPath,
            ownDetachedProcessGroup: true,
            processGroupPlatform: "win32",
            windowsProcessTreeTerminator: () => Effect.void,
            environment: { T3_ACP_EMIT_TOOL_CALLS: "1" },
            protocolEvents,
          }),
        },
        selfInvocation,
      });
      const threadId = ThreadId.make("thread-acp-stale-deferred-cleanup");
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "approval-required",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const modelSelection = { instanceId, model: "default" } as const;
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-acp-stale-deferred-cleanup"),
        modelSelection,
        runtimePolicy,
      });
      const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
      yield* runtime.events.pipe(
        Stream.runForEach((event) => Queue.offer(events, event)),
        Effect.forkScoped,
      );
      const providerThread = yield* runtime.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy,
      });
      const now = yield* DateTime.now;
      yield* runtime.startTurn(
        makeTurnInput({ threadId, providerThread, instanceId, runtimePolicy, now, ordinal: 1 }),
      );
      const oldPending = yield* Queue.take(events).pipe(
        Effect.repeat({
          until: (event) =>
            event.type === "runtime_request.updated" && event.runtimeRequest.status === "pending",
        }),
      );
      if (
        oldPending.type !== "runtime_request.updated" ||
        oldPending.runtimeRequest.providerTurnId === null
      ) {
        return yield* Effect.die("Expected the old runtime permission request");
      }
      yield* runtime.interruptTurn({
        providerThread,
        providerTurnId: oldPending.runtimeRequest.providerTurnId,
        requestRuntimeRestart: true,
      });
      const staleResponse = yield* runtime
        .respondToRuntimeRequest({
          requestId: oldPending.runtimeRequest.id,
          decision: "accept",
        })
        .pipe(Effect.exit);
      if (Exit.isSuccess(staleResponse)) {
        assert.fail("teardown must synchronously remove the old pending request");
      }
      while (Option.isSome(yield* Queue.poll(events))) {
        // Discard generation 1 cancellation and terminal projection.
      }

      yield* runtime.startTurn(
        makeTurnInput({ threadId, providerThread, instanceId, runtimePolicy, now, ordinal: 2 }),
      );
      let replacementPending: ProviderAdapter.ProviderAdapterV2Event | undefined;
      while (replacementPending === undefined) {
        const event = yield* Queue.take(events);
        if (event.type === "runtime_request.updated" && event.runtimeRequest.status === "pending") {
          replacementPending = event;
        }
      }
      if (replacementPending.type !== "runtime_request.updated") {
        return yield* Effect.die("Expected the replacement runtime permission request");
      }
      assert.notEqual(replacementPending.runtimeRequest.id, oldPending.runtimeRequest.id);
      yield* runtime.respondToRuntimeRequest({
        requestId: replacementPending.runtimeRequest.id,
        decision: "accept",
      });
      let replacementTerminal = false;
      while (!replacementTerminal) {
        const event = yield* Queue.take(events);
        if (
          event.type === "runtime_request.updated" &&
          event.runtimeRequest.id === oldPending.runtimeRequest.id
        ) {
          assert.fail("stale deferred cleanup must not emit into generation 2");
        }
        replacementTerminal = event.type === "turn.terminal";
      }
    }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  it.live("resolves owner cancellation and concurrent resume waiters after hard teardown", () =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const path = yield* Path.Path;
      const selfInvocation = yield* resolveSelfInvocation();
      const mockAgentPath = yield* path.fromFileUrl(
        new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
      );
      const protocolEvents = yield* Queue.bounded<EffectAcpProtocol.AcpProtocolLogEvent>(256);
      const teardownStarted = yield* Deferred.make<void>();
      const releaseTeardown = yield* Deferred.make<void>();
      let runtimeOrdinalSeen = 0;
      const instanceId = ProviderInstanceId.make("acp-test");
      const adapter = yield* makeAcpAdapterV2({
        instanceId,
        flavor: {
          driver: ACP_TEST_DRIVER,
          capabilities: AcpProviderCapabilitiesV2,
          interruptPromptOnCancel: true,
          restartRuntimeAfterInterrupt: true,
          terminateRuntimeProcessGroupOnInterrupt: true,
          makeRuntime: makeMockRuntime({
            childProcessSpawner,
            mockAgentPath,
            ownDetachedProcessGroup: true,
            processGroupPlatform: "win32",
            windowsProcessTreeTerminator: () =>
              Deferred.succeed(teardownStarted, undefined).pipe(
                Effect.andThen(Deferred.await(releaseTeardown)),
              ),
            environment: (runtimeOrdinal) => {
              runtimeOrdinalSeen = runtimeOrdinal;
              return runtimeOrdinal === 1 ? { T3_ACP_HANG_PROMPT_FOREVER: "1" } : {};
            },
            protocolEvents,
          }),
        },
        selfInvocation,
      });
      const threadId = ThreadId.make("thread-acp-concurrent-resume-teardown");
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const modelSelection = { instanceId, model: "default" } as const;
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make(
          "provider-session-acp-concurrent-resume-teardown",
        ),
        modelSelection,
        runtimePolicy,
      });
      const providerThread = yield* runtime.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy,
      });
      const now = yield* DateTime.now;
      yield* runtime
        .startTurn(
          makeTurnInput({ threadId, providerThread, instanceId, runtimePolicy, now, ordinal: 1 }),
        )
        .pipe(Effect.forkScoped);
      yield* Effect.yieldNow;
      yield* Effect.yieldNow;
      yield* Effect.yieldNow;
      yield* pollProtocolMethods(protocolEvents);
      const providerTurnId = idAllocator.derive.providerTurn({
        driver: ACP_TEST_DRIVER,
        nativeTurnId: acpScopedNativeId(instanceId, "mock-session-1:turn:1"),
      });
      const interruptFiber = yield* runtime
        .interruptTurn({ providerThread, providerTurnId, requestRuntimeRestart: true })
        .pipe(Effect.forkScoped);
      yield* Deferred.await(teardownStarted);
      const resumeFiber = yield* runtime
        .resumeThread({ providerThread, modelSelection, runtimePolicy })
        .pipe(Effect.forkScoped);
      const secondResumeFiber = yield* runtime
        .resumeThread({ providerThread, modelSelection, runtimePolicy })
        .pipe(Effect.forkScoped);
      const snapshotProviderThread = {
        ...providerThread,
        nativeThreadRef: {
          ...providerThread.nativeThreadRef!,
          nativeId: "mock-session-snapshot",
        },
      };
      const snapshotFiber = yield* runtime
        .readThreadSnapshot({ providerThread: snapshotProviderThread })
        .pipe(Effect.forkScoped);
      const forkFiber = yield* runtime
        .forkThread({
          sourceProviderThread: providerThread,
          targetThreadId: ThreadId.make("thread-acp-concurrent-fork-after-teardown"),
        })
        .pipe(Effect.forkScoped);
      yield* Effect.yieldNow;
      yield* Effect.yieldNow;
      assert.isUndefined(resumeFiber.pollUnsafe());
      assert.isUndefined(secondResumeFiber.pollUnsafe());
      assert.isUndefined(snapshotFiber.pollUnsafe());
      assert.isUndefined(forkFiber.pollUnsafe());
      assert.equal(runtimeOrdinalSeen, 1);
      const methodsDuringTeardown = yield* pollProtocolMethods(protocolEvents);
      assert.notInclude(methodsDuringTeardown, "session/resume");
      assert.notInclude(methodsDuringTeardown, "session/fork");
      const cancelInterruptOwner = yield* Fiber.interrupt(interruptFiber).pipe(Effect.forkScoped);
      yield* Effect.yieldNow;
      yield* Effect.yieldNow;
      assert.isUndefined(cancelInterruptOwner.pollUnsafe());
      yield* Deferred.succeed(releaseTeardown, undefined);
      yield* Fiber.join(cancelInterruptOwner);
      yield* Fiber.join(resumeFiber);
      yield* Fiber.join(secondResumeFiber);
      yield* Fiber.join(snapshotFiber);
      yield* Fiber.join(forkFiber);
      assert.equal(runtimeOrdinalSeen, 2);
      const methodsAfterRestart = yield* pollProtocolMethods(protocolEvents);
      assert.equal(methodsAfterRestart.filter((method) => method === "session/resume").length, 2);
      assert.equal(methodsAfterRestart.filter((method) => method === "session/fork").length, 1);
    }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  it.live("direct Stop skips uninterruptible ACP cancel and recovers after native teardown", () =>
    Effect.gen(function* () {
      if ((yield* HostProcess.Platform) !== "linux") return;
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const fileSystem = yield* FileSystem.FileSystem;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const path = yield* Path.Path;
      const selfInvocation = yield* resolveSelfInvocation();
      const mockAgentPath = yield* path.fromFileUrl(
        new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
      );
      const protocolEvents = yield* Queue.bounded<EffectAcpProtocol.AcpProtocolLogEvent>(256);
      const commandPidPath = yield* fileSystem.makeTempFileScoped({
        prefix: "t3-acp-direct-stop-command-",
      });
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => cleanupPublishedDetachedFixture(commandPidPath)),
      );
      let cancelCalled = false;
      const instanceId = ProviderInstanceId.make("acp-test");
      const adapter = yield* makeAcpAdapterV2({
        instanceId,
        flavor: {
          driver: ACP_TEST_DRIVER,
          capabilities: AcpProviderCapabilitiesV2,
          enablePostSettleContinuation: true,
          extractBackgroundTaskId: (toolCall) =>
            toolCall.toolCallId === "tool-call-running-1" ? "task-running-1" : undefined,
          extractBackgroundTaskCompletion: (toolCall) =>
            toolCall.toolCallId === "tool-call-output-1"
              ? [{ taskId: "task-running-1", status: "running", appendOutput: "" }]
              : [],
          interruptPromptOnCancel: true,
          restartRuntimeAfterInterrupt: true,
          terminateRuntimeProcessGroupOnInterrupt: true,
          makeRuntime: makeMockRuntime({
            childProcessSpawner,
            mockAgentPath,
            ownDescendantProcessGroups: true,
            ownDetachedProcessGroup: true,
            environment: (runtimeOrdinal) =>
              runtimeOrdinal === 1
                ? {
                    T3_ACP_EMIT_RUNNING_COMMAND_THEN_HANG: "1",
                    T3_ACP_EMIT_LATE_UPDATE_AFTER_CANCEL: "1",
                    T3_ACP_RUNNING_COMMAND_PID_PATH: commandPidPath,
                    T3_ACP_RUNNING_COMMAND_IGNORE_TERM: "1",
                    T3_ACP_RUNNING_COMMAND_SEPARATE_SESSION: "1",
                  }
                : {},
            protocolEvents,
            wrapCancel: () =>
              Effect.sync(() => {
                cancelCalled = true;
              }).pipe(Effect.andThen(Effect.never)),
          }),
        },
        selfInvocation,
        continuationRequests: { offer: () => Effect.void },
      });
      const threadId = ThreadId.make("thread-acp-direct-stop-running-command");
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const modelSelection = { instanceId, model: "default" } as const;
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make(
          "provider-session-acp-direct-stop-running-command",
        ),
        modelSelection,
        runtimePolicy,
      });
      const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
      yield* runtime.events.pipe(
        Stream.runForEach((event) => Queue.offer(events, event)),
        Effect.forkScoped,
      );
      const providerThread = yield* runtime.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy,
      });
      const now = yield* DateTime.now;
      yield* runtime
        .startTurn(
          makeTurnInput({ threadId, providerThread, instanceId, runtimePolicy, now, ordinal: 1 }),
        )
        .pipe(Effect.forkScoped);

      let runningMonitorSeen = false;
      let runningTaskOutputSeen = false;
      while (!runningMonitorSeen || !runningTaskOutputSeen) {
        const event = yield* Queue.take(events);
        if (
          event.type === "turn_item.updated" &&
          (event.turnItem.status === "running" || event.turnItem.status === "pending")
        ) {
          if (event.turnItem.nativeItemRef?.nativeId === "tool-call-running-1") {
            runningMonitorSeen = true;
          }
          if (event.turnItem.nativeItemRef?.nativeId === "tool-call-output-1") {
            runningTaskOutputSeen = true;
          }
        }
      }
      const [commandLauncherPid, commandRootPid, commandSleepPid] = Option.getOrThrow(
        yield* waitForPublishedProcessIds(fileSystem, commandPidPath, 3),
      );
      assert.isTrue(
        Option.isSome(
          yield* waitForProcesses([commandLauncherPid!, commandRootPid!, commandSleepPid!]),
        ),
        "declared direct Stop launcher, Bash, and sleep PIDs must become live",
      );

      const firstProviderTurnId = idAllocator.derive.providerTurn({
        driver: ACP_TEST_DRIVER,
        nativeTurnId: acpScopedNativeId(instanceId, "mock-session-1:turn:1"),
      });
      yield* Queue.takeAll(events);
      const interruptFiber = yield* runtime
        .interruptTurn({
          providerThread,
          providerTurnId: firstProviderTurnId,
          requestRuntimeRestart: true,
        })
        .pipe(Effect.forkScoped);
      const interruptCompleted = yield* Fiber.join(interruptFiber).pipe(
        Effect.timeoutOption("3 seconds"),
      );
      assert.isTrue(Option.isSome(interruptCompleted), "hung ACP cancel must not block teardown");
      assert.isFalse(cancelCalled, "hard process-group teardown must skip ACP cancel");
      yield* Effect.sleep("250 millis");
      assert.isFalse(processExists(commandLauncherPid!));
      assert.isFalse(processExists(commandRootPid!));
      assert.isFalse(processExists(commandSleepPid!));

      let terminalStatus: string | null = null;
      let openToolTerminalStatus: string | null = null;
      let openToolInterruptedExitCode: number | undefined = 42;
      let lateAfterCancelSeen = false;
      let runningMonitorAfterInterrupt = false;
      while (terminalStatus === null || openToolTerminalStatus === null) {
        const event = yield* Queue.take(events);
        if (
          event.type === "turn_item.updated" &&
          event.turnItem.nativeItemRef?.nativeId === "tool-call-running-1" &&
          event.turnItem.status === "running"
        ) {
          runningMonitorAfterInterrupt = true;
          if (event.turnItem.type === "command_execution") {
            assert.equal(
              event.turnItem.exitCode,
              undefined,
              "mid-stream exit_code 0 must not project while the command is still running",
            );
          }
        }
        if (
          event.type === "turn_item.updated" &&
          event.turnItem.type === "command_execution" &&
          (event.turnItem.status === "failed" ||
            event.turnItem.status === "cancelled" ||
            event.turnItem.status === "interrupted" ||
            event.turnItem.status === "completed")
        ) {
          openToolTerminalStatus = event.turnItem.status;
          openToolInterruptedExitCode = event.turnItem.exitCode;
        }
        if (event.type === "turn.terminal" && event.providerTurnId === firstProviderTurnId) {
          terminalStatus = event.status;
        }
        if (
          event.type === "message.updated" &&
          event.message.role === "assistant" &&
          event.message.text.includes("late after cancel")
        ) {
          lateAfterCancelSeen = true;
        }
      }
      assert.equal(terminalStatus, "interrupted");
      assert.equal(openToolTerminalStatus, "interrupted");
      assert.equal(
        openToolInterruptedExitCode,
        undefined,
        "interrupted commands must not retain a mid-stream exit_code 0",
      );
      assert.isFalse(runningMonitorAfterInterrupt);
      assert.isFalse(yield* runtime.hasPendingBackgroundWork!);
      assert.isFalse(
        lateAfterCancelSeen,
        "late post-Stop assistant text must not attach to the stopped run",
      );

      // Give residual cancel-path updates a chance to mis-project if quarantine fails.
      yield* Effect.sleep("200 millis");
      yield* Effect.yieldNow;
      yield* Effect.yieldNow;
      let residual = yield* Queue.poll(events);
      while (Option.isSome(residual)) {
        const event = residual.value;
        if (
          event.type === "turn_item.updated" &&
          event.turnItem.nativeItemRef?.nativeId === "tool-call-running-1"
        ) {
          assert.notEqual(event.turnItem.status, "running");
        }
        if (
          event.type === "message.updated" &&
          event.message.role === "assistant" &&
          event.message.text.includes("late after cancel")
        ) {
          lateAfterCancelSeen = true;
        }
        residual = yield* Queue.poll(events);
      }
      assert.isFalse(lateAfterCancelSeen, "quarantine must drop residual stopped-run events");

      const secondNow = yield* DateTime.now;
      yield* runtime.startTurn(
        makeTurnInput({
          threadId,
          providerThread,
          instanceId,
          runtimePolicy,
          now: secondNow,
          ordinal: 2,
        }),
      );
      const loadAfterRestart = yield* Stream.fromQueue(protocolEvents).pipe(
        Stream.filter(
          (event) =>
            event.direction === "outgoing" && rawProtocolMethod(event) === "session/resume",
        ),
        Stream.runHead,
      );
      assert.isTrue(
        Option.isSome(loadAfterRestart),
        "Direct Stop follow-up must respawn the ACP runtime",
      );

      const secondProviderTurnId = idAllocator.derive.providerTurn({
        driver: ACP_TEST_DRIVER,
        nativeTurnId: acpScopedNativeId(instanceId, "mock-session-1:turn:2"),
      });
      let secondTerminal: string | null = null;
      let stoppedRunTextOnFollowUp = false;
      while (secondTerminal === null) {
        const event = yield* Queue.take(events);
        if (
          event.type === "message.updated" &&
          event.message.role === "assistant" &&
          event.message.text.includes("late after cancel")
        ) {
          stoppedRunTextOnFollowUp = true;
        }
        if (event.type === "turn.terminal" && event.providerTurnId === secondProviderTurnId) {
          secondTerminal = event.status;
        }
      }
      assert.equal(secondTerminal, "completed");
      assert.isFalse(
        stoppedRunTextOnFollowUp,
        "stopped-run residual text must not attach to the follow-up run",
      );
    }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  it.effect(
    "direct Stop on a deferred subagent hold terminalizes the subagent and does not carry it forward",
    () =>
      Effect.gen(function* () {
        const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const path = yield* Path.Path;
        const selfInvocation = yield* resolveSelfInvocation();
        const mockAgentPath = yield* path.fromFileUrl(
          new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
        );
        const instanceId = ProviderInstanceId.make("acp-test");
        let subagentPhase: "spawn" | "complete" = "spawn";
        const promptSettled = yield* Deferred.make<void>();
        const adapter = yield* makeAcpAdapterV2({
          testHooks: {
            afterPromptSettledWithBackgroundWork: () =>
              Deferred.succeed(promptSettled, undefined).pipe(Effect.asVoid),
          },
          instanceId,
          flavor: {
            driver: ACP_TEST_DRIVER,
            capabilities: AcpProviderCapabilitiesV2,
            deferFinalizeForBackgroundWork: true,
            restartRuntimeAfterInterrupt: true,
            extractSubagentUpdate: (toolCall) =>
              toolCall.toolCallId !== "tool-call-generic-1"
                ? undefined
                : subagentPhase === "spawn"
                  ? {
                      nativeTaskId: "task-generic-1",
                      prompt: "background subagent",
                      title: "background subagent",
                      model: null,
                      status: "running",
                      childSessionId: null,
                      result: null,
                    }
                  : {
                      nativeTaskId: "task-generic-1",
                      prompt: "",
                      title: null,
                      model: null,
                      status: "completed",
                      childSessionId: null,
                      result: "SUB_DONE",
                    },
            makeRuntime: makeMockRuntime({
              childProcessSpawner,
              mockAgentPath,
              environment: { T3_ACP_EMIT_GENERIC_TOOL_PLACEHOLDERS: "1" },
            }),
          },
          selfInvocation,
        });
        const threadId = ThreadId.make("thread-acp-direct-stop-subagent-hold");
        const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: process.cwd(),
        });
        const modelSelection = { instanceId, model: "default" } as const;
        const runtime = yield* adapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make(
            "provider-session-acp-direct-stop-subagent-hold",
          ),
          modelSelection,
          runtimePolicy,
        });
        const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
        yield* runtime.events.pipe(
          Stream.runForEach((event) => Queue.offer(events, event)),
          Effect.forkScoped,
        );
        const providerThread = yield* runtime.ensureThread({
          threadId,
          modelSelection,
          runtimePolicy,
        });
        const now = yield* DateTime.now;
        yield* runtime.startTurn(
          makeTurnInput({ threadId, providerThread, instanceId, runtimePolicy, now }),
        );
        yield* Deferred.await(promptSettled);

        const firstProviderTurnId = idAllocator.derive.providerTurn({
          driver: ACP_TEST_DRIVER,
          nativeTurnId: acpScopedNativeId(instanceId, "mock-session-1:turn:1"),
        });
        yield* runtime.interruptTurn({
          providerThread,
          providerTurnId: firstProviderTurnId,
          requestRuntimeRestart: true,
        });

        let subagentStatus: string | null = null;
        let firstTerminalStatus: string | null = null;
        while (firstTerminalStatus === null) {
          const event = yield* Queue.take(events);
          if (event.type === "turn_item.updated" && event.turnItem.type === "subagent") {
            subagentStatus = event.turnItem.status;
          }
          if (event.type === "turn.terminal" && event.providerTurnId === firstProviderTurnId) {
            firstTerminalStatus = event.status;
          }
        }
        assert.equal(firstTerminalStatus, "interrupted");
        assert.equal(subagentStatus, "interrupted");

        subagentPhase = "complete";
        const secondNow = yield* DateTime.now;
        yield* runtime.startTurn(
          makeTurnInput({
            threadId,
            providerThread,
            instanceId,
            runtimePolicy,
            now: secondNow,
            ordinal: 2,
          }),
        );
        const secondProviderTurnId = idAllocator.derive.providerTurn({
          driver: ACP_TEST_DRIVER,
          nativeTurnId: acpScopedNativeId(instanceId, "mock-session-1:turn:2"),
        });
        let carriedCompleted = false;
        let secondTerminalStatus: string | null = null;
        while (secondTerminalStatus === null) {
          const event = yield* Queue.take(events);
          if (
            event.type === "turn_item.updated" &&
            event.turnItem.type === "subagent" &&
            event.turnItem.status === "completed"
          ) {
            carriedCompleted = true;
          }
          if (event.type === "turn.terminal" && event.providerTurnId === secondProviderTurnId) {
            secondTerminalStatus = event.status;
          }
        }
        assert.equal(secondTerminalStatus, "completed");
        assert.isFalse(
          carriedCompleted,
          "Direct Stop must not carry a stopped subagent into the follow-up run",
        );
      }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  it.live("restart_active terminates native work and reloads a clean runtime", () =>
    Effect.gen(function* () {
      if ((yield* HostProcess.Platform) !== "linux") return;
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const fileSystem = yield* FileSystem.FileSystem;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const path = yield* Path.Path;
      const selfInvocation = yield* resolveSelfInvocation();
      const mockAgentPath = yield* path.fromFileUrl(
        new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
      );
      const protocolEvents = yield* Queue.bounded<EffectAcpProtocol.AcpProtocolLogEvent>(256);
      const commandPidPath = yield* fileSystem.makeTempFileScoped({
        prefix: "t3-acp-restart-active-command-",
      });
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => cleanupPublishedDetachedFixture(commandPidPath)),
      );
      const instanceId = ProviderInstanceId.make("acp-test");
      const adapter = yield* makeAcpAdapterV2({
        instanceId,
        flavor: {
          driver: ACP_TEST_DRIVER,
          capabilities: AcpProviderCapabilitiesV2,
          interruptPromptOnCancel: true,
          restartRuntimeAfterInterrupt: true,
          restartRuntimeOnEveryInterrupt: true,
          terminateRuntimeProcessGroupOnInterrupt: true,
          makeRuntime: makeMockRuntime({
            childProcessSpawner,
            mockAgentPath,
            ownDescendantProcessGroups: true,
            ownDetachedProcessGroup: true,
            processGroupTerminationGrace: 0,
            environment: (runtimeOrdinal) =>
              runtimeOrdinal === 1
                ? {
                    T3_ACP_EXIT_ON_CANCEL: "1",
                    T3_ACP_EMIT_LATE_UPDATE_AFTER_CANCEL: "1",
                    T3_ACP_EMIT_RUNNING_COMMAND_THEN_HANG: "1",
                    T3_ACP_RUNNING_COMMAND_PID_PATH: commandPidPath,
                    T3_ACP_RUNNING_COMMAND_SEPARATE_SESSION: "1",
                  }
                : {},
            protocolEvents,
            wrapCancel: (cancel) => cancel.pipe(Effect.andThen(Effect.sleep("250 millis"))),
          }),
        },
        selfInvocation,
      });
      const threadId = ThreadId.make("thread-acp-restart-active-in-process");
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const modelSelection = { instanceId, model: "default" } as const;
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-acp-restart-active-in-process"),
        modelSelection,
        runtimePolicy,
      });
      const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
      yield* runtime.events.pipe(
        Stream.runForEach((event) => Queue.offer(events, event)),
        Effect.forkScoped,
      );
      const providerThread = yield* runtime.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy,
      });
      const now = yield* DateTime.now;
      yield* runtime
        .startTurn(
          makeTurnInput({ threadId, providerThread, instanceId, runtimePolicy, now, ordinal: 1 }),
        )
        .pipe(Effect.forkScoped);

      let runningToolSeen = false;
      while (!runningToolSeen) {
        const event = yield* Queue.take(events);
        if (
          event.type === "turn_item.updated" &&
          event.turnItem.type === "command_execution" &&
          (event.turnItem.status === "running" || event.turnItem.status === "pending")
        ) {
          runningToolSeen = true;
        }
      }
      const [commandLauncherPid, commandRootPid, commandSleepPid] = Option.getOrThrow(
        yield* waitForPublishedProcessIds(fileSystem, commandPidPath, 3),
      );
      assert.isTrue(
        Option.isSome(
          yield* waitForProcesses([commandLauncherPid!, commandRootPid!, commandSleepPid!]),
        ),
        "declared restart_active launcher, Bash, and sleep PIDs must become live",
      );

      const firstProviderTurnId = idAllocator.derive.providerTurn({
        driver: ACP_TEST_DRIVER,
        nativeTurnId: acpScopedNativeId(instanceId, "mock-session-1:turn:1"),
      });
      // restart_active path: interrupt without requestRuntimeRestart.
      const interruptFiber = yield* runtime
        .interruptTurn({
          providerThread,
          providerTurnId: firstProviderTurnId,
        })
        .pipe(Effect.forkScoped);
      yield* Fiber.join(interruptFiber);
      yield* Effect.sleep("250 millis");
      assert.isFalse(processExists(commandLauncherPid!));
      assert.isFalse(processExists(commandRootPid!));
      assert.isFalse(processExists(commandSleepPid!));

      let firstTerminal: string | null = null;
      while (firstTerminal === null) {
        const event = yield* Queue.take(events);
        if (event.type === "turn.terminal" && event.providerTurnId === firstProviderTurnId) {
          firstTerminal = event.status;
        }
      }
      assert.equal(firstTerminal, "interrupted");

      yield* Queue.takeAll(protocolEvents);
      yield* runtime
        .startTurn(
          makeTurnInput({
            threadId,
            providerThread,
            instanceId,
            runtimePolicy,
            now,
            ordinal: 2,
          }),
        )
        .pipe(Effect.forkScoped);
      let loadSeen = false;
      let promptSeen = false;
      while (!loadSeen || !promptSeen) {
        const event = yield* Queue.take(protocolEvents);
        if (event.direction !== "outgoing") continue;
        const method = rawProtocolMethod(event);
        loadSeen ||= method === "session/resume";
        promptSeen ||= method === "session/prompt";
      }
      assert.isTrue(loadSeen, "restart_active must replay session/resume on a new ACP process");
      assert.isTrue(promptSeen, "replacement prompt must start after reload");
      const secondProviderTurnId = idAllocator.derive.providerTurn({
        driver: ACP_TEST_DRIVER,
        nativeTurnId: acpScopedNativeId(instanceId, "mock-session-1:turn:2"),
      });
      let staleEventSeen = false;
      let secondTerminal: string | null = null;
      while (secondTerminal === null) {
        const event = yield* Queue.take(events);
        if (
          event.type === "turn_item.updated" &&
          event.turnItem.nativeItemRef?.nativeId === "tool-call-running-1"
        ) {
          staleEventSeen = true;
        }
        if (
          event.type === "message.updated" &&
          event.message.role === "assistant" &&
          event.message.text.includes("late after cancel")
        ) {
          staleEventSeen = true;
        }
        if (event.type === "turn.terminal" && event.providerTurnId === secondProviderTurnId) {
          secondTerminal = event.status;
        }
      }
      assert.equal(secondTerminal, "completed");
      assert.isFalse(staleEventSeen, "interrupted runtime events must not attach to attempt 2");
    }).pipe(Effect.provide(layerTest), Effect.scoped),
  );
});

describe("acpPostSettleWakeEvidence", () => {
  const sessionId = "session-wake";

  it("accepts assistant text and tool updates as wake evidence", () => {
    assert.isTrue(
      acpPostSettleWakeEvidence({
        sessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Subagent finished. SUBAGENT_DONE" },
        },
      }),
    );
    assert.isTrue(
      acpPostSettleWakeEvidence({
        sessionId,
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "call-1",
          title: "get_command_or_subagent_output",
          status: "pending",
          kind: "other",
          content: [],
          locations: [],
          rawInput: {},
        },
      }),
    );
  });

  it("rejects monitor end chatter and background mutations", () => {
    assert.isFalse(
      acpPostSettleWakeEvidence({
        sessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: {
            type: "text",
            text: 'Monitor "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee" ended',
          },
        },
      }),
    );
    assert.isFalse(
      acpPostSettleWakeEvidence(
        {
          sessionId,
          update: {
            sessionUpdate: "user_message_chunk",
            content: { type: "text", text: "task-1 completed" },
          },
        },
        {
          extractBackgroundToolMutation: () => [
            {
              taskId: "task-1",
              status: "completed",
              appendOutput: "",
            },
          ],
        },
      ),
    );
  });
});

describe("acpPostSettleContinuationOfferEvidence", () => {
  const sessionId = "session-wake-offer";

  it("offers on assistant text and terminal tool status", () => {
    assert.isTrue(
      acpPostSettleContinuationOfferEvidence({
        sessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Background shell finished." },
        },
      }),
    );
    assert.isTrue(
      acpPostSettleContinuationOfferEvidence({
        sessionId,
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "call-1",
          title: "run_terminal_command",
          status: "completed",
          kind: "other",
          content: [],
          locations: [],
          rawInput: {},
        },
      }),
    );
    assert.isTrue(
      acpPostSettleContinuationOfferEvidence({
        sessionId,
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "call-2",
          title: "run_terminal_command",
          status: "failed",
          kind: "other",
          content: [],
          locations: [],
          rawInput: {},
        },
      }),
    );
  });

  it("does not offer on thought-only chunks", () => {
    assert.isFalse(
      acpPostSettleContinuationOfferEvidence({
        sessionId,
        update: {
          sessionUpdate: "agent_thought_chunk",
          content: { type: "text", text: "Still reasoning about the monitor output…" },
        },
      }),
    );
    // Thoughts may still be wake evidence for buffering once a real offer opens.
    assert.isTrue(
      acpPostSettleWakeEvidence({
        sessionId,
        update: {
          sessionUpdate: "agent_thought_chunk",
          content: { type: "text", text: "Still reasoning about the monitor output…" },
        },
      }),
    );
  });

  it("does not offer on whitespace-only assistant chunks", () => {
    const notification = {
      sessionId,
      update: {
        sessionUpdate: "agent_message_chunk" as const,
        content: { type: "text" as const, text: " \n\t " },
      },
    };
    assert.isFalse(acpPostSettleWakeEvidence(notification));
    assert.isFalse(acpPostSettleContinuationOfferEvidence(notification));
  });

  it("buffers in-progress tool updates without offering", () => {
    assert.isTrue(
      acpPostSettleWakeEvidence({
        sessionId,
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "call-1",
          title: "run_terminal_command",
          status: "in_progress",
          kind: "other",
          content: [],
          locations: [],
          rawInput: {},
        },
      }),
    );
    assert.isFalse(
      acpPostSettleContinuationOfferEvidence({
        sessionId,
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "call-1",
          title: "run_terminal_command",
          status: "in_progress",
          kind: "other",
          content: [],
          locations: [],
          rawInput: {},
        },
      }),
    );
    assert.isFalse(
      acpPostSettleContinuationOfferEvidence({
        sessionId,
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "call-1",
          title: "run_terminal_command",
          status: "pending",
          kind: "other",
          content: [],
          locations: [],
          rawInput: {},
        },
      }),
    );
  });

  it("does not offer filtered monitor chatter", () => {
    assert.isFalse(
      acpPostSettleContinuationOfferEvidence({
        sessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: {
            type: "text",
            text: 'Monitor "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee" ended',
          },
        },
      }),
    );
  });

  it("does not offer on a normalized monitor start ACK despite raw completed status", () => {
    const monitorStartAck = {
      sessionId,
      update: {
        sessionUpdate: "tool_call_update",
        toolCallId: "call-monitor",
        title: "Tool",
        status: "completed",
        kind: "other",
        content: [],
        locations: [],
        rawInput: { variant: "Monitor", description: "stream test" },
        rawOutput: {
          type: "Monitor",
          taskId: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
          timeoutMs: 60000,
        },
      },
    } as const;
    // Raw frame looks terminal; the Grok flavor knows it is a running monitor.
    assert.isTrue(acpPostSettleContinuationOfferEvidence(monitorStartAck));
    assert.isFalse(
      acpPostSettleContinuationOfferEvidence(monitorStartAck, {
        normalizeToolCall: normalizeXAiAcpToolCallState,
      }),
    );
  });
  it("offers on a reply that only mentions monitor markup, not on monitor chatter", () => {
    const reply = (text: string) =>
      ({
        sessionId,
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } },
      }) as const;
    assert.isTrue(acpPostSettleContinuationOfferEvidence(reply("<monitor-event> tags wrap it")));
    assert.isFalse(
      acpPostSettleContinuationOfferEvidence(
        reply('<monitor-event task_id="019f44a5-87d1-7640-8e35-6a4667ffc873">line</monitor-event>'),
      ),
    );
  });
});

describe("acpPostSettleWakeShouldBuffer", () => {
  const sessionId = "session-wake-buffer";

  it("drops agent progress chatter while background work is running", () => {
    for (const sessionUpdate of ["agent_message_chunk", "agent_thought_chunk"] as const) {
      assert.isFalse(
        acpPostSettleWakeShouldBuffer(
          {
            sessionId,
            update: {
              sessionUpdate,
              content: { type: "text", text: "Still running." },
            },
          },
          true,
        ),
      );
    }
  });

  it("retains tool state while running and agent output after completion", () => {
    const agentMessage = {
      sessionId,
      update: {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "Monitor finished successfully." },
      },
    } as const;
    const toolUpdate = {
      sessionId,
      update: {
        sessionUpdate: "tool_call_update",
        toolCallId: "call-monitor",
        title: "monitor",
        status: "in_progress",
        kind: "other",
        content: [],
        locations: [],
        rawInput: {},
      },
    } as const;

    assert.isTrue(acpPostSettleWakeShouldBuffer(toolUpdate, true));
    assert.isTrue(acpPostSettleWakeShouldBuffer(agentMessage, false));
  });
});

describe("acpBufferWake", () => {
  const update = (toolCallId: string, fields: object) =>
    ({
      sessionId: "session-wake-buffer",
      update: { sessionUpdate: "tool_call_update", toolCallId, ...fields },
    }) as EffectAcpSchema.SessionNotification;
  // The shape Grok 1.0.41 repeats for every line of a monitor.
  const output = (toolCallId: string, text: string) =>
    update(toolCallId, {
      content: [{ type: "content", content: { type: "text", text } }],
      rawOutput: { type: "Bash", output: [...text].map((char) => char.charCodeAt(0)) },
    });

  it("keeps one copy of the output a running monitor repeats", () => {
    const started = update("monitor", { status: "completed", rawOutput: { type: "Monitor" } });
    let buffer = acpBufferWake([], started);
    for (let line = 1; line <= 500; line++) {
      buffer = acpBufferWake(buffer, output("monitor", "tick\n".repeat(line)));
      buffer = acpBufferWake(buffer, output("other", "tock\n".repeat(line)));
    }
    // The start keeps the status that the output updates never mention.
    assert.deepEqual(buffer, [
      started,
      output("monitor", "tick\n".repeat(500)),
      output("other", "tock\n".repeat(500)),
    ]);
  });

  it("keeps an update that says something the later one does not", () => {
    const titled = update("monitor", { title: "Watch the build", content: [] });
    const later = output("monitor", "tick\n");
    const chunk = {
      sessionId: "session-wake-buffer",
      update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Done." } },
    } as EffectAcpSchema.SessionNotification;
    const elsewhere = { ...later, sessionId: "another-session" };
    const frames = [titled, later, chunk, chunk, elsewhere];
    assert.deepEqual(
      frames.reduce<Array<EffectAcpSchema.SessionNotification>>(acpBufferWake, []),
      frames,
    );
  });
});

describe("acpIsAppOwnedWakeTurn", () => {
  it("recognizes only the orchestrator-injected app-owned wake", () => {
    // Delegated-child wake: must preserve this session's own wake frames.
    assert.isTrue(acpIsAppOwnedWakeTurn({ createdBy: "agent", creationSource: "server" }));
    // Provider-native continuation: handled by the continuation branch instead.
    assert.isFalse(acpIsAppOwnedWakeTurn({ createdBy: "agent", creationSource: "provider" }));
    // Real user turns still clear stale wake residue.
    assert.isFalse(acpIsAppOwnedWakeTurn({ createdBy: "user", creationSource: "web" }));
    assert.isFalse(acpIsAppOwnedWakeTurn({ createdBy: "user", creationSource: "mcp" }));
    // A user-authored message never counts, whatever its surface.
    assert.isFalse(acpIsAppOwnedWakeTurn({ createdBy: "user", creationSource: "server" }));
  });
});

describe("acpPostSettleMonitorPromptShouldSuppress", () => {
  it("suppresses running monitor prompts but not terminal notices", () => {
    assert.isTrue(
      acpPostSettleMonitorPromptShouldSuppress({ taskId: "task-active", status: "running" }),
    );
    assert.isFalse(
      acpPostSettleMonitorPromptShouldSuppress({ taskId: "task-ended", status: "completed" }),
    );
    assert.isFalse(
      acpPostSettleMonitorPromptShouldSuppress({ taskId: "task-failed", status: "failed" }),
    );
  });
});

it.effect("keeps protocol diagnostics off unless a protocol logger is supplied", () =>
  Effect.gen(function* () {
    const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const path = yield* Path.Path;
    const selfInvocation = yield* resolveSelfInvocation();
    const mockAgentPath = yield* path.fromFileUrl(
      new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
    );
    const runTurn = Effect.fn("AcpAdapterV2.testProtocolLoggingTurn")(function* (
      name: string,
      nativeLogging?: NonNullable<Parameters<typeof makeAcpAdapterV2>[0]["nativeLogging"]>,
    ) {
      const events: Array<EffectAcpProtocol.AcpProtocolLogEvent> = [];
      const instanceId = ProviderInstanceId.make(`acp-test-${name}`);
      const threadId = ThreadId.make(`thread-acp-${name}`);
      const makeRuntime = makeMockRuntime({ childProcessSpawner, mockAgentPath });
      const adapter = yield* makeAcpAdapterV2({
        instanceId,
        flavor: {
          driver: ACP_TEST_DRIVER,
          capabilities: AcpProviderCapabilitiesV2,
          makeRuntime: (runtimeInput) =>
            makeRuntime({
              ...runtimeInput,
              protocolLogging: {
                ...runtimeInput.protocolLogging,
                logger: (event) =>
                  Effect.sync(() => void events.push(event)).pipe(
                    Effect.andThen(runtimeInput.protocolLogging.logger?.(event) ?? Effect.void),
                  ),
              },
            }),
        },
        selfInvocation,
        ...(nativeLogging === undefined ? {} : { nativeLogging }),
      });
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const modelSelection = { instanceId, model: "default" } as const;
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make(`provider-session-acp-${name}`),
        modelSelection,
        runtimePolicy,
      });
      const providerThread = yield* runtime.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy,
      });
      yield* runtime.startTurn(
        makeTurnInput({
          threadId,
          providerThread,
          instanceId,
          runtimePolicy,
          now: yield* DateTime.now,
          ordinal: 1,
        }),
      );
      const terminal = yield* runtime.events.pipe(
        Stream.filter((event) => event.type === "turn.terminal"),
        Stream.runHead,
      );
      assert.equal(Option.getOrThrow(terminal).status, "completed");
      return events;
    });

    assert.deepEqual(yield* runTurn("protocol-logging-default"), []);

    const explicit: Array<EffectAcpProtocol.AcpProtocolLogEvent> = [];
    yield* runTurn("protocol-logging-explicit", () => ({
      protocolLogging: {
        logIncoming: true,
        logOutgoing: true,
        logger: (event) => Effect.sync(() => void explicit.push(event)),
      },
    }));
    assert.isTrue(explicit.some((e) => e.direction === "incoming" && e.stage === "raw"));
    assert.isTrue(explicit.some((e) => e.direction === "outgoing"));
  }).pipe(Effect.provide(layerTest), Effect.scoped),
);

it.effect(
  "audit: ACP forkThread preserves acpInstructions so the first forked turn does not re-send the full instruction block",
  () =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const path = yield* Path.Path;
      const selfInvocation = yield* resolveSelfInvocation();
      const mockAgentPath = yield* path.fromFileUrl(
        new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
      );
      const protocolEvents = yield* Queue.unbounded<EffectAcpProtocol.AcpProtocolLogEvent>();
      const makeRuntime = makeMockRuntime({
        childProcessSpawner,
        mockAgentPath,
        protocolEvents,
      });
      const instanceId = ProviderInstanceId.make("acp-audit-fork");
      const adapter = yield* makeAcpAdapterV2({
        instanceId,
        flavor: {
          driver: ACP_TEST_DRIVER,
          capabilities: AcpProviderCapabilitiesV2,
          makeRuntime,
        },
        selfInvocation,
      });
      const sourceThreadId = ThreadId.make("thread-acp-audit-fork-source");
      const targetThreadId = ThreadId.make("thread-acp-audit-fork-target");
      for (const threadId of [sourceThreadId, targetThreadId]) {
        yield* (yield* McpProviderSessions.McpProviderSessions).set({
          environmentId: EnvironmentId.make("env-acp-audit-fork"),
          threadId,
          providerSessionId: `mcp-${threadId}`,
          providerInstanceId: instanceId,
          endpoint: "http://127.0.0.1:43123/mcp",
          authorizationHeader: "Bearer acp-audit-fork-token",
          browserToolsAvailable: true,
        });
      }
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const modelSelection = { instanceId, model: "default" } as const;
      const runtime = yield* adapter.openSession({
        threadId: sourceThreadId,
        providerSessionId: ProviderSessionId.make("provider-session-acp-audit-fork"),
        modelSelection,
        runtimePolicy,
      });
      const sourceThread = yield* runtime.ensureThread({
        threadId: sourceThreadId,
        modelSelection,
        runtimePolicy,
      });
      const now = yield* DateTime.now;
      yield* runtime.startTurn(
        makeTurnInput({
          threadId: sourceThreadId,
          providerThread: sourceThread,
          instanceId,
          runtimePolicy,
          now,
          ordinal: 1,
          messageText: "Initial turn on source.",
        }),
      );
      let persistedSource = sourceThread;
      yield* runtime.events.pipe(
        Stream.tap((event) =>
          Effect.sync(() => {
            if (event.type === "provider_thread.updated") persistedSource = event.providerThread;
          }),
        ),
        Stream.takeUntil((event) => event.type === "turn.terminal"),
        Stream.runDrain,
      );
      assert.isDefined(persistedSource.nativeMetadata?.acpInstructions?.blocks);

      const forkedThread = yield* runtime.forkThread({
        sourceProviderThread: persistedSource,
        targetThreadId,
      });
      // Drain earlier protocol events before prompting the forked session.
      yield* Queue.takeAll(protocolEvents);
      yield* runtime.startTurn(
        makeTurnInput({
          threadId: targetThreadId,
          providerThread: forkedThread,
          instanceId,
          runtimePolicy,
          now,
          ordinal: 1,
          messageText: "First turn on forked session.",
        }),
      );
      yield* runtime.events.pipe(
        Stream.takeUntil((event) => event.type === "turn.terminal"),
        Stream.runDrain,
      );
      const events = yield* Queue.takeAll(protocolEvents);
      const promptEvent = events.find(
        (event) => event.direction === "outgoing" && rawProtocolMethod(event) === "session/prompt",
      );
      assert.isDefined(promptEvent);
      assert.notInclude(
        rawProtocolPromptText(promptEvent!),
        "<t3_code_instructions>",
        "a natively forked ACP session already holds the parent's instructions and must not re-send them on turn 1",
      );
    }).pipe(Effect.provide(layerTest), Effect.scoped),
);

it.effect(
  "audit: ACP ignores used=0 placeholder usage_update instead of false-firing silent compaction",
  () =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const path = yield* Path.Path;
      const selfInvocation = yield* resolveSelfInvocation();
      const mockAgentPath = yield* path.fromFileUrl(
        new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
      );
      const instanceId = ProviderInstanceId.make("acp-audit-zero-usage");
      const threadId = ThreadId.make("thread-acp-audit-zero-usage");
      const modelSelection = { instanceId, model: "default" } as const;
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      yield* (yield* McpProviderSessions.McpProviderSessions).set({
        environmentId: EnvironmentId.make("env-acp-audit-zero-usage"),
        threadId,
        providerSessionId: "mcp-acp-audit-zero-usage",
        providerInstanceId: instanceId,
        endpoint: "http://127.0.0.1:43123/mcp",
        authorizationHeader: "Bearer acp-audit-zero-usage-token",
        browserToolsAvailable: true,
      });

      const protocolEvents = yield* Queue.unbounded<EffectAcpProtocol.AcpProtocolLogEvent>();
      const makeRuntime = makeMockRuntime({
        childProcessSpawner,
        mockAgentPath,
        protocolEvents,
        environment: { T3_ACP_USAGE_USED_TOKENS: "511423,0" },
        wrapRuntime: (runtime) => ({
          ...runtime,
          prompt: (payload, options) =>
            runtime.prompt(payload, options).pipe(Effect.tap(() => runtime.drainEvents)),
        }),
      });
      const adapter = yield* makeAcpAdapterV2({
        instanceId,
        flavor: {
          driver: ACP_TEST_DRIVER,
          capabilities: AcpProviderCapabilitiesV2,
          makeRuntime,
        },
        selfInvocation,
      });
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-acp-audit-zero-usage"),
        modelSelection,
        runtimePolicy,
      });
      const created = yield* runtime.ensureThread({ threadId, modelSelection, runtimePolicy });
      const now = yield* DateTime.now;
      const runTurn = Effect.fnUntraced(function* (
        providerThread: OrchestrationV2ProviderThread,
        ordinal: number,
        messageText: string,
      ) {
        yield* runtime.startTurn({
          ...makeTurnInput({
            threadId,
            providerThread,
            instanceId,
            runtimePolicy,
            now,
            ordinal,
            messageText,
          }),
          nativeThreadHasTurns: ordinal > 1,
        });
        let latest = providerThread;
        yield* runtime.events.pipe(
          Stream.tap((event) =>
            Effect.sync(() => {
              if (event.type === "provider_thread.updated") latest = event.providerThread;
            }),
          ),
          Stream.takeUntil((event) => event.type === "turn.terminal"),
          Stream.runDrain,
        );
        return latest;
      });
      const afterTurn1 = yield* runTurn(created, 1, "Turn 1 fills context to 511K.");
      assert.equal(afterTurn1.contextUsage?.usedTokens, 511_423);
      assert.isUndefined(afterTurn1.nativeMetadata?.acpInstructions?.compacted);

      // A placeholder usage_update { used: 0 } (e.g. on config change) must not false-fire compaction.
      const afterZero = yield* runTurn(afterTurn1, 2, "Turn 2 receives used=0 placeholder.");
      assert.isUndefined(
        afterZero.nativeMetadata?.acpInstructions?.compacted,
        "a placeholder usage_update with used=0 must not mark acpInstructions.compacted=true",
      );
    }).pipe(Effect.provide(layerTest), Effect.scoped),
);
