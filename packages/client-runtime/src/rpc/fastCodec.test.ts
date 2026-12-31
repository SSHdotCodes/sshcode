import {
  CheckpointId,
  CheckpointScopeId,
  CommandId,
  ContextHandoffId,
  EventId,
  MessageId,
  NodeId,
  NonNegativeInt,
  OrchestrationV2ShellSnapshot,
  OrchestrationV2ShellStreamItem,
  OrchestrationV2ThreadBoundedSnapshot,
  OrchestrationV2ThreadHistoryPage,
  OrchestrationV2ThreadStreamItem,
  OrchestrationV2TurnItem,
  PlanId,
  PortSchema,
  PositiveInt,
  ProjectId,
  ProviderInstanceId,
  ProviderThreadId,
  ProviderTurnId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  TrimmedNonEmptyString,
  TurnItemId,
  USAGE_CONTRACT_VERSION,
  ORCHESTRATION_V2_WS_METHODS,
  OrchestrationV2GetShellSnapshotError,
  WS_METHODS,
  WsRpcGroup,
  OrchestrationV2ThreadShell,
  type OrchestrationV2ThreadFamily,
} from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Rpc from "effect/rpc/Rpc";
import * as Schema from "effect/Schema";
import * as SchemaAST from "effect/SchemaAST";

import {
  FAST_DECODE_FAILED,
  compileFastJsonDecoder,
  decodeShellSnapshotFastEffect,
  makeFastBatchEncoder,
  makeFastJsonCodec,
  withFastStreamCodecs,
} from "./fastCodec.ts";

// ---------------------------------------------------------------------------
// Strict structural + own-key-presence equality (catches `{ k: undefined }` vs `{}`)
// ---------------------------------------------------------------------------
function assertExactValue(actual: unknown, expected: unknown, path = "$"): void {
  if (DateTime.isDateTime(expected)) {
    expect(DateTime.isDateTime(actual), `${path}: expected DateTime`).toBe(true);
    expect(DateTime.isUtc(actual as DateTime.DateTime), `${path}: expected DateTime.Utc`).toBe(
      DateTime.isUtc(expected),
    );
    expect(
      DateTime.toEpochMillis(actual as DateTime.DateTime),
      `${path}: DateTime epochMillis`,
    ).toBe(DateTime.toEpochMillis(expected));
    return;
  }
  if (Array.isArray(expected)) {
    expect(Array.isArray(actual), `${path}: expected array`).toBe(true);
    const a = actual as ReadonlyArray<unknown>;
    expect(a.length, `${path}.length`).toBe(expected.length);
    for (let i = 0; i < expected.length; i++) {
      expect(i in a, `${path}[${i}] presence`).toBe(i in expected);
      assertExactValue(a[i], expected[i], `${path}[${i}]`);
    }
    return;
  }
  if (typeof expected === "object" && expected !== null) {
    expect(
      typeof actual === "object" && actual !== null && !Array.isArray(actual),
      `${path}: obj`,
    ).toBe(true);
    const a = actual as Record<string, unknown>;
    const e = expected as Record<string, unknown>;
    const aKeys = Object.keys(a).sort();
    const eKeys = Object.keys(e).sort();
    expect(aKeys, `${path}: own keys`).toEqual(eKeys);
    for (const k of eKeys) {
      assertExactValue(a[k], e[k], `${path}.${k}`);
    }
    return;
  }
  expect(Object.is(actual, expected), `${path}: ${String(actual)} !== ${String(expected)}`).toBe(
    true,
  );
}

function cloneJson(v: unknown): unknown {
  if (v === undefined || v === null || typeof v !== "object") return v;
  if (Array.isArray(v)) return v.map(cloneJson);
  const out: Record<string, unknown> = {};
  for (const k of Object.keys(v)) {
    out[k] = cloneJson((v as Record<string, unknown>)[k]);
  }
  return out;
}

function assertDifferentialMatch<S extends Schema.Top & { readonly DecodingServices: never }>(
  schema: S,
  raw: unknown,
  opts?: {
    readonly expectAccepted?: boolean;
    readonly expectFastOnSuccess?: boolean;
    readonly parseOptions?: SchemaAST.ParseOptions;
  },
): { readonly accepted: boolean; readonly usedFast: boolean } {
  const canonical = Schema.toCodecJson(schema);
  const fastDec = compileFastJsonDecoder(schema);
  const fastCodec = makeFastJsonCodec(schema);

  const canonExit = Schema.decodeUnknownExit(canonical)(cloneJson(raw), opts?.parseOptions);
  if (opts?.expectAccepted) {
    expect(
      Exit.isSuccess(canonExit),
      `expected canonical Schema to accept fixture: ${Exit.isFailure(canonExit) ? String(canonExit.cause) : ""}`,
    ).toBe(true);
  }
  const fastCodecExit = Schema.decodeUnknownExit(fastCodec)(cloneJson(raw), opts?.parseOptions);

  let usedFast = false;
  if (fastDec !== undefined && opts?.parseOptions === undefined) {
    const syncOut = fastDec(cloneJson(raw));
    if (Exit.isSuccess(canonExit)) {
      if (opts?.expectFastOnSuccess) {
        expect(syncOut, "expected fast path hit").not.toBe(FAST_DECODE_FAILED);
      }
      if (syncOut !== FAST_DECODE_FAILED) {
        usedFast = true;
        assertExactValue(syncOut, canonExit.value);
      }
    } else {
      expect(syncOut, "fast path must reject what Schema rejects").toBe(FAST_DECODE_FAILED);
    }
  }

  expect(Exit.isSuccess(fastCodecExit)).toBe(Exit.isSuccess(canonExit));
  if (Exit.isSuccess(canonExit) && Exit.isSuccess(fastCodecExit)) {
    assertExactValue(fastCodecExit.value, canonExit.value);
    return { accepted: true, usedFast };
  }
  return { accepted: false, usedFast: false };
}

// ---------------------------------------------------------------------------
// Deterministic AST-driven encoded JSON generator + invalid mutator
// ---------------------------------------------------------------------------
function makeRng(seed: number) {
  let state = seed >>> 0;
  return {
    next(): number {
      state = (state + 0x6d2b79f5) >>> 0;
      let t = Math.imul(state ^ (state >>> 15), 1 | state);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    },
    int(max: number): number {
      return Math.floor(this.next() * max);
    },
    pick<T>(arr: ReadonlyArray<T>): T {
      return arr[this.int(arr.length)]!;
    },
  };
}

