import * as ApiKeyStore from "./ApiKeyStore.ts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import {
  ApiKeyName,
  ProjectId,
  type OrchestrationV2ServerCommand,
  SecretRef,
  type SecretRequestError,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- Only mkfifo makes a named pipe.
import * as NodeChildProcess from "node:child_process";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Metric from "effect/Metric";
import * as TestClock from "effect/testing/TestClock";
import * as Tracer from "effect/Tracer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ApiKeyVault from "./ApiKeyVault.ts";
import type { SecretCard } from "./SecretCards.ts";
import * as SecretRequests from "./SecretRequests.ts";
import * as Redacted from "effect/Redacted";
import {
  registerThreadLinkAndLineageCheck,
  unregisterThreadLinkAndLineageCheck,
} from "../bots/botsRuntime.ts";

const threadId = ThreadId.make("thread-orchestrator");
const turnItemId = TurnItemId.make("turn-item:secret-request:1");
const projectId = ProjectId.make("project-1");

const layerNoOpenCards = Layer.mock(ProjectionStore.ProjectionStoreV2)({
  getOpenSecretRequests: Effect.succeed([]),
});

/** Runs `body` against the service with an in-memory store and a thread holding one request. */
const withService = <A, E>(
  body: (input: {
    readonly service: SecretRequests.SecretRequests["Service"];
    readonly stored: Map<string, Uint8Array>;
    readonly dispatched: Array<OrchestrationV2ServerCommand>;
    readonly keyOperations: string[];
  }) => Effect.Effect<A, E>,
  options: {
    /** Overrides what the card asks for. */
    readonly card?: Partial<SecretCard>;
    /** A real key store instead of the recording mock. */
    readonly keys?: ApiKeyStore.ApiKeyStore["Service"];
    readonly threadId?: ThreadId;
    readonly delivery?: "file";
    readonly directory?: string;
    readonly runStatus?: string;
    readonly archived?: boolean;
    readonly deleted?: boolean;
    readonly removeFails?: boolean;
    readonly fileSystem?: FileSystem.FileSystem;
    /** The agent's wait closes the card just before the answer's record lands. */
    readonly closedFirst?: boolean;
    /** How many record dispatches fail before one succeeds. */
    readonly failedRecords?: number;
    readonly committedFailures?: number;
    /** Runs before a dispatch commits, or right after with `committed`. */
    readonly onDispatch?: (committed: boolean) => Effect.Effect<void>;
    /** The card cannot be read back after a dispatch, this many times. */
    readonly unreadable?: number;
    readonly apiKey?: boolean;
    readonly access?: boolean;
    readonly settingsWrite?: boolean;
    /** Asks for a credential in parts. */
    readonly fields?: ReadonlyArray<{ readonly label: string }>;
  } = {},
) =>
  Effect.gen(function* () {
    const stored = new Map<string, Uint8Array>();
    const keyOperations: string[] = [];
    const dispatched: Array<OrchestrationV2ServerCommand> = [];
    let secretStatus = "pending";
    let failedRecords = options.failedRecords ?? 0;
    let committedFailures = options.committedFailures ?? 0;
    let unreadable = options.unreadable ?? 0;
    let tried = false;
    let completedAt: DateTime.Utc | null = null;
    const requestThreadId = options.threadId ?? threadId;
    const layerDependencies = Layer.mergeAll(
      NodeCrypto.layer,
      NodeServices.layer,
      options.fileSystem === undefined
        ? Layer.empty
        : Layer.succeed(FileSystem.FileSystem, options.fileSystem),
      Layer.succeed(
        ServerSecretStore.ServerSecretStore,
        ServerSecretStore.ServerSecretStore.of({
          ...(options.directory === undefined ? {} : { directory: options.directory }),
          // Yields like a real file read, so concurrent callers can interleave.
          get: (name) => Effect.yieldNow.pipe(Effect.as(Option.fromNullishOr(stored.get(name)))),
          set: (name, value) => Effect.sync(() => void stored.set(name, value)),
          create: (name, value) =>
            stored.has(name)
              ? Effect.fail(
                  new ServerSecretStore.SecretStorePersistError({
                    resource: name,
                    cause: new PlatformError.PlatformError(
                      new PlatformError.SystemError({
                        _tag: "AlreadyExists",
                        module: "FileSystem",
                        method: "open",
                      }),
                    ),
                  } as never),
                )
              : Effect.sync(() => void stored.set(name, value)),
          getOrCreateRandom: (name, bytes) =>
            Effect.sync(() => {
              const existing = stored.get(name);
              if (existing) return existing;
              const value = new Uint8Array(bytes).fill(7);
              stored.set(name, value);
              return value;
            }),
          remove: (name) =>
            options.removeFails
              ? Effect.fail(
                  new ServerSecretStore.SecretStorePersistError({
                    resource: name,
                    cause: new Error("read-only"),
                  }),
                )
              : Effect.sync(() => void stored.delete(name)),
        }),
      ),
      layerNoOpenCards,
      Layer.mock(ThreadManagementService.ThreadManagementService)({
        getThreadRecords: () => {
          if (tried && unreadable > 0) {
            unreadable -= 1;
            return Effect.fail(new Error("projection unavailable") as never);
          }
          return Effect.succeed({
            thread: {
              projectId,
              title: "Sample chat",
              archivedAt: options.archived ? DateTime.makeUnsafe(0) : null,
              deletedAt: options.deleted ? DateTime.makeUnsafe(0) : null,
            },
            runs: [{ id: "run-1", status: options.runStatus ?? "running" }],
            turnItems: [
              {
                id: turnItemId,
                threadId: requestThreadId,
                runId: "run-1",
                nodeId: "node-root",
                type: "secret_request",
                label: "GitHub token",
                reason: "Used as GH_TOKEN.",
                ...(options.apiKey
                  ? { apiKey: { name: "FAKE_API_KEY", provider: "OPENROUTER_API_KEY" } }
                  : {}),
                ...(options.access
                  ? {
                      apiKey: {
                        name: "OPENAI_API_KEY",
                        access: {
                          chat: { id: threadId, title: "Tests", device: "Mac" },
                          keys: [
                            {
                              id: "test",
                              title: "OpenAI",
                              savedAs: "TEST_API_KEY",
                              name: "OPENAI_API_KEY",
                              variable: "OPENAI_API_KEY",
                              endpoint: "https://api.openai.com",
                              once: false,
                            },
                          ],
                        },
                      },
                    }
                  : {}),
                ...(options.delivery === undefined ? {} : { delivery: options.delivery }),
                ...(options.fields === undefined ? {} : { fields: options.fields }),
                ...options.card,
                secretStatus,
                completedAt,
              },
            ],
          } as never);
        },
        dispatch: (command) => {
          tried = true;
          if (command.type === "secret_request.record" && failedRecords > 0) {
            failedRecords -= 1;
            return Effect.fail(new Error("orchestrator unavailable") as never);
          }
          const hook = (committed: boolean) => options.onDispatch?.(committed) ?? Effect.void;
          return Effect.gen(function* () {
            yield* hook(false);
            dispatched.push(command);
            if (secretStatus === "pending") completedAt = yield* DateTime.now;
            // Like the orchestrator, a card that is no longer pending keeps its answer.
            if (options.closedFirst && command.type === "secret_request.record") {
              secretStatus = "cancelled";
            } else if (command.type === "secret_request.record" && secretStatus === "pending") {
              secretStatus = command.secretStatus;
            }
            yield* hook(true);
            return {} as never;
          }).pipe(
            Effect.flatMap((result) => {
              if (committedFailures > 0) {
                committedFailures--;
                return Effect.fail(new Error("fake post-commit failure") as never);
              }
              return Effect.succeed(result);
            }),
          );
        },
      }),
    );
    return yield* Effect.gen(function* () {
      const service = yield* SecretRequests.SecretRequests;
      return yield* body({
        service: {
          ...service,
          answer: (input, settingsWrite = options.settingsWrite ?? true) =>
            service.answer(input, settingsWrite),
        },
        stored,
        dispatched,
        keyOperations,
      });
    }).pipe(
      Effect.provide(
        SecretRequests.layer.pipe(
          Layer.provide(
            options.keys
              ? Layer.succeed(ApiKeyStore.ApiKeyStore, options.keys)
              : Layer.mock(ApiKeyStore.ApiKeyStore)({
                  ...(options.access
                    ? {
                        peer: { machine: "Mac" } as never,
                        projectCommands: {
                          approve: () =>
                            Effect.sync(() => {
                              keyOperations.push("allow");
                              return "approval-1";
                            }),
                          revoke: (id: string) =>
                            Effect.sync(() => void keyOperations.push("revoke:" + id)),
                        } as never,
                      }
                    : {
                        projectCommands: {
                          machine: "Mac",
                          approveSaved: (chat: { title: string }, id: string) =>
                            Effect.suspend(() => {
                              keyOperations.push(`allow-saved:${id}:${chat.title}`);
                              return Effect.fail("not essential");
                            }),
                        } as never,
                      }),
                  list: () =>
                    Effect.sync(() => {
                      const id = keyOperations
                        .find((operation) => operation.startsWith("save:"))
                        ?.slice(5);
                      return id === undefined
                        ? []
                        : [
                            {
                              id,
                              name: ApiKeyName.make("FAKE_API_KEY"),
                              label: "Test",
                              scope: "all" as const,
                              threadId: null,
                              createdAt: 0,
                              expiresAt: 10_000,
                            },
                          ];
                    }),
                  save: (input) =>
                    Effect.sync(() => {
                      keyOperations.push(`save:${input.requestId}`);
                      assert.equal(input.name, "FAKE_API_KEY");
                      // The provider comes from the server's own card, never the answer.
                      assert.equal(input.provider, "OPENROUTER_API_KEY");
                      assert.equal(input.scope, "all");
                      assert.equal(input.expiresAt, 10_000);
                      return {
                        id: input.requestId!,
                        name: input.name,
                        label: input.label,
                        scope: input.scope,
                        threadId: null,
                        createdAt: 0,
                        expiresAt: input.expiresAt,
                      };
                    }),
                  // Like the real store, removing a key that is not there does nothing.
                  remove: (id) =>
                    Effect.sync(() => {
                      if (keyOperations.findLast((op) => op.endsWith(id)) === `save:${id}`)
                        keyOperations.push(`remove:${id}`);
                    }),
                  finalize: (id) =>
                    Effect.sync(() => {
                      const first = !keyOperations.includes(`finalize:${id}`);
                      keyOperations.push(`finalize:${id}`);
                      return first;
                    }),
                }),
          ),
          Layer.provide(layerDependencies),
        ),
      ),
    );
  });

