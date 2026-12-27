import { assert, describe, it } from "@effect/vitest";
import {
  OrchestrationV2ShellStreamItem,
  OrchestrationV2ThreadStreamItem,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Socket from "effect/socket/Socket";
import * as Exit from "effect/Exit";
import { RpcSerialization } from "effect/rpc";
import * as Schema from "effect/Schema";

import {
  v2Projection,
  v2ShellSnapshot,
  v2ThreadShell,
} from "../../../packages/client-runtime/src/state/orchestrationV2TestFixtures.ts";
import {
  inflatingJson,
  withMessageCompression,
} from "../../../packages/client-runtime/src/rpc/messageCompression.ts";
import {
  deflatedSharedUpdatesJson,
  chunkSocketMessages,
  ownerRpcSerializationLayerFor,
} from "./wsMessageCompression.ts";
import { sharedUpdatesJson } from "./wsSharedEncoding.ts";

type Serialization = RpcSerialization.RpcSerialization["Service"];
type Item = OrchestrationV2ShellStreamItem | OrchestrationV2ThreadStreamItem;

/** What RpcServer does with one chunk of a stream: its schema's codec, then the parser. */
const encodeWith = <S extends Schema.Codec<Item, unknown>>(
  serialization: Serialization,
  item: S,
) => {
  const encode = Schema.encodeUnknownExit(serialization.codecFor(Schema.NonEmptyArray(item)));
  const parser = serialization.makeUnsafe();
  return (requestId: string, values: ReadonlyArray<unknown>) => {
    const exit = encode(values);
    return Exit.isSuccess(exit)
      ? parser.encode({ _tag: "Chunk", requestId, values: exit.value })
      : String(exit.cause);
  };
};

const row: OrchestrationV2ShellStreamItem = {
  kind: "thread.updated",
  sequence: 7,
  location: "active",
  // Quotes, line separators and a lone surrogate are escaped as JSON.stringify does.
  thread: { ...v2ThreadShell, title: 'Say "hi"\u2028 \ud83d\ude80 \ud800 é' },
};
const listItems: ReadonlyArray<OrchestrationV2ShellStreamItem> = [
  row,
  {
    kind: "thread.removed",
    sequence: 8,
    location: "active",
    threadId: ThreadId.make("thread:gone"),
  },
  {
    kind: "snapshot",
    snapshot: {
      schemaVersion: 1,
      snapshotSequence: 8,
      projects: [],
      threads: [v2ThreadShell],
      archivedThreads: [],
    },
  } as unknown as OrchestrationV2ShellStreamItem,
  { kind: "synchronized" },
];
const chatItems: ReadonlyArray<OrchestrationV2ThreadStreamItem> = [
  { kind: "snapshot", snapshotSequence: 1, projection: v2Projection },
  {
    kind: "event",
    sequence: 2,
    event: {
      id: "event:renamed",
      type: "thread.metadata-updated",
      threadId: v2Projection.thread.id,
      occurredAt: v2Projection.thread.updatedAt,
      payload: { ...v2Projection.thread, title: "Renamed" },
    },
  } as unknown as OrchestrationV2ThreadStreamItem,
  { kind: "synchronized" },
];

describe("shared update encoding", () => {
  it("sends the same bytes as plain RPC JSON, the first time and every time after", () => {
    const list = [RpcSerialization.json, sharedUpdatesJson].map((serialization) =>
      encodeWith(serialization, OrchestrationV2ShellStreamItem),
    );
    const chat = [RpcSerialization.json, sharedUpdatesJson].map((serialization) =>
      encodeWith(serialization, OrchestrationV2ThreadStreamItem),
    );
    for (const requestId of ["3", "4"]) {
      for (const [[plain, shared], items] of [
        [list, listItems],
        [chat, chatItems],
      ] as const) {
        assert.strictEqual(shared!(requestId, items), plain!(requestId, items));
        for (const item of items)
          assert.strictEqual(shared!(requestId, [item]), plain!(requestId, [item]));
      }
    }
  });

  it.live("serves other requests while encoding a long list without splitting the RPC", () =>
    Effect.gen(function* () {
      let answered = false;
      const threads = Array.from({ length: 1100 }, (_, index) => ({
        ...v2ThreadShell,
        id: ThreadId.make(`chat-${index}`),
        title: `A "quoted" 🚀 title ${index}`,
      }));
      const snapshot = {
        ...v2ShellSnapshot,
        threads,
        archivedThreads: threads.slice(0, 179),
        idleSubagentsOmitted: true,
      };
      const items = [
        row,
        { kind: "snapshot", snapshot, projectIdentities: "abc" },
        { kind: "synchronized" },
      ];
      const encode = Schema.encodeUnknownEffect(
        sharedUpdatesJson.codecFor(Schema.NonEmptyArray(OrchestrationV2ShellStreamItem)),
      );
      setImmediate(() => {
        answered = true;
      });
      const values = yield* encode(items);
      assert.isTrue(answered);
      const result = sharedUpdatesJson
        .makeUnsafe()
        .encode({ _tag: "Chunk", requestId: "8", values });
      assert.strictEqual(
        result,
        encodeWith(RpcSerialization.json, OrchestrationV2ShellStreamItem)("8", items),
      );
    }),
  );

  it.live(
    "keeps the order of both copies of a full history and preserves compact ID references",
    () =>
      Effect.gen(function* () {
        const turnItems = Array.from({ length: 1100 }, (_, index) => ({
          id: TurnItemId.make(`item-${index}`),
          threadId: v2Projection.thread.id,
          runId: null,
          nodeId: null,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: index,
          status: "completed",
          title: null,
          startedAt: v2Projection.updatedAt,
          completedAt: v2Projection.updatedAt,
          updatedAt: v2Projection.updatedAt,
          type: "command_execution",
          input: `echo ${index}`,
          exitCode: 0,
        }));
        const visibleTurnItems = turnItems.map((item, position) => ({
          item,
          position,
          visibility: "local",
          sourceThreadId: item.threadId,
          sourceItemId: item.id,
        }));
        const projection = { ...v2Projection, turnItems, visibleTurnItems };
        const encode = Schema.encodeUnknownEffect(
          sharedUpdatesJson.codecFor(Schema.NonEmptyArray(OrchestrationV2ThreadStreamItem)),
        );
        for (const flags of [{}, { idTable: true }]) {
          const items = [
            { kind: "snapshot", snapshotSequence: 7, projection, ...flags },
            { kind: "synchronized" },
          ];
          let answered = false;
          setImmediate(() => {
            answered = true;
          });
          const values = yield* encode(items);
          if (!("idTable" in flags)) assert.isTrue(answered);
          const result = sharedUpdatesJson
            .makeUnsafe()
            .encode({ _tag: "Chunk", requestId: "8", values });
          assert.strictEqual(
            result,
            encodeWith(RpcSerialization.json, OrchestrationV2ThreadStreamItem)("8", items),
          );
        }
      }),
  );

  it("reads an update once however many clients it goes to, but never keeps a snapshot", () => {
    const counted = <A extends object>(item: A) => {
      let reads = 0;
      const { kind } = item as { readonly kind: string };
      const value = Object.defineProperty({ ...item }, "location", {
        enumerable: true,
        get: () => {
          reads += 1;
          return "active";
        },
      });
      return { value, reads: () => reads, kind };
    };
    const update = counted(row);
    const clients = [sharedUpdatesJson, deflatedSharedUpdatesJson, sharedUpdatesJson].map(
      (serialization) => encodeWith(serialization, OrchestrationV2ShellStreamItem),
    );
    const [first] = clients.map((client) => client("1", [update.value]));
    const readsForOne = update.reads();
    clients.map((client, index) => client(String(index), [update.value]));
    assert.isAbove(readsForOne, 0);
    assert.equal(update.reads(), readsForOne);
    assert.include(first as string, '"location":"active"');
  });

  it("reports an update that does not fit its schema as before", () => {
    const broken = { ...row, sequence: "seven" };
    const [plain, shared] = [RpcSerialization.json, sharedUpdatesJson].map((serialization) =>
      encodeWith(serialization, OrchestrationV2ShellStreamItem),
    );
    const expected = plain!("1", [row, broken]);
    assert.include(expected as string, "sequence");
    assert.strictEqual(shared!("1", [row, broken]), expected);
  });

  it.live("reports the original row number when a later part of a snapshot is invalid", () =>
    Effect.gen(function* () {
      const threads = [
        ...Array.from({ length: 350 }, () => v2ThreadShell),
        { ...v2ThreadShell, title: 0 },
      ];
      const items = [row, { kind: "snapshot", snapshot: { ...v2ShellSnapshot, threads } }];
      const schema = Schema.NonEmptyArray(OrchestrationV2ShellStreamItem);
      const error = (serialization: Serialization) =>
        Schema.encodeUnknownEffect(serialization.codecFor(schema))(items).pipe(
          Effect.asVoid,
          Effect.flip,
        );
      const ordinary = yield* error(RpcSerialization.json);
      const shared = yield* error(sharedUpdatesJson);
      assert.include(shared.message, "[350]");
      assert.equal(shared.message, ordinary.message);
    }),
  );

  it("leaves every other message to RPC JSON", () => {
    const [plain, shared] = [RpcSerialization.json, sharedUpdatesJson].map((s) => s.makeUnsafe());
    for (const message of [
      { _tag: "Pong" },
      { _tag: "Chunk", requestId: "1", values: [1, "two"] },
      { _tag: "Exit", requestId: "1", exit: { _tag: "Success", value: null } },
      [{ _tag: "Pong" }, { _tag: "Pong" }],
    ])
      assert.strictEqual(shared!.encode(message), plain!.encode(message));
    assert.deepEqual(shared!.decode('{"_tag":"Ack","requestId":"1"}'), [
      { _tag: "Ack", requestId: "1" },
    ]);
  });

  it.live("answers a ping while compressing a large phone snapshot, then restores it whole", () =>
    Effect.gen(function* () {
      const url = new URL(withMessageCompression("ws://localhost/ws"));
      const serialization = yield* RpcSerialization.RpcSerialization.pipe(
        Effect.provide(ownerRpcSerializationLayerFor(url)),
      );
      const frames: Array<Uint8Array | string> = [];
      const socket = Socket.make({
        reader: Effect.never,
        writer: Effect.succeed({
          write: (data) =>
            Effect.sync(() => {
              if (!(data instanceof Socket.CloseEvent)) frames.push(data);
            }),
          writeAll: () => Effect.die("Unexpected batch"),
        }),
      });
      const writer = yield* chunkSocketMessages(socket).writer;
      const threads = Array.from({ length: 1024 }, (_, index) => ({
        ...v2ThreadShell,
        id: ThreadId.make(`phone-${index}`),
        title: `Message ${index} 🚀`,
      }));
      const items = [
        { kind: "snapshot", snapshot: { ...v2ShellSnapshot, threads } },
        { kind: "synchronized" },
      ];
      const values = yield* Schema.encodeUnknownEffect(
        serialization.codecFor(Schema.NonEmptyArray(OrchestrationV2ShellStreamItem)),
      )(items);
      const encoder = serialization.makeUnsafe();
      const message = encoder.encode({ _tag: "Chunk", requestId: "9", values })!;
      const transfer = yield* Effect.forkChild(writer.write(message), { startImmediately: true });
      yield* writer.write(encoder.encode({ _tag: "Pong" })!);
      yield* Fiber.join(transfer);
      assert.strictEqual(frames[0], '{"_tag":"Pong"}');
      assert.isTrue(frames.slice(1).every((part) => part instanceof Uint8Array));
      const parser = inflatingJson.makeUnsafe();
      assert.deepEqual(
        frames.flatMap((part) => parser.decode(part)),
        [
          { _tag: "Pong" },
          JSON.parse(
            encodeWith(RpcSerialization.json, OrchestrationV2ShellStreamItem)("9", items) as string,
          ),
        ],
      );
    }).pipe(Effect.scoped),
  );

  it.effect("refuses a chunk with something that is no update, as the plain encoding does", () =>
    Effect.gen(function* () {
      for (const serialization of [RpcSerialization.json, sharedUpdatesJson]) {
        const encoded = yield* Schema.encodeUnknownEffect(
          serialization.codecFor(Schema.NonEmptyArray(OrchestrationV2ShellStreamItem)),
        )([null]).pipe(Effect.exit);
        assert.isTrue(Exit.isFailure(encoded) && !Cause.hasDies(encoded.cause));
      }
    }),
  );

  it.effect("reaches a phone that asked for compressed messages whole", () =>
    Effect.sync(() => {
      const [plain, deflated] = [RpcSerialization.json, deflatedSharedUpdatesJson].map(
        (serialization) => encodeWith(serialization, OrchestrationV2ShellStreamItem),
      );
      const message = deflated!("9", listItems);
      assert.instanceOf(message, Uint8Array);
      assert.deepEqual(inflatingJson.makeUnsafe().decode(message as Uint8Array), [
        JSON.parse(plain!("9", listItems) as string),
      ]);
    }),
  );
});
