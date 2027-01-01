import * as NodeServices from "@effect/platform-node/NodeServices";
import { NodeWS } from "@effect/platform-node/NodeSocket";
import * as NodeSocketServer from "@effect/platform-node/NodeSocketServer";
import * as Scope from "effect/Scope";
import * as Exit from "effect/Exit";
import { expect, it } from "@effect/vitest";
import * as Console from "effect/Console";
import {
  AuthAdministrativeScopes,
  DEFAULT_SERVER_SETTINGS,
  ORCHESTRATION_V2_WS_METHODS as rpc,
  EnvironmentId,
  CommandId,
  type OrchestrationV2Command,
  ThreadId,
  UsageLimitSourceId,
  WS_METHODS,
  WsRpcGroup,
  type ServerConfig,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { RpcGroup, RpcSerialization, RpcServer } from "effect/rpc";
import * as SocketServer from "effect/socket/SocketServer";
import * as TestClock from "effect/testing/TestClock";

import { presentConnectionState } from "../../../packages/client-runtime/src/connection/presentation.ts";
import {
  computer,
  makeNetworkClient,
} from "../../../packages/client-runtime/src/rpc/networkFaults.testkit.ts";
import { RESTART_CONTINUE_PROMPT } from "./orchestration-v2/RestartBackgroundNote.ts";
import {
  createPendingAttachmentId,
  parseAttachmentFileThreadSegment,
  resolveAttachmentPath,
} from "./attachmentStore.ts";
import { storeAttachmentUpload } from "./assets/AttachmentUpload.ts";
import { ServerConfig as LocalConfig } from "./config.ts";
import * as ThreadMessageIntake from "./orchestration-v2/ThreadMessageIntake.ts";
import * as RpcAuthorization from "./auth/RpcAuthorization.ts";
import * as EventLogCompaction from "./orchestration-v2/EventLogCompaction.ts";
import * as ProjectStore from "./orchestration-v2/ProjectStore.ts";
import {
  ask,
  pendingRequest,
  type Step,
  bootServer,
  createProject,
  createThread,
  makeFaultFolder,
  userMessage,
  type FaultServer,
} from "./orchestration-v2/testkit/FaultHarness.ts";
import * as ProjectEnrichment from "./project/ProjectEnrichmentService.ts";
import { subscribeOrchestrationV2Shell, subscribeOrchestrationV2Thread } from "./ws.ts";

const makeDice = (seed: number) => {
  let state = seed >>> 0;
  const next = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let mixed = Math.imul(state ^ (state >>> 15), state | 1);
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61);
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4_294_967_296;
  };
  const upTo = (limit: number) => Math.floor(next() * limit);
  const one = <A>(options: ReadonlyArray<A>) => options[upTo(options.length)]!;
  return { next, upTo, one };
};
type Methods = RpcGroup.Rpcs<typeof WsRpcGroup>;
const method = <T extends Methods["_tag"]>(name: T) =>
  WsRpcGroup.requests.get(name) as Extract<Methods, { _tag: T }>;
const group = RpcGroup.make(
  method(WS_METHODS.serverProbe),
  method(WS_METHODS.subscribeServerConfig),
  method(rpc.dispatchCommand),
  method(rpc.subscribeThread),
  method(rpc.subscribeShell),
);

const config: ServerConfig = {
  environment: computer,
  auth: {
    policy: "loopback-browser",
    bootstrapMethods: ["one-time-token"],
    sessionMethods: ["browser-session-cookie"],
    sessionCookieName: "test",
  },
  cwd: "/test",
  keybindingsConfigPath: "/test/keys",
  keybindings: [],
  issues: [],
  providers: [],
  availableEditors: [],
  settings: DEFAULT_SERVER_SETTINGS,
  shellResumeCompletionMarker: true,
  threadResumeCompletionMarker: true,
  observability: {
    logsDirectoryPath: "/test",
    localTracingEnabled: false,
    otlpTracesEnabled: false,
    otlpLogsEnabled: false,
    otlpMetricsEnabled: false,
  },
};

