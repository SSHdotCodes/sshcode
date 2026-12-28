// @effect-diagnostics nodeBuiltinImport:off - Bridges Playwright's WebSocket transport to the desktop's fds.
/**
 * The server end of the desktop browser channel (see `DesktopBrowserEvent`).
 *
 * Playwright connects over CDP only through a WebSocket URL, so each attached
 * desktop tab gets a loopback endpoint with an unguessable path. Its frames
 * cross the bootstrap file descriptors to the desktop's relay, which owns the
 * tab's `webContents.debugger`. The endpoint only bridges to that one tab.
 */
import * as NodeStream from "@effect/platform-node/NodeStream";
import * as NodeSocketServer from "@effect/platform-node/NodeSocketServer";
import {
  DesktopBrowserCommand,
  DesktopBrowserEvent,
  type DesktopBrowserCommand as DesktopBrowserCommandType,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as Ndjson from "effect/encoding/Ndjson";
import * as NodeCrypto from "node:crypto";
import * as NodeNet from "node:net";

import { timingSafeEqualText } from "../auth/utils.ts";
import * as ServerConfig from "../config.ts";
import { writeAllToFileDescriptor } from "../resourceTelemetry/DesktopTelemetryReceiver.ts";

const decodeEvent = Schema.decodeUnknownEffect(DesktopBrowserEvent);
const encodeCommand = Schema.encodeEffect(Schema.fromJsonString(DesktopBrowserCommand));

export interface DesktopTabKey {
  readonly threadId: string;
  readonly tabId: string;
}

/** Whether a relay request's path is `/<secret>`, compared in constant time. */
export const relayPathMatches = (url: string, secret: string) =>
  timingSafeEqualText(url.split("?", 1)[0]!, `/${secret}`);

/**
 * How long a tab the desktop never showed waits for it to say it is mounting one. The desktop
 * mounts only tabs of chats open there, so most agent tabs hear nothing and run headless.
 */
const MOUNTING_TIMEOUT = "1500 millis";
const REMEMBERED_TABS = 500;

interface TabChange {
  readonly key: DesktopTabKey;
  readonly type: "mounting" | "attached" | "detached";
}

const keyOf = ({ threadId, tabId }: DesktopTabKey) => `${threadId}\u0000${tabId}`;

export class DesktopBrowserChannel extends Context.Service<
  DesktopBrowserChannel,
  {
    /** False when this server was not started by a desktop app. */
    readonly available: boolean;
    /**
     * Waits for a tab to be attached. Subscribes before it checks, so an
     * attach landing in between is never missed. False after `timeout`, or
     * soon when the desktop is not mounting the tab at all. "navigate" means the
     * attached guest is waiting for the server to load the first address.
     */
    readonly awaitAttached: (
      key: DesktopTabKey,
      timeout: Duration.Input,
    ) => Effect.Effect<boolean | "navigate">;
    /** Desktop tabs as they detach. */
    readonly detached: Stream.Stream<DesktopTabKey>;
    /** Desktop tabs as they attach, including a tab coming back after its DevTools close. */
    readonly attached: Stream.Stream<DesktopTabKey>;
    /** What `awaitAttached` says of a tab right now. */
    readonly isAttached: (key: DesktopTabKey) => Effect.Effect<boolean | "navigate">;
    /**
     * A one-connection CDP endpoint for an attached tab. Closing the scope
     * releases the tab on the desktop and stops the endpoint.
     */
    readonly endpoint: (key: DesktopTabKey) => Effect.Effect<string, never, Scope.Scope>;
    /** Has the desktop load the address in a page that waits for it, without driving it. */
    readonly load: (key: DesktopTabKey, url: string) => Effect.Effect<void>;
    /** Draws the agent's cursor over a tab the desktop renders. */
    readonly pointer: (
      key: DesktopTabKey,
      pointer: { readonly phase: "move" | "click"; readonly x: number; readonly y: number },
    ) => Effect.Effect<void>;
    /** Tells the desktop that an agent's work on the page starts or ends. */
    readonly acting: (key: DesktopTabKey, phase: "start" | "end") => Effect.Effect<void>;
  }
>()("t3/preview/DesktopBrowserChannel") {}

const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const inputFd = config.desktopBrowserFd;
  const controlFd = config.desktopBrowserControlFd;
  const changes = yield* PubSub.unbounded<TabChange>();
  const publish = (change: TabChange) => PubSub.publish(changes, change);
  const attachedTabs = new Map<string, true | "navigate">();
  /** Tabs the desktop mounted at some point. One that detached may come back, so it gets the full wait. */
  const mountedTabs = new Set<string>();
  const remember = (id: string) => {
    mountedTabs.delete(id);
    mountedTabs.add(id);
    if (mountedTabs.size > REMEMBERED_TABS) mountedTabs.delete(mountedTabs.values().next().value!);
  };
  /** CDP frames from the desktop, per tab, for the endpoint connected to it. */
  const inbound = new Map<string, Queue.Queue<string>>();
  const writeLock = yield* Semaphore.make(1);

  if (inputFd === undefined || controlFd === undefined) {
    return DesktopBrowserChannel.of({
      available: false,
      awaitAttached: () => Effect.succeed(false),
      detached: Stream.empty,
      attached: Stream.empty,
      isAttached: () => Effect.succeed(false),
      endpoint: () => Effect.die("No desktop app is attached to this server."),
      load: () => Effect.void,
      pointer: () => Effect.void,
      acting: () => Effect.void,
    });
  }

  const command = (message: DesktopBrowserCommandType) =>
    writeLock.withPermits(1)(
      encodeCommand(message).pipe(
        Effect.flatMap((line) => writeAllToFileDescriptor(controlFd, Buffer.from(`${line}\n`))),
        Effect.catchCause((cause) =>
          Effect.logWarning("desktop browser command failed", { cause }),
        ),
      ),
    );

  // Socket reads can be cancelled while the desktop keeps its write end open.
  // Filesystem reads on this pipe keep Node alive after scope shutdown.
  const readable = yield* Effect.acquireRelease(
    Effect.sync(() => new NodeNet.Socket({ fd: inputFd, readable: true, writable: false })),
    (stream) => Effect.sync(() => stream.destroy()),
  );
  yield* NodeStream.fromReadable<Uint8Array, Error>({
    evaluate: () => readable,
    closeOnDone: true,
    onError: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  }).pipe(
    Stream.pipeThroughChannel(Ndjson.decode({ ignoreEmptyLines: true })),
    Stream.mapEffect((value) => decodeEvent(value).pipe(Effect.option)),
    Stream.runForEach((decoded) => {
      if (Option.isNone(decoded)) return Effect.void;
      const event = decoded.value;
      const key = { threadId: event.threadId, tabId: event.tabId };
      const id = keyOf(key);
      switch (event.type) {
        case "cdp": {
          const queue = inbound.get(id);
          return queue ? Queue.offer(queue, event.message).pipe(Effect.asVoid) : Effect.void;
        }
        case "mounting":
          remember(id);
          return publish({ key, type: "mounting" });
        case "attached":
          remember(id);
          attachedTabs.set(id, event.awaitingNavigation ? "navigate" : true);
          return publish({ key, type: "attached" });
        case "detached": {
          attachedTabs.delete(id);
          const queue = inbound.get(id);
          return (queue ? Queue.shutdown(queue) : Effect.void).pipe(
            Effect.andThen(publish({ key, type: "detached" })),
          );
        }
      }
    }),
    Effect.catchCause((cause) => Effect.logWarning("desktop browser channel stopped", { cause })),
    Effect.forkScoped,
  );

  const endpoint = (key: DesktopTabKey) =>
    Effect.gen(function* () {
      const id = keyOf(key);
      const secret = NodeCrypto.randomBytes(24).toString("base64url");
      const server = yield* NodeSocketServer.makeWebSocket({
        host: "127.0.0.1",
        port: 0,
        // Not ws's `path` option, which compares the secret with `!==`.
        verifyClient: ({ req }: { req: { url?: string | undefined } }) =>
          relayPathMatches(req.url ?? "", secret),
      }).pipe(Effect.orDie);
      const queue = yield* Queue.unbounded<string>();
      // The tab's old connection may close only after this one talks, so it is released here.
      if (inbound.has(id)) yield* command({ type: "release", ...key });
      inbound.set(id, queue);
      // A detach before this registration shut down no queue, so check again.
      if (!attachedTabs.has(id)) {
        inbound.delete(id);
        return yield* Effect.die("The desktop tab detached before the server connected.");
      }
      yield* Effect.addFinalizer(() =>
        Effect.gen(function* () {
          yield* Queue.shutdown(queue);
          if (inbound.get(id) !== queue) return;
          inbound.delete(id);
          yield* command({ type: "release", ...key });
        }),
      );
      // The relay serves one Playwright connection; a second would see the first's sessions.
      let connected = false;
      yield* server
        .run((socket) =>
          Effect.gen(function* () {
            if (connected) return;
            connected = true;
            const writer = yield* socket.writer;
            const reader = yield* socket.reader;
            yield* Stream.fromQueue(queue).pipe(
              Stream.runForEach((message) => writer.write(message)),
              Effect.forkScoped,
            );
            const decoder = new TextDecoder();
            return yield* reader.pull.pipe(
              Effect.flatMap((frames) =>
                Effect.forEach(
                  frames,
                  (frame) =>
                    command({
                      type: "cdp",
                      ...key,
                      message: typeof frame === "string" ? frame : decoder.decode(frame),
                    }),
                  { discard: true },
                ),
              ),
              Effect.forever,
            );
          }).pipe(Effect.scoped, Effect.ignore),
        )
        .pipe(Effect.forkScoped);
      const address = server.address;
      if (address._tag !== "InetAddressV4") return yield* Effect.die("Unexpected relay address.");
      return `ws://127.0.0.1:${address.port}/${secret}`;
    });

  return DesktopBrowserChannel.of({
    available: true,
    awaitAttached: (key, timeout) =>
      Effect.scoped(
        Effect.gen(function* () {
          const subscription = yield* PubSub.subscribe(changes);
          const id = keyOf(key);
          const hears = (limit: Duration.Input, type?: TabChange["type"]) =>
            Stream.fromSubscription(subscription).pipe(
              Stream.filter(
                (change) =>
                  keyOf(change.key) === id && (type === undefined || change.type === type),
              ),
              Stream.runHead,
              Effect.timeoutOption(limit),
              Effect.map((heard) => Option.isSome(Option.flatten(heard))),
            );
          if (attachedTabs.has(id)) return attachedTabs.get(id)!;
          if (!mountedTabs.has(id) && !(yield* hears(MOUNTING_TIMEOUT))) return false;
          // Checked again: the first wait may have read past an attach that followed at once.
          if (!attachedTabs.has(id)) yield* hears(timeout, "attached");
          return attachedTabs.get(id) ?? false;
        }),
      ),
    detached: Stream.fromPubSub(changes).pipe(
      Stream.filter((change) => change.type === "detached"),
      Stream.map((change) => change.key),
    ),
    attached: Stream.fromPubSub(changes).pipe(
      Stream.filter((change) => change.type === "attached"),
      Stream.map((change) => change.key),
    ),
    isAttached: (key) => Effect.sync(() => attachedTabs.get(keyOf(key)) ?? false),
    endpoint,
    load: (key, url) => command({ type: "load", ...key, url }),
    pointer: (key, pointer) => command({ type: "pointer", ...key, ...pointer }),
    acting: (key, phase) => command({ type: "acting", ...key, phase }),
  });
});

export const layer = Layer.effect(DesktopBrowserChannel, make);