type Rng = ReturnType<typeof makeRng>;

function stringForPattern(source: string): string {
  if (source === "^#[0-9a-f]{6}$") return "#33aa55";
  if (source.startsWith("^data:image")) return "data:image/png;base64,AAAA";
  if (source.startsWith("^image")) return "image/png";
  if (source.startsWith("^https:\\/\\/accounts\\.google\\.com")) {
    return "https://accounts.google.com/v3/signin/continue?id=abc";
  }
  if (source.startsWith("^\\/")) return "/valid/path";
  if (source.startsWith("^[A-Z_]")) return "ENV_VAR_1";
  if (source.startsWith("^[a-z][a-z0-9-]")) return "valid-slug";
  if (source.startsWith("^[a-z0-9]+(?:-[a-z0-9]+)*$")) return "slug-one";
  return "valid_id_1";
}

function generateEncodedFromAst(ast: SchemaAST.AST, rng: Rng, depth = 0): unknown {
  if (ast._tag === "Declaration") {
    const rep = (ast.annotations as { representation?: { id?: unknown } } | undefined)
      ?.representation;
    if (rep?.id === "effect/schema/DateTimeUtc") {
      return `2026-12-22T15:${String(rng.int(60)).padStart(2, "0")}:${String(rng.int(60)).padStart(2, "0")}.000Z`;
    }
    if (rep?.id === "effect/schema/Json") {
      return rng.pick([null, true, 42, "json", { k: "v" }, [1, "a"]]);
    }
  }
  if (ast.encoding && ast.encoding.length > 0) {
    const target = ast.encoding[ast.encoding.length - 1]!.to;
    if (ast._tag === "Declaration") {
      const rep = (ast.annotations as { representation?: { id?: unknown } } | undefined)
        ?.representation;
      if (rep?.id === "effect/schema/DateTimeUtc") {
        return `2026-12-22T15:${String(rng.int(60)).padStart(2, "0")}:00.000Z`;
      }
    }
    if (target._tag === "String") {
      const s = generateStringForChecks(ast.checks, rng);
      return rng.next() < 0.2 ? ` ${s} ` : s;
    }
    if (target._tag === "Declaration" && (ast._tag === "Union" || ast._tag === "Objects")) {
      // Root wrapper of a thread stream item, snapshot or history page (expandRecordIds)
      return generateEncodedFromAst(astWithoutEncoding(ast), rng, depth);
    }
    return generateEncodedFromAst(target, rng, depth);
  }
  switch (ast._tag) {
    case "Null":
      return null;
    case "Undefined":
      return undefined;
    case "Boolean":
      return rng.next() < 0.5;
    case "Literal":
      return ast.literal;
    case "Unknown":
      return rng.pick([null, "unk", 7, { x: 1 }]);
    case "String":
      return generateStringForChecks(ast.checks, rng);
    case "Number": {
      let min = 0;
      let max = 100;
      for (const c of ast.checks ?? []) {
        const p = (
          c.annotations as
            | { representation?: { id?: string; payload?: Record<string, number> } }
            | undefined
        )?.representation;
        if (
          p?.id === "effect/schema/isGreaterThanOrEqualTo" &&
          typeof p.payload?.minimum === "number"
        ) {
          min = Math.max(min, p.payload.minimum);
        }
        if (
          p?.id === "effect/schema/isGreaterThan" &&
          typeof p.payload?.exclusiveMinimum === "number"
        ) {
          min = Math.max(min, p.payload.exclusiveMinimum + 1);
        }
        if (
          p?.id === "effect/schema/isBetween" &&
          typeof p.payload?.minimum === "number" &&
          typeof p.payload?.maximum === "number"
        ) {
          min = Math.max(min, p.payload.minimum);
          max = Math.min(max, p.payload.maximum);
        }
        if (
          p?.id === "effect/schema/isLessThanOrEqualTo" &&
          typeof p.payload?.maximum === "number"
        ) {
          max = Math.min(max, p.payload.maximum);
        }
      }
      return min + rng.int(Math.max(1, Math.min(50, max - min + 1)));
    }
    case "Suspend":
      return depth > 4 ? null : generateEncodedFromAst(ast.thunk(), rng, depth + 1);
    case "Arrays": {
      if (depth > 5 && ast.elements.length === 0) return [];
      const out: unknown[] = [];
      for (const el of ast.elements) {
        out.push(generateEncodedFromAst(el, rng, depth + 1));
      }
      if (ast.rest[0]) {
        let count = depth > 3 ? 0 : rng.int(2);
        for (const c of ast.checks ?? []) {
          const p = (
            c.annotations as
              | { representation?: { id?: string; payload?: { minLength?: number } } }
              | undefined
          )?.representation;
          if (p?.id === "effect/schema/isMinLength" && typeof p.payload?.minLength === "number") {
            count = Math.max(count, p.payload.minLength - out.length);
          }
        }
        for (let i = 0; i < count; i++) {
          out.push(generateEncodedFromAst(ast.rest[0], rng, depth + 1));
        }
      }
      return out;
    }
    case "Objects": {
      const out: Record<string, unknown> = {};
      for (const ps of ast.propertySignatures) {
        const opt = SchemaAST.isOptional(ps.type);
        if (opt && (depth > 3 || rng.next() < 0.55)) continue;
        const val = generateEncodedFromAst(ps.type, rng, depth + 1);
        if (val !== undefined || rng.next() < 0.3) {
          out[String(ps.name)] = val;
        }
      }
      if (ast.indexSignatures.length > 0 && depth <= 3 && rng.next() < 0.5) {
        const is = ast.indexSignatures[0]!;
        out[`k_${rng.int(10)}`] = generateEncodedFromAst(is.type, rng, depth + 1);
      }
      if (rng.next() < 0.25) {
        out.__unknownExtraField = "strip-me";
      }
      return out;
    }
    case "Union": {
      const types = ast.types;
      if (depth > 4) {
        const leaf = types.find(
          (t) =>
            t._tag === "Null" ||
            t._tag === "Undefined" ||
            t._tag === "Literal" ||
            t._tag === "String" ||
            t._tag === "Number",
        );
        if (leaf) return generateEncodedFromAst(leaf, rng, depth + 1);
      }
      return generateEncodedFromAst(rng.pick(types), rng, depth + 1);
    }
    default:
      return null;
  }
}