type Service = SecretRequests.SecretRequests["Service"];
const refOf = (service: Service, part = 0, thread = threadId) =>
  service
    .collect({ threadId: thread, turnItemId, delivery: "secretRef" })
    .pipe(Effect.map((saved) => ("refs" in saved ? saved.refs[part]! : assert.fail("no refs"))));
const filesOf = (service: Service) =>
  service
    .collect({ threadId, turnItemId, delivery: "file" })
    .pipe(Effect.map((saved) => ("files" in saved ? saved : assert.fail("no files"))));
const assertGone = (service: Service) =>
  Effect.forEach(["secretRef", "file"] as const, (delivery) =>
    service.collect({ threadId, turnItemId, delivery }).pipe(
      Effect.flip,
      Effect.map((error) => assert.equal(error.reason, "value_gone")),
    ),
  );
const fileOf = (service: Service, part = 0) =>
  filesOf(service).pipe(Effect.map(({ files }) => files[part]!));

/** The secret values in the store, leaving out the server's own salt. */
const valuesOf = (stored: Map<string, Uint8Array>) =>
  Array.from(stored.entries())
    .filter(([name]) => name !== "secret-request-salt")
    .map(([, bytes]) => new TextDecoder().decode(bytes));

it.effect.each([
  ["approves once without a secret", {}, null, ["allow"]],
  ["rejects a non-owner", { settingsWrite: false }, "settings_write_required", []],
  [
    "revokes if the user already closed the request",
    { closedFirst: true },
    "already_answered",
    ["allow", "revoke:approval-1"],
  ],
  [
    "rolls back after a failed receipt",
    { failedRecords: 1 },
    "record_failed",
    ["allow", "revoke:approval-1"],
  ],
  [
    "recognizes a committed answer after a lost response",
    { committedFailures: 1 },
    null,
    ["allow"],
  ],
] as const)("key access card %s", ([, opts, status, operations]) =>
  withService(
    ({ service, keyOperations, stored }) =>
      Effect.gen(function* () {
        const result = yield* service
          .answer({ threadId, turnItemId, answer: { type: "approve-project", scope: "chat" } })
          .pipe(Effect.result);
        assert.equal(result._tag === "Failure" ? result.failure.reason : null, status);
        assert.deepStrictEqual(keyOperations, [...operations]);
        assert.deepStrictEqual(valuesOf(stored), []);
      }),
    { access: true, ...opts },
  ),
);

it.effect("a saved answer becomes a one-use ref, and the thread only learns it was saved", () =>
  withService(({ service, stored, dispatched }) =>
    Effect.gen(function* () {
      yield* service.answer({
        threadId,
        turnItemId,
        answer: { type: "save", secret: "ghp_secret" },
      });
      assert.equal(dispatched.length, 1);
      assert.include(dispatched[0] as object, {
        type: "secret_request.record",
        secretStatus: "saved",
      });
      assert.notInclude(JSON.stringify(dispatched), "ghp_secret");
      assert.include(dispatched[0] as object, {
        answerNoticeSummary: 'The user saved "GitHub token".',
      });

      const ref = yield* refOf(service);
      assert.equal(yield* service.consume({ ref, projectId }), "ghp_secret");
      // Used once: the value is gone from the store and the ref fails.
      assert.isFalse(valuesOf(stored).some((value) => value.includes("ghp_secret")));
      const again = yield* service.consume({ ref, projectId }).pipe(Effect.flip);
      assert.include(again.message, "already used");
    }),
  ),
);

it.effect("two concurrent uses of one ref hand the value out once", () =>
  withService(({ service }) =>
    Effect.gen(function* () {
      yield* service.answer({
        threadId,
        turnItemId,
        answer: { type: "save", secret: "ghp_secret" },
      });
      const ref = yield* refOf(service);
      const results = yield* Effect.all(
        [service.consume({ ref, projectId }), service.consume({ ref, projectId })].map(
          Effect.result,
        ),
        { concurrency: "unbounded" },
      );
      assert.deepEqual(results.map((result) => result._tag).toSorted(), ["Failure", "Success"]);
    }),
  ),
);

it.effect("a save that loses to the card closing deletes the value and says so", () =>
  withService(
    ({ service, stored }) =>
      Effect.gen(function* () {
        const error = yield* service
          .answer({ threadId, turnItemId, answer: { type: "save", secret: "ghp_secret" } })
          .pipe(Effect.flip);
        assert.equal(error.reason, "already_answered");
        assert.isFalse(valuesOf(stored).some((value) => value.includes("ghp_secret")));
      }),
    { closedFirst: true },
  ),
);

it.effect("a save whose record failed can be saved again", () =>
  withService(
    ({ service }) =>
      Effect.gen(function* () {
        const failed = yield* service
          .answer({ threadId, turnItemId, answer: { type: "save", secret: "ghp_secret" } })
          .pipe(Effect.flip);
        assert.equal(failed.reason, "record_failed");
        yield* service.answer({
          threadId,
          turnItemId,
          answer: { type: "save", secret: "ghp_secret" },
        });
        const ref = yield* refOf(service);
        assert.equal(yield* service.consume({ ref, projectId }), "ghp_secret");
      }),
    { failedRecords: 1 },
  ),
);

it.effect("a save whose record and cleanup both failed is finished by saving again", () =>
  withService(
    ({ service }) =>
      Effect.gen(function* () {
        yield* service
          .answer({ threadId, turnItemId, answer: { type: "save", secret: "ghp_secret" } })
          .pipe(Effect.flip);
        yield* service.answer({
          threadId,
          turnItemId,
          answer: { type: "save", secret: "ghp_secret" },
        });
        assert.match(yield* refOf(service), /^secret-ref:/);
      }),
    { failedRecords: 1, removeFails: true },
  ),
);

it.effect("a ref only works in the project it was entered for", () =>
  withService(({ service }) =>
    Effect.gen(function* () {
      yield* service.answer({
        threadId,
        turnItemId,
        answer: { type: "save", secret: "ghp_secret" },
      });
      const ref = yield* refOf(service);
      const elsewhere = yield* service
        .consume({ ref, projectId: ProjectId.make("project-other") })
        .pipe(Effect.flip);
      assert.include(elsewhere.message, "does not exist");
      // A failed attempt from another project does not burn the ref.
      assert.equal(yield* service.consume({ ref, projectId }), "ghp_secret");
    }),
  ),
);

it.effect("declining stores nothing, and a request is answered once", () =>
  withService(({ service, stored, dispatched }) =>
    Effect.gen(function* () {
      yield* service.answer({ threadId, turnItemId, answer: { type: "decline" } });
      assert.deepEqual(valuesOf(stored), []);
      assert.equal((yield* refOf(service).pipe(Effect.flip)).reason, "not_found");
      const late = yield* service
        .answer({ threadId, turnItemId, answer: { type: "save", secret: "ghp_secret" } })
        .pipe(Effect.flip);
      assert.include(late.message, "already answered");
      assert.equal(dispatched.length, 1);
      assert.deepEqual(valuesOf(stored), []);
    }),
  ),
);

it.effect("traces and counts a saved answer without ever recording the value", () =>
  Effect.gen(function* () {
    const spans: Array<Tracer.NativeSpan> = [];
    const tracer = Tracer.make({
      span: (options) => {
        const span = new Tracer.NativeSpan(options);
        spans.push(span);
        return span;
      },
    });
    const counted = Metric.snapshot.pipe(
      Effect.map((snapshots) => {
        const found = snapshots.find(
          (snapshot) =>
            snapshot.id === "t3_secret_refs_consumed_total" &&
            snapshot.attributes?.result === "used",
        );
        return found?.type === "Counter" ? Number(found.state.count) : 0;
      }),
    );
    const before = yield* counted;
    yield* withService(({ service }) =>
      Effect.gen(function* () {
        yield* service.answer({
          threadId,
          turnItemId,
          answer: { type: "save", secret: "ghp_secret" },
        });
        const ref = yield* refOf(service);
        yield* service.consume({ ref, projectId });
      }),
    ).pipe(Effect.withTracer(tracer));
    assert.equal((yield* counted) - before, 1);
    const recorded = spans.flatMap((span) => [
      span.name,
      ...Array.from(span.attributes.values(), String),
    ]);
    assert.include(recorded, "SecretRequests.answer");
    assert.include(recorded, "SecretRequests.consume");
    assert.isFalse(recorded.some((value) => value.includes("ghp_secret")));
  }),
);

