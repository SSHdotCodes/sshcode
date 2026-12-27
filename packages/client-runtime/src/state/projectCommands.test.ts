import { describe, expect, it } from "@effect/vitest";
import {
  AuthFilesystemWriteScope,
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  EnvironmentId,
  ProjectId,
  ThreadId,
  type AuthSessionState,
  type ScopedProjectRef,
  WS_METHODS,
} from "@t3tools/contracts";
import { vi } from "vite-plus/test";
import * as Cause from "effect/Cause";
import * as Crypto from "effect/Crypto";
import * as Effect from "effect/Effect";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as Stream from "effect/Stream";
import { Atom, AtomRegistry, AsyncResult } from "effect/reactivity";
import { AVAILABLE_CONNECTION_STATE } from "../connection/model.ts";

import * as EnvironmentRegistry from "../connection/registry.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import type { RpcSession } from "../rpc/session.ts";
import type { EnvironmentProject } from "./models.ts";
import { createProjectEnvironmentAtoms } from "./projectCommands.ts";

const ENVIRONMENT_ID = EnvironmentId.make("environment-1");
vi.mock("./session.ts", () => ({
  createEnvironmentSessionAtoms: () => ({ sessionStateAtom: sessions }),
}));
const sessions = Atom.family((_id: EnvironmentId) =>
  Atom.make<AsyncResult.AsyncResult<AuthSessionState>>(AsyncResult.initial()).pipe(Atom.keepAlive),
);
const PROJECT_ID = ProjectId.make("scratch");
const PROJECT = {
  id: PROJECT_ID,
  environmentId: ENVIRONMENT_ID,
  workspaceRoot: "/scratch",
} as EnvironmentProject;

const makeHarness = Effect.fn("TestProjectCommands.makeHarness")(function* () {
  const metadataRequests: string[][] = [];
  const searches: string[] = [];
  const match = { path: "abc.ts", kind: "file" };
  let ensureScratchCalls = 0;
  const file = { byteLength: 5 };
  const readResponse = { wait: Effect.void as Effect.Effect<void>, contents: "old" };
  const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
    target: { environmentId: ENVIRONMENT_ID },
    session: yield* SubscriptionRef.make(
      Option.some({
        client: {
          [WS_METHODS.projectsEnsureScratch]: () =>
            Effect.sync(() => {
              ensureScratchCalls++;
              return { projectId: PROJECT_ID };
            }),
          [WS_METHODS.projectsSearchEntries]: ({ query }: { query: string }) =>
            Effect.sync(() => {
              searches.push(query);
              return { entries: [{ ...match }], truncated: false };
            }),
          [WS_METHODS.projectsReadFile]: () =>
            Effect.gen(function* () {
              const byteLength = file.byteLength;
              yield* readResponse.wait;
              return {
                relativePath: "foo",
                byteLength,
                contents: readResponse.contents,
                truncated: false,
              };
            }),
          [WS_METHODS.projectsWriteFile]: () =>
            Effect.sync(() => {
              file.byteLength = 10;
              return { relativePath: "foo" };
            }),
          [WS_METHODS.filesystemGetMetadata]: (input: { paths: string[] }) =>
            Effect.sync(() => {
              metadataRequests.push(input.paths);
              return {
                entries: input.paths.map(() => ({
                  kind: "file" as const,
                  byteLength: file.byteLength,
                })),
              };
            }),
        },
      } as unknown as RpcSession),
    ),
    state: yield* SubscriptionRef.make({
      ...AVAILABLE_CONNECTION_STATE,
      phase: "connected" as const,
    }),
  } as EnvironmentSupervisor.EnvironmentSupervisor["Service"]);
  const runtime = Atom.runtime(
    Layer.mergeAll(
      Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, {
        run: (_environmentId, effect) =>
          Effect.provideService(effect, EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
        followStream: (_environmentId, stream) =>
          Stream.provideService(stream, EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
      } as EnvironmentRegistry.EnvironmentRegistry["Service"]),
      Layer.succeed(
        Crypto.Crypto,
        Crypto.make({
          randomBytes: (size) => new Uint8Array(size),
          digest: (_algorithm, data) => Effect.succeed(data),
        }),
      ),
    ),
  );
  const storedProject = Atom.make<EnvironmentProject | null>(null);
  const commands = createProjectEnvironmentAtoms(runtime, {
    projectAtom: (ref: ScopedProjectRef) =>
      ref.environmentId === ENVIRONMENT_ID && ref.projectId === PROJECT_ID
        ? storedProject
        : Atom.make(null),
  });
  const registry = AtomRegistry.make();
  yield* Effect.addFinalizer(() => Effect.sync(() => registry.dispose()));
  registry.set(
    sessions(ENVIRONMENT_ID),
    AsyncResult.success({
      authenticated: true,
      auth: {
        policy: "remote-reachable" as const,
        bootstrapMethods: [],
        sessionMethods: [],
        sessionCookieName: "test",
      },
      scopes: [AuthFilesystemWriteScope, AuthOrchestrationOperateScope],
      permissions: [AuthFilesystemWriteScope, AuthOrchestrationOperateScope],
    }),
  );
  const openScratch = Effect.promise(() =>
    commands.openScratch.run(registry, { environmentId: ENVIRONMENT_ID, input: {} }),
  );
  return {
    registry,
    storedProject,
    openScratch,
    commands,
    metadataRequests,
    searches,
    match,
    get ensureScratchCalls() {
      return ensureScratchCalls;
    },
    readResponse,
    supervisor,
  };
});