function astWithoutEncoding(ast: SchemaAST.AST): SchemaAST.AST {
  return Object.assign(Object.create(Object.getPrototypeOf(ast)), ast, { encoding: undefined });
}

function generateStringForChecks(checks: SchemaAST.Checks | undefined, rng: Rng): string {
  for (const c of checks ?? []) {
    const rep = (
      c.annotations as
        | { representation?: { id?: string; payload?: { source?: string } } }
        | undefined
    )?.representation;
    if (rep?.id === "effect/schema/isPattern" && typeof rep.payload?.source === "string") {
      return stringForPattern(rep.payload.source);
    }
  }
  return `val-${rng.int(1000)}`;
}

function mutateInvalid(value: unknown, rng: Rng): unknown {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return rng.pick([null, undefined, 123, "", "   ", {}, [], NaN]);
  }
  const copy = cloneJson(value) as Record<string, unknown>;
  const keys = Object.keys(copy);
  if (keys.length === 0) return "not-an-object";
  const k = rng.pick(keys);
  const mode = rng.int(5);
  if (mode === 0) {
    delete copy[k];
  } else if (mode === 1) {
    copy[k] = rng.pick([null, undefined, "", "   ", -999, 1.5, {}, [], "not-a-date", false]);
  } else if (mode === 2 && typeof copy[k] === "object" && copy[k] !== null) {
    copy[k] = mutateInvalid(copy[k], rng);
  } else if (mode === 3) {
    copy[k] = "___invalid_literal___";
  } else {
    return [copy];
  }
  return copy;
}

// ---------------------------------------------------------------------------
// Realistic fixtures covering every required shape
// ---------------------------------------------------------------------------
const NOW = DateTime.makeUnsafe("2026-12-22T15:00:00.000Z");
const NOW_ISO = "2026-12-22T15:00:00.000Z";
const providerId = ProviderInstanceId.make("codex");
const threadId = ThreadId.make("thr-root");
const subThreadId = ThreadId.make("thr-sub-1");
const projectId = ProjectId.make("proj-1");
const runId = RunId.make("run-1");
const nodeId = NodeId.make("node-1");
const providerThreadId = ProviderThreadId.make("pt-1");
const providerTurnId = ProviderTurnId.make("pturn-1");
const messageId = MessageId.make("msg-1");

function makeRealisticThreadShell(
  overrides: Record<string, unknown> = {},
): OrchestrationV2ThreadShell {
  return {
    id: threadId,
    projectId,
    title: "Top-level thread with rich state",
    providerInstanceId: providerId,
    modelSelection: {
      instanceId: providerId,
      model: "gpt-5.4",
      options: [
        { id: "reasoningEffort", value: "high" },
        { id: "fastMode", value: true },
        { id: "serviceTier", value: "priority" },
      ],
    },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: "feat/fast-codec",
    worktreePath: "/Users/owner/worktrees/wt-1",
    pullRequests: [
      {
        host: "github.com",
        repository: "owner/repo",
        number: 4242,
        url: "https://github.com/owner/repo/pull/4242",
        source: "created",
        linkedAt: NOW_ISO,
        snapshot: {
          state: "open",
          title: "Fast AST codec",
          headBranch: "feat/fast-codec",
          baseBranch: "main",
          isDraft: false,
          updatedAt: NOW_ISO,
          syncedAt: NOW_ISO,
          closedAt: null,
          mergedAt: null,
          author: { login: "owner", name: "Owner", avatarUrl: null, isBot: false },
          additions: 320,
          deletions: 1700,
          changedFiles: 4,
          reviewDecision: "approved",
          checksState: "passing",
          mergeability: "mergeable",
        },
        stack: {
          kind: "native",
          id: "stack-1",
          number: 7,
          url: "https://github.com/owner/repo/stack/7",
          base: "main",
          layers: [
            { number: 4241, headBranch: "feat/part-1", state: "open" },
            { number: 4242, headBranch: "feat/fast-codec", state: "open" },
          ],
        },
        watch: {
          startedAt: NOW_ISO,
          headSha: "abc1234",
          failedChecks: [],
          passed: true,
          passedChecks: ["lint", "test"],
          remarksThrough: NOW_ISO,
          remarkIds: ["rem-1"],
          conflicting: false,
          wakes: 1,
        },
      },
    ],
    pinnedMessages: [{ messageId, pinnedAt: NOW, preview: "Pinned summary" }],
    lineage: { rootThreadId: threadId, parentThreadId: null, relationshipToParent: null },
    forkedFrom: null,
    activeProviderThreadId: providerThreadId,
    createdBy: "user",
    creationSource: "mobile",
    latestRunId: runId,
    latestRunRequestedAt: NOW,
    latestRunStartedAt: NOW,
    latestRunCompletedAt: null,
    activeRunId: runId,
    activeRunProviderInstanceId: providerId,
    activityRunStartedAt: NOW,
    activityRunStatus: "running",
    status: "running",
    lastError: "Temporary rate limit",
    lastErrorClass: "usage_limit",
    usageLimitResetAt: NOW_ISO,
    pendingRuntimeRequest: null,
    latestVisibleMessage: {
      id: messageId,
      role: "assistant",
      text: "Working on it",
      createdAt: NOW,
      updatedAt: NOW,
      streaming: true,
    },
    currentStep: {
      itemType: "command_execution",
      detail: "vp test run",
      startedAt: NOW,
      running: true,
    },
    liveProgress: {
      source: "report",
      startedAt: 1766415600000,
      reportedAt: 1766415610000,
      stages: [
        { title: "Inspect", status: "done", durationMs: 5000 },
        { title: "Implement", status: "active", startedAt: 1766415605000 },
      ],
      updates: [{ text: "Running tests", at: 1766415610000 }],
    },
    replyPreview: "Working on it",
    chatTab: { name: "Perf", position: 1, manual: true },
    longRunningWork: { monitorCount: 1, backgroundTaskCount: 2, runningSubagentCount: 1 },
    turnWait: { since: NOW_ISO, subagents: 1 },
    pendingBackgroundTasks: [
      {
        kind: "subagent",
        taskId: "bg-sub",
        runId,
        description: "Worker subagent",
        childThreadId: subThreadId,
        startedAt: NOW_ISO,
        finishedSiblingCount: 2,
        failedSiblingCount: 0,
        stoppedSiblingCount: 1,
        held: { runId, since: NOW_ISO },
      },
      { kind: "command", taskId: "bg-cmd", description: "vitest", wakesAgent: true },
      {
        kind: "monitor",
        taskId: "bg-mon",
        description: "ci-watch",
        lastEventAt: NOW_ISO,
        lastEventSummary: "build green",
      },
      { kind: "background_task", taskId: "bg-timer", description: "wake timer", wakeAt: NOW_ISO },
    ],
    providerInstanceHistory: [providerId],
    latestUserMessageAt: NOW,
    hasActionableProposedPlan: false,
    itemCount: 400,
    visibleItemCount: 380,
    createdAt: NOW,
    updatedAt: NOW,
    archivedAt: null,
    settledOverride: "active",
    settledAt: null,
    unsettledAt: NOW,
    snoozedUntil: NOW,
    snoozedAt: NOW,
    pinnedAt: NOW,
    pinOrderKey: "a0",
    activeOrderKey: "b1",
    toolOverrides: {
      mcpServers: { "t3-code": true, " mytracker ": false },
      skills: { "test-t3-app": true },
    },
    lastVisitedAt: NOW,
    deletedAt: null,
    ...overrides,
  } as unknown as OrchestrationV2ThreadShell;
}