it.effect("works in threads with long ids, such as a delegated subagent's", () => {
  const delegatedThreadId = ThreadId.make(
    `thread:delegated-task:command%3Amcp%3A${"a".repeat(36)}%3Adelegate-task%3Arelease-notes-v0.2.0-${"b".repeat(40)}`,
  );
  return withService(
    ({ service, stored }) =>
      Effect.gen(function* () {
        yield* service.answer({
          threadId: delegatedThreadId,
          turnItemId,
          answer: { type: "save", secret: "ghp_secret" },
        });
        // Store names never grow with the thread id, so they fit any filesystem.
        assert.isTrue(Array.from(stored.keys()).every((name) => name.length < 100));
        const ref = yield* refOf(service, 0, delegatedThreadId);
        assert.equal(yield* service.consume({ ref, projectId }), "ghp_secret");
      }),
    { threadId: delegatedThreadId },
  );
});

it.effect.each(["save", "decline"] as const)(
  "answers %s after the asking run ended, once",
  (type) =>
    withService(
      ({ service, dispatched }) =>
        Effect.gen(function* () {
          const answer = type === "save" ? { type, secret: "fake-value" } : { type };
          yield* service.answer({ threadId, turnItemId, answer });
          const command = dispatched[0];
          assert.equal(command?.type, "secret_request.record");
          if (command?.type !== "secret_request.record") return;
          assert.include(
            command.answerNotice!,
            type === "save" ? "secretRef: secret-ref:" : 'declined "GitHub token"',
          );
          assert.isFalse(command.answerNotice!.includes("fake-value"));
          assert.equal(
            (yield* service.answer({ threadId, turnItemId, answer }).pipe(Effect.flip)).reason,
            "already_answered",
          );
          assert.lengthOf(dispatched, 1);
        }),
      { runStatus: "completed" },
    ),
);

it.effect.each([{ archived: true }, { deleted: true }])("refuses unavailable chats %o", (options) =>
  withService(
    ({ service, stored, dispatched }) =>
      Effect.gen(function* () {
        const error = yield* service
          .answer({ threadId, turnItemId, answer: { type: "save", secret: "fake-value" } })
          .pipe(Effect.flip);
        assert.equal(error.reason, "thread_unavailable");
        assert.deepEqual(valuesOf(stored), []);
        assert.lengthOf(dispatched, 0);
      }),
    options,
  ),
);

it.effect("drops values nobody used once they expire, and keeps the rest", () =>
  Effect.gen(function* () {
    const store = yield* ServerSecretStore.ServerSecretStore;
    const encode = (savedAt: number) =>
      new TextEncoder().encode(
        `{"projectId":"project-1","value":"ghp_secret","savedAt":${savedAt}}`,
      );
    yield* TestClock.adjust("2 days");
    const now = yield* Clock.currentTimeMillis;
    const stale = `secret-request-${"a".repeat(32)}`;
    const fresh = `secret-request-${"b".repeat(32)}`;
    yield* store.set(stale, encode(now - 25 * 60 * 60 * 1000));
    yield* store.set(fresh, encode(now));
    yield* store.set("unrelated", new Uint8Array([1]));

    // Building the service runs the first sweep.
    yield* Effect.gen(function* () {
      yield* SecretRequests.SecretRequests;
    }).pipe(
      Effect.provide(
        SecretRequests.layer.pipe(
          Layer.provide(
            Layer.mock(ApiKeyStore.ApiKeyStore)({
              save: (input) =>
                Effect.sync(() => {
                  assert.equal(input.name, "FAKE_API_KEY");
                  assert.equal(input.scope, "all");
                  assert.equal(input.expiresAt, 10_000);
                  return {
                    id: "fake-vault-key",
                    name: input.name,
                    label: input.label,
                    scope: input.scope,
                    threadId: null,
                    createdAt: 0,
                    expiresAt: input.expiresAt,
                  };
                }),
              remove: () => Effect.void,
            }),
          ),
          Layer.provide(Layer.mock(ThreadManagementService.ThreadManagementService)({})),
          Layer.provide(layerNoOpenCards),
        ),
      ),
      Effect.scoped,
    );

    assert.isTrue(Option.isNone(yield* store.get(stale)));
    assert.isTrue(Option.isSome(yield* store.get(fresh)));
    assert.isTrue(Option.isSome(yield* store.get("unrelated")));
    assert.isTrue(Option.isSome(yield* store.get("secret-request-salt")));
  }).pipe(
    Effect.provide(
      ServerSecretStore.layer.pipe(
        Layer.provideMerge(
          ServerConfig.layerTest(process.cwd(), { prefix: "t3-secret-requests-" }),
        ),
        Layer.provideMerge(NodeServices.layer),
      ),
    ),
  ),
);

it.effect("a secret whose save was cut off leaves the disk after 24 hours", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const { directory } = yield* ServerSecretStore.ServerSecretStore;
    const cutOff = yield* ServerSecretStore.make.pipe(
      Effect.provideService(FileSystem.FileSystem, { ...fs, rename: () => Effect.interrupt }),
    );
    const names = fs
      .readDirectory(directory!)
      .pipe(Effect.map((all) => all.filter((name) => name.startsWith("secret-request-"))));
    const save = (letter: string, savedAt: number) =>
      Effect.gen(function* () {
        const before = yield* names;
        const secret = new TextEncoder().encode("fake-secret");
        yield* cutOff.set(`secret-request-${letter.repeat(32)}`, secret).pipe(Effect.exit);
        const left = (yield* names).find((name) => !before.includes(name))!;
        const time = DateTime.toDateUtc(DateTime.makeUnsafe(savedAt));
        yield* fs.utimes(`${directory}/${left}`, time, time);
        return left;
      });
    const old = yield* save("a", 0);
    // Another save may still be writing this one.
    const recent = yield* save("b", 2 * SECRET_FILE_TTL_MS);
    yield* TestClock.adjust("2 days");

    // Building the service runs the first sweep.
    yield* Layer.build(
      SecretRequests.layer.pipe(
        Layer.provide(Layer.mock(ApiKeyStore.ApiKeyStore)({})),
        Layer.provide(Layer.mock(ThreadManagementService.ThreadManagementService)({})),
        Layer.provide(layerNoOpenCards),
      ),
    );

    const after = yield* names;
    assert.notInclude(after, old);
    assert.include(after, recent);
  }).pipe(
    Effect.scoped,
    Effect.provide(
      ServerSecretStore.layer.pipe(
        Layer.provideMerge(
          ServerConfig.layerTest(process.cwd(), { prefix: "t3-secret-requests-" }),
        ),
        Layer.provideMerge(NodeServices.layer),
      ),
    ),
  ),
);

it.effect("a sweep that cannot read a value keeps it for its 24 hours", () =>
  Effect.gen(function* () {
    const store = yield* ServerSecretStore.ServerSecretStore;
    const fs = yield* FileSystem.FileSystem;
    yield* TestClock.adjust("2 days");
    const now = yield* Clock.currentTimeMillis;
    const names = {
      fresh: `secret-request-${"a".repeat(32)}`,
      old: `secret-request-${"b".repeat(32)}`,
    };
    for (const [name, savedAt] of [
      [names.fresh, now],
      [names.old, now - 25 * 60 * 60 * 1000],
    ] as const) {
      yield* store.set(
        name,
        new TextEncoder().encode(
          `{"projectId":"project-1","value":"fake-secret","savedAt":${savedAt}}`,
        ),
      );
      const time = DateTime.toDateUtc(DateTime.makeUnsafe(savedAt));
      yield* fs.utimes(`${store.directory}/${name}.bin`, time, time);
    }
    // Every read fails, as when the server has no file handles left.
    const failing = ServerSecretStore.ServerSecretStore.of({
      ...store,
      get: (name) =>
        Effect.fail(
          new ServerSecretStore.SecretStoreReadError({
            resource: name,
            cause: new Error("EMFILE"),
          }),
        ),
    });
    yield* SecretRequests.SecretRequests.pipe(
      Effect.provide(
        SecretRequests.layer.pipe(
          Layer.provide(Layer.succeed(ServerSecretStore.ServerSecretStore, failing)),
          Layer.provide(Layer.mock(ApiKeyStore.ApiKeyStore)({})),
          Layer.provide(Layer.mock(ThreadManagementService.ThreadManagementService)({})),
          Layer.provide(layerNoOpenCards),
        ),
      ),
      Effect.scoped,
    );
    assert.isTrue(Option.isSome(yield* store.get(names.fresh)));
    assert.isTrue(Option.isNone(yield* store.get(names.old)));
  }).pipe(
    Effect.provide(
      ServerSecretStore.layer.pipe(
        Layer.provideMerge(
          ServerConfig.layerTest(process.cwd(), { prefix: "t3-secret-requests-" }),
        ),
        Layer.provideMerge(NodeServices.layer),
      ),
    ),
  ),
);

it.effect("a used value that cannot be deleted is not handed out", () =>
  withService(
    ({ service }) =>
      Effect.gen(function* () {
        yield* service.answer({
          threadId,
          turnItemId,
          answer: { type: "save", secret: "ghp_secret" },
        });
        const ref = yield* refOf(service);
        const failed = yield* service.consume({ ref, projectId }).pipe(Effect.flip);
        assert.include(failed.message, "Could not use");
      }),
    { removeFails: true },
  ),
);

it.effect(
  "API key answers record metadata and status only, and never enter the one-use file store",
  () =>
    withService(
      ({ service, stored, dispatched }) =>
        Effect.gen(function* () {
          yield* service.answer({
            threadId,
            turnItemId,
            answer: {
              type: "save",
              secret: "obviously-fake-api-key",
              scope: "all",
              expiresAt: 10_000,
            },
          });
          assert.equal(dispatched.length, 1);
          assert.include(dispatched[0] as object, { secretStatus: "saved" });
          assert.include(dispatched[0] as object, {
            answerNoticeSummary: "Saved GitHub token · all chats",
          });
          assert.isFalse(JSON.stringify(dispatched).includes("obviously-fake-api-key"));
          assert.lengthOf(valuesOf(stored), 0);
          assert.equal((yield* refOf(service).pipe(Effect.flip)).reason, "not_found");
        }),
      { apiKey: true },
    ),
);

