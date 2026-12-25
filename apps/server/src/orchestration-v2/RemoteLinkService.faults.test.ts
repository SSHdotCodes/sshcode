import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  CommandId,
  type LinkFrame,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
  ThreadLinkError,
} from "@t3tools/contracts";
import { checkpointWorkspace } from "@t3tools/provider-testing/replayWorkspace";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";

import { layerFixed as remoteLinksSwitch } from "../link/RemoteLinksSwitch.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { CodexProviderCapabilitiesV2 } from "./Adapters/CodexAdapterV2.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as RemoteLinkService from "./RemoteLinkService.ts";
import * as ProviderReplayHarness from "./testkit/ProviderReplayHarness.ts";
import { makeTestAdapter, type CapturedTurn } from "./testkit/ProviderSwitch.testkit.ts";
import { makeMemoryRemoteLinkTransport } from "./testkit/RemoteLinkTransport.testkit.ts";

const linksOn = remoteLinksSwitch("on");
const chat = ThreadId.make("remote-faults");
const selection = { instanceId: ProviderInstanceId.make("codex"), model: "fixture-model" };
const disk = new ThreadLinkError({ message: "This computer could not save the link's state." });

const setup = Effect.gen(function* () {
  const cwd = yield* checkpointWorkspace("remote-faults");
  const directory = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped();
  const captured = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
  const adapter = makeTestAdapter({
    driver: ProviderDriverKind.make("codex"),
    instanceId: selection.instanceId,
    capabilities: CodexProviderCapabilitiesV2,
    modelSelection: selection,
    capturedTurns: captured,
    responseByRunOrdinal: {},
  });
  const orchestration = ProviderReplayHarness.layerWithRegistry(
    { name: "remote-faults", runtimePolicyOverride: { cwd } },
    ProviderAdapterRegistry.layerFromAdapters([adapter]),
    {
      databaseLayer: SqlitePersistence.layerFromPath(`${directory}/state.sqlite`).pipe(
        Layer.provide(NodeServices.layer),
      ),
      runEffectWorker: false,
    },
  );
  const transport = yield* makeMemoryRemoteLinkTransport;
  /** What goes wrong around the service, set by each test. */
  const faults: {
    saveState?: (linkId: CommandId) => Effect.Effect<void, ThreadLinkError>;
    afterLoad?: (linkId: CommandId) => Effect.Effect<void>;
    end?: (linkId: CommandId) => Effect.Effect<void>;
    unreadable?: boolean;
  } = {};
  const faultyTransport = Layer.effect(
    RemoteLinkService.RemoteLinkTransport,
    Effect.map(RemoteLinkService.RemoteLinkTransport, (real) =>
      RemoteLinkService.RemoteLinkTransport.of({
        ...real,
        saveState: (linkId, state) =>
          Effect.suspend(() => faults.saveState?.(linkId) ?? Effect.void).pipe(
            Effect.andThen(real.saveState(linkId, state)),
          ),
        loadState: (linkId) =>
          real
            .loadState(linkId)
            .pipe(
              Effect.tap(() => Effect.suspend(() => faults.afterLoad?.(linkId) ?? Effect.void)),
            ),
        end: (input) =>
          real
            .end(input)
            .pipe(Effect.andThen(Effect.suspend(() => faults.end?.(input.linkId) ?? Effect.void))),
      }),
    ),
  ).pipe(Layer.provide(transport.layer));
  const faultySink = Layer.effect(
    EventSink.EventSinkV2,
    Effect.map(EventSink.EventSinkV2, (real) =>
      EventSink.EventSinkV2.of({
        ...real,
        readLinkThread: (threadId) =>
          Effect.suspend(() =>
            faults.unreadable === true ? Effect.succeed(undefined) : real.readLinkThread(threadId),
          ),
      }),
    ),
  );
  const layer = RemoteLinkService.layer().pipe(
    Layer.provide(faultyTransport),
    Layer.provide(faultySink),
    Layer.provideMerge(orchestration),
  );
  return { cwd, transport, faults, layer };
});
type Fixture = Effect.Success<typeof setup>;

const actions = Effect.fnUntraced(function* (fixture: Fixture) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const sink = yield* EventSink.EventSinkV2;
  const remote = yield* RemoteLinkService.RemoteLinkService;
  yield* orchestrator.dispatch({
    type: "thread.create",
    commandId: CommandId.make(`create:${chat}`),
    threadId: chat,
    title: "Mine",
    projectId: ProjectId.make("remote-faults-project"),
    modelSelection: selection,
    runtimeMode: "full-access",
    interactionMode: "default",
    createdBy: "user",
    creationSource: "web",
    branch: null,
    worktreePath: fixture.cwd,
  });
  const invite = (name: string) =>
    Effect.map(
      remote.command({
        action: "create-invite",
        commandId: CommandId.make(`invite:${name}`),
        threadId: chat,
        audience: "own",
      }),
      (made) => made.linkId!,
    );
  const link = Effect.fnUntraced(function* (name: string) {
    const linkId = yield* invite(name);
    yield* remote.requested({ linkId, matchCode: "4821" });
    yield* remote.received(linkId, { t: "facts", rev: 1, name, working: false });
    yield* remote.command({
      action: "approve",
      commandId: CommandId.make(`approve:${name}`),
      threadId: chat,
      linkId,
    });
    return linkId;
  });
  const unlink = (linkId: CommandId) =>
    sink.commandThreadLink({
      action: "unlink",
      commandId: CommandId.make(`unlink:${linkId}`),
      threadId: chat,
      linkId,
    });
  const msg = (id: string, text = "Please check this."): LinkFrame => ({
    t: "msg",
    id,
    text,
    sentAt: "2026-12-24T20:00:00.000Z",
  });
  const texts = Effect.map(orchestrator.getThreadProjection(chat), ({ messages }) =>
    messages.map((message) => message.text),
  );
  const ended = Effect.map(Ref.get(fixture.transport.ends), (all) =>
    all.map((entry) => entry.linkId),
  );
  return { remote, sink, invite, link, unlink, msg, texts, ended };
});
type Actions = Effect.Success<ReturnType<typeof actions>>;