function makeAllTurnItems(): ReadonlyArray<Record<string, unknown>> {
  const base = (i: number) => ({
    id: TurnItemId.make(`ti-${i}`),
    threadId,
    runId,
    nodeId,
    providerThreadId,
    providerTurnId,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: i,
    status: "completed",
    title: `Item ${i}`,
    startedAt: NOW_ISO,
    completedAt: NOW_ISO,
    updatedAt: NOW_ISO,
  });
  return [
    {
      ...base(0),
      type: "notification",
      source: { kind: "subagent", childThreadId: subThreadId },
      outcome: "completed",
      summary: "Subagent finished",
    },
    {
      ...base(1),
      type: "user_message",
      createdBy: "user",
      creationSource: "mobile",
      messageId,
      inputIntent: "turn_start",
      text: "Fix lag",
      attachments: [],
    },
    {
      ...base(2),
      type: "assistant_message",
      messageId: MessageId.make("msg-2"),
      text: "Fixed",
      streaming: false,
    },
    { ...base(3), type: "reasoning", text: "Thinking...", streaming: false },
    {
      ...base(4),
      type: "proposed_plan",
      planId: PlanId.make("plan-1"),
      markdown: "# Plan",
      streaming: false,
    },
    {
      ...base(5),
      type: "todo_list",
      planId: PlanId.make("plan-1"),
      steps: [{ id: "step-1", text: "Benchmark", status: "completed" }],
      explanation: "Done",
    },
    {
      ...base(6),
      type: "user_input_request",
      requestId: RuntimeRequestId.make("req-1"),
      questions: [
        {
          id: "q1",
          header: "Mode",
          question: "Choose",
          options: [{ label: "Fast", description: "Compiled" }],
        },
      ],
    },
    {
      ...base(7),
      type: "file_change",
      fileName: "packages/client-runtime/src/rpc/fastCodec.ts",
      additions: 10,
      deletions: 5,
      changes: [{ operation: "update", path: "fastCodec.ts" }],
    },
    {
      ...base(8),
      type: "command_execution",
      input: "vp test run",
      output: "PASS",
      exitCode: 0,
      monitor: false,
      wakesAgent: true,
    },
    {
      ...base(9),
      type: "file_search",
      pattern: "fastCodec",
      results: [{ fileName: "fastCodec.ts", line: 1, preview: "export" }],
    },
    {
      ...base(10),
      type: "web_search",
      patterns: ["effect schema"],
      results: [{ title: "Effect", url: "https://effect.website", snippet: "Schema" }],
    },
    {
      ...base(11),
      type: "approval_request",
      requestId: RuntimeRequestId.make("req-2"),
      requestKind: "command",
      prompt: "Allow?",
    },
    {
      ...base(12),
      type: "checkpoint",
      checkpointId: CheckpointId.make("cp-1"),
      scopeId: CheckpointScopeId.make("scope-1"),
      files: [{ path: "fastCodec.ts", kind: "modified", additions: 10, deletions: 5 }],
    },
    { ...base(13), type: "run_interrupt_request", forAccountMove: true, message: "Moving" },
    { ...base(14), type: "run_interrupt_result", message: "Interrupted" },
    { ...base(15), type: "system_notice", message: "Notice" },
    {
      ...base(16),
      type: "error",
      failure: {
        class: "usage_limit",
        message: "Limit reached",
        summary: "Hit limit",
        code: "429",
        retryable: true,
        resetAt: NOW_ISO,
        usageLimitScope: "model",
        usageLimitWindowIds: ["w1"],
      },
      retry: { attempt: 1, maxAttempts: 3, retryDelayMs: 1000 },
    },
    {
      ...base(17),
      type: "compaction",
      driver: "codex",
      summary: "Compacted",
      beforeTokenCount: 100000,
      afterTokenCount: 20000,
    },
    {
      ...base(18),
      type: "handoff",
      contextHandoffId: ContextHandoffId.make("ho-1"),
      fromProviderThreadIds: [providerThreadId],
      toProviderThreadId: ProviderThreadId.make("pt-2"),
      fromProviderInstanceIds: [providerId],
      toProviderInstanceId: providerId,
      strategy: "delta_since_target_last_seen",
      summary: "Handed off",
    },
    {
      ...base(19),
      type: "fork",
      source: { type: "run", threadId, runId },
      targetThreadId: subThreadId,
    },
    {
      ...base(20),
      type: "thread_created",
      targetThreadId: subThreadId,
      targetRunId: runId,
      targetProviderInstanceId: providerId,
      targetModel: "gpt-5.4",
    },
    {
      ...base(21),
      type: "secret_request",
      label: "API Key",
      reason: "Needed",
      delivery: "file",
      fields: [{ label: "Token", placeholder: "sk-..." }],
      secretStatus: "saved",
    },
    {
      ...base(22),
      type: "subagent",
      subagentId: nodeId,
      origin: "app_owned",
      foreground: true,
      driver: "codex",
      providerInstanceId: providerId,
      childThreadId: subThreadId,
      prompt: "Do work",
      result: "Done",
    },
    {
      ...base(23),
      type: "dynamic_tool",
      toolName: "read_file",
      wait: { until: NOW_ISO, agents: 1 },
      outputImages: [{ mimeType: "image/png" }],
      input: { path: "fastCodec.ts" },
      output: { ok: true },
    },
  ];
}