it.effect("a failed API key save removes its key, unless the card cannot be read back", () =>
  Effect.gen(function* () {
    const input = {
      threadId,
      turnItemId,
      answer: {
        type: "save" as const,
        secret: "obviously-fake-api-key",
        scope: "all" as const,
        expiresAt: 10_000,
      },
    };
    const kinds = (operations: string[]) => operations.map((op) => op.split(":")[0]);
    for (const unreadable of [0, 1])
      yield* withService(
        ({ service, dispatched, keyOperations }) =>
          Effect.gen(function* () {
            const failed = yield* service.answer(input).pipe(Effect.flip);
            assert.equal(failed.reason, "record_failed");
            assert.deepEqual(kinds(keyOperations), unreadable ? ["save"] : ["save", "remove"]);
            // Declining clears whatever an earlier answer had to leave.
            yield* service.answer({ threadId, turnItemId, answer: { type: "decline" } });
            assert.deepEqual(kinds(keyOperations), ["save", "remove"]);
            assert.include(dispatched[0] as object, { secretStatus: "declined" });
          }),
        { apiKey: true, failedRecords: 1, unreadable },
      );
  }),
);

const MODAL_FIELDS = [{ label: "Token ID" }, { label: "Token secret" }];

it.effect("a card in parts saves one one-use ref per field, in order, and names each", () =>
  withService(
    ({ service, dispatched }) =>
      Effect.gen(function* () {
        yield* service.answer({
          threadId,
          turnItemId,
          answer: { type: "save", secrets: ["ak-fake-id", "as-fake-secret"] },
        });
        const record = dispatched[0];
        if (record?.type !== "secret_request.record") return assert.fail("no record");
        assert.deepEqual(record.fields, MODAL_FIELDS);
        assert.equal(record.secretStatus, "saved");
        assert.notInclude(JSON.stringify(dispatched), "fake-id");
        assert.notInclude(JSON.stringify(dispatched), "fake-secret");

        const refs = yield* Effect.forEach([0, 1], (part) => refOf(service, part));
        assert.notEqual(refs[0], refs[1]);
        assert.equal(
          record.answerNotice,
          `The user saved "GitHub token". Token ID secretRef: ${refs[0]}. Token secret secretRef: ${refs[1]}\nIt works once, in a tool that takes a secretRef. For commands, call request_secret with clientRequestId "1" and delivery "file".`,
        );
        assert.equal(yield* service.consume({ ref: refs[0]!, projectId }), "ak-fake-id");
        assert.equal(yield* service.consume({ ref: refs[1]!, projectId }), "as-fake-secret");
      }),
    { fields: MODAL_FIELDS },
  ),
);

it.effect("a card in parts is declined from any app but saved only with every part", () =>
  withService(
    ({ service, stored, dispatched }) =>
      Effect.gen(function* () {
        // What an app from before fields sends: one value for the whole card.
        for (const answer of [
          { type: "save" as const, secret: "ak-fake-id" },
          { type: "save" as const, secrets: ["ak-fake-id"] },
        ]) {
          const refused = yield* service.answer({ threadId, turnItemId, answer }).pipe(Effect.flip);
          assert.equal(refused.reason, "load_failed");
        }
        assert.deepEqual(valuesOf(stored), []);
        assert.lengthOf(dispatched, 0);
        yield* service.answer({ threadId, turnItemId, answer: { type: "decline" } });
        assert.include(dispatched[0] as object, {
          secretStatus: "declined",
          answerNotice: 'The user declined "GitHub token".',
        });
      }),
    { fields: MODAL_FIELDS },
  ),
);

const SECRET_FILE_TTL_MS = 24 * 60 * 60 * 1000;

it.effect("a file card in parts writes one private file per field and lists them in order", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "secret-files-test-" });
    yield* withService(
      ({ service, stored, dispatched }) =>
        Effect.gen(function* () {
          yield* service.answer({
            threadId,
            turnItemId,
            answer: { type: "save", secrets: ["ak-fake-id", "as-fake-secret"] },
          });
          const files = yield* Effect.forEach([0, 1], (part) => fileOf(service, part));
          assert.equal(yield* fs.readFileString(files[0]!), "ak-fake-id");
          assert.equal(yield* fs.readFileString(files[1]!), "as-fake-secret");
          assert.deepEqual(valuesOf(stored), []);
          const { deletedAt } = yield* filesOf(service);
          const record = dispatched[0];
          assert.equal(
            record?.type === "secret_request.record" ? record.answerNotice : undefined,
            `The user saved "GitHub token". Token ID file: ${files[0]}. Token secret file: ${files[1]}. Read them inside commands, never print them. They are deleted ${deletedAt}; a key needed longer uses request_api_key.`,
          );
        }),
      { delivery: "file", directory, fields: MODAL_FIELDS },
    );
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "a restricted caller cannot answer a private request with a file or a secret reference",
  () =>
    Effect.gen(function* () {
      for (const file of [false, true]) {
        yield* withService(
          ({ service, stored, dispatched }) =>
            Effect.gen(function* () {
              const failed = yield* service
                .answer({ threadId, turnItemId, answer: { type: "save", secret: "fixture-only" } })
                .pipe(Effect.flip);
              assert.equal(failed.reason, "settings_write_required");
              assert.deepEqual(valuesOf(stored), []);
              assert.lengthOf(dispatched, 0);
            }),
          { settingsWrite: false, ...(file ? { delivery: "file" as const } : {}) },
        );
      }
    }),
);
it.effect("a file request moves its value to an owner-only file, once", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "secret-files-test-" });
    const file = yield* withService(
      ({ service, stored, dispatched }) =>
        Effect.gen(function* () {
          yield* service.answer({
            threadId,
            turnItemId,
            answer: { type: "save", secret: "sudo-pass'$(id)" },
          });
          assert.include(dispatched[0] as object, { secretStatus: "saved", delivery: "file" });
          assert.include(dispatched[0] as object, {
            answerNoticeSummary: 'The user saved "GitHub token".',
          });
          assert.notInclude(JSON.stringify(dispatched), "sudo-pass'$(id)");
          const file = yield* fileOf(service);
          assert.equal(yield* fs.readFileString(file), "sudo-pass'$(id)");
          assert.deepEqual(valuesOf(stored), []);
          if ((yield* HostProcess.Platform) !== "win32") {
            assert.equal((yield* fs.stat(file)).mode & 0o777, 0o600);
            assert.equal((yield* fs.stat(path.dirname(file))).mode & 0o777, 0o700);
          }
          // A retried request_secret gets the same file; the value is never a ref again.
          assert.equal(yield* fileOf(service), file);
          // The agent is told when the file goes: 24 hours after it was written.
          const written = Option.getOrThrow((yield* fs.stat(file)).mtime).getTime();
          const { deletedAt } = yield* filesOf(service);
          assert.equal(Date.parse(deletedAt), written + 24 * 60 * 60 * 1000);
          const notice = dispatched[0];
          assert.isTrue(
            notice?.type === "secret_request.record" &&
              notice.answerNotice?.includes(`It is deleted ${deletedAt}`),
          );
          const ref = SecretRef.make(`secret-ref:${path.basename(file)}`);
          const reused = yield* service.consume({ ref, projectId }).pipe(Effect.flip);
          assert.equal(reused.reason, "ref_unavailable");
          return file;
        }),
      { delivery: "file", directory },
    );

    const { mtime } = yield* fs.stat(file);
    yield* TestClock.setTime(Option.getOrThrow(mtime).getTime() + SECRET_FILE_TTL_MS);
    yield* withService(() => Effect.void, { directory });
    assert.isTrue(yield* fs.exists(file));
    yield* TestClock.setTime(Option.getOrThrow(mtime).getTime() + SECRET_FILE_TTL_MS + 1);
    yield* withService(() => Effect.void, { directory });
    assert.isFalse(yield* fs.exists(file));
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("a failed file write leaves the card pending and can retry", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "secret-files-test-" });
    const files = path.join(directory, "files");
    yield* fs.writeFileString(files, "block");
    yield* withService(
      ({ service, stored, dispatched }) =>
        Effect.gen(function* () {
          const input = {
            threadId,
            turnItemId,
            answer: { type: "save" as const, secret: "sudo-pass" },
          };
          assert.equal((yield* service.answer(input).pipe(Effect.flip)).reason, "store_failed");
          assert.lengthOf(dispatched, 0);
          // Nothing is left, so a corrected value is the one that counts.
          assert.deepEqual(valuesOf(stored), []);
          yield* fs.remove(files);
          yield* service.answer({ ...input, answer: { type: "save", secret: "right-pass" } });
          const file = yield* fileOf(service);
          assert.equal(yield* fs.readFileString(file), "right-pass");
          const record = dispatched[0];
          assert.isTrue(
            record?.type === "secret_request.record" && record.answerNotice?.includes(file),
          );
        }),
      { delivery: "file", directory },
    );
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("a file write that fails halfway leaves no part of the value on disk", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "secret-files-test-" });
    yield* withService(
      ({ service, stored }) =>
        Effect.gen(function* () {
          const failed = yield* service
            .answer({ threadId, turnItemId, answer: { type: "save", secret: "sudo-pass" } })
            .pipe(Effect.flip);
          assert.equal(failed.reason, "store_failed");
          assert.deepEqual(valuesOf(stored), []);
          assert.deepEqual(yield* fs.readDirectory(path.join(directory, "files")), []);
        }),
      {
        delivery: "file",
        directory,
        fileSystem: {
          ...fs,
          rename: () =>
            Effect.fail(
              PlatformError.systemError({
                _tag: "PermissionDenied",
                module: "FileSystem",
                method: "rename",
              }),
            ),
        },
      },
    );
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("a file is not delivered while its stored copy cannot be removed", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "secret-files-test-" });
    yield* withService(
      ({ service }) =>
        Effect.gen(function* () {
          const input = {
            threadId,
            turnItemId,
            answer: { type: "save" as const, secret: "sudo-pass" },
          };
          const first = yield* service.answer(input).pipe(Effect.flip);
          assert.equal(first.reason, "consume_failed");
          // A retry will not hand one out either, until the removal works.
          const retried = yield* service.answer(input).pipe(Effect.flip);
          assert.equal(retried.reason, "consume_failed");
        }),
      { delivery: "file", directory, removeFails: true },
    );
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "a saved value moves between its ref and its file, one copy at a time, for 24 hours",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "secret-files-test-" });
      yield* TestClock.adjust("10 days");
      const savedAt = yield* Clock.currentTimeMillis;
      yield* withService(
        ({ service, stored }) =>
          Effect.gen(function* () {
            yield* service.answer({
              threadId,
              turnItemId,
              answer: { type: "save", secret: "ghp_secret" },
            });
            const ref = yield* refOf(service);
            assert.lengthOf(valuesOf(stored), 1);

            const { files, deletedAt } = yield* filesOf(service);
            assert.equal(yield* fs.readFileString(files[0]!), "ghp_secret");
            assert.deepEqual(valuesOf(stored), []);
            assert.equal(
              (yield* service.consume({ ref, projectId }).pipe(Effect.flip)).reason,
              "ref_unavailable",
            );
            assert.equal(Date.parse(deletedAt), savedAt + SECRET_FILE_TTL_MS);

            // Moving it late does not start another 24 hours.
            yield* TestClock.adjust("23 hours");
            assert.equal(yield* refOf(service), ref);
            assert.isFalse(yield* fs.exists(files[0]!));
            assert.lengthOf(valuesOf(stored), 1);
            assert.equal((yield* filesOf(service)).deletedAt, deletedAt);
            yield* TestClock.adjust("1 hour");
            yield* TestClock.adjust(1);
            yield* assertGone(service);
          }),
        { directory },
      );
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("a used ref or a deleted file cannot be collected again either way", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "secret-files-test-" });
    const answer = { type: "save" as const, secrets: ["ak-fake-id", "as-fake-secret"] };
    yield* withService(
      ({ service, stored }) =>
        Effect.gen(function* () {
          yield* service.answer({ threadId, turnItemId, answer });
          yield* service.consume({ ref: yield* refOf(service), projectId });
          yield* assertGone(service);
          // One used part does not half move the other.
          assert.lengthOf(valuesOf(stored), 1);
        }),
      { directory, fields: MODAL_FIELDS },
    );
    yield* withService(
      ({ service, stored }) =>
        Effect.gen(function* () {
          yield* service.answer({ threadId, turnItemId, answer });
          yield* fs.remove(yield* fileOf(service));
          yield* assertGone(service);
          assert.deepEqual(valuesOf(stored), []);
        }),
      { directory, fields: MODAL_FIELDS, delivery: "file" },
    );
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("asking for the ref and the file at once leaves one copy", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "secret-files-test-" });
    yield* withService(
      ({ service, stored }) =>
        Effect.gen(function* () {
          yield* service.answer({
            threadId,
            turnItemId,
            answer: { type: "save", secret: "ghp_secret" },
          });
          yield* Effect.all([refOf(service), filesOf(service), refOf(service), filesOf(service)], {
            concurrency: "unbounded",
          });
          const files = yield* fs.readDirectory(`${directory}/files`);
          assert.equal(files.length + valuesOf(stored).length, 1);
        }),
      { directory },
    );
  }).pipe(Effect.provide(NodeServices.layer)),
);

