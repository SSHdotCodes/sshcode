import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  CommandId,
  EnvironmentId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
  type ServerSettings as ContractServerSettings,
  type ThreadLinkShell,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { FetchHttpClient } from "effect/http";

import * as NativeIcons from "../../assets/NativeAppIconResolver.ts";
import * as Auth from "../../auth/EnvironmentAuth.ts";
import * as Secrets from "../../auth/ServerSecretStore.ts";
import * as Diff from "../../checkpointing/CheckpointDiffQuery.ts";
import * as Config from "../../config.ts";
import * as Devices from "../../e2e/E2eDeviceStore.ts";
import * as Environment from "../../environment/ServerEnvironment.ts";
import { CodexProviderCapabilitiesV2 } from "../../orchestration-v2/Adapters/CodexAdapterV2.ts";
import * as CommandReceiptStore from "../../orchestration-v2/CommandReceiptStore.ts";
import * as EffectWorker from "../../orchestration-v2/EffectWorker.ts";
import * as EventSink from "../../orchestration-v2/EventSink.ts";
import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import * as ProviderAdapterRegistry from "../../orchestration-v2/ProviderAdapterRegistry.ts";
import * as RemoteLinkService from "../../orchestration-v2/RemoteLinkService.ts";
import * as ProviderReplayHarness from "../../orchestration-v2/testkit/ProviderReplayHarness.ts";
import {
  makeTestAdapter,
  type CapturedTurn,
} from "../../orchestration-v2/testkit/ProviderSwitch.testkit.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as ProcessRunner from "../../processRunner.ts";
import * as Favicon from "../../project/ProjectFaviconResolver.ts";
import * as Providers from "../../provider/ProviderRegistry.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as VcsProcess from "../../vcs/VcsProcess.ts";
import * as WorkspacePaths from "../../workspace/WorkspacePaths.ts";
import { makeLoopbackAddressChecker, TEST_HOST_CERT } from "../fakeLinkHost.test-utils.ts";
import * as LinkHost from "../LinkHost.ts";
import { makeLiveLinkDialerTransport, type LinkDialerTransport } from "../LinkDialerTransport.ts";
import * as LinkServices from "../LinkServices.ts";
import { LinkRuntime } from "../LinkRuntime.ts";

export const HOST_NAME = "host.example.test";
export const selection = {
  instanceId: ProviderInstanceId.make("codex"),
  model: "fixture-model",
};
export const projectId = ProjectId.make("link-two-servers");

type RequireState = "on" | "off" | "locked";

/** The test hook: the dialer resolves only the host's name, to loopback, on the TLS front. */
export const testDialerTransport = (tlsPort: number) =>
  makeLiveLinkDialerTransport({
    addressChecker: makeLoopbackAddressChecker(HOST_NAME),
    port: tlsPort,
    tls: { ca: TEST_HOST_CERT, rejectUnauthorized: true },
  });

/** Shared across restarts of one side: the require switch and what its provider saw. */
export interface SideState {
  readonly require: Ref.Ref<RequireState>;
  readonly requireChanges: PubSub.PubSub<Devices.DeviceChange>;
  readonly captured: Ref.Ref<ReadonlyArray<CapturedTurn>>;
  /** Outgoing link connection attempts (`openSocket`) and invite redemptions, in order. */
  readonly dials: Ref.Ref<number>;
}

export const makeSideState: Effect.Effect<SideState> = Effect.all({
  require: Ref.make<RequireState>("off"),
  requireChanges: PubSub.unbounded<Devices.DeviceChange>(),
  captured: Ref.make<ReadonlyArray<CapturedTurn>>([]),
  dials: Ref.make(0),
});

/** Test settings that publish their changes, as the file-backed service does. */
const settingsWithChanges = (overrides: Parameters<typeof ServerSettings.layerTest>[0]) =>
  Layer.effect(
    ServerSettings.ServerSettingsService,
    Effect.gen(function* () {
      const inner = yield* ServerSettings.ServerSettingsService;
      const changes = yield* PubSub.unbounded<ContractServerSettings>();
      const published = <E>(effect: Effect.Effect<ContractServerSettings, E>) =>
        effect.pipe(Effect.tap((next) => PubSub.publish(changes, next)));
      return {
        ...inner,
        updateSettings: (patch, guard) => published(inner.updateSettings(patch, guard)),
        modifySettings: (update) => published(inner.modifySettings(update)),
        streamChanges: Stream.fromPubSub(changes),
        subscribeChanges: Effect.map(PubSub.subscribe(changes), (queue) =>
          Stream.fromSubscription(queue),
        ),
      } satisfies ServerSettings.ServerSettingsService["Service"];
    }),
  ).pipe(Layer.provide(ServerSettings.layerTest(overrides)));

