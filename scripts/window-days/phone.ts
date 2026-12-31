// @effect-diagnostics nodeBuiltinImport:off preferSchemaOverJson:off - Only the window day's disposable homes.
import * as NodeChildProcess from "node:child_process";
import * as NodePath from "node:path";
import * as NodeSocket from "@effect/platform-node/NodeSocket";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import { RpcClient, RpcSerialization } from "effect/rpc";
import { Socket } from "effect/socket";
import {
  bootstrapRemoteBearerSession,
  resolveRemoteWebSocketConnectionUrl,
} from "../../packages/client-runtime/src/authorization/remote.ts";
import { appendOrchestrationProtocol } from "../../packages/client-runtime/src/connection/compatibility.ts";
import {
  applyDraftFrame,
  startDraftSync,
  syncableDrafts,
} from "../../packages/client-runtime/src/state/composerSync.ts";
import {
  composerSyncKey,
  ORCHESTRATION_V2_WS_METHODS,
  ThreadId,
  WS_METHODS,
  WsRpcGroup,
} from "../../packages/contracts/src/index.ts";
import type { Computer } from "./sandbox.ts";

// The windows use the first pairing. Give the Node client its own session and storage.
function anotherPairing({ home }: Computer) {
  const output = NodeChildProcess.execFileSync(
    process.execPath,
    [
      "src/bin.ts",
      "auth",
      "pairing",
      "create",
      "--base-dir",
      NodePath.join(home, "base"),
      "--json",
    ],
    {
      cwd: NodePath.resolve(import.meta.dirname, "../../apps/server"),
      env: { PATH: process.env.PATH, HOME: NodePath.join(home, "home"), TMPDIR: home },
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  return (JSON.parse(output) as { credential: string }).credential;
}

export function phoneStorage() {
  return { drafts: {} as Record<string, string>, receipts: new Map<string, string>() };
}

// The default first ping and the idle deadline are both five seconds. If the timer
// wakes even a millisecond late, an idle computer loses its draft subscription
// before it has a chance to answer. Ping earlier, keeping the same deadline.
export const phoneProtocol = RpcClient.layerProtocolSocket({
  pingInterval: "2 seconds",
  pingTimeout: "5 seconds",
}).pipe(Layer.provide(RpcSerialization.layerJson));

type Port = Parameters<typeof startDraftSync>[0];
type Conflict = NonNullable<Parameters<Port["conflict"]>[1]>;

/** Run the mobile draft state machine with independent storage and a real RPC connection.
 * A suspended client sees a fresh snapshot on wake, missing the intermediate edits. */
export const connectPhone = Effect.fn(function* (
  computer: Computer,
  storage: ReturnType<typeof phoneStorage>,
  second = false,
) {
  const { origin } = computer;
  const clientMetadata = { surface: "mobile", appVersion: "0.0.45" } as const;
  const access = yield* bootstrapRemoteBearerSession({
    httpBaseUrl: origin,
    credential: second
      ? new URLSearchParams(new URL(computer.signIn).hash.slice(1)).get("token")!
      : anotherPairing(computer),
    clientMetadata,
  }).pipe(Effect.provide(FetchHttpClient.layer));
  const url = yield* resolveRemoteWebSocketConnectionUrl({
    wsBaseUrl: origin.replace("http:", "ws:"),
    httpBaseUrl: origin,
    bearerToken: access.access_token,
    clientMetadata,
  }).pipe(Effect.provide(FetchHttpClient.layer));
  const protocol = phoneProtocol.pipe(
    Layer.provide(
      Socket.layerWebSocket(appendOrchestrationProtocol(url)).pipe(
        Layer.provide(NodeSocket.layerWebSocketConstructor),
      ),
    ),
  );
  const layer = yield* Layer.build(protocol);
  const client = yield* RpcClient.make(WsRpcGroup).pipe(Effect.provide(layer));
  const config = yield* client[WS_METHODS.serverGetConfig]({}).pipe(Effect.timeout("15 seconds"));
  const { environmentId } = config.environment;
  const key = (chat: string) => environmentId + ":" + chat;
  const conflicts = new Map<string, Conflict>();
  let change = () => {};
  let asleep = false;
  let remote: ReadonlyMap<string, string> = new Map();
  const ready = Promise.withResolvers<void>();
  const sync = startDraftSync({
    environmentId,
    read: () => syncableDrafts(environmentId, storage.drafts, (text) => text),
    watch: (notify) => {
      change = notify;
      return () => {
        change = () => {};
      };
    },
    apply: (chat, text) => {
      if (typeof chat === "string") edit(chat, text);
    },
    conflictKey: composerSyncKey,
    conflict(id, choice) {
      if (choice) conflicts.set(id, choice);
      else conflicts.delete(id);
    },
    readReceipts: (id) => storage.receipts.get(id) ?? null,
    writeReceipts: (id, receipts) => storage.receipts.set(id, receipts),
    push: (input) =>
      asleep ? Promise.resolve(null) : Effect.runPromise(client[WS_METHODS.draftsWrite](input)),
  });
  function edit(chat: string, text: string) {
    if (text) storage.drafts[key(chat)] = text;
    else delete storage.drafts[key(chat)];
    change();
  }
  yield* Effect.addFinalizer(() => Effect.sync(sync.stop));
  yield* client[WS_METHODS.draftsSubscribe]({}).pipe(
    Stream.runForEach((frame) =>
      Effect.sync(() => {
        remote = applyDraftFrame(remote, frame);
        if (!asleep) sync.receive(remote, frame.type);
        ready.resolve();
      }),
    ),
    Effect.forkScoped,
  );
  yield* Effect.promise(() => ready.promise).pipe(Effect.timeout("20 seconds"));
  return {
    client,
    dispatch: client[ORCHESTRATION_V2_WS_METHODS.dispatchCommand],
    environmentId,
    edit(chat: string, text: string) {
      edit(chat, text);
      sync.flush();
    },
    text: (chat: string) => storage.drafts[key(chat)] ?? "",
    saved: (chat: string) => remote.get(composerSyncKey(ThreadId.make(chat))) ?? "",
    conflict: (chat: string) => conflicts.get(composerSyncKey(ThreadId.make(chat))),
    sleep() {
      asleep = true;
    },
    wake() {
      asleep = false;
      sync.receive(remote);
      sync.flush();
    },
  };
});
export type Phone = Effect.Success<ReturnType<typeof connectPhone>>;