describe("searchEntries", () => {
  it.effect(
    "repeats only the visible search on reconnect and updates the other when reopened",
    () =>
      Effect.gen(function* () {
        const h = yield* makeHarness();
        const search = (query: string) =>
          h.commands.searchEntries({
            environmentId: ENVIRONMENT_ID,
            input: { cwd: "/repo", query, limit: 10 },
          });
        const previous = search("a");
        const current = search("ab");
        const read = (query: typeof current) =>
          AtomRegistry.getResult(h.registry, query, { suspendOnWaiting: true }).pipe(
            Effect.map((result) => result.entries[0]?.path),
          );
        const close = h.registry.mount(previous);
        expect(yield* read(previous)).toBe("abc.ts");
        close();
        yield* Effect.yieldNow;
        const closeAgain = h.registry.mount(previous);
        expect(yield* read(previous)).toBe("abc.ts");
        expect(h.searches).toEqual(["a"]);
        closeAgain();
        h.registry.mount(current);
        expect(yield* read(current)).toBe("abc.ts");
        yield* Effect.yieldNow;

        h.match.path = "abc.md";
        yield* SubscriptionRef.update(h.supervisor.state, (state) => ({ ...state, generation: 2 }));
        yield* Effect.yieldNow;
        expect(yield* read(current)).toBe("abc.md");
        expect(h.searches).toEqual(["a", "ab", "ab"]);

        h.registry.mount(previous);
        expect(yield* read(previous)).toBe("abc.md");
        expect(h.searches).toEqual(["a", "ab", "ab", "a"]);
      }).pipe(Effect.scoped),
  );
});