const encodeShellStreamItem = Schema.encodeSync(Schema.toCodecJson(OrchestrationV2ShellStreamItem));
const decodeShellSnapshotCanon = Schema.decodeUnknownEffect(
  Schema.toCodecJson(OrchestrationV2ShellSnapshot),
);

describe("AST-compiled fastCodec", () => {
  it("compiles hot contract schemas and falls back at compile time for unsupported node kinds", () => {
    expect(compileFastJsonDecoder(OrchestrationV2ShellStreamItem)).toBeDefined();
    expect(compileFastJsonDecoder(OrchestrationV2ThreadStreamItem)).toBeDefined();
    expect(compileFastJsonDecoder(OrchestrationV2ShellSnapshot)).toBeDefined();
    expect(
      compileFastJsonDecoder(Schema.NonEmptyArray(OrchestrationV2ShellStreamItem)),
    ).toBeDefined();
    expect(
      compileFastJsonDecoder(Schema.NonEmptyArray(OrchestrationV2ThreadStreamItem)),
    ).toBeDefined();

    // Unsupported node kinds return undefined at compile time (not per item).
    expect(compileFastJsonDecoder(Schema.Enum({ A: "a", B: "b" }))).toBeUndefined();
    expect(compileFastJsonDecoder(Schema.TemplateLiteral(["v", Schema.Number]))).toBeUndefined();
    expect(
      compileFastJsonDecoder(Schema.Union([Schema.String, Schema.Number], { mode: "oneOf" })),
    ).toBeUndefined();

    // makeFastJsonCodec still works seamlessly via Schema fallback for unsupported schemas.
    const enumSchema = Schema.Enum({ A: "a", B: "b" });
    assertDifferentialMatch(enumSchema, "a");
    assertDifferentialMatch(enumSchema, "z");
  });

  it("matches Schema exactly on optional keys, decoding defaults, stripping, records, Suspend, and ParseOptions", () => {
    const TestStruct = Schema.Struct({
      req: TrimmedNonEmptyString,
      opt: Schema.optional(Schema.String),
      optKey: Schema.optionalKey(Schema.Number),
      withDef: Schema.optional(Schema.Array(Schema.String)).pipe(
        Schema.withDecodingDefault(Effect.succeed(["fallback"])),
      ),
      rec: Schema.optional(Schema.Record(TrimmedNonEmptyString, Schema.Boolean)),
    });

    // Key presence (`{ opt: undefined }` vs omitted), defaults, trimming, extra-key stripping.
    assertDifferentialMatch(
      TestStruct,
      { req: "  hi  ", extra: 123 },
      { expectFastOnSuccess: true },
    );
    assertDifferentialMatch(
      TestStruct,
      { req: "hi", opt: undefined, withDef: undefined },
      { expectFastOnSuccess: true },
    );
    assertDifferentialMatch(
      TestStruct,
      { req: "hi", opt: "x", optKey: 5, withDef: ["a"], rec: { " k ": true } },
      { expectFastOnSuccess: true },
    );
    // Rejections (blank key in record, __proto__ key, missing required, invalid optKey)
    assertDifferentialMatch(TestStruct, { req: "hi", rec: { "   ": true } });
    assertDifferentialMatch(TestStruct, { req: "hi", optKey: undefined });
    assertDifferentialMatch(TestStruct, { req: "   " });

    // Non-default ParseOptions (onExcessProperty: "error") delegate to Schema.
    assertDifferentialMatch(
      TestStruct,
      { req: "hi", extra: 123 },
      { parseOptions: { onExcessProperty: "error" } },
    );

    // Recursive Suspend schema.
    interface Tree {
      readonly name: string;
      readonly children: ReadonlyArray<Tree>;
    }
    const TreeSchema: Schema.Codec<Tree> = Schema.Struct({
      name: TrimmedNonEmptyString,
      children: Schema.Array(Schema.suspend(() => TreeSchema)),
    });
    expect(compileFastJsonDecoder(TreeSchema)).toBeDefined();
    assertDifferentialMatch(
      TreeSchema,
      {
        name: "root",
        children: [
          { name: "a", children: [] },
          { name: "b", children: [{ name: "c", children: [] }] },
        ],
      },
      { expectFastOnSuccess: true },
    );
    assertDifferentialMatch(TreeSchema, {
      name: "root",
      children: [{ name: "   ", children: [] }],
    });
  });

  it("encodes list batches with the same checks, keys and order as the RPC codec", () => {
    const codec = Schema.toCodecJson(OrchestrationV2ShellStreamItem);
    const encode = makeFastBatchEncoder(codec);
    const ordinary = Schema.encodeUnknownExit(codec);
    const check = (value: unknown) => {
      const expected = ordinary(value);
      const actual = encode(value);
      if (Exit.isFailure(expected)) {
        expect(actual).toBeUndefined();
        return;
      }
      assertExactValue(actual, expected.value);
      expect(JSON.stringify(actual)).toBe(JSON.stringify(expected.value));
    };
    const thread = makeRealisticThreadShell({
      toolOverrides: { mcpServers: { search: true }, skills: { report: false } },
      extra: true,
    });
    const batch = (row: unknown) => ({
      kind: "snapshot",
      snapshot: {
        schemaVersion: 2,
        snapshotSequence: 7,
        projects: [],
        threads: [thread, row],
        archivedThreads: [],
      },
    });
    expect(Exit.isSuccess(ordinary(batch(thread)))).toBe(true);
    check(batch(thread));
    for (const field of Object.keys(thread)) {
      for (const value of [null, undefined, 0, "", false, {}])
        check(batch({ ...thread, [field]: value }));
    }
    check(batch({ ...thread, toolOverrides: { skills: { " ": true } } }));
    check(batch({ ...thread, toolOverrides: { skills: { test: "no" } } }));
    const rng = makeRng(5029);
    const decode = Schema.decodeUnknownExit(codec);
    for (let i = 0; i < 50; i++) {
      const decoded = decode(generateEncodedFromAst(codec.ast, rng));
      if (Exit.isSuccess(decoded)) check(decoded.value);
    }
    // Exercise every optional field of OrchestrationV2ThreadShell (populated, broken, and shuffled keys).
    const shellAst = Schema.toCodecJson(OrchestrationV2ThreadShell).ast as SchemaAST.Objects;
    const decodedThread = Schema.decodeUnknownExit(Schema.toCodecJson(OrchestrationV2ThreadShell));
    const encodedThread = ordinary(batch(thread));
    if (!Exit.isSuccess(encodedThread)) {
      throw new Error("expected base thread encoding to succeed");
    }
    const baseWire = (encodedThread.value as { snapshot: { threads: Record<string, unknown>[] } })
      .snapshot.threads[0]!;
    for (const ps of shellAst.propertySignatures) {
      const name = String(ps.name);
      const generated = generateEncodedFromAst(ps.type, rng);
      const candidate = decodedThread({ ...baseWire, [name]: generated });
      if (Exit.isSuccess(candidate)) check(batch(candidate.value));
      check(batch({ ...thread, [name]: generated }));
    }
    const shuffled: Record<string, unknown> = {};
    for (const key of Object.keys(thread).toReversed()) {
      shuffled[key] = (thread as Record<string, unknown>)[key];
    }
    check(batch(shuffled));
    check(batch({}));
    check(batch(null));
  });

  it("decodes realistic fixtures fast and identically to Schema (subagents, options, tasks, PRs, pins, snoozes, tabs, all 24 turn items)", () => {
    const encodeShell = Schema.encodeSync(Schema.toCodecJson(OrchestrationV2ShellStreamItem));
    const topShell = makeRealisticThreadShell();
    const subRunShell = makeRealisticThreadShell({
      id: subThreadId,
      lineage: {
        rootThreadId: threadId,
        parentThreadId: threadId,
        relationshipToParent: "subagent",
      },
      forkedFrom: { type: "run", threadId, runId },
    });
    const subNodeShell = makeRealisticThreadShell({
      id: ThreadId.make("thr-sub-2"),
      lineage: {
        rootThreadId: threadId,
        parentThreadId: threadId,
        relationshipToParent: "subagent",
      },
      forkedFrom: { type: "node", nodeId },
    });
    const subProviderShell = makeRealisticThreadShell({
      id: ThreadId.make("thr-sub-3"),
      lineage: {
        rootThreadId: threadId,
        parentThreadId: threadId,
        relationshipToParent: "subagent",
      },
      forkedFrom: { type: "provider_thread", providerThreadId, providerTurnId },
    });

    for (const thread of [topShell, subRunShell, subNodeShell, subProviderShell]) {
      const encoded = encodeShell({
        kind: "thread.updated",
        sequence: 10,
        location: "active",
        thread,
      });
      assertDifferentialMatch(OrchestrationV2ShellStreamItem, encoded, {
        expectAccepted: true,
        expectFastOnSuccess: true,
      });
    }

    // Legacy wire shapes: modelSelection `{ provider, model, options: Record }` + untagged background task + watch missing passedChecks.
    const legacyEncoded = cloneJson(
      encodeShell({ kind: "thread.updated", sequence: 11, location: "active", thread: topShell }),
    ) as { thread: Record<string, unknown> };
    legacyEncoded.thread.modelSelection = {
      provider: "codex",
      model: "gpt-5.4",
      options: { reasoningEffort: "high", fastMode: true },
    };
    legacyEncoded.thread.pendingBackgroundTasks = [{ taskId: "legacy-1", description: "old task" }];
    delete (legacyEncoded.thread.pullRequests as Array<{ watch: Record<string, unknown> }>)[0]!
      .watch.passedChecks;
    delete legacyEncoded.thread.providerInstanceHistory;
    assertDifferentialMatch(OrchestrationV2ShellStreamItem, legacyEncoded, {
      expectAccepted: true,
      expectFastOnSuccess: true,
    });

    // All 24 OrchestrationV2TurnItem variants decoded directly and via ThreadStreamItem.
    const allItems = makeAllTurnItems();
    expect(allItems.length).toBe(OrchestrationV2TurnItem.members.length);
    for (const item of allItems) {
      assertDifferentialMatch(OrchestrationV2TurnItem, item, {
        expectAccepted: true,
        expectFastOnSuccess: true,
      });
      assertDifferentialMatch(
        OrchestrationV2ThreadStreamItem,
        {
          kind: "event",
          sequence: 100,
          event: {
            id: EventId.make("ev-1"),
            threadId,
            occurredAt: NOW_ISO,
            type: "turn-item.updated",
            payload: item,
          },
        },
        { expectAccepted: true, expectFastOnSuccess: true },
      );
    }

    // Forward-compat snapshot with an unknown future turn-item type + unknown context record (Middleware catchDecoding).
    const snapshotWithUnknowns = {
      kind: "snapshot",
      snapshotSequence: 5,
      projection: {
        schemaVersion: 1,
        snapshotSequence: 5,
        thread: {
          createdBy: "user",
          creationSource: "mobile",
          id: threadId,
          projectId,
          title: "Test",
          providerInstanceId: providerId,
          modelSelection: { instanceId: providerId, model: "gpt-5.4" },
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          lineage: { rootThreadId: threadId, parentThreadId: null, relationshipToParent: null },
          forkedFrom: null,
          activeProviderThreadId: null,
          createdAt: NOW_ISO,
          updatedAt: NOW_ISO,
          archivedAt: null,
          deletedAt: null,
        },
        runs: [],
        attempts: [],
        nodes: [],
        subagents: [],
        providerSessions: [],
        providerThreads: [],
        providerTurns: [],
        runtimeRequests: [],
        messages: [
          {
            createdBy: "user",
            creationSource: "mobile",
            id: messageId,
            threadId,
            runId: null,
            nodeId: null,
            providerThreadId: null,
            providerTurnId: null,
            role: "user",
            text: "hi",
            attachments: [],
            context: {
              version: 1,
              records: [
                { kind: "future_unknown_context_record", foo: 1 },
                {
                  kind: "terminal",
                  contextId: "c1",
                  terminalId: "term-1",
                  terminalLabel: "zsh",
                  lineStart: 1,
                  lineEnd: 5,
                  text: "ok",
                },
              ],
            },
            streaming: false,
            createdAt: NOW_ISO,
            updatedAt: NOW_ISO,
          },
        ],
        plans: [],
        turnItems: [allItems[8], { type: "future_unknown_item", id: "x" }],
        visibleTurnItems: [],
        checkpointScopes: [],
        checkpoints: [],
        contextHandoffs: [],
        contextTransfers: [],
        updatedAt: NOW_ISO,
      },
    };
    assertDifferentialMatch(OrchestrationV2ThreadStreamItem, snapshotWithUnknowns, {
      expectAccepted: true,
      expectFastOnSuccess: true,
    });
  });

  it("differential AST fuzzing: generated values + invalid mutations match Schema across shell & thread contracts", () => {
    const rng = makeRng(0x5eed1234);
    const schemas = [
      { name: "ShellStreamItem", schema: OrchestrationV2ShellStreamItem, count: 120 },
      { name: "ThreadStreamItem", schema: OrchestrationV2ThreadStreamItem, count: 120 },
      { name: "ShellSnapshot", schema: OrchestrationV2ShellSnapshot, count: 25 },
      { name: "ThreadHistoryPage", schema: OrchestrationV2ThreadHistoryPage, count: 60 },
    ] as const;

    for (const { schema, count } of schemas) {
      const jsonAst = Schema.toCodecJson(schema).ast;
      let accepted = 0;
      let rejected = 0;
      for (let i = 0; i < count; i++) {
        const sample = generateEncodedFromAst(jsonAst, rng);
        const r1 = assertDifferentialMatch(schema, sample, { expectFastOnSuccess: true });
        if (r1.accepted) accepted++;
        else rejected++;

        const mutated = mutateInvalid(sample, rng);
        const r2 = assertDifferentialMatch(schema, mutated);
        if (r2.accepted) accepted++;
        else rejected++;
      }
      expect(accepted).toBeGreaterThan(0);
      expect(rejected).toBeGreaterThan(0);
    }
  });

  it.effect(
    "wires fast codecs through withFastStreamCodecs and decodeShellSnapshotFastEffect",
    () =>
      Effect.gen(function* () {
        const codecFor = withFastStreamCodecs(Schema.toCodecJson);
        const shellChunkCodec = codecFor(Schema.NonEmptyArray(OrchestrationV2ShellStreamItem));
        const threadChunkCodec = codecFor(Schema.NonEmptyArray(OrchestrationV2ThreadStreamItem));

        const shellChunk = [{ kind: "synchronized" as const, throughSequence: 9 }];
        const decodedShell = yield* Schema.decodeUnknownEffect(shellChunkCodec)(shellChunk);
        expect(decodedShell).toEqual(shellChunk);

        // Rejection preserves real SchemaError from canonical Schema.
        const badThread = yield* Effect.exit(
          Schema.decodeUnknownEffect(threadChunkCodec)([{ kind: "bogus" }]),
        );
        expect(Exit.isFailure(badThread)).toBe(true);

        // decodeShellSnapshotFastEffect matches Schema on valid and invalid payloads.
        const snap = {
          schemaVersion: 1,
          snapshotSequence: 3,
          projects: [],
          threads: [
            encodeShellStreamItem({
              kind: "thread.updated",
              sequence: 3,
              location: "active",
              thread: makeRealisticThreadShell(),
            }),
          ].map((x) => (x as { thread: unknown }).thread),
          archivedThreads: [],
        };
        const fastSnap = yield* decodeShellSnapshotFastEffect(snap);
        const canonSnap = yield* decodeShellSnapshotCanon(snap);
        assertExactValue(fastSnap, canonSnap);

        const badSnap = yield* Effect.exit(decodeShellSnapshotFastEffect({ bad: true }));
        expect(Exit.isFailure(badSnap)).toBe(true);
      }),
  );

  it("reads a thread family with the compiled decoder and leaves every other answer to Schema", () => {
    const rpc = WsRpcGroup.requests.get(ORCHESTRATION_V2_WS_METHODS.getThreadFamily)!;
    const schema = Rpc.exitSchema(rpc);
    type AnswerCodec = Schema.Codec<Exit.Exit<OrchestrationV2ThreadFamily, unknown>, unknown>;
    const canonical = Schema.toCodecJson(schema) as unknown as AnswerCodec;
    const codec = withFastStreamCodecs(Schema.toCodecJson)(schema) as unknown as AnswerCodec;
    const decode = (raw: unknown, using: AnswerCodec) =>
      Schema.decodeUnknownExit(using)(cloneJson(raw));
    const time = "2026-12-24T03:00:00.000Z";
    const { thread } = encodeShellStreamItem({
      kind: "thread.updated",
      sequence: 3,
      location: "active",
      thread: makeRealisticThreadShell(),
    }) as { readonly thread: object };
    const family = {
      _tag: "Success",
      value: {
        snapshotSequence: 4,
        threads: [{ ...thread, createdAt: time, updatedAt: time }],
      },
    };
    const answer = decode(family, codec);
    assertExactValue(answer, decode(family, canonical));
    if (!Exit.isSuccess(answer) || !Exit.isSuccess(answer.value)) throw new Error("Not a family");
    // Only the compiled decoder shares equal times.
    const shell = answer.value.value.threads[0]!;
    expect(shell.createdAt).toBe(shell.updatedAt);

    const refused = Schema.encodeSync(canonical)(
      Exit.fail(new OrchestrationV2GetShellSnapshotError({ message: "No such chat" })),
    );
    for (const other of [refused, { _tag: "Success", value: { threads: "none" } }, null, "junk"]) {
      const expected = decode(other, canonical);
      const actual = decode(other, codec);
      expect(actual._tag).toBe(expected._tag);
      if (Exit.isSuccess(expected)) expect(actual).toEqual(expected);
    }
  });

  type AnswerCodec = Schema.Codec<Exit.Exit<unknown, unknown>, unknown>;
  const answerCodecs = (rpc: Rpc.Any) => {
    const schema = Rpc.exitSchema(rpc as Rpc.AnyWithProps);
    return {
      canonical: Schema.toCodecJson(schema) as unknown as AnswerCodec,
      codec: withFastStreamCodecs(Schema.toCodecJson)(schema) as unknown as AnswerCodec,
    };
  };

  it("leaves out only the entries of an answer it cannot read, as a newer server can send", () => {
    const { codec } = answerCodecs(WsRpcGroup.requests.get(WS_METHODS.serverGetUsageSummary)!);
    const bucket = {
      day: "2026-12-23",
      provider: "claude",
      model: "claude-opus-5-6",
      totals: {
        uncachedInputTokens: 100,
        cachedInputTokens: 9_000,
        cacheCreationTokens: 0,
        outputTokens: 50,
        reasoningTokens: 0,
      },
      costUsd: 1.25,
      cacheSavingsUsd: -0.5,
      costSource: "modelPriced",
      records: 5,
      unpricedRecords: 0,
      sessions: 1,
    };
    const usage = {
      contractVersion: USAGE_CONTRACT_VERSION,
      readAt: "2026-12-24T03:00:00.000Z",
      timeZone: "America/New_York",
      sinceDay: "2026-12-01",
      untilDay: "2026-12-24",
      buckets: [bucket, { ...bucket, provider: "next-year" }, { ...bucket, records: -1 }],
      sources: [],
      pricing: { status: "fresh", source: "litellm", fetchedAt: null, knownModels: 10 },
      scanDurationMs: 12,
    };
    const answer = Schema.decodeUnknownSync(codec)({ _tag: "Success", value: usage });
    expect(answer).toEqual(Exit.succeed({ ...usage, buckets: [bucket] }));
    for (const wrong of [
      { ...usage, scanDurationMs: -1 },
      { ...usage, buckets: 3 },
    ])
      expect(
        Exit.isSuccess(Schema.decodeUnknownExit(codec)({ _tag: "Success", value: wrong })),
      ).toBe(false);
  });

  it("reads the answers to every request as Schema does", () => {
    const rng = makeRng(20261224);
    let read = 0;
    for (const [name, rpc] of WsRpcGroup.requests) {
      const { canonical, codec } = answerCodecs(rpc);
      const { ast } = Schema.toCodecJson((rpc as unknown as Rpc.AnyWithProps).successSchema);
      let accepted = false;
      for (let attempt = 0; attempt < 6; attempt += 1) {
        const raw = { _tag: "Success", value: generateEncodedFromAst(ast, rng) ?? null };
        const expected = Schema.decodeUnknownExit(canonical)(cloneJson(raw));
        if (Exit.isFailure(expected)) continue;
        accepted = true;
        const actual = Schema.decodeUnknownExit(codec)(cloneJson(raw));
        if (Exit.isFailure(actual)) throw new Error(`${name} was refused`);
        assertExactValue(actual.value, expected.value, name);
      }
      if (accepted) read += 1;
    }
    expect(read).toBeGreaterThan(WsRpcGroup.requests.size * 0.8);
  });

  it("checks numbers exactly as Schema does", () => {
    const schemas = [
      Schema.Finite,
      Schema.Int,
      NonNegativeInt,
      PositiveInt,
      PortSchema,
      Schema.Finite.check(Schema.isGreaterThanOrEqualTo(-1.5), Schema.isLessThan(2)),
    ];
    const values = [0, -0, 1, -1, -1.5, -1.6, 1.5, 2, 65_535, 65_536, 2 ** 53 - 1, 2 ** 53, 1e308];
    const others = [Number.NaN, Infinity, -Infinity, "1", "NaN", "Infinity", null, true, undefined];
    for (const schema of schemas) {
      const accepted = [...values, ...others].filter(
        (value) => assertDifferentialMatch(schema, value).accepted,
      );
      expect(accepted.length).toBeGreaterThan(0);
      expect(accepted.length).toBeLessThan(values.length + others.length);
    }
  });

  it("supports branded CommandId and compressed ids table expansion on ThreadStreamItem", () => {
    const item = {
      ...makeAllTurnItems()[7],
      linkedEdit: { linkId: CommandId.make("cmd-1"), editId: "e1", peer: "mac" },
    };
    assertDifferentialMatch(OrchestrationV2TurnItem, item, {
      expectAccepted: true,
      expectFastOnSuccess: true,
    });

    // Compressed ids table on snapshot projection expanded by ThreadStreamItem's root Transform.
    const compressedSnapshot = {
      kind: "snapshot",
      snapshotSequence: 77,
      ids: [threadId, runId, nodeId, providerThreadId, providerTurnId],
      projection: {
        schemaVersion: 1,
        snapshotSequence: 77,
        thread: {
          createdBy: "user",
          creationSource: "mobile",
          id: threadId,
          projectId,
          title: "Compressed",
          providerInstanceId: providerId,
          modelSelection: { instanceId: providerId, model: "gpt-5.4" },
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          lineage: { rootThreadId: threadId, parentThreadId: null, relationshipToParent: null },
          forkedFrom: null,
          activeProviderThreadId: null,
          createdAt: NOW_ISO,
          updatedAt: NOW_ISO,
          archivedAt: null,
          deletedAt: null,
        },
        runs: [],
        attempts: [],
        nodes: [],
        subagents: [],
        providerSessions: [],
        providerThreads: [],
        providerTurns: [],
        runtimeRequests: [],
        messages: [],
        plans: [],
        turnItems: [
          {
            ...makeAllTurnItems()[8],
            threadId: 0,
            runId: 1,
            nodeId: 2,
            providerThreadId: 3,
            providerTurnId: 4,
          },
        ],
        visibleTurnItems: [],
        checkpointScopes: [],
        checkpoints: [],
        contextHandoffs: [],
        contextTransfers: [],
        updatedAt: NOW_ISO,
      },
    };
    assertDifferentialMatch(OrchestrationV2ThreadStreamItem, compressedSnapshot, {
      expectAccepted: true,
      expectFastOnSuccess: true,
    });

    // The same chat and an older page of it over HTTP, with an item type from a newer server.
    const { kind: _kind, ...overHttp } = compressedSnapshot;
    const items = [...makeAllTurnItems(), { ...makeAllTurnItems()[7], type: "from_the_future" }];
    const rows = items.map((entry, position) => ({
      position,
      visibility: "local",
      sourceThreadId: 0,
      sourceItemId: `item-${position}`,
      item: { ...entry, threadId: 0 },
    }));
    const snapshot = {
      ...overHttp,
      projection: { ...overHttp.projection, visibleTurnItems: rows },
      historyCursor: "older",
      hasMoreHistory: true,
      latestLocalTurnOrdinal: 3,
      turnItemsOmitLocalVisible: true,
    };
    const page = {
      snapshotSequence: 77,
      ids: [threadId],
      items: rows,
      nextCursor: null,
      hasMoreHistory: false,
    };
    for (const [schema, raw] of [
      [OrchestrationV2ThreadBoundedSnapshot, snapshot],
      [OrchestrationV2ThreadHistoryPage, page],
    ] as const) {
      assertDifferentialMatch(schema, raw, { expectAccepted: true, expectFastOnSuccess: true });
      expect(assertDifferentialMatch(schema, { ...raw, hasMoreHistory: "yes" }).accepted).toBe(
        false,
      );
    }
  });
});
