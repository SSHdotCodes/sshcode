import {
  EventId,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ProviderFailureClass,
  type ServerProvider,
  type ServerProviderRecentFailure,
  activeProviderFailure,
  failureModels,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import { describe, expect, it } from "@effect/vitest";

import {
  layer as healthLayer,
  makeHealthEventFilter,
  makeModelAvailabilityTracker,
  providerHealthUpdate,
} from "./ProviderHealthReactor.ts";
import * as Orchestrator from "./Orchestrator.ts";
import { ProviderRegistry } from "../provider/ProviderRegistry.ts";
import { makeModelFailureTracker, modelFailureNote } from "../provider/modelFailures.ts";
import { providerHealthNotice } from "@t3tools/client-runtime/providerHealth";
import { makeProviderFailure } from "@t3tools/provider-core/server/failure";
import { modelRankingSelectionKey } from "@t3tools/shared/modelRankings";

const at = DateTime.makeUnsafe("2026-11-03T20:00:00.000Z");
const instanceId = ProviderInstanceId.make("claudeAgent");
const threadId = ThreadId.make("thread-health");
const runId = RunId.make("run-health");

describe("model failure streaks", () => {
  const now = DateTime.toEpochMillis(at);
  const key = modelRankingSelectionKey({ instanceId, model: "gemini-3.1-pro" });
  const busy = {
    class: "provider_error",
    message: "Resource exhausted. Please try again later.",
  } as const;
  const run = (id: string, model = "gemini-3.1-pro", instance = instanceId) => {
    const base = runUpdated("running", model);
    return {
      ...base,
      payload: {
        ...base.payload,
        id: RunId.make(id),
        providerInstanceId: instance,
        modelSelection: { instanceId: instance, model },
      },
    } as OrchestrationV2DomainEvent;
  };
  const fail = (id: string, failure: Parameters<typeof errorItem>[0] = busy) => {
    const base = errorItem(failure);
    return {
      ...base,
      runId: RunId.make(id),
      payload: { ...base.payload, runId: RunId.make(id) },
    } as OrchestrationV2DomainEvent;
  };

  it("counts failed runs once, including usage limits, only on their exact instance and model", () => {
    const tracker = makeModelFailureTracker();
    tracker.record(run("a"));
    tracker.record(fail("a"));
    tracker.record(fail("a"));
    tracker.record(run("b"));
    tracker.record(fail("b", { class: "usage_limit", message: "Too many requests" }));
    tracker.record(run("other-model", "other"));
    tracker.record(fail("other-model"));
    tracker.record(run("other-instance", "gemini-3.1-pro", ProviderInstanceId.make("other")));
    tracker.record(fail("other-instance"));
    expect(tracker.snapshot(now).get(key)).toEqual({
      count: 2,
      at: now,
      message: "Too many requests",
      kind: "usage_limit",
    });
    expect(tracker.snapshot(now).size).toBe(3);
  });

  it("only completion on the same instance and model clears the streak", () => {
    const tracker = makeModelFailureTracker();
    tracker.record(runUpdated("running"));
    tracker.record(errorItem(busy));
    tracker.record(runUpdated("completed", "other"));
    const peerCompletion = runUpdated("completed");
    tracker.record({
      ...peerCompletion,
      payload: { ...peerCompletion.payload, providerInstanceId: ProviderInstanceId.make("peer") },
    } as OrchestrationV2DomainEvent);
    tracker.record(runUpdated("interrupted"));
    tracker.record({
      ...errorItem(busy),
      payload: {
        ...errorItem(busy).payload,
        type: "assistant_message",
        text: "output",
        status: "completed",
      },
    } as OrchestrationV2DomainEvent);
    expect(tracker.snapshot(now).get(key)?.count).toBe(1);
    tracker.record(run("done"));
    tracker.record({
      ...run("done"),
      payload: { ...run("done").payload, status: "completed" },
    } as OrchestrationV2DomainEvent);
    expect(tracker.snapshot(now).has(key)).toBe(false);
    tracker.record(run("next"));
    tracker.record(fail("next"));
    expect(tracker.snapshot(now).get(key)?.count).toBe(1);
  });

  it.each([
    ["transport_error", "Connection lost"],
    ["validation_error", "Bad request"],
    ["unknown", "Unknown"],
    ["provider_error", "Model gemini-3.1-pro has been deprecated."],
  ] as const)("ignores %s: %s", (kind, message) => {
    const tracker = makeModelFailureTracker();
    tracker.record(runUpdated("running"));
    tracker.record(errorItem({ class: kind, message }));
    expect(tracker.snapshot(now).size).toBe(0);
  });

  // Each failure leads retried on the same route in the audit of 11-12 to 11-26.
  it.each([
    [
      "Vertex 429",
      "provider_error",
      'Provider request failed with HTTP 429: [{ "error": { "code": 429, "message": "Resource exhausted. Please try again later." } }]',
      "usage limit 12m ago: HTTP 429 Resource exhausted. Please try again later.",
    ],
    [
      "OpenRouter credit",
      "provider_error",
      "This request requires more credits, or fewer max_tokens. You requested up to 32000 tokens, but can only afford 1200.",
      "usage limit 12m ago: This request requires more credits, or fewer max_tokens. You requested up to 32000 tokens, but can only afford 1200.",
    ],
    [
      "OpenCode Go limit",
      "usage_limit",
      "OpenCode Go 5 hour usage limit reached. Switch to a free model.",
      "usage limit 12m ago: OpenCode Go 5 hour usage limit reached. Switch to a free model.",
    ],
    [
      "Qwen token quota",
      "provider_error",
      "429 Token quota is exhausted",
      "usage limit 12m ago: 429 Token quota is exhausted",
    ],
    [
      "Qwen token plan",
      "usage_limit",
      "Quota exhausted: Your token-plan 1-month quota has been exhausted.",
      "usage limit 12m ago: Quota exhausted: Your token-plan 1-month quota has been exhausted.",
    ],
    [
      "Kimi empty turn",
      "provider_error",
      "The agent ended its turn without writing anything or using a tool. Its model API most likely rejected the request.",
      "1 failed in a row, last 12m ago: The agent ended its turn without writing anything or using a tool. Its model API most likely rejected the request.",
    ],
    [
      "Tencent model error",
      "provider_error",
      "Claude gave up after repeated API errors. There's an issue with the selected model (hy4-flash-dev).",
      "1 failed in a row, last 12m ago: Claude gave up after repeated API errors. There's an issue with the selected model (hy4-flash-dev).",
    ],
    [
      "Codex policy flag",
      "validation_error",
      "Invalid prompt: your prompt was flagged as potentially violating our usage policy.",
      "usage policy flag 12m ago: Invalid prompt: your prompt was flagged as potentially violating our usage policy.",
    ],
    [
      "policy flag as unknown",
      "unknown",
      "Invalid prompt: your prompt was flagged as potentially violating our usage policy.",
      "usage policy flag 12m ago: Invalid prompt: your prompt was flagged as potentially violating our usage policy.",
    ],
    ["billing", "billing_error", "Budget exhausted", "out of credit 12m ago: Budget exhausted"],
    [
      "credits",
      "provider_error",
      "Insufficient credits",
      "out of credit 12m ago: Insufficient credits",
    ],
    ["plan", "subscription_error", "Model not in plan", "not in plan 12m ago: Model not in plan"],
    ["sign-in", "authentication_error", "Signed out", "signed out 12m ago: Signed out"],
    ["permission", "permission_error", "Forbidden", "permission denied 12m ago: Forbidden"],
  ] as const)("keeps a %s failure on its route", (_name, kind, message, note) => {
    const tracker = makeModelFailureTracker();
    tracker.record(runUpdated("running"));
    tracker.record(errorItem({ class: kind, message }));
    expect(modelFailureNote(tracker.snapshot(now).get(key)!, now + 12 * 60_000)).toBe(note);
  });

  it("names the latest kind on a streak and reads hours past the first", () => {
    const tracker = makeModelFailureTracker();
    tracker.record(run("a"));
    tracker.record(fail("a"));
    tracker.record(run("b"));
    tracker.record(fail("b", { class: "usage_limit", message: "Token quota is exhausted" }));
    expect(modelFailureNote(tracker.snapshot(now).get(key)!, now + 135 * 60_000)).toBe(
      "usage limit, 2 failed in a row, last 2h 15m ago: Token quota is exhausted",
    );
  });

  it("keeps a failure past a completed status on the failed run itself", () => {
    const tracker = makeModelFailureTracker();
    tracker.record(runUpdated("running"));
    tracker.record(
      errorItem({ class: "usage_limit", message: "OpenCode Go 5 hour usage limit reached." }),
    );
    tracker.record(runUpdated("completed"));
    expect(tracker.snapshot(now).get(key)?.kind).toBe("usage_limit");
    tracker.record(run("next"));
    tracker.record({
      ...run("next"),
      payload: { ...run("next").payload, status: "completed" },
    } as OrchestrationV2DomainEvent);
    expect(tracker.snapshot(now).has(key)).toBe(false);
  });

  it("ignores retrying errors and failures without a known run", () => {
    const tracker = makeModelFailureTracker();
    tracker.record(errorItem(busy));
    tracker.record(runUpdated("running"));
    tracker.record(errorItem(busy, "running"));
    expect(tracker.snapshot(now).size).toBe(0);
  });

  it("expires 6 hours after the last failure, also before counting another run", () => {
    const hours = 6 * 60;
    const tracker = makeModelFailureTracker();
    tracker.record(runUpdated("running"));
    tracker.record(errorItem({ class: "usage_limit", message: "Token quota is exhausted" }));
    expect(tracker.snapshot(now + hours * 60_000 - 1).get(key)?.count).toBe(1);
    tracker.record(run("b"));
    tracker.record({ ...fail("b"), occurredAt: DateTime.add(at, { minutes: hours - 1 }) });
    expect(tracker.snapshot(now + hours * 60_000).get(key)?.count).toBe(2);
    expect(tracker.snapshot(now + (2 * hours - 1) * 60_000).size).toBe(0);
    tracker.record(run("c"));
    tracker.record({ ...fail("c"), occurredAt: DateTime.add(at, { minutes: 2 * hours }) });
    expect(tracker.snapshot(now + 2 * hours * 60_000).get(key)?.count).toBe(1);
    const fresh = makeModelFailureTracker();
    fresh.record(run("a"));
    fresh.record(fail("a"));
    fresh.record(run("b"));
    fresh.record({ ...fail("b"), occurredAt: DateTime.add(at, { minutes: hours }) });
    expect(fresh.snapshot(now + hours * 60_000).get(key)?.count).toBe(1);
  });

  it("bounds both remembered models and runs, evicting the oldest", () => {
    const tracker = makeModelFailureTracker();
    for (let i = 0; i < 600; i++) {
      tracker.record(run(`run-${i}`, `model-${i}`));
      tracker.record(fail(`run-${i}`));
    }
    expect(tracker.snapshot(now).size).toBe(300);
    expect(
      tracker.snapshot(now).has(modelRankingSelectionKey({ instanceId, model: "model-0" })),
    ).toBe(false);
    expect(
      tracker.snapshot(now).get(modelRankingSelectionKey({ instanceId, model: "model-599" }))
        ?.count,
    ).toBe(1);
    const fresh = makeModelFailureTracker();
    for (let i = 0; i < 600; i++) fresh.record(run(`run-${i}`));
    fresh.record(fail("run-0"));
    expect(fresh.snapshot(now).size).toBe(0);
  });

  it("keeps the provider's short message and HTTP status, without JSON, URLs, credentials or request ids", () => {
    const tracker = makeModelFailureTracker();
    tracker.record(runUpdated("running"));
    tracker.record(
      errorItem({
        class: "provider_error",
        message:
          'Provider request failed with HTTP 429: [{ "error": { "code": 429, "message": "Resource exhausted. Please try again later. Please refer to https://example.com/?key=private for more details. request_id=req-private", "details": [{"api_key":"private"}] } }]',
      }),
    );
    expect(tracker.snapshot(now).get(key)?.message).toBe(
      "HTTP 429 Resource exhausted. Please try again later.",
    );
    tracker.record(run("b"));
    tracker.record(
      fail("b", {
        ...busy,
        message:
          "Failed\nAuthorization: Bearer private-token; password=private-password request-id: private-id " +
          "x".repeat(150),
      }),
    );
    const message = tracker.snapshot(now).get(key)!.message;
    expect(message.length).toBeLessThanOrEqual(120);
    expect(message).not.toMatch(/private|\n/);
  });

  it("keeps a plain HTTP failure on one line without repeating the status", () => {
    const tracker = makeModelFailureTracker();
    tracker.record(runUpdated("running"));
    tracker.record(
      errorItem({ class: "provider_error", message: "HTTP 500 Internal\nserver error" }),
    );
    expect(tracker.snapshot(now).get(key)?.message).toBe("HTTP 500 Internal server error");
  });
});

function errorItem(
  failure: {
    class: OrchestrationV2ProviderFailureClass;
    resetAt?: string;
    message?: string;
    code?: string;
    usageLimitWindowIds?: ReadonlyArray<string>;
    usageLimitScope?: "model";
  },
  status: "running" | "failed" = "failed",
): OrchestrationV2DomainEvent {
  return {
    id: EventId.make(`event-${failure.class}-${status}`),
    type: "turn-item.updated",
    threadId,
    runId,
    providerInstanceId: instanceId,
    occurredAt: at,
    payload: {
      id: TurnItemId.make("item-error"),
      threadId,
      runId,
      nodeId: null,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 3,
      status,
      title: "Usage limit reached",
      startedAt: at,
      completedAt: at,
      updatedAt: at,
      type: "error",
      failure: {
        class: failure.class,
        message: failure.message ?? "  You've hit your limit\n  · resets 5:40pm ",
        code: failure.code ?? null,
        retryable: null,
        ...(failure.usageLimitScope ? { usageLimitScope: failure.usageLimitScope } : {}),
        ...(failure.resetAt ? { resetAt: failure.resetAt } : {}),
        ...(failure.usageLimitWindowIds === undefined
          ? {}
          : { usageLimitWindowIds: failure.usageLimitWindowIds }),
      },
    },
  } as unknown as OrchestrationV2DomainEvent;
}

function runUpdated(
  status: "running" | "completed" | "failed" | "interrupted",
  model = "gemini-3.1-pro",
): OrchestrationV2DomainEvent {
  return {
    id: EventId.make(`event-run-${status}`),
    type: "run.updated",
    threadId,
    runId,
    occurredAt: at,
    payload: {
      id: runId,
      threadId,
      providerInstanceId: instanceId,
      modelSelection: { instanceId, model },
      status,
    },
  } as unknown as OrchestrationV2DomainEvent;
}

it.effect("keeps processing provider health after one failed run lookup", () =>
  Effect.gen(function* () {
    const done = yield* Deferred.make<void>();
    const limit = errorItem({
      class: "usage_limit",
      message: "Rate limit reached",
      usageLimitWindowIds: ["model-window"],
    });
    const next = errorItem({ class: "authentication_error", message: "Please sign in" });
    const modelLimit = errorItem({
      class: "usage_limit",
      code: "-32010",
      message: "Rate limit exceeded for model model-b.",
      usageLimitScope: "model",
    });
    const outputRunId = RunId.make("run-streaming");
    const output = {
      ...limit,
      runId: outputRunId,
      payload: {
        ...limit.payload,
        runId: outputRunId,
        type: "assistant_message",
        status: "running",
        text: "Output",
      },
    } as OrchestrationV2DomainEvent;
    const provider: ServerProvider = {
      instanceId,
      driver: ProviderDriverKind.make("claudeAgent"),
      enabled: true,
      installed: true,
      version: null,
      status: "ready",
      auth: { status: "authenticated" },
      checkedAt: DateTime.formatIso(at),
      models: [],
      slashCommands: [],
      skills: [],
      usageLimits: {
        checkedAt: DateTime.formatIso(at),
        windows: [
          {
            id: "model-window",
            kind: "session",
            label: "Model window",
            modelIds: ["model-a"],
            usedPercent: 100,
          },
        ],
      },
    };
    const failures: ServerProviderRecentFailure[] = [];
    const reads: ThreadId[] = [];
    const dependencies = Layer.mergeAll(
      Layer.mock(Orchestrator.OrchestratorV2)({
        streamDomainEvents: Stream.fromIterable([
          output,
          limit,
          limit,
          next,
          runUpdated("running", "model-b"),
          modelLimit,
        ]).pipe(Stream.ensuring(Deferred.succeed(done, undefined))),
        getThreadRecords: (id) =>
          Effect.sync(() => reads.push(id)).pipe(
            Effect.andThen(
              Effect.fail(new Orchestrator.OrchestratorProjectionError({ threadId: id })),
            ),
          ),
      }),
      Layer.mock(ProviderRegistry)({
        getProviders: Effect.succeed([provider]),
        recordModelHealthEvent: () => Effect.void,
        setProviderRecentFailure: ({ failure }) =>
          Effect.sync(() => {
            if (failure) failures.push(failure);
          }),
      }),
    );
    yield* Layer.build(healthLayer.pipe(Layer.provide(dependencies)));
    yield* Deferred.await(done);
    expect(reads).toEqual([threadId]);
    expect(failures.map(({ kind }) => kind)).toEqual([
      "usage_limit",
      "usage_limit",
      "authentication_error",
      "usage_limit",
    ]);
    expect(failures.map(({ modelIds }) => modelIds)).toEqual([
      ["model-a"],
      ["model-a"],
      undefined,
      ["model-b"],
    ]);
  }),
);

it("lets one output item per run through at a time, and the first after any error", () => {
  let now = 0;
  const passes = makeHealthEventFilter(() => now);
  const output = (run: string): OrchestrationV2DomainEvent => ({
    ...errorItem({ class: "usage_limit" }),
    type: "turn-item.updated",
    runId: RunId.make(run),
    payload: {
      ...errorItem({ class: "usage_limit" }).payload,
      type: "assistant_message",
      status: "running",
      text: "working...",
    } as never,
  });
  expect([passes(output("a")), passes(output("a")), passes(output("b"))]).toEqual([
    true,
    false,
    true,
  ]);
  now = 2_000;
  expect([passes(output("a")), passes(output("a"))]).toEqual([true, false]);
  expect(passes(errorItem({ class: "billing_error" }))).toBe(true);
  expect(passes(output("a"))).toBe(true);
});

it.effect(
  "skips setProviderRecentFailure clears on streaming output when provider has no recentFailure",
  () =>
    Effect.gen(function* () {
      const done = yield* Deferred.make<void>();
      const calls: Array<{ readonly failure: ServerProviderRecentFailure | null }> = [];
      let currentProvider: ServerProvider = {
        instanceId,
        driver: ProviderDriverKind.make("claudeAgent"),
        enabled: true,
        installed: true,
        version: null,
        status: "ready",
        auth: { status: "authenticated" },
        checkedAt: DateTime.formatIso(at),
        models: [],
        slashCommands: [],
        skills: [],
      };
      const streamOutput: OrchestrationV2DomainEvent = {
        ...errorItem({ class: "usage_limit" }),
        type: "turn-item.updated",
        payload: {
          ...errorItem({ class: "usage_limit" }).payload,
          type: "assistant_message",
          status: "running",
          text: "working...",
        } as never,
      };
      const dependencies = Layer.mergeAll(
        Layer.mock(Orchestrator.OrchestratorV2)({
          streamDomainEvents: Stream.fromIterable([
            streamOutput,
            streamOutput,
            streamOutput,
            errorItem({ class: "authentication_error" }),
            streamOutput,
            streamOutput,
          ]).pipe(Stream.ensuring(Deferred.succeed(done, undefined))),
        }),
        Layer.mock(ProviderRegistry)({
          getProviders: Effect.sync(() => [currentProvider]),
          recordModelHealthEvent: () => Effect.void,
          setProviderRecentFailure: ({ failure }) =>
            Effect.sync(() => {
              calls.push({ failure });
              if (failure === null) {
                const { recentFailure: _cleared, ...rest } = currentProvider;
                currentProvider = rest;
              } else {
                currentProvider = { ...currentProvider, recentFailure: failure };
              }
            }),
        }),
      );
      yield* Layer.build(healthLayer.pipe(Layer.provide(dependencies)));
      yield* Deferred.await(done);
      // 3 initial streaming chunks skipped (no failure to clear), 1 auth failure recorded,
      // 1 clear on next chunk, 1 subsequent chunk skipped.
      expect(calls.map((c) => c.failure?.kind ?? null)).toEqual(["authentication_error", null]);
    }),
);

// With many chats on one account, others still write their answers and run their commands when
// one of them is told that the limit is reached.
it.effect("only work that began after a failure shows that it is over", () =>
  Effect.gen(function* () {
    const done = yield* Deferred.make<void>();
    // The kind of each failure marked, and the run whose work cleared it.
    const calls: Array<string | undefined> = [];
    let recorded: string | undefined;
    let provider = {
      instanceId,
      driver: ProviderDriverKind.make("claudeAgent"),
      enabled: true,
      models: [],
    } as unknown as ServerProvider;
    const began = (seconds: number) => DateTime.add(at, { seconds });
    const work = (type: string, startedAt: DateTime.Utc, run: string) =>
      ({
        ...errorItem({ class: "usage_limit" }),
        runId: RunId.make(run),
        payload: {
          ...errorItem({ class: "usage_limit" }).payload,
          runId: RunId.make(run),
          type,
          status: "running",
          text: "working...",
          startedAt,
        },
      }) as unknown as OrchestrationV2DomainEvent;
    const completed = runUpdated("completed");
    const dependencies = Layer.mergeAll(
      Layer.mock(Orchestrator.OrchestratorV2)({
        streamDomainEvents: Stream.fromIterable([
          runUpdated("running"),
          errorItem({ class: "usage_limit" }),
          work("command_execution", began(-600), "a"),
          work("assistant_message", began(-3), "b"),
          { ...completed, payload: { ...completed.payload, startedAt: began(-600) } } as never,
          work("reasoning", began(2), "c"),
        ]).pipe(Stream.ensuring(Deferred.succeed(done, undefined))),
      }),
      Layer.mock(ProviderRegistry)({
        getProviders: Effect.sync(() => [provider]),
        recordModelHealthEvent: (event) => Effect.sync(() => void (recorded = event.runId)),
        setModelUnavailable: () => Effect.void,
        setProviderRecentFailure: ({ failure }) =>
          Effect.sync(() => {
            calls.push(failure?.kind ?? recorded);
            const { recentFailure: _before, ...rest } = provider;
            provider = failure === null ? rest : { ...rest, recentFailure: failure };
          }),
      }),
    );
    yield* Layer.build(healthLayer.pipe(Layer.provide(dependencies)));
    yield* Deferred.await(done);
    expect(calls).toEqual(["usage_limit", "c"]);
  }),
);

describe("providerHealthUpdate", () => {
  it.each([
    ["billing_error", "Budget exhausted.", "2026-11-04T02:00:00.000Z"],
    ["subscription_error", "Model not in plan.", "2026-11-04T02:00:00.000Z"],
    ["authentication_error", "Signed out.", "2026-11-03T21:00:00.000Z"],
    ["permission_error", "Permission denied.", "2026-11-03T21:00:00.000Z"],
  ] as const)("quarantines %s only until recheck or a completed run", (kind, reason, resetAt) => {
    const update = providerHealthUpdate(
      errorItem({ class: kind, ...(kind === "billing_error" ? { resetAt } : {}) }),
    );
    expect(update?.instanceId).toBe(instanceId);
    expect(update?.failure?.kind).toBe(kind);
    expect(update?.failure?.message).toContain(reason);
    expect(update?.failure?.resetAt).toBe(resetAt);
    const snapshot = { recentFailure: update!.failure! };
    expect(activeProviderFailure(snapshot, Date.parse(resetAt) - 1)).not.toBeNull();
    expect(activeProviderFailure(snapshot, Date.parse(resetAt))).toBeNull();
    expect(providerHealthUpdate(errorItem({ class: kind }, "running"))).toBeNull();
    expect(providerHealthUpdate(runUpdated("completed"))?.failure).toBeNull();
  });

  it("a model the account cannot use says nothing about the account", () => {
    const failure = makeProviderFailure({
      class: "provider_error",
      code: "modelNotFound",
      message: "The model `gpt-9` does not exist or you do not have access to it.",
    });
    expect(
      providerHealthUpdate(errorItem({ class: failure.class, message: failure.message })),
    ).toBeNull();
  });

  describe("a failure about some models only", () => {
    const providerOf = (driver: string, slugs: ReadonlyArray<string>) =>
      ({
        instanceId,
        driver: ProviderDriverKind.make(driver),
        models: slugs.map((slug) => ({ slug, name: slug, isCustom: false, capabilities: null })),
      }) as unknown as ServerProvider;
    const makers = ["deepseek/chat", "deepseek/reasoner", "openrouter/qwen/coder"];
    const refused = { class: "authentication_error", message: "Invalid API key" } as const;

    it.each([
      ["a refused key", refused],
      ["an empty balance", { class: "provider_error", message: "Insufficient balance" }],
      ["a rate limit", { class: "usage_limit", message: "Too many requests" }],
    ] as const)("leaves a program's other makers working after %s", (_name, failure) => {
      const update = providerHealthUpdate(errorItem(failure), {
        provider: providerOf("opencode", makers),
        model: "deepseek/chat",
      });
      expect(failureModels(update!.failure!)).toEqual(["deepseek/chat", "deepseek/reasoner"]);
      const snapshot = { recentFailure: update!.failure! };
      const now = DateTime.toEpochMillis(at);
      expect(activeProviderFailure(snapshot, now, "deepseek/reasoner")).not.toBeNull();
      expect(activeProviderFailure(snapshot, now, "openrouter/qwen/coder")).toBeNull();
      expect(activeProviderFailure(snapshot, now)).toBeNull();
    });

    it("names the maker whose key was refused, and asks for another key", () => {
      const provider = providerOf("opencode", makers);
      const named = {
        ...provider,
        models: provider.models.map((model) => ({ ...model, subProvider: "DeepSeek" })),
      };
      for (const [from, maker] of [
        [provider, "deepseek"],
        [named, "DeepSeek"],
      ] as const)
        expect(
          providerHealthUpdate(errorItem(refused), { provider: from, model: "deepseek/chat" })
            ?.failure,
        ).toMatchObject({ keyRefused: true, message: `${maker}: API key refused. Replace it.` });
      // A sign-in that ended is not a refused key.
      expect(
        providerHealthUpdate(errorItem({ class: "authentication_error", message: "Unauthorized" }))
          ?.failure,
      ).not.toHaveProperty("keyRefused");
    });

    it("stops the whole program when all its models share the key", () => {
      for (const provider of [
        providerOf("opencode", ["deepseek/chat", "deepseek/reasoner"]),
        // A slash in another program's model id names no key of its own.
        providerOf("cursor", makers),
      ])
        expect(
          failureModels(
            providerHealthUpdate(errorItem(refused), { provider, model: "deepseek/chat" })!
              .failure!,
          ),
        ).toBeUndefined();
    });

    it("keeps the account for its other models when the plan lacks one", () => {
      const context = { provider: providerOf("codex", ["gpt-a", "gpt-b"]), model: "gpt-a" };
      expect(
        providerHealthUpdate(
          errorItem({
            class: "subscription_error",
            message: "The 'gpt-a' model is not supported when using Codex with a ChatGPT account.",
          }),
          context,
        )?.failure?.onlyModels,
      ).toEqual(["gpt-a"]);
      // No plan at all says nothing about a model.
      expect(
        providerHealthUpdate(
          errorItem({ class: "subscription_error", message: "Paid plan required." }),
          context,
        )?.failure,
      ).not.toHaveProperty("onlyModels");
    });
  });

  it("uses a reported billing reset and bounds failures with no reset", () => {
    const resetAt = "2026-12-01T00:00:00.000Z";
    expect(
      providerHealthUpdate(errorItem({ class: "billing_error", resetAt }))?.failure?.resetAt,
    ).toBe(resetAt);
    expect(providerHealthUpdate(errorItem({ class: "usage_limit" }))?.failure?.resetAt).toBe(
      "2026-11-03T20:05:00.000Z",
    );
    expect(providerHealthUpdate(errorItem({ class: "provider_error" }))?.failure?.resetAt).toBe(
      "2026-11-03T20:05:00.000Z",
    );
  });
  it.each([undefined, "2026-11-03T19:59:59.000Z"])(
    "expires an unconfirmed limit without telling the picker it resets in five minutes (%s)",
    (resetAt) => {
      const update = providerHealthUpdate(
        errorItem({
          class: "usage_limit",
          message: "Too many requests",
          ...(resetAt ? { resetAt } : {}),
        }),
      );
      const snapshot = { recentFailure: update!.failure! };
      const now = DateTime.toEpochMillis(at);
      expect(providerHealthNotice(snapshot, now)?.title).toBe("At its usage limit");
      expect(providerHealthNotice(snapshot, now + 5 * 60_000)).toBeNull();
    },
  );

  it("marks a provider whose run hit a usage limit, with its reset", () => {
    expect(
      providerHealthUpdate(
        errorItem({ class: "usage_limit", resetAt: "2026-11-03T22:40:00.000Z" }),
      ),
    ).toEqual({
      instanceId,
      failure: {
        kind: "usage_limit",
        message: "You've hit your limit · resets 5:40pm",
        occurredAt: "2026-11-03T20:00:00.000Z",
        resetAt: "2026-11-03T22:40:00.000Z",
      },
    });
  });

  it.each([
    ["2026-11-03T20:00:00Z", "11-04 02:30:00 UTC", "2026-11-04T02:30:00.000Z"],
    ["2026-12-31T23:00:00Z", "01-01 01:30:00 UTC", "2027-01-01T01:30:00.000Z"],
    ["2027-01-01T01:00:00Z", "12-31 23:30:00 UTC", "2027-01-01T01:05:00.000Z"],
    ["2026-02-28T20:00:00Z", "02-30 22:00:00 UTC", "2026-02-28T20:05:00.000Z"],
    ["2026-11-03T20:00:00Z", "11-04 02:30:00", "2026-11-03T20:05:00.000Z"],
  ])("reads the provider's yearless UTC quota reset %s / %s", (occurredAt, reset, expected) => {
    const update = providerHealthUpdate({
      ...errorItem({
        class: "provider_error",
        code: "-32603",
        message: `Quota exhausted: Your token quota is exhausted. The quota will reset at ${reset}. Please retry after the reset.`,
      }),
      providerInstanceId: ProviderInstanceId.make("acpRegistry_qwen_code"),
      occurredAt: DateTime.makeUnsafe(occurredAt),
    });
    expect(update?.failure).toMatchObject({ kind: "usage_limit", resetAt: expected });
  });

  it("marks a provider error and clears on the next completed run", () => {
    expect(providerHealthUpdate(errorItem({ class: "provider_error" }))?.failure?.kind).toBe(
      "provider_error",
    );
    expect(providerHealthUpdate(runUpdated("completed"))).toEqual({
      instanceId,
      failure: null,
      preserveOutOfCredit: true,
    });
  });

  it("ignores retries in progress, other failure classes and runs that did not complete", () => {
    expect(providerHealthUpdate(errorItem({ class: "usage_limit" }, "running"))).toBeNull();
    expect(providerHealthUpdate(errorItem({ class: "transport_error" }))).toBeNull();
    expect(providerHealthUpdate(runUpdated("failed"))).toBeNull();
    expect(providerHealthUpdate(runUpdated("interrupted"))).toBeNull();
  });
});

// These are the API strings/codes in the adapter failure fixtures, plus Muse's observed refusal.
describe("out-of-credit classification", () => {
  it.each([
    ["Muse", "Budget exhausted. Add credits or raise the spending limit.", null],
    ["Claude", "Your credit balance is too low to access the Anthropic API.", "400"],
    ["API 402", "Payment Required", "402"],
    ["OpenCode", "Insufficient credits", "APIError"],
    ["Grok", "You have exhausted your credits", null],
    ["Grok", "Your spending limit has been reached", null],
    ["Grok", "You have exceeded your budget", null],
    ["ACP/Vibe", "Error response 402: Payment Required", "-32603"],
    ["ACP/Vibe", "Your monthly spending limit has been reached", "-32603"],
    ["ACP/Kimi", "Insufficient balance. Please recharge your account.", "-32603"],
  ])("remembers %s's refusal without inventing a reset", (_harness, message, code) => {
    const update = providerHealthUpdate(
      errorItem({ class: "provider_error", message: message!, ...(code ? { code } : {}) }),
    );
    expect(update?.failure).toMatchObject({ outOfCredit: true, message });
    expect(update?.failure?.resetAt).toBeUndefined();
    expect(
      activeProviderFailure({ recentFailure: update!.failure! }, Date.parse("2030-01-01")),
    ).not.toBeNull();
  });
  it.each([
    ["Insufficient credits", "usage_limit", undefined],
    ["Too many requests", "usage_limit", "2026-11-03T22:40:00.000Z"],
    ["Quota exhausted", "usage_limit", "2026-11-03T22:40:00.000Z"],
    ["Internal error", "provider_error", undefined],
    ["Claude stopped: the turn's token budget was exhausted.", "provider_error", undefined],
    ["disk quota exhausted", "provider_error", undefined],
    ["Grok usage limit reached. Try again later.", "usage_limit", undefined],
  ] as const)("does not remember %s as exhausted credit", (message, kind, resetAt) => {
    expect(
      providerHealthUpdate(errorItem({ class: kind, message, ...(resetAt ? { resetAt } : {}) }))
        ?.failure?.outOfCredit,
    ).not.toBe(true);
  });
  it("stores a single short line", () => {
    const message = `Budget exhausted.\n${"x".repeat(300)}`;
    const failure = providerHealthUpdate(errorItem({ class: "billing_error", message }))?.failure;
    expect(failure?.message).toHaveLength(160);
    expect(failure?.message).not.toContain("\n");
  });
  it.each(["assistant_message", "reasoning"] as const)(
    "clears on real %s output before completion",
    (type) => {
      const base = errorItem({ class: "provider_error" });
      const event = {
        ...base,
        payload: { ...base.payload, type, status: "running", text: "Model response" },
      } as unknown as OrchestrationV2DomainEvent;
      expect(providerHealthUpdate(event)).toEqual({ instanceId, failure: null });
      expect(
        providerHealthUpdate({
          ...event,
          payload: { ...event.payload, text: "" },
        } as unknown as OrchestrationV2DomainEvent),
      ).toBeNull();
    },
  );
});

it.each(["dynamic_tool", "command_execution", "file_search", "web_search"])(
  "clears when a model responds with %s",
  (type) => {
    const base = errorItem({ class: "provider_error" });
    expect(
      providerHealthUpdate({
        ...base,
        payload: { ...base.payload, type, status: "running" },
      } as unknown as OrchestrationV2DomainEvent),
    ).toEqual({ instanceId, failure: null });
  },
);

it.each([
  ["usage_limit", "409 Token quota is exhausted", "-32603"],
  ["provider_error", "Quota exhausted", "insufficient_quota"],
  ["provider_error", "Resource exhausted. Please try again later.", "provider.rate-limit"],
] as const)("keeps %s %s temporary for balancing", (kind, message, code) => {
  const failure = providerHealthUpdate(errorItem({ class: kind, message, code }))?.failure;
  expect(failure?.kind).toBe("usage_limit");
  expect(failure?.outOfCredit).not.toBe(true);
  expect(failure?.resetAt).toBeDefined();
});

describe("model availability", () => {
  const gone = "Model gemini-3.1-pro has been deprecated.";

  it("records the run's exact instance and model when the provider says it is gone", () => {
    const track = makeModelAvailabilityTracker();
    expect(providerHealthUpdate(errorItem({ class: "provider_error", message: gone }))).toBeNull();
    expect(track(runUpdated("running"))).toBeNull();
    expect(track(errorItem({ class: "provider_error", message: gone }, "running"))).toBeNull();
    expect(track(errorItem({ class: "provider_error", message: gone }))).toEqual({
      instanceId,
      model: "gemini-3.1-pro",
      reason: gone,
    });
    expect(track(runUpdated("completed"))).toEqual({
      instanceId,
      model: "gemini-3.1-pro",
      reason: null,
    });
  });

  it.each([
    ["usage_limit", "Rate limit reached for model gemini-3.1-pro"],
    ["provider_error", "The model is overloaded. Please try again later."],
    ["billing_error", "Insufficient credits for model gemini-3.1-pro"],
    ["authentication_error", "Invalid API key"],
  ] as const)("ignores %s: %s", (failureClass, message) => {
    const track = makeModelAvailabilityTracker();
    track(runUpdated("running"));
    expect(track(errorItem({ class: failureClass, message }))).toBeNull();
  });

  it("marks the selected alias alone when the provider rejects the underlying model ID", () => {
    const track = makeModelAvailabilityTracker();
    const streaks = makeModelFailureTracker();
    const run = runUpdated("running", "mistral-large-4");
    const error = errorItem({
      class: "provider_error",
      code: "-32603",
      message:
        'API error occurred: Status 400. Body: {"object":"error","message":"Invalid model: mistral-large-4-0-8","type":"invalid_model","param":null,"code":"1500","raw_status_code":400}',
    });
    track(run);
    expect(track(error)).toEqual({
      instanceId,
      model: "mistral-large-4",
      reason: "Invalid model: mistral-large-4-0-8",
    });
    expect(providerHealthUpdate(error)).toBeNull();
    streaks.record(run);
    streaks.record(error);
    expect(streaks.snapshot(DateTime.toEpochMillis(at)).size).toBe(0);
    expect(track(runUpdated("completed", "mistral-large-4-0"))).toEqual({
      instanceId,
      model: "mistral-large-4-0",
      reason: null,
    });
  });

  it("says nothing about a run it never saw", () => {
    expect(
      makeModelAvailabilityTracker()(errorItem({ class: "provider_error", message: gone })),
    ).toBeNull();
  });
});