const listen = Effect.fnUntraced(function* (
  server: FaultServer,
  environmentId = computer.environmentId,
) {
  const listener = yield* NodeSocketServer.makeWebSocket({ host: "127.0.0.1", port: 0 });
  if (!("port" in listener.address)) return yield* Effect.die("Missing port");
  const url = `ws://127.0.0.1:${listener.address.port}/ws`;
  const changes = yield* PubSub.unbounded<ProjectEnrichment.ProjectEnrichmentChange>();
  const updates = yield* SubscriptionRef.make("before");
  const handlers = group.toLayer({
    [WS_METHODS.serverProbe]: () => Effect.succeed({}),
    [WS_METHODS.subscribeServerConfig]: () =>
      Stream.make({
        type: "snapshot" as const,
        version: 1 as const,
        config: { ...config, environment: { ...computer, environmentId } },
      }).pipe(
        Stream.concat(
          SubscriptionRef.changes(updates).pipe(
            Stream.map((value) => ({
              type: "usageLimitSourcesUpdated" as const,
              version: 1 as const,
              payload: {
                sources: [
                  {
                    id: UsageLimitSourceId.make(value),
                    kind: "cliproxy" as const,
                    label: value,
                    checkedAt: "2026-12-01T12:00:00Z",
                    accounts: [],
                  },
                ],
              },
            })),
          ),
        ),
      ),
    [rpc.subscribeShell]: (input) => Stream.unwrap(subscribeOrchestrationV2Shell(input)),
    [rpc.subscribeThread]: (input) => Stream.unwrap(subscribeOrchestrationV2Thread(input)),
    [rpc.dispatchCommand]: (command) =>
      ThreadMessageIntake.dispatchCommand(command).pipe(Effect.orDie),
  });
  yield* RpcServer.make(group).pipe(
    Effect.provide(
      Layer.mergeAll(
        handlers,
        RpcAuthorization.layer(AuthAdministrativeScopes),
        RpcServer.layerProtocolSocketServer,
      ),
    ),
    Effect.provideService(SocketServer.SocketServer, listener),
    Effect.provide(
      Layer.mergeAll(
        RpcSerialization.layerJson,
        ProjectStore.layer,
        EventLogCompaction.layerCursorMemory(),
        Layer.mock(ProjectEnrichment.ProjectEnrichmentService)({
          subscribeChanges: PubSub.subscribe(changes),
          getAvailable: () =>
            Effect.succeed({
              repositoryIdentity: null,
              faviconPath: null,
              repositoryIdentityResolved: false,
            }),
        }),
      ),
    ),
    Effect.provide(server.context),
    Effect.forkScoped({ startImmediately: true }),
  );
  return { connect: () => new NodeWS.WebSocket(url), updates };
});

type Client = Effect.Success<ReturnType<typeof makeNetworkClient>>;
type Message = ReturnType<typeof userMessage>;
export type ClientOptions = Omit<
  Parameters<typeof makeNetworkClient>[0],
  "connect" | "twoRoutes" | "random"
> & {
  readonly tick?: (elapsed: number) => Promise<void>;
  readonly sendMessages?: (
    send: Client["send"],
    messages: readonly Message[],
  ) => Effect.Effect<void, Effect.Error<ReturnType<Client["send"]>>>;
};
const faults = [
  "silent",
  "no download",
  "no upload",
  "delay",
  "close",
  "no greeting",
  "route",
  "restart",
  "offline",
] as const;
const interactions = ["question", "approval", "stop", "edit", "stream"] as const;
const sleeps = [0, 5000, 300000, 28800000] as const;

function trip(seed: number) {
  const { one, upTo } = makeDice(seed);
  const fault = one(faults);
  const plan = {
    seed,
    fault,
    action: fault === "restart" ? ("stream" as const) : one(interactions),
    sleep: fault === "restart" ? one(sleeps.slice(1)) : one(sleeps),
    away: 1000 + upTo(24) * 1000,
    openWhileAway: one([true, false]),
    beforeSend: upTo(1000),
    wakeEarly: one([true, false]),
    foreground: one([true, false]),
    repeat: one([true, false]),
    slowStart: upTo(6) === 0,
  };
  // Replay measured regressions with different send and first-open times.
  const scenario = process.env.NETWORK_SCENARIO;
  if (
    scenario === "foreground" ||
    scenario === "greeting" ||
    scenario === "twice" ||
    scenario === "slow"
  ) {
    plan.slowStart = scenario === "slow";
    plan.action = "stream";
    plan.fault = scenario === "greeting" ? "no greeting" : "silent";
    plan.away = scenario === "greeting" ? 19_000 : plan.slowStart ? 9000 : 1000;
    plan.sleep = 0;
    plan.foreground = scenario === "foreground";
    plan.repeat = scenario === "twice";
  }
  if (scenario === "wake") {
    plan.slowStart = true;
    plan.action = "question";
    plan.fault = "no download";
    plan.away = 6000;
    plan.sleep = 5000;
    plan.wakeEarly = true;
    plan.foreground = true;
    plan.repeat = false;
  }
  if (scenario === "upstream") {
    plan.slowStart = false;
    plan.action = "question";
    plan.fault = "no upload";
    plan.away = 2000;
    plan.sleep = 0;
    plan.foreground = false;
    plan.repeat = false;
  }
  return plan;
}