describe("readFile", () => {
  it.effect("reads the file afresh when it is reopened after another client changed it", () =>
    Effect.gen(function* () {
      const h = yield* makeHarness();
      const query = h.commands.readFile({
        environmentId: ENVIRONMENT_ID,
        input: { cwd: "/repo", relativePath: "foo" },
      });
      // Stale-while-revalidate refreshes from a task on the registry scheduler;
      // queue behind it so the read sees the revalidation instead of racing it.
      const afterScheduledTasks = Effect.callback<void>((resume) => {
        h.registry.schedulerAsync.makeDispatcher().scheduleTask(() => resume(Effect.void), 0);
      });
      const readContents = afterScheduledTasks.pipe(
        Effect.andThen(AtomRegistry.getResult(h.registry, query, { suspendOnWaiting: true })),
        Effect.map((result) => result.contents),
      );

      const closeFile = h.registry.mount(query);
      expect(yield* readContents).toBe("old");
      closeFile();
      yield* afterScheduledTasks;

      // Saved on another device; this client did not write it.
      h.readResponse.contents = "saved elsewhere";
      const closeReopenedFile = h.registry.mount(query);
      try {
        expect(Option.getOrThrow(AsyncResult.value(h.registry.get(query))).contents).toBe("old");
        expect(yield* readContents).toBe("saved elsewhere");
      } finally {
        closeReopenedFile();
      }
    }).pipe(Effect.scoped),
  );
});

describe("writeFile metadata", () => {
  it.effect("reuses a current file read without another metadata request", () =>
    Effect.gen(function* () {
      const h = yield* makeHarness();
      yield* AtomRegistry.getResult(
        h.registry,
        h.commands.readFile({
          environmentId: ENVIRONMENT_ID,
          input: { cwd: "/repo", relativePath: "foo" },
        }),
        { suspendOnWaiting: true },
      );
      const metadata = h.commands.fileMetadata({
        environmentId: ENVIRONMENT_ID,
        input: { path: "/repo/foo" },
      });
      expect(
        yield* AtomRegistry.getResult(h.registry, metadata, { suspendOnWaiting: true }),
      ).toEqual({ kind: "file", byteLength: 5 });
      expect(h.metadataRequests).toHaveLength(0);
    }).pipe(Effect.scoped),
  );

  it.effect("does not restore old metadata from a read completed after a write", () =>
    Effect.gen(function* () {
      const h = yield* makeHarness();
      const threadId = ThreadId.make("stale-read-thread");
      h.registry.mount(h.commands.fileMetadataThread({ environmentId: ENVIRONMENT_ID, threadId }));
      const metadata = h.commands.fileMetadata({
        environmentId: ENVIRONMENT_ID,
        input: { path: "/repo/foo", threadId },
      });
      h.registry.mount(metadata);
      const readMetadata = () =>
        AtomRegistry.getResult(h.registry, metadata, { suspendOnWaiting: true });
      yield* readMetadata();
      const started = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      h.readResponse.wait = Deferred.succeed(started, undefined).pipe(
        Effect.andThen(Deferred.await(release)),
      );
      const fileRead = yield* AtomRegistry.getResult(
        h.registry,
        h.commands.readFile({
          environmentId: ENVIRONMENT_ID,
          input: { cwd: "/repo", relativePath: "foo" },
        }),
        { suspendOnWaiting: true },
      ).pipe(Effect.forkChild);
      yield* Deferred.await(started);
      const write = yield* Effect.promise(() =>
        h.commands.writeFile.run(h.registry, {
          environmentId: ENVIRONMENT_ID,
          input: { cwd: "/repo", relativePath: "foo", contents: "new" },
        }),
      );
      expect(write._tag).toBe("Success");
      expect(yield* readMetadata()).toEqual({ kind: "file", byteLength: 10 });
      yield* Deferred.succeed(release, undefined);
      expect((yield* Fiber.join(fileRead)).byteLength).toBe(5);
      h.registry.refresh(metadata);
      expect(yield* readMetadata()).toEqual({ kind: "file", byteLength: 10 });
      expect(h.metadataRequests).toHaveLength(2);
    }).pipe(Effect.scoped),
  );

  it.effect("refreshes retained canonical and original paths after an aliased write", () =>
    Effect.gen(function* () {
      const h = yield* makeHarness();
      const threadId = ThreadId.make("write-metadata-thread");
      h.registry.mount(h.commands.fileMetadataThread({ environmentId: ENVIRONMENT_ID, threadId }));
      const atoms = ["/repo/foo", "/repo/./foo"].map((path) =>
        h.commands.fileMetadata({ environmentId: ENVIRONMENT_ID, input: { path, threadId } }),
      );
      for (const atom of atoms) h.registry.mount(atom);
      const read = () =>
        Effect.forEach(
          atoms,
          (atom) => AtomRegistry.getResult(h.registry, atom, { suspendOnWaiting: true }),
          { concurrency: "unbounded" },
        );
      expect(yield* read()).toEqual([
        { kind: "file", byteLength: 5 },
        { kind: "file", byteLength: 5 },
      ]);
      const result = yield* Effect.promise(() =>
        h.commands.writeFile.run(h.registry, {
          environmentId: ENVIRONMENT_ID,
          input: { cwd: "/repo", relativePath: "./foo", contents: "new" },
        }),
      );
      expect(result).toMatchObject({ _tag: "Success", value: { relativePath: "foo" } });
      expect(yield* read()).toEqual([
        { kind: "file", byteLength: 10 },
        { kind: "file", byteLength: 10 },
      ]);
      expect(h.metadataRequests.flat()).toEqual([
        "/repo/foo",
        "/repo/./foo",
        "/repo/foo",
        "/repo/./foo",
      ]);
    }).pipe(Effect.scoped),
  );
});