/** A dispatch the test holds open, so it can interrupt the answer waiting for it. */
const heldDispatch = (hold: "before the commit" | "after the commit") =>
  Effect.gen(function* () {
    const reached = yield* Deferred.make<void>();
    let holding = true;
    return {
      onDispatch: (committed: boolean) =>
        holding && committed === (hold === "after the commit")
          ? Deferred.succeed(reached, undefined).pipe(Effect.andThen(Effect.never))
          : Effect.void,
      /** Starts an answer and disconnects its window while the dispatch is held. */
      disconnect: (answer: Effect.Effect<void, SecretRequestError>) =>
        Effect.gen(function* () {
          const window = yield* Effect.forkChild(answer);
          yield* Deferred.await(reached);
          yield* Fiber.interrupt(window);
          holding = false;
        }),
    };
  });

it.effect.each([
  { delivery: "file" as const },
  {},
  { delivery: "file" as const, fields: MODAL_FIELDS },
  { fields: MODAL_FIELDS },
])("an answer cut off by its window leaves nothing, and the next value counts %o", (card) =>
  withKeys("Mac", ({ directory, files }) =>
    Effect.gen(function* () {
      const held = yield* heldDispatch("before the commit");
      const reply = (value: string) => ({
        threadId,
        turnItemId,
        answer: card.fields
          ? { type: "save" as const, secrets: [`${value}-id`, value] }
          : { type: "save" as const, secret: value },
      });
      yield* withService(
        ({ service, stored }) =>
          Effect.gen(function* () {
            yield* held.disconnect(service.answer(reply("typo")));
            assert.lengthOf(yield* files, 0);
            assert.deepEqual(valuesOf(stored), []);
            yield* service.answer(reply("corrected"));
            const ref = yield* refOf(service, card.fields ? 1 : 0);
            assert.equal(yield* service.consume({ ref, projectId }), "corrected");
          }),
        { directory, onDispatch: held.onDispatch, ...card },
      );
    }),
  ),
);

it.effect("an answer cut off after its card was recorded is finished, not undone", () =>
  withKeys("Mac", ({ keys, directory }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const secret = yield* heldDispatch("after the commit");
      yield* withService(
        ({ service }) =>
          Effect.gen(function* () {
            yield* secret.disconnect(
              service.answer({ threadId, turnItemId, answer: { type: "save", secret: "kept" } }),
            );
            assert.equal(yield* fs.readFileString(yield* fileOf(service)), "kept");
          }),
        { directory, delivery: "file", onDispatch: secret.onDispatch },
      );
      const key = yield* heldDispatch("after the commit");
      yield* withService(
        ({ service }) =>
          key.disconnect(
            service.answer({
              threadId,
              turnItemId,
              answer: { type: "save", secret: "fake-key", scope: "all" },
            }),
          ),
        { keys, card: keyCard, onDispatch: key.onDispatch },
      );
      // Usable and approved here, though no window waited for it.
      const [saved] = yield* keys.list();
      assert.equal(saved?.name, "AUTOPILOT_ANTHROPIC_API_KEY");
      assert.lengthOf(saved?.projectPermissions ?? [], 1);
    }).pipe(Effect.provide(NodeServices.layer)),
  ),
);

it.effect("an API key whose card failed can be corrected with another value and scope", () =>
  withKeys("Mac", ({ keys }) =>
    Effect.gen(function* () {
      const paste = (secret: string, scope: "chat" | "all") => ({
        threadId,
        turnItemId,
        answer: { type: "save" as const, secret, scope },
      });
      for (const race of [{ failedRecords: 1 }, { failedRecords: 1, unreadable: 1 }]) {
        yield* withService(
          ({ service }) =>
            Effect.gen(function* () {
              const failed = yield* service.answer(paste("fake-typo", "all")).pipe(Effect.flip);
              assert.equal(failed.reason, "record_failed");
              yield* service.answer(paste("fake-corrected", "chat"));
            }),
          { keys, card: keyCard, ...race },
        );
        const saved = yield* keys.list(threadId);
        assert.deepEqual(
          saved.map((key) => key.scope),
          ["chat"],
        );
        const ticket = yield* keys.prepare("AUTOPILOT_ANTHROPIC_API_KEY", threadId);
        assert.equal(Redacted.value((yield* keys.redeem(ticket)).value), "fake-corrected");
        yield* keys.remove(saved[0]!.id);
      }
    }),
  ),
);

