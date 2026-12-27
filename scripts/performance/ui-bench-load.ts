// @effect-diagnostics nodeBuiltinImport:off globalConsole:off globalDate:off globalFetch:off globalTimers:off preferSchemaOverJson:off - Standalone script that keeps a benchmark server busy.
//
// Sets the big chat's subagents streaming on a server started by ui-bench-server.ts, and one
// ordinary chat writing a long answer, so ui-actions.ts can time the window on a busy day.
//
//   node scripts/performance/ui-bench-load.ts <seeded-folder> <port> [--subagents 60] [--seconds 90]
//     [--interval-ms 100] [--chat chat-1]
//     [--chats 10] stream only in ordinary chats with seed-ui-home.ts --window-actions
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";

import * as NodeSocket from "@effect/platform-node/NodeSocket";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { RpcClient, RpcSerialization } from "effect/rpc";
import { Socket } from "effect/socket";

import {
  CommandId,
  MessageId,
  ORCHESTRATION_PROTOCOL_HEADER,
  ORCHESTRATION_PROTOCOL_VERSION,
  ORCHESTRATION_V2_WS_METHODS,
  ThreadId,
  WsRpcGroup,
} from "../../packages/contracts/src/index.ts";

const { positionals, values: options } = NodeUtil.parseArgs({
  allowPositionals: true,
  options: {
    chats: { type: "string" },
    subagents: { type: "string", default: "60" },
    seconds: { type: "string", default: "90" },
    "interval-ms": { type: "string", default: "100" },
    chat: { type: "string", default: "chat-1" },
  },
});
const [target, port] = positionals;
if (!target || !port) throw new Error("Usage: ui-bench-load.ts <seeded-folder> <port>");
const directory = NodePath.resolve(target);
const origin = `http://127.0.0.1:${port}`;

const pairing = NodeChildProcess.execFileSync(
  process.execPath,
  [
    "src/bin.ts",
    "auth",
    "pairing",
    "create",
    "--base-dir",
    NodePath.join(directory, "base"),
    "--ttl",
    "10m",
    "--json",
  ],
  {
    cwd: NodePath.resolve(import.meta.dirname, "../../apps/server"),
    env: { PATH: process.env.PATH, HOME: NodePath.join(directory, "home"), TMPDIR: directory },
    encoding: "utf8",
  },
);
const answer = async <T>(response: Response) => {
  if (!response.ok) throw new Error(`${response.url} answered ${response.status}`);
  return (await response.json()) as T;
};
const { access_token } = await answer<{ access_token: string }>(
  await fetch(`${origin}/oauth/token`, {
    method: "POST",
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:token-exchange",
      subject_token: (JSON.parse(pairing) as { credential: string }).credential,
      subject_token_type: "urn:t3:params:oauth:token-type:environment-bootstrap",
      requested_token_type: "urn:ietf:params:oauth:token-type:access_token",
    }),
  }),
);
const { ticket } = await answer<{ ticket: string }>(
  await fetch(`${origin}/api/auth/websocket-ticket`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${access_token}`,
      [ORCHESTRATION_PROTOCOL_HEADER]: String(ORCHESTRATION_PROTOCOL_VERSION),
    },
  }),
);

const protocol = RpcClient.layerProtocolSocket({ pingTimeout: "30 seconds" }).pipe(
  Layer.provide(
    Socket.layerWebSocket(
      `${origin.replace("http:", "ws:")}/ws?orchestrationProtocol=${ORCHESTRATION_PROTOCOL_VERSION}&wsTicket=${encodeURIComponent(ticket)}`,
    ).pipe(Layer.provide(NodeSocket.layerWebSocketConstructor)),
  ),
  Layer.provide(RpcSerialization.layerJson),
);

const durationMs = Number(options.seconds) * 1_000;
const subagents = Number(options.subagents);
await Effect.runPromise(
  Effect.gen(function* () {
    const client = yield* RpcClient.make(WsRpcGroup);
    const start = (threadId: string, text: string) =>
      client[ORCHESTRATION_V2_WS_METHODS.dispatchCommand]({
        type: "message.dispatch",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make(`bench-start-${NodeCrypto.randomUUID()}`),
        threadId: ThreadId.make(threadId),
        messageId: MessageId.make(`bench-message-${NodeCrypto.randomUUID()}`),
        text,
        attachments: [],
        dispatchMode: { type: "start_immediately" },
      });
    if (options.chats) {
      // With seed-ui-home --window-actions the first ten ordinary chats run the streaming fixture.
      for (let index = 0; index < Number(options.chats); index++) {
        yield* start(
          `chat-${index}`,
          `Write it up. durationMs=${durationMs} intervalMs=${options["interval-ms"]} agent=${index} toolEvery=30 thoughtEvery=0 text=markdown`,
        );
      }
      return;
    }
    if (options.chat !== "none") {
      yield* start(
        options.chat,
        `Write it up. durationMs=${durationMs} intervalMs=60 toolEvery=60 thoughtEvery=0 toolOutputBytes=1500 text=markdown`,
      );
    }
    // Every third subagent of the big chat runs on the scripted agent (see seed-ui-home.ts).
    yield* Effect.forEach(
      Array.from({ length: subagents }, (_, index) => index),
      (index) =>
        start(
          `sub-${index * 3}`,
          `Look into part ${index}. durationMs=${durationMs} intervalMs=${options["interval-ms"]} agent=${index} toolEvery=12 thoughtEvery=6 toolOutputBytes=1500`,
        ),
      { concurrency: 10 },
    );
  }).pipe(Effect.provide(protocol), Effect.scoped),
);
console.log(
  options.chats
    ? `${options.chats} chats stream for ${options.seconds} s`
    : `${subagents} subagents and ${options.chat} stream for ${options.seconds} s`,
);
process.exit(0);