// A one-pixel PNG. Finish the upload just before the connection drops so a
// missing receipt exercises the real pending-file claim on replay.
const bytes = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAAAAAA6fptVAAAACklEQVR4nGOoBwAAgQCA05RTSgAAAABJRU5ErkJggg==",
  "base64",
);
const photo = {
  type: "image" as const,
  id: createPendingAttachmentId(),
  name: "photo.png",
  mimeType: "image/png",
  sizeBytes: bytes.length,
};

const travel = Effect.fnUntraced(function* (options: ClientOptions, plan: ReturnType<typeof trip>) {
  const { fault, action, sleep, away, openWhileAway, beforeSend, wakeEarly } = plan;
  const id = ThreadId.make(`travel-${plan.seed}`);
  const messages = [
    { ...userMessage(id, "First", "queue"), attachments: [photo] },
    userMessage(id, "Second", "queue"),
  ];
  const folder = yield* makeFaultFolder;
  const home = yield* makeFaultFolder;
  const steps: Step[] = [{ say: "Started" }];
  if (action === "approval") steps.push({ approval: "pick" });
  else if (action === "question") steps.push({ question: "pick" });
  else steps.push({ gate: "hold" });
  steps.push({ say: "Finished" });
  const jobs = { work: steps };
  let server = yield* bootServer({ folder, home, jobs });
  const other = yield* bootServer({ folder: yield* makeFaultFolder, jobs: {} });
  for (const computer of [server, other]) {
    yield* createProject(computer);
    yield* computer.dispatch(createThread(id));
  }
  yield* server.dispatch(userMessage(id, ask("work")));
  if (action === "edit") yield* server.dispatch(userMessage(id, "Original", "queue"));
  yield* server.settle(2);
  const { runs } = yield* server.projections.getThreadRecords(id, ["runs"]);
  const commands: OrchestrationV2Command[] = [];
  const commandId = CommandId.make("interaction");
  if (action === "question" || action === "approval") {
    const request = Option.getOrThrow(yield* pendingRequest(server, id));
    commands.push({
      type: "runtime-request.respond",
      threadId: id,
      commandId,
      requestId: request.id,
      ...(action === "question" ? { answers: { q: "Red" } } : { decision: "accept" as const }),
    });
  } else if (action === "edit")
    commands.push({
      type: "queued-run.edit",
      commandId,
      threadId: id,
      runId: runs.find((run) => run.status === "queued")!.id,
      text: "Edited",
    });
  else if (action === "stop")
    commands.push({
      type: "run.interrupt",
      commandId,
      threadId: id,
      runId: runs[0]!.id,
      holdQueue: true,
    });
  const scope = yield* Scope.fork(yield* Scope.Scope);
  let host = yield* listen(server).pipe(Scope.provide(scope));
  const client = yield* makeNetworkClient({
    ...options,
    random: makeDice(plan.seed).next,
    connect: () => host.connect(),
    twoRoutes: fault === "route",
  });
  const otherId = EnvironmentId.make("unaffected");
  const stable = yield* makeNetworkClient({
    random: makeDice(plan.seed + 1).next,
    timings: options.timings,
    environmentId: otherId,
    ...(yield* listen(other, otherId)),
  });
  const stableChat = yield* stable.open(id);
  let chat = openWhileAway ? undefined : yield* client.open(id);

  // Yield to the loopback sockets and SQLite between ticks. Only virtual time
  // determines the deadlines, including the 3s transit delay.
  const advance = Effect.fnUntraced(function* (ms: number) {
    yield* TestClock.adjust(ms);
    client.flush();
    if (options.tick) yield* Effect.promise(() => options.tick!(ms));
    yield* server.settle(0);
    const healthy = yield* SubscriptionRef.get(stable.supervisor.state);
    expect(healthy.generation).toBeLessThanOrEqual(1);
    expect(healthy.checking).toBeFalsy();
    if (healthy.generation === 1) expect(healthy.phase).toBe("connected");
  });
  yield* server.settle(0);
  yield* advance(200);
  yield* advance(200);
  expect((yield* SubscriptionRef.get(stableChat)).status).toBe("live");
  expect((yield* SubscriptionRef.get(client.supervisor.state)).phase).toBe("connected");

  if (plan.slowStart) {
    // Train the socket on a slow path, then strand its first spare.
    client.fault("delay");
    for (let second = 0; second < 18; second++) yield* advance(1000);
    client.fault("good");
    for (let second = 0; second < 4; second++) yield* advance(1000);
  }
  const result = yield* storeAttachmentUpload(
    {
      ...photo,
      version: 1,
      kind: "attachment-upload",
      attachmentId: photo.id,
      expiresAt: Date.parse("2026-12-02T12:00:00Z"),
    },
    bytes,
  ).pipe(Effect.provide(server.context));
  expect(result.ok).toBe(true);
  const beforeFault = client.dials.length;
  if (fault === "route") {
    client.fault("silent", "direct.test");
    yield* client.changeRoute;
  } else if (fault === "no greeting") {
    client.fault("close");
    client.fault("no greeting");
  } else if (fault === "restart" || fault === "offline") {
    client.fault("silent");
    yield* client.setNetwork("offline");
  } else client.fault(fault);
  yield* advance(beforeSend);
  chat ??= yield* client.open(id);

  const sendMessages =
    options.sendMessages?.(client.send, messages) ??
    Effect.forEach(messages, client.send, { discard: true });
  const submitted = yield* Effect.forEach(commands, client.send).pipe(
    Effect.andThen(sendMessages),
    Effect.forkChild,
  );
  const steady = yield* Effect.forkChild(stable.send(userMessage(id, "Still here")));
  if (action === "stream" && fault !== "restart") yield* server.openGate("hold");
  if (fault === "restart") {
    yield* Scope.close(scope, Exit.void);
    const from = yield* server.kill;
    server = yield* bootServer({ folder, home, jobs, from, openGates: ["hold"] });
    host = yield* listen(server);
  }
  yield* SubscriptionRef.set(host.updates, "away");
  if (sleep && wakeEarly) {
    yield* client.resume(sleep);
    if (fault === "restart" || fault === "offline") yield* client.setNetwork("offline");
  }
  for (let elapsed = 0; elapsed < away; elapsed += 1000) {
    if (fault === "no upload") yield* SubscriptionRef.set(host.updates, "away/" + elapsed);
    yield* advance(1000);
    const status = presentConnectionState(yield* SubscriptionRef.get(client.supervisor.state));
    // Give a resumed socket its normal heartbeat interval to drain buffered bytes.
    if (elapsed >= 8000 && status.phase === "connected" && (yield* client.silence) > 8200) {
      expect(status.checking, `Seed ${plan.seed}, after ${elapsed + 1000} ms`).toBe(true);
    }
  }
  client.fault("good");
  if (fault === "offline" || fault === "restart") {
    expect(client.dials.length - beforeFault).toBeLessThanOrEqual(1);
    yield* client.setNetwork("online");
  }
  if (fault === "route") {
    client.fault("silent", "alternate.test");
    yield* client.changeRoute;
  }
  if (sleep && !wakeEarly) yield* client.resume(sleep);
  if (plan.foreground) yield* client.foreground;
  // A fresh edit and limit update distinguish a live view from a cached one.
  const timeToCurrent = Effect.fnUntraced(function* (title: string) {
    const rename = server.dispatch({
      type: "thread.metadata.update",
      threadId: id,
      commandId: CommandId.make("rename-" + title),
      title,
    });
    if (fault !== "no upload") yield* rename;
    yield* SubscriptionRef.set(host.updates, title);
    let recovered = 0;
    const state = Effect.gen(function* () {
      const transport = presentConnectionState(yield* SubscriptionRef.get(client.supervisor.state));
      const cfg = Option.getOrUndefined(yield* SubscriptionRef.get(client.config));
      const detail = yield* SubscriptionRef.get(chat!);
      const list = yield* SubscriptionRef.get(client.shell);
      const row = Option.getOrUndefined(list.snapshot)?.threads.find((thread) => thread.id === id);
      const view = Option.getOrUndefined(detail.data);
      return {
        connected: transport.phase === "connected" && !transport.checking,
        list: list.status === "live" && row?.title === title && row.pendingRuntimeRequest === null,
        limits:
          cfg?.config.usageLimitSources?.[0]?.id === (yield* SubscriptionRef.get(host.updates)),
        delivered: submitted.pollUnsafe() !== undefined,
        chat:
          detail.status === "live" &&
          view?.thread.title === title &&
          !!view.messages.some((message) => message.text === "Second"),
      };
    });
    while (recovered < 60000 && !Object.values(yield* state).every(Boolean)) {
      if (fault === "no upload" && recovered === 4000) yield* rename;
      // An old socket can still carry unsolicited updates in one direction.
      if (fault === "no upload" && recovered % 1000 === 0)
        yield* SubscriptionRef.set(host.updates, title + "/" + recovered);
      yield* advance(200);
      recovered += 200;
    }
    expect(yield* state, `Seed ${plan.seed}: ${client.dials.join(", ")}`).toEqual({
      connected: true,
      list: true,
      limits: true,
      delivered: true,
      chat: true,
    });
    return recovered;
  });
  const recovered = yield* timeToCurrent("Back");
  yield* Fiber.join(submitted);
  yield* Fiber.join(steady);
  if (action === "edit") yield* server.openGate("hold");
  yield* server.settle(3);
  yield* advance(200);
  const shown = Option.getOrThrow((yield* SubscriptionRef.get(chat)).data);
  const saved = yield* server.projections.getThreadProjection(id);
  // Restart can add its own internal continuation, outside the visible turn order.
  const visible = (view: typeof saved) =>
    view.messages.filter((m) => m.text !== RESTART_CONTINUE_PROMPT);
  expect(shown.messages.map((m) => m.id).sort()).toEqual(saved.messages.map((m) => m.id).sort());
  const texts = (view: typeof saved) =>
    visible(view).map((m) => [m.role, m.text, m.attachments.map((a) => a.id)]);
  expect(texts(shown)).toEqual(texts(saved));
  expect(
    visible(saved)
      .filter((m) => m.role === "user")
      .map((m) => m.text),
  ).toEqual([ask("work"), ...(action === "edit" ? ["Edited"] : []), "First", "Second"]);
  const attached = saved.messages.find((m) => m.text === "First")!.attachments;
  expect(attached).toHaveLength(1);
  const attachment = attached[0]!;
  expect(attachment.id).not.toBe(photo.id);
  const { attachmentsDir } = yield* LocalConfig.pipe(Effect.provide(server.context));
  const path = resolveAttachmentPath({ attachmentsDir, attachment });
  const fs = yield* FileSystem.FileSystem;
  expect(Buffer.from(yield* fs.readFile(path!))).toEqual(bytes);
  const files = yield* fs.readDirectory(attachmentsDir);
  expect(files.filter((name) => parseAttachmentFileThreadSegment(name) === id)).toHaveLength(1);
  const live = yield* server.threads.getThreadShell(id);
  const listed = Effect.map(SubscriptionRef.get(client.shell), (shell) =>
    Option.getOrThrow(shell.snapshot).threads.find((t) => t.id === id),
  );
  // On a delayed line the last row can follow the chat itself by a moment.
  for (let late = 0; late < 800 && (yield* listed)?.status !== live?.status; late += 200)
    yield* advance(200);
  const row = yield* listed;
  expect(row?.status).toBe(live?.status);
  expect(row?.activeRunId).toBe(live?.activeRunId);
  let second = 0;
  if (plan.repeat) {
    // The last connection got a heartbeat before the next Wi-Fi change.
    yield* advance(2000);
    yield* advance(500);
    client.fault("silent");
    yield* advance(500);
    client.fault("good");
    second = yield* timeToCurrent("Home");
  }
  expect(stable.dials).toHaveLength(1);
  expect(
    Option.getOrThrow((yield* SubscriptionRef.get(stableChat)).data).messages.map((m) => m.text),
  ).toContain("Still here");
  expect(client.dials.length).toBeLessThan(20);
  return { recovered, second, dials: client.dials.length };
}, Effect.scoped);

// NETWORK_SEED and NETWORK_CASES replay a single failure or run a longer sweep.
const trips = process.env.NETWORK_CASES
  ? Array.from({ length: Number(process.env.NETWORK_CASES) }, (_, i) =>
      trip(Number(process.env.NETWORK_SEED ?? 1) + i),
    )
  : [1, 2, 4, 7, 8, 12, 14, 15, 18, 29, 30, 93].map(trip);

export function checkTrips(surface: string, client: () => ClientOptions) {
  it.effect.each(trips)(
    `stays current on the ${surface} after $fault, $action, seed $seed`,
    (plan) =>
      Effect.gen(function* () {
        const result = yield* travel(client(), plan).pipe(Effect.provide(NodeServices.layer));
        if (process.env.NETWORK_CASES)
          yield* Console.log({ plan, ...result }).pipe(
            Effect.provideService(Console.Console, Console.Console.defaultValue()),
          );
        // While updates still arrive, only a heartbeat left open for a whole silence says that the
        // line is broken: a healthy one can get seconds slower.
        const limit = plan.fault === "no upload" ? 13_000 : 10_000;
        expect(result.recovered).toBeLessThanOrEqual(limit);
        expect(result.second).toBeLessThanOrEqual(10_000);
      }),
  );
}
