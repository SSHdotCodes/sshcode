import { assert, describe, it } from "@effect/vitest";
import {
  OrchestrationV2ShellStreamItem,
  OrchestrationV2ThreadStreamItem,
  ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import { RpcSerialization } from "effect/rpc";
import * as Schema from "effect/Schema";

import {
  v2Projection,
  v2ThreadShell,
} from "../../../packages/client-runtime/src/state/orchestrationV2TestFixtures.ts";
import { inflatingJson } from "../../../packages/client-runtime/src/rpc/messageCompression.ts";
import { deflatedSharedUpdatesJson } from "./wsMessageCompression.ts";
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