it.effect("a value left by an answer whose card could not be read is replaced or declined", () =>
  withKeys("Mac", ({ directory, files }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const answer = (secret: string) => ({
        threadId,
        turnItemId,
        answer: { type: "save" as const, secret },
      });
      const options = { directory, delivery: "file", failedRecords: 1, unreadable: 1 } as const;
      yield* withService(
        ({ service }) =>
          Effect.gen(function* () {
            yield* service.answer(answer("typo")).pipe(Effect.flip);
            assert.lengthOf(yield* files, 1);
            yield* service.answer(answer("corrected"));
            assert.equal(yield* fs.readFileString(yield* fileOf(service)), "corrected");
            yield* fs.remove(yield* fileOf(service));
          }),
        options,
      );
      yield* withService(
        ({ service, stored }) =>
          Effect.gen(function* () {
            yield* service.answer(answer("typo")).pipe(Effect.flip);
            assert.lengthOf(yield* files, 1);
            yield* service.answer({ threadId, turnItemId, answer: { type: "decline" } });
            assert.lengthOf(yield* files, 0);
            assert.deepEqual(valuesOf(stored), []);
          }),
        options,
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  ),
);

it.effect("a crash while recording an answer leaves nothing behind", () =>
  withKeys("Mac", ({ keys, add, directory, files }) =>
    Effect.gen(function* () {
      const id = yield* add("MY_CLAUDE", { provider: ANTHROPIC });
      const crash = { onDispatch: () => Effect.die("crash") };
      const paste = {
        threadId,
        turnItemId,
        answer: { type: "save" as const, secret: "fake", scope: "all" as const },
      };
      for (const [card, answer] of [
        [secretCard, paste],
        [keyCard, paste],
        [keyCard, useSaved(id)],
      ] as const)
        yield* withService(
          ({ service, stored }) =>
            Effect.gen(function* () {
              const failed = yield* service.answer(answer).pipe(Effect.flip);
              assert.equal(failed.reason, "record_failed");
              assert.deepEqual(valuesOf(stored), []);
            }),
          { keys, directory, delivery: "file", card, ...crash },
        );
      assert.lengthOf(yield* files, 0);
      assert.deepEqual(
        (yield* keys.list()).map((key) => [key.name, key.projectPermissions]),
        [["MY_CLAUDE", undefined]],
      );
    }),
  ),
);

const mkfifo = (path: string) => Effect.sync(() => NodeChildProcess.execFileSync("mkfifo", [path]));

it.effect("touching a file does not keep its secret past 24 hours", () =>
  withKeys("Mac", ({ directory, files }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      yield* TestClock.adjust("10 days");
      yield* withService(
        ({ service }) =>
          Effect.gen(function* () {
            yield* service.answer({
              threadId,
              turnItemId,
              answer: { type: "save", secret: "fake-secret" },
            });
            const { files: saved, deletedAt } = yield* filesOf(service);
            const touch = (days: number) => {
              const at = DateTime.toDateUtc(DateTime.makeUnsafe(days * SECRET_FILE_TTL_MS));
              return fs.utimes(saved[0]!, at, at);
            };
            yield* touch(20);
            assert.equal((yield* filesOf(service)).deletedAt, deletedAt);
            // The time it was saved goes with it into a ref and back.
            yield* refOf(service);
            assert.equal((yield* filesOf(service)).deletedAt, deletedAt);
            yield* touch(20);
            yield* TestClock.adjust("24 hours");
            yield* filesOf(service);
            yield* TestClock.adjust(1);
            yield* assertGone(service);
            assert.lengthOf(yield* files, 0);
          }),
        { directory, delivery: "file" },
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  ),
);

it.effect("expired secrets are looked for every hour", () => {
  const sweeps: number[] = [];
  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    yield* withService(() => TestClock.adjust("3 hours"), {
      directory: "/isolated",
      fileSystem: {
        ...fs,
        exists: () => Effect.succeed(true),
        readDirectory: (path) =>
          path === "/isolated/files"
            ? Effect.map(Clock.currentTimeMillis, (now) => {
                sweeps.push(now / 3_600_000);
                return [];
              })
            : Effect.succeed([]),
      },
    });
    assert.deepEqual(sweeps, [0, 1, 2, 3]);
  }).pipe(Effect.provide(NodeServices.layer));
});

it.effect("a link, a pipe or a huge file in a secret's place is never read", () =>
  withKeys("Mac", ({ directory }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      // Windows has no named pipes, and links need extra rights there.
      if ((yield* HostProcess.Platform) === "win32") return;
      const outside = `${directory}/outside`;
      yield* fs.writeFileString(outside, "outside-data");
      const swaps = {
        link: (file: string) => fs.symlink(outside, file),
        pipe: mkfifo,
        huge: (file: string) => fs.writeFileString(file, "x".repeat(1024 * 1024 + 1)),
      };
      for (const [kind, swap] of Object.entries(swaps))
        yield* withService(
          ({ service, stored }) =>
            Effect.gen(function* () {
              yield* service.answer({
                threadId,
                turnItemId,
                answer: { type: "save", secret: "fake-secret" },
              });
              const file = yield* fileOf(service);
              yield* fs.remove(file);
              yield* swap(file);
              const refused = yield* refOf(service).pipe(Effect.flip);
              assert.equal(refused.reason, "read_failed", kind);
              assert.deepEqual(valuesOf(stored), []);
              if (kind !== "huge")
                assert.equal((yield* fileOf(service).pipe(Effect.flip)).reason, "read_failed");
              yield* fs.remove(file);
              // The same for a ref's own place in the store.
              const name = `secret-request-${file.split("/").at(-1)!}`;
              const ref = SecretRef.make(name.replace("secret-request-", "secret-ref:"));
              yield* mkfifo(`${directory}/${name}.bin`);
              const blocked = yield* service.consume({ ref, projectId }).pipe(Effect.flip);
              assert.equal(blocked.reason, "read_failed");
              yield* fs.remove(`${directory}/${name}.bin`);
            }),
          { directory, delivery: "file" },
        );
    }).pipe(Effect.provide(NodeServices.layer)),
  ),
);

it.effect("one broken entry does not keep expired secrets on disk", () =>
  withKeys("Mac", ({ directory, files }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      if ((yield* HostProcess.Platform) === "win32") return;
      const at = (name: string) => `${directory}/files/${name.repeat(32)}`;
      yield* fs.makeDirectory(`${directory}/files`);
      yield* fs.symlink(`${directory}/gone`, at("0"));
      yield* mkfifo(at("1"));
      // Cannot be removed as a file, so it only fails on its own.
      yield* fs.makeDirectory(at("2"));
      const old = DateTime.toDateUtc(DateTime.makeUnsafe(0));
      const now = DateTime.toDateUtc(DateTime.makeUnsafe(2 * SECRET_FILE_TTL_MS));
      for (const [name, time] of [
        ["3", old],
        ["4", now],
        ["f", old],
      ] as const) {
        yield* fs.writeFileString(at(name), "fake-secret");
        yield* fs.utimes(at(name), time, time);
      }
      yield* TestClock.adjust("2 days");
      // Starting the service runs the first sweep.
      yield* withService(() => Effect.void, { directory });
      assert.deepEqual((yield* files).toSorted(), ["2".repeat(32), "4".repeat(32)]);
    }).pipe(Effect.provide(NodeServices.layer)),
  ),
);

it.effect.each(["dispatch failure", "closed card"] as const)(
  "API key replacement retains the previous credential on %s",
  (failure) =>
    withService(
      ({ service, keyOperations }) =>
        Effect.gen(function* () {
          const input = {
            threadId,
            turnItemId,
            answer: {
              type: "save" as const,
              secret: "fake-placeholder",
              scope: "all" as const,
              expiresAt: 10_000,
            },
          };
          const error = yield* service.answer(input).pipe(Effect.flip);
          assert.equal(
            error.reason,
            failure === "closed card" ? "already_answered" : "record_failed",
          );
          assert.isFalse(keyOperations.some((op) => op.startsWith("finalize:")));
          assert.equal(keyOperations[1], keyOperations[0]!.replace("save:", "remove:"));
          assert.lengthOf(keyOperations, 2);
          if (failure === "dispatch failure") {
            yield* service.answer(input);
            assert.equal(keyOperations[2], keyOperations[0]);
            assert.equal(keyOperations[3], keyOperations[0]!.replace("save:", "finalize:"));
            // Saving here is the approval here, and a failed approval does not fail the save.
            assert.equal(
              keyOperations[4],
              keyOperations[0]!.replace("save:", "allow-saved:") + ":Sample chat",
            );
          }
        }),
      {
        apiKey: true,
        failedRecords: failure === "dispatch failure" ? 1 : 0,
        closedFirst: failure === "closed card",
      },
    ),
);

it.effect.each([
  ["at once when the card reads saved", 0],
  ["on retry when the card could not be read", 1],
] as const)("an API key whose answer committed without a reply is finished %s", ([, unreadable]) =>
  withService(
    ({ service, keyOperations }) =>
      Effect.gen(function* () {
        const input = {
          threadId,
          turnItemId,
          answer: {
            type: "save" as const,
            secret: "fake-placeholder",
            scope: "all" as const,
            expiresAt: 10_000,
          },
        };
        const first = yield* service.answer(input).pipe(Effect.result);
        if (unreadable) {
          assert.equal(first._tag === "Failure" && first.failure.reason, "record_failed");
          assert.lengthOf(keyOperations, 1);
          yield* service.answer(input);
        } else assert.equal(first._tag, "Success");
        assert.equal(keyOperations[1], keyOperations[0]!.replace("save:", "finalize:"));
        assert.isTrue(keyOperations[2]!.startsWith("allow-saved:"));
        // The owner may have revoked that approval since: another answer must not renew it.
        yield* service.answer(input);
        const declined = yield* service
          .answer({ threadId, turnItemId, answer: { type: "decline" } })
          .pipe(Effect.flip);
        assert.equal(declined.reason, "already_answered");
        assert.lengthOf(
          keyOperations.filter((op) => op.startsWith("allow-saved:")),
          1,
        );
      }),
    { apiKey: true, committedFailures: 1, unreadable },
  ),
);

it.effect("requires settings-write before saving an environment-wide API key", () =>
  withService(
    ({ service, keyOperations, dispatched }) =>
      Effect.gen(function* () {
        const error = yield* service
          .answer({
            threadId,
            turnItemId,
            answer: { type: "save", secret: "test-key", scope: "all", expiresAt: 10_000 },
          })
          .pipe(Effect.flip);
        assert.equal(error.reason, "settings_write_required");
        assert.deepEqual(keyOperations, []);
        assert.deepEqual(dispatched, []);
      }),
    { apiKey: true, settingsWrite: false },
  ),
);