export type DialerOnlyStackServices =
  | Orchestrator.OrchestratorV2
  | EventSink.EventSinkV2
  | EffectWorker.OrchestrationEffectWorkerV2
  | RemoteLinkService.RemoteLinkService
  | LinkServices.RemoteLinkInvites
  | Devices.E2eDeviceStore
  | Secrets.ServerSecretStore
  | ServerSettings.ServerSettingsService
  | LinkServices.RemoteLinksSwitch;

export interface DialerOnlyStack {
  readonly name: "dialer";
  readonly context: Context.Context<DialerOnlyStackServices>;
  readonly port: undefined;
  readonly stop: Effect.Effect<void>;
}

export interface DialerOnlyStackInput {
  readonly home: string;
  readonly cwd: string;
  /** Where the dialer's transport connects: the TLS front's port. */
  readonly tlsPort: number;
  /** Replies of the fake provider by thread and run ordinal. */
  readonly responses?: Readonly<Record<string, Readonly<Record<number, string>>>>;
  /** The owner's link switch at start (default on). */
  readonly remoteLinks?: boolean;
  readonly withRelayLinkHost?: boolean;
}

const dialerOnlyStackLayer = (input: DialerOnlyStackInput, side: SideState) =>
  Effect.sync(() => {
    const database = SqlitePersistence.layerFromPath(`${input.home}/state.sqlite`).pipe(
      Layer.provide(NodeServices.layer),
    );
    const adapter = makeTestAdapter({
      driver: ProviderDriverKind.make("codex"),
      instanceId: selection.instanceId,
      capabilities: CodexProviderCapabilitiesV2,
      modelSelection: selection,
      capturedTurns: side.captured,
      responseByRunOrdinal: {},
      ...(input.responses === undefined ? {} : { responseByThreadId: input.responses }),
    });
    const orchestration = ProviderReplayHarness.layerWithRegistry(
      { name: "link-dialer-only", runtimePolicyOverride: { cwd: input.cwd } },
      ProviderAdapterRegistry.layerFromAdapters([adapter]),
      { databaseLayer: database, runEffectWorker: true, recoverOnStartup: true },
    );
    const settings = settingsWithChanges({
      defaultModelSelection: selection,
      ...(input.remoteLinks === false ? {} : { remoteLinks: true }),
    });
    const threads = ThreadManagementService.layer.pipe(
      Layer.provide(orchestration),
      Layer.provide(settings),
      Layer.provide(CommandReceiptStore.layer.pipe(Layer.provide(database))),
    );
    const base = Layer.mergeAll(
      Config.layerTest(input.cwd, input.home),
      Layer.mock(Providers.ProviderRegistry)({
        getProviders: Effect.succeed([
          {
            instanceId: selection.instanceId,
            driver: ProviderDriverKind.make("codex"),
            enabled: true,
            installed: true,
            version: null,
            status: "ready",
            auth: { status: "authenticated" },
            checkedAt: "2026-11-29T00:00:00Z",
            models: [
              {
                slug: "fixture-model",
                name: "Fixture Model",
                isCustom: false,
                capabilities: null,
              },
            ],
            skills: [],
            slashCommands: [],
          },
        ]),
      }),
      Layer.succeed(Environment.ServerEnvironmentIdentity, {
        getEnvironmentId: Effect.succeed(EnvironmentId.make("dialer-machine")),
      }),
      Layer.mock(Environment.ServerEnvironment)({
        getEnvironmentId: Effect.succeed(EnvironmentId.make("dialer-machine")),
      }),
      Layer.succeed(HostProcess.Environment, {
        HOME: "/Users/dialerowner",
        USER: "dialerowner",
        TMPDIR: process.env.TMPDIR ?? "/tmp",
      }),
      Layer.mock(ProcessRunner.ProcessRunner)({
        run: () =>
          Effect.succeed({
            code: 1 as import("effect/process/ChildProcessSpawner").ExitCode,
            stdout: "",
            stderr: "",
            timedOut: false,
            stdoutTruncated: false,
            stderrTruncated: false,
            stdoutInvalidUtf8: false,
            stderrInvalidUtf8: false,
          }),
      }),
      Layer.mock(Devices.E2eDeviceStore)({
        requireState: Ref.get(side.require),
        changes: Stream.fromPubSub(side.requireChanges),
      }),
      Layer.mock(Diff.CheckpointDiffQuery)({}),
      Layer.mock(WorkspacePaths.WorkspacePaths)({}),
      Layer.mock(Favicon.ProjectFaviconResolver)({}),
      Layer.mock(NativeIcons.NativeAppIconResolver)({}),
      FetchHttpClient.layer,
      VcsProcess.layer,
    );
    const auth = Auth.layer.pipe(Layer.provideMerge(Secrets.layer), Layer.provide(database));
    const linkSwitch = LinkServices.layerSwitch.pipe(Layer.provideMerge(settings));
    const live = testDialerTransport(input.tlsPort);
    const transport: LinkDialerTransport = {
      redeemInvite: (invite) =>
        Ref.update(side.dials, (n) => n + 1).pipe(Effect.andThen(live.redeemInvite(invite))),
      openSocket: (origin, token) =>
        Ref.update(side.dials, (n) => n + 1).pipe(Effect.andThen(live.openSocket(origin, token))),
    };
    const baseLinks = Layer.merge(
      LinkServices.layerWithTransport(transport),
      LinkServices.layerInvites,
    );
    const links = input.withRelayLinkHost
      ? baseLinks.pipe(Layer.provideMerge(LinkHost.layer), Layer.provideMerge(linkSwitch))
      : baseLinks.pipe(Layer.provideMerge(linkSwitch));
    return links.pipe(
      Layer.provideMerge(auth),
      Layer.provideMerge(threads),
      Layer.provideMerge(orchestration),
      Layer.provideMerge(base),
      Layer.provideMerge(NodeServices.layer),
    );
  });