describe("writeFile during a reconnect", () => {
  it.effect("saves an editor's change once the computer is back", () =>
    Effect.gen(function* () {
      const h = yield* makeHarness();
      const session = yield* SubscriptionRef.get(h.supervisor.session);
      yield* SubscriptionRef.set(h.supervisor.session, Option.none());
      yield* SubscriptionRef.update(h.supervisor.state, (state) => ({
        ...state,
        desired: true,
        phase: "connecting" as const,
      }));
      const input = { cwd: "/repo", relativePath: "foo", contents: "typed during a restart" };
      const save = (resendAfterSocketLoss: boolean) =>
        Effect.promise(() =>
          h.commands.writeFile.run(h.registry, {
            environmentId: ENVIRONMENT_ID,
            input: { ...input, resendAfterSocketLoss },
          }),
        );
      // Any other write answers right away that the computer is not connected.
      expect((yield* save(false))._tag).toBe("Failure");

      const editorSave = yield* Effect.forkChild(save(true));
      yield* Effect.yieldNow;
      yield* SubscriptionRef.set(h.supervisor.session, session);
      expect(yield* Fiber.join(editorSave)).toMatchObject({ _tag: "Success" });
    }).pipe(Effect.scoped),
  );
});

describe("openScratch", () => {
  it.effect("resolves once the created project reaches the client store", () =>
    Effect.gen(function* () {
      const { registry, storedProject, openScratch } = yield* makeHarness();
      const opening = yield* Effect.forkChild(openScratch);
      yield* Effect.yieldNow;
      registry.set(storedProject, PROJECT);
      const result = yield* Fiber.join(opening);
      expect(result).toMatchObject({ _tag: "Success", value: PROJECT });
    }).pipe(Effect.scoped),
  );

  it.effect("does not call projects.ensureScratch on a read-only session", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      harness.registry.set(
        sessions(ENVIRONMENT_ID),
        AsyncResult.success({
          authenticated: true,
          auth: {
            policy: "remote-reachable" as const,
            bootstrapMethods: [],
            sessionMethods: [],
            sessionCookieName: "test",
          },
          scopes: [AuthOrchestrationReadScope],
          permissions: [AuthOrchestrationReadScope],
        }),
      );
      const result = yield* harness.openScratch;
      expect(harness.ensureScratchCalls).toBe(0);
      expect(result._tag === "Failure" && Cause.squash(result.cause)).toMatchObject({
        _tag: "EnvironmentAuthorizationError",
        requiredPermission: AuthOrchestrationOperateScope,
      });
    }).pipe(Effect.scoped),
  );
});