it.effect("rechecks settings-write when retrying an already saved environment-wide key", () =>
  withService(
    ({ service, keyOperations }) =>
      Effect.gen(function* () {
        yield* service.answer(
          {
            threadId,
            turnItemId,
            answer: { type: "save", secret: "test-key", scope: "all", expiresAt: 10_000 },
          },
          true,
        );
        const before = [...keyOperations];
        for (const answer of [
          { type: "decline" } as const,
          { type: "save", secret: "replacement", scope: "chat" } as const,
        ]) {
          const error = yield* service
            .answer({ threadId, turnItemId, answer }, false)
            .pipe(Effect.flip);
          assert.equal(error.reason, "settings_write_required");
        }
        assert.deepEqual(keyOperations, before);
      }),
    { apiKey: true },
  ),
);

it.effect("an untrusted connection cannot bypass owner checks with a chat-only key", () =>
  withService(
    ({ service, keyOperations, dispatched }) =>
      Effect.gen(function* () {
        const error = yield* service
          .answer({
            threadId,
            turnItemId,
            answer: { type: "save", secret: "throwaway", scope: "chat", expiresAt: null },
          })
          .pipe(Effect.flip);
        assert.equal(error.reason, "settings_write_required");
        assert.deepEqual(keyOperations, []);
        assert.deepEqual(dispatched, []);
      }),
    { apiKey: true, settingsWrite: false },
  ),
);

const KEY_VALUE = "obviously-fake-saved-key";
/** Runs `body` with a real key store on `machine`. */
const withKeys = <A, E>(
  machine: "Mac" | "Remote" | undefined,
  body: (input: {
    readonly keys: ApiKeyStore.ApiKeyStore["Service"];
    readonly directory: string;
    readonly files: Effect.Effect<ReadonlyArray<string>>;
    readonly add: (
      name: string,
      options?: { provider?: string; chat?: ThreadId; expiresAt?: number },
    ) => Effect.Effect<string>;
  }) => Effect.Effect<A, E>,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "use-saved-test-" });
    const index = { isLive: () => true, isLinked: () => false, lineageOf: () => undefined };
    yield* Effect.acquireRelease(
      Effect.sync(() => {
        registerThreadLinkAndLineageCheck(index);
      }),
      () =>
        Effect.sync(() => {
          unregisterThreadLinkAndLineageCheck(index);
        }),
    );
    yield* Effect.gen(function* () {
      const keys = yield* ApiKeyStore.ApiKeyStore;
      return yield* body({
        keys,
        directory,
        files: fs.readDirectory(`${directory}/files`).pipe(Effect.orElseSucceed(() => [])),
        add: (name, options = {}) =>
          keys
            .save({
              name,
              provider: options.provider,
              label: name,
              scope: options.chat ? "chat" : "all",
              threadId: options.chat ?? null,
              expiresAt: options.expiresAt ?? null,
              value: Redacted.make(KEY_VALUE),
            })
            .pipe(
              Effect.map((key) => key.id),
              Effect.orDie,
            ),
      });
    }).pipe(
      Effect.provide(
        ApiKeyStore.layerForDevice(machine).pipe(
          Layer.provide(
            Layer.mergeAll(ApiKeyVault.layerMemory, ServerConfig.layerTest(directory, directory)),
          ),
        ),
      ),
    );
  }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));

const ANTHROPIC = "ANTHROPIC_API_KEY";
const secretCard = { label: "AUTOPILOT_ANTHROPIC_API_KEY (for Pi)" };
const keyCard = {
  label: "Anthropic key for Pi",
  apiKey: { name: ApiKeyName.make("AUTOPILOT_ANTHROPIC_API_KEY"), provider: ANTHROPIC },
};
const useSaved = (keyId: string) => ({
  threadId,
  turnItemId,
  answer: { type: "use-saved" as const, keyId },
});