const live = <E>(name: string, body: (fixture: Fixture, act: Actions) => Effect.Effect<void, E>) =>
  it.live(name, () =>
    Effect.gen(function* () {
      const fixture = yield* setup;
      yield* actions(fixture).pipe(
        Effect.flatMap((act) => body(fixture, act)),
        Effect.provide(fixture.layer),
      );
    }).pipe(Effect.scoped, Effect.provide(Layer.merge(NodeServices.layer, linksOn))),
  );

describe("RemoteLinkService when something goes wrong", () => {
  live("a chat that can't be read for a moment asks for the message again", (fixture, act) =>
    Effect.gen(function* () {
      const linkId = yield* act.link("Bob");
      fixture.faults.unreadable = true;
      // `ended` would end the link for good on the other computer.
      const answer = yield* act.remote.received(linkId, act.msg("one"));
      assert.deepEqual(answer, { refused: "busy" });
      fixture.faults.unreadable = false;
      assert.equal(yield* act.remote.received(linkId, act.msg("one")), "delivered");
      assert.deepEqual(yield* act.texts, ["Please check this."]);
    }),
  );

  live(
    "an unlink still reaches the other computer after one that could not be saved",
    (fixture, act) =>
      Effect.gen(function* () {
        const first = yield* act.link("Bob");
        const second = yield* act.link("Carol");
        const told = yield* Deferred.make<void>();
        fixture.faults.saveState = (linkId) => (linkId === first ? Effect.fail(disk) : Effect.void);
        fixture.faults.end = (linkId) =>
          linkId === second ? Effect.asVoid(Deferred.succeed(told, undefined)) : Effect.void;
        yield* act.unlink(first);
        yield* act.unlink(second);
        yield* Deferred.await(told).pipe(Effect.timeoutOption("5 seconds"));
        assert.deepEqual(yield* act.ended, [first, second]);
      }),
  );

  live(
    "a link made while earlier ones are still being ended is not ended with them",
    (fixture, act) =>
      Effect.gen(function* () {
        const first = yield* act.link("Bob");
        const second = yield* act.link("Carol");
        const ending = yield* Deferred.make<void>();
        const goOn = yield* Deferred.make<void>();
        const settled = yield* Deferred.make<void>();
        fixture.faults.end = (linkId) =>
          linkId === first
            ? Deferred.succeed(ending, undefined).pipe(Effect.andThen(Deferred.await(goOn)))
            : linkId === second
              ? Effect.asVoid(Deferred.succeed(settled, undefined))
              : Effect.void;
        yield* act.unlink(first);
        yield* act.unlink(second);
        yield* Deferred.await(ending);
        const third = yield* act.link("Dave");
        yield* Deferred.succeed(goOn, undefined);
        yield* Deferred.await(settled).pipe(Effect.timeoutOption("5 seconds"));
        // Its own end comes last, so everything before it was heard.
        const fourth = yield* act.invite("last");
        const heard = yield* Deferred.make<void>();
        fixture.faults.end = (linkId) =>
          linkId === fourth ? Effect.asVoid(Deferred.succeed(heard, undefined)) : Effect.void;
        yield* act.unlink(fourth);
        yield* Deferred.await(heard);
        assert.deepEqual(yield* act.ended, [first, second, fourth]);
        assert.equal(yield* act.remote.received(third, act.msg("hi")), "delivered");
      }),
  );

  live(
    "an unlink is told to the other computer also when another link changes right after",
    (fixture, act) =>
      Effect.gen(function* () {
        const first = yield* act.link("Bob");
        const second = yield* act.link("Carol");
        const third = yield* act.link("Dave");
        const ending = yield* Deferred.make<void>();
        const goOn = yield* Deferred.make<void>();
        const told = yield* Deferred.make<void>();
        fixture.faults.end = (linkId) =>
          linkId === first
            ? Deferred.succeed(ending, undefined).pipe(Effect.andThen(Deferred.await(goOn)))
            : Effect.asVoid(Deferred.succeed(told, undefined));
        yield* act.unlink(first);
        yield* Deferred.await(ending);
        yield* act.unlink(second);
        yield* act.remote.received(third, { t: "facts", rev: 2, name: "Dave", working: true });
        yield* Deferred.succeed(goOn, undefined);
        yield* Deferred.await(told).pipe(Effect.timeoutOption("5 seconds"));
        assert.deepEqual(yield* act.ended, [first, second]);
      }),
  );

  live("a pasted invite whose link can't be saved is ended again", (fixture, act) =>
    Effect.gen(function* () {
      fixture.faults.saveState = () => Effect.fail(disk);
      const pasted = yield* Effect.exit(
        act.remote.command({
          action: "paste-invite",
          commandId: CommandId.make("paste"),
          threadId: chat,
          inviteUrl: "https://host.example.test/link#v=1&s=one",
          audience: "own",
        }),
      );
      assert.isTrue(Exit.isFailure(pasted));
      assert.lengthOf(yield* act.ended, 1);
    }),
  );
});