export const makeRelayStackLayer = dialerOnlyStackLayer;

/** Starts a dialer-only stack without a host listener. */
export const startDialerOnlyStack = (input: DialerOnlyStackInput, side: SideState) =>
  Effect.gen(function* () {
    const scope = yield* Scope.make();
    const layer = yield* dialerOnlyStackLayer(input, side);
    const context = yield* Layer.buildWithScope(layer, scope);
    Context.get(context as Context.Context<LinkRuntime>, LinkRuntime);
    return {
      name: "dialer",
      context,
      port: undefined,
      stop: Scope.close(scope, Exit.void),
    } satisfies DialerOnlyStack;
  });

export const on = <S, A, E, R extends S>(
  stack: { readonly context: Context.Context<S> },
  effect: Effect.Effect<A, E, R>,
) => Effect.provide(effect, stack.context);

export const createChat = (
  threadId: ThreadId,
  title: string,
  cwd: string | null,
  project = projectId,
) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make(`create:${threadId}`),
      threadId,
      title,
      projectId: project,
      modelSelection: selection,
      runtimeMode: "full-access",
      interactionMode: "default",
      createdBy: "user",
      creationSource: "web",
      branch: null,
      worktreePath: cwd,
    });
  });

/** The chat's remote link as a client's shell shows it. */
export const remoteLinkOf = (threadId: ThreadId, linkId: CommandId) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const shell = yield* orchestrator.getThreadShell(threadId);
    return (shell?.threadLinks ?? []).find((entry) => entry.id === linkId) as
      | (ThreadLinkShell & { readonly remote?: NonNullable<ThreadLinkShell["remote"]> })
      | undefined;
  });

/**
 * Waits until `check` returns a value, re-running it after every event committed on the chat
 * (no sleeps: the event that changes the chat wakes the check).
 */
export const awaitThread = <A, E, R>(
  threadId: ThreadId,
  check: Effect.Effect<A | undefined, E, R>,
) =>
  Effect.gen(function* () {
    const sink = yield* EventSink.EventSinkV2;
    const after = yield* sink.latestSequence().pipe(Effect.orElseSucceed(() => 0));
    const now = yield* check;
    if (now !== undefined) return now;
    const found = yield* sink.stream({ threadId, afterSequence: after }).pipe(
      Stream.mapEffect(() => check),
      Stream.filter((value): value is A => value !== undefined),
      Stream.runHead,
    );
    if (found._tag === "None") return yield* Effect.die("The chat's event stream ended.");
    return found.value;
  });

/** Waits for the chat's remote link to satisfy `predicate`. */
export const awaitRemote = (
  threadId: ThreadId,
  linkId: CommandId,
  predicate: (remote: NonNullable<ThreadLinkShell["remote"]>) => boolean,
) =>
  awaitThread(
    threadId,
    Effect.map(remoteLinkOf(threadId, linkId), (link) =>
      link?.remote !== undefined && predicate(link.remote) ? link.remote : undefined,
    ),
  );

export const ThreadIds = {
  host: ThreadId.make("host-chat"),
  dialer: ThreadId.make("dialer-chat"),
};