it.effect("a saved key answers a secret card with one private copy, deleted when the key is", () =>
  withKeys("Mac", ({ keys, add, directory, files }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const expiresAt = 2 * 60 * 60 * 1000;
      const id = yield* add("MY_CLAUDE", { provider: ANTHROPIC, expiresAt });
      const spans: Array<Tracer.NativeSpan> = [];
      const tracer = Tracer.make({
        span: (options) => {
          const span = new Tracer.NativeSpan(options);
          spans.push(span);
          return span;
        },
      });
      yield* withService(
        ({ service, stored, dispatched }) =>
          Effect.gen(function* () {
            yield* service.answer(useSaved(id));
            const saved = yield* filesOf(service);
            assert.equal(yield* fs.readFileString(saved.files[0]!), KEY_VALUE);
            assert.equal(Date.parse(saved.deletedAt), expiresAt);
            assert.deepEqual(valuesOf(stored), []);
            assert.lengthOf(yield* files, 1);
            assert.include(dispatched[0] as object, {
              secretStatus: "saved",
              answerNoticeSummary:
                'The user chose the saved key "MY_CLAUDE" for "AUTOPILOT_ANTHROPIC_API_KEY (for Pi)".',
            });
            assert.notInclude(JSON.stringify(dispatched), KEY_VALUE);
          }).pipe(Effect.withTracer(tracer)),
        { keys, directory, card: secretCard, delivery: "file" },
      );
      assert.isFalse(
        spans
          .flatMap((span) => Array.from(span.attributes.values(), String))
          .some((value) => value.includes(KEY_VALUE)),
      );
      // The key itself is untouched, and choosing it here approves nothing.
      assert.deepEqual(
        (yield* keys.list()).map((key) => [key.id, key.projectPermissions]),
        [[id, undefined]],
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  ),
);

it.effect("a saved key answers a ref card, whose ref still works once", () =>
  withKeys(undefined, ({ keys, add }) =>
    Effect.gen(function* () {
      const id = yield* add("AUTOPILOT_ANTHROPIC_API_KEY");
      yield* withService(
        ({ service, stored }) =>
          Effect.gen(function* () {
            yield* service.answer(useSaved(id));
            const ref = yield* refOf(service);
            assert.equal(yield* service.consume({ ref, projectId }), KEY_VALUE);
            assert.deepEqual(valuesOf(stored), []);
            assert.equal((yield* refOf(service).pipe(Effect.flip)).reason, "value_gone");
          }),
        { keys, card: secretCard },
      );
    }),
  ),
);

it.effect("a saved key is refused without owner rights, or when the card could not offer it", () =>
  withKeys("Mac", ({ keys, add, directory, files }) =>
    Effect.gen(function* () {
      const good = yield* add("MY_CLAUDE", { provider: ANTHROPIC });
      const named = yield* add("AUTOPILOT_ANTHROPIC_API_KEY");
      const ultra = yield* add("GEMINI_API_KEY_AUTO");
      const gone = yield* add("OLD_CLAUDE", { provider: ANTHROPIC });
      yield* keys.manage({ action: "delete", id: gone });
      const expired = yield* add("SHORT_CLAUDE", { provider: ANTHROPIC, expiresAt: 1000 });
      const other = ThreadId.make("another-chat");
      const refused: Array<readonly [string, string, Partial<SecretCard>, object?]> = [
        [good, "settings_write_required", secretCard, { settingsWrite: false }],
        [good, "settings_write_required", keyCard, { settingsWrite: false }],
        [good, "thread_unavailable", secretCard, { archived: true }],
        [good, "load_failed", keyCard, { access: true, card: {} }],
        [good, "saved_key_unavailable", { ...secretCard, fields: MODAL_FIELDS }],
        [good, "saved_key_unavailable", { label: "OpenAI key" }],
        // The label asks for something else, and only mentions the key.
        [
          named,
          "saved_key_unavailable",
          { label: "Anthropic webhook signing secret (AUTOPILOT_ANTHROPIC_API_KEY)" },
        ],
        [ultra, "saved_key_unavailable", { label: "GEMINI_API_KEY_AUTO" }],
        // This card asks about one key, and offers no other.
        [
          good,
          "saved_key_unavailable",
          { ...keyCard, apiKey: { ...keyCard.apiKey, savedId: named } },
        ],
      ];
      for (const card of [secretCard, keyCard]) {
        refused.push(
          [gone, "saved_key_unavailable", card],
          [expired, "saved_key_unavailable", card],
          ["not-a-key", "saved_key_unavailable", card],
          [yield* add("MY_GPT", { provider: "OPENAI_API_KEY" }), "saved_key_unavailable", card],
          // A chat's own key is never offered, not even to that chat, and never crosses to another.
          [
            yield* add("AUTOPILOT_ANTHROPIC_API_KEY", { chat: other }),
            "saved_key_unavailable",
            card,
          ],
          [yield* add("CHAT_CLAUDE", { chat: threadId }), "saved_key_unavailable", card],
        );
      }
      yield* TestClock.adjust("1 minute");
      for (const [id, reason, card, options] of refused)
        yield* withService(
          ({ service, stored, dispatched }) =>
            Effect.gen(function* () {
              const error = yield* service.answer(useSaved(id)).pipe(Effect.flip);
              assert.equal(error.reason, reason, `${id} ${JSON.stringify(card)}`);
              assert.notInclude(JSON.stringify(error), KEY_VALUE);
              assert.deepEqual(valuesOf(stored), []);
              assert.lengthOf(dispatched, 0);
            }),
          { keys, directory, delivery: "file", card, ...options },
        );
      assert.lengthOf(yield* files, 0);
      assert.deepEqual(
        (yield* keys.list()).flatMap((key) => key.projectPermissions ?? []),
        [],
      );
    }),
  ),
);

it.effect("racing answers and a closed card leave at most one copy of a saved key", () =>
  withKeys("Mac", ({ keys, add, directory, files }) =>
    Effect.gen(function* () {
      const id = yield* add("MY_CLAUDE", { provider: ANTHROPIC });
      const base = { keys, directory, delivery: "file" as const, card: secretCard };
      yield* withService(
        ({ service, stored, dispatched }) =>
          Effect.gen(function* () {
            const results = yield* Effect.all(
              [
                service.answer(useSaved(id)),
                service.answer({
                  threadId,
                  turnItemId,
                  answer: { type: "save", secret: "typed-by-hand" },
                }),
                service.answer(useSaved(id)),
              ].map(Effect.result),
              { concurrency: "unbounded" },
            );
            assert.deepEqual(results.map((result) => result._tag).toSorted(), [
              "Failure",
              "Failure",
              "Success",
            ]);
            assert.lengthOf(dispatched, 1);
            assert.lengthOf(yield* files, 1);
            assert.deepEqual(valuesOf(stored), []);
          }),
        base,
      );
      const fs = yield* FileSystem.FileSystem;
      yield* fs.remove(`${directory}/files`, { recursive: true });
      for (const [race, reason] of [
        [{ closedFirst: true }, "already_answered"],
        [{ failedRecords: 1 }, "record_failed"],
      ] as const)
        yield* withService(
          ({ service, stored }) =>
            Effect.gen(function* () {
              const error = yield* service.answer(useSaved(id)).pipe(Effect.flip);
              assert.equal(error.reason, reason);
              assert.lengthOf(yield* files, 0);
              assert.deepEqual(valuesOf(stored), []);
            }),
          { ...base, ...race },
        );
      // Deleting the key at the same moment: a copy exists only if the card says so.
      yield* withService(
        ({ service, stored, dispatched }) =>
          Effect.gen(function* () {
            yield* Effect.all(
              [
                service.answer(useSaved(id)).pipe(Effect.result),
                keys.manage({ action: "delete", id }).pipe(Effect.result),
              ],
              { concurrency: "unbounded" },
            );
            assert.lengthOf(yield* files, dispatched.length);
            assert.deepEqual(valuesOf(stored), []);
            assert.deepEqual(yield* keys.list(), []);
          }),
        base,
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  ),
);

it.effect("a saved key replaces an earlier paste whose card failed, and ends the card", () =>
  withKeys("Mac", ({ keys, add }) =>
    Effect.gen(function* () {
      const id = yield* add("MY_CLAUDE", { provider: ANTHROPIC });
      yield* withService(
        ({ service }) =>
          Effect.gen(function* () {
            const paste = {
              threadId,
              turnItemId,
              answer: { type: "save" as const, secret: "typed-by-hand", scope: "all" as const },
            };
            assert.equal((yield* service.answer(paste).pipe(Effect.flip)).reason, "record_failed");
            yield* service.answer(useSaved(id));
            // Another device still showing the paste box cannot add its key afterwards.
            const late = yield* service.answer(paste).pipe(Effect.flip);
            assert.equal(late.reason, "already_answered");
          }),
        { keys, card: keyCard, failedRecords: 1 },
      );
      assert.deepEqual(
        (yield* keys.list()).map((key) => key.name),
        ["MY_CLAUDE"],
      );
    }),
  ),
);

const chatCaller = (id = threadId, ancestors: ThreadId[] = []) => ({
  thread: id,
  project: { id: "id", name: "Sample" },
  chat: { id, device: "Mac" as const, title: "Sample chat" },
  ancestors,
  privateNow: () => true,
  current: async () => true,
});

it.effect.each(["chat", "all"] as const)(
  "a key pasted for a provider SSHCode does not know works in its chat at once (%s)",
  (scope) =>
    withKeys("Remote", ({ keys }) =>
      Effect.gen(function* () {
        const name = ApiKeyName.make("PARALLEL_API_KEY");
        const request = (id: ThreadId, ancestors: ThreadId[] = []) =>
          keys.projectCommands!.request(
            { ...chatCaller(id, ancestors), chat: { ...chatCaller(id).chat, device: "Remote" } },
            [name],
            true,
          );
        yield* withService(
          ({ service, dispatched }) =>
            Effect.gen(function* () {
              yield* service.answer({
                threadId,
                turnItemId,
                answer: { type: "save", secret: "typed-by-hand", scope, expiresAt: null },
              });
              assert.include(dispatched[0] as object, { secretStatus: "saved" });
              assert.notInclude(JSON.stringify(dispatched), "typed-by-hand");
            }),
          { keys, card: { label: "Parallel key", apiKey: { name } } },
        );
        assert.deepEqual((yield* request(threadId)).direct, [name]);
        const other = ThreadId.make("another-chat");
        if (scope === "all") {
          assert.deepEqual((yield* request(other, [threadId])).direct, [name]);
          assert.lengthOf((yield* request(other)).access?.keys ?? [], 1);
        } else assert.equal((yield* request(other).pipe(Effect.flip)).reason, "unavailable");
      }),
    ),
);

it.effect("a saved key answers a key card without a copy, under the name the chat asked for", () =>
  withKeys("Mac", ({ keys, add, files }) =>
    Effect.gen(function* () {
      const id = yield* add("MY_CLAUDE", { provider: ANTHROPIC });
      const ready = (id = threadId, ancestors: ThreadId[] = []) =>
        keys
          .projectCommands!.request(
            chatCaller(id, ancestors),
            ["AUTOPILOT_ANTHROPIC_API_KEY"],
            true,
          )
          .pipe(
            Effect.map((result) => "ticket" in result),
            Effect.orElseSucceed(() => false),
          );
      assert.isFalse(yield* ready());
      yield* withService(
        ({ service, stored, dispatched }) =>
          Effect.gen(function* () {
            yield* service.answer(useSaved(id));
            assert.deepEqual(valuesOf(stored), []);
            assert.include(dispatched[0] as object, {
              secretStatus: "saved",
              answerNoticeSummary: "Approved MY_CLAUDE for this chat.",
              answerNotice:
                "Approved MY_CLAUDE for this chat. Call prepare_api_key with AUTOPILOT_ANTHROPIC_API_KEY and run the returned command.",
            });
          }),
        { keys, card: keyCard },
      );
      assert.isTrue(yield* ready());
      assert.lengthOf(yield* files, 0);
      const saved = yield* keys.list();
      assert.deepEqual(
        saved.map((key) => key.id),
        [id],
      );
      // This chat and its subagents only, and only until the owner revokes it in Settings.
      assert.isTrue(yield* ready(ThreadId.make("subagent"), [threadId]));
      assert.isFalse(yield* ready(ThreadId.make("another-chat")));
      yield* keys.manage({
        action: "revoke-project",
        approvalId: saved[0]!.projectPermissions![0]!.id,
      });
      assert.isFalse(yield* ready());
    }),
  ),
);

it.effect.each([
  [{ closedFirst: true }, "already_answered"],
  [{ failedRecords: 1 }, "record_failed"],
] as const)("a key card that closed first leaves nothing usable %#", ([race, reason]) =>
  withKeys("Mac", ({ keys, add }) =>
    Effect.gen(function* () {
      const id = yield* add("MY_CLAUDE", { provider: ANTHROPIC });
      const side = yield* add("SIDE_KEY");
      const confirm = {
        label: "Side key",
        apiKey: {
          name: ApiKeyName.make("SIDE_KEY"),
          provider: "OPENROUTER_API_KEY",
          savedId: side,
        },
      };
      for (const [card, key] of [
        [keyCard, id],
        [confirm, side],
      ] as const)
        yield* withService(
          ({ service }) =>
            Effect.gen(function* () {
              const error = yield* service.answer(useSaved(key)).pipe(Effect.flip);
              assert.equal(error.reason, reason);
            }),
          { keys, card, ...race },
        );
      assert.deepEqual(
        (yield* keys.list()).map((key) => [key.name, key.provider, key.projectPermissions]),
        [
          ["MY_CLAUDE", ANTHROPIC, undefined],
          ["SIDE_KEY", undefined, undefined],
        ],
      );
    }),
  ),
);

it.effect("confirming a provider sets it on the saved key and approves the chat", () =>
  withKeys("Mac", ({ keys, add }) =>
    Effect.gen(function* () {
      const openrouter = "OPENROUTER_API_KEY";
      const card = (name: string, savedId: string) => ({
        label: "Side key",
        apiKey: { name: ApiKeyName.make(name), provider: openrouter, savedId },
      });
      const shared = yield* add("SIDE_KEY");
      const own = yield* add("CHAT_KEY", { chat: threadId });
      const other = yield* add("OTHER_KEY", { chat: ThreadId.make("another-chat") });
      for (const [name, id] of [
        ["SIDE_KEY", shared],
        ["CHAT_KEY", own],
      ] as const) {
        const request = keys.projectCommands!.request(chatCaller(), [name], true);
        // Without a provider it would reach the command itself, not an address.
        const before = yield* request;
        assert.deepEqual(before.direct ?? before.access?.keys.map((key) => key.endpoint), [
          name === "CHAT_KEY" ? name : null,
        ]);
        yield* withService(({ service }) => service.answer(useSaved(id)), {
          keys,
          card: card(name, id),
        });
        assert.deepEqual((yield* request).direct, []);
      }
      // Another chat's key is out of reach even when a card names it.
      yield* withService(
        ({ service }) =>
          Effect.gen(function* () {
            const error = yield* service.answer(useSaved(other)).pipe(Effect.flip);
            assert.equal(error.reason, "saved_key_unavailable");
          }),
        { keys, card: card("OTHER_KEY", other) },
      );
      assert.deepEqual(
        (yield* keys.list()).map((key) => [key.name, key.provider]),
        [
          ["SIDE_KEY", openrouter],
          ["CHAT_KEY", openrouter],
          ["OTHER_KEY", undefined],
        ],
      );
    }),
  ),
);
