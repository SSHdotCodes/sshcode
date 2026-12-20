import {
  ORCHESTRATION_THREAD_CACHE_SCHEMA_VERSION,
  StoredOrchestrationThreadSnapshot,
} from "@t3tools/client-runtime/platform";
import {
  EnvironmentId,
  MessageId,
  ThreadId,
  TurnItemId,
  OrchestrationV2ThreadProjection,
} from "@t3tools/contracts";
import { dedupeSnapshotBodies } from "@t3tools/shared/orchestrationV2DedupedBodies";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "@effect/vitest";

import { makeThreadProjectionFixture } from "../test-fixtures";
import {
  decodeStoredThreadSnapshot,
  makeStoredThreadSnapshotEncoder,
  WEB_THREAD_CACHE_SCHEMA_VERSION,
} from "./thread-cache-encoding";

const v2Projection = makeThreadProjectionFixture();
const encodeStoredThreadSnapshot = makeStoredThreadSnapshotEncoder();
const v2Now = v2Projection.updatedAt;

const message = {
  id: MessageId.make("message"),
  threadId: v2Projection.thread.id,
  runId: null,
  nodeId: null,
  role: "user" as const,
  text: "Message with substantial context. ".repeat(100),
  attachments: [],
  streaming: false,
  createdBy: "user" as const,
  creationSource: "web" as const,
  createdAt: v2Now,
  updatedAt: v2Now,
};
const item = {
  id: TurnItemId.make("item"),
  threadId: v2Projection.thread.id,
  runId: null,
  nodeId: null,
  providerThreadId: null,
  providerTurnId: null,
  nativeItemRef: null,
  parentItemId: null,
  ordinal: 1,
  status: "completed" as const,
  title: null,
  startedAt: v2Now,
  completedAt: v2Now,
  updatedAt: v2Now,
  type: "user_message" as const,
  messageId: message.id,
  text: message.text,
  attachments: [],
  inputIntent: "turn_start" as const,
  createdBy: "user" as const,
  creationSource: "web" as const,
};
const projection: OrchestrationV2ThreadProjection = {
  ...v2Projection,
  messages: [message],
  turnItems: [item],
  visibleTurnItems: [
    {
      position: 0,
      visibility: "local",
      sourceThreadId: v2Projection.thread.id,
      sourceItemId: item.id,
      item,
    },
  ],
};
const stored = {
  schemaVersion: ORCHESTRATION_THREAD_CACHE_SCHEMA_VERSION,
  environmentId: EnvironmentId.make("environment"),
  threadId: projection.thread.id,
  snapshot: {
    snapshotSequence: 42,
    projection,
    historyCursor: "opaque-cursor",
    hasMoreHistory: true,
    latestLocalTurnOrdinal: 1,
  },
};
const legacyCodec = Schema.fromJsonString(StoredOrchestrationThreadSnapshot);
const encodeLegacy = Schema.encodeEffect(legacyCodec);
const decodeLegacy = Schema.decodeUnknownEffect(legacyCodec);

describe("web thread cache encoding", () => {
  it.effect("yields between slow blocks and emits identical JSON before and after edits", () =>
    Effect.gen(function* () {
      const base = yield* Clock.Clock;
      let now = 0;
      const tick = () => (now += 4);
      const clock = {
        ...base,
        currentTimeMillisUnsafe: tick,
        currentTimeMillis: Effect.sync(tick),
        sleep: base.sleep,
      } satisfies Clock.Clock;
      let yields = 0;
      const encode = makeStoredThreadSnapshotEncoder(
        Effect.sync(() => {
          yields++;
        }),
      );
      const reference = Schema.encodeEffect(
        Schema.fromJsonString(
          StoredOrchestrationThreadSnapshot.mapFields((fields) => ({
            ...fields,
            schemaVersion: Schema.Literal(WEB_THREAD_CACHE_SCHEMA_VERSION),
            snapshot: fields.snapshot.mapFields((snapshot) => ({
              ...snapshot,
              projection: Schema.toCodecJson(OrchestrationV2ThreadProjection),
              turnItemsOmitLocalVisible: Schema.Literal(true),
            })),
          })),
        ),
      );
      const messages = Array.from({ length: 98 }, (_, index) => ({
        ...message,
        id: MessageId.make("message-" + index),
        text: '🎙️ {"turnItems":[],"visibleTurnItems":[]}\n' + index,
      }));
      const turnItems = messages.map((m, ordinal) => ({
        ...item,
        id: TurnItemId.make("item-" + ordinal),
        ordinal,
        text: m.text,
        messageId: m.id,
      }));
      const visibleTurnItems = turnItems.map((item, position) => ({
        ...projection.visibleTurnItems[0]!,
        position,
        item,
        sourceItemId: item.id,
      }));
      const initial = { ...projection, messages, turnItems, visibleTurnItems };
      const changed = { ...messages[31]!, text: "A new body for the same message" };
      const edited = { ...initial, messages: messages.with(31, changed) };
      const costs: number[] = [];
      for (const projection of [initial, initial, edited, initial]) {
        yields = 0;
        const current = { ...stored, snapshot: { ...stored.snapshot, projection } };
        const actual = yield* encode(current).pipe(Effect.provideService(Clock.Clock, clock));
        costs.push(yields);
        expect(actual).toBe(
          yield* reference({
            ...stored,
            schemaVersion: WEB_THREAD_CACHE_SCHEMA_VERSION,
            snapshot: {
              ...stored.snapshot,
              projection: { ...dedupeSnapshotBodies(projection), turnItems: [] },
              turnItemsOmitLocalVisible: true,
            },
          }),
        );
      }
      expect(costs[0]).toBeGreaterThan(2);
      expect(costs[1]).toBeLessThan(costs[0]!);
      expect(costs[2]).toBeLessThan(costs[0]!);
    }),
  );

  it.effect(
    "matches a fresh save as the same visible item loses and regains its duplicate message body",
    () =>
      Effect.gen(function* () {
        const encode = makeStoredThreadSnapshotEncoder();
        const changedMessage = { ...message, text: "Changed independently" };
        for (const messages of [[message], [message], [changedMessage], [], [message]]) {
          const current = {
            ...stored,
            snapshot: { ...stored.snapshot, projection: { ...projection, messages } },
          };
          const warm = yield* encode(current);
          expect(warm).toBe(yield* makeStoredThreadSnapshotEncoder()(current));
          const restored = yield* decodeStoredThreadSnapshot(warm);
          expect(restored.snapshot.projection.messages).toEqual(messages);
          expect(restored.snapshot.projection.visibleTurnItems[0]!.item).toEqual(item);
        }
      }),
  );

  it.effect(
    "validates replacements among previously saved rows and recovers after a failed save",
    () =>
      Effect.gen(function* () {
        const encode = makeStoredThreadSnapshotEncoder();
        const first = yield* encode(stored);
        yield* encode(stored);
        const row = projection.visibleTurnItems[0]!;
        const invalid = {
          ...stored,
          snapshot: {
            ...stored.snapshot,
            projection: { ...projection, visibleTurnItems: [row, { ...row, position: -1 }] },
          },
        };
        expect(yield* encode(invalid).pipe(Effect.isFailure)).toBe(true);
        expect(yield* encode(stored)).toBe(first);
      }),
  );

  it.effect("stores bodies once and restores the full projection and resume metadata", () =>
    Effect.gen(function* () {
      const full = yield* encodeLegacy(stored);
      const compact = yield* encodeStoredThreadSnapshot(stored);
      expect(compact.length).toBeLessThan(full.length / 2);
      expect(compact.match(/Message with substantial context/g)).toHaveLength(100);
      const decoded = yield* decodeStoredThreadSnapshot(compact);
      expect(decoded.schemaVersion).toBe(WEB_THREAD_CACHE_SCHEMA_VERSION);
      expect(decoded.snapshot).toEqual((yield* decodeLegacy(full)).snapshot);
      expect(decoded.snapshot.projection.turnItems[0]).toBe(
        decoded.snapshot.projection.visibleTurnItems[0]!.item,
      );
      expect(DateTime.formatIso(decoded.snapshot.projection.thread.updatedAt)).toBe(
        DateTime.formatIso(v2Now),
      );
      expect(decoded.snapshot.projection.turnItems[0]).not.toHaveProperty("textOmitted");
      expect(decoded.snapshot).not.toHaveProperty("turnItemsOmitLocalVisible");
      expect(projection.turnItems[0]).toBe(item);
      expect(item.text).toBe(message.text);
    }),
  );

  it.effect("keeps inherited, hidden and differing item bodies without changing order", () =>
    Effect.gen(function* () {
      const hidden = { ...item, id: TurnItemId.make("hidden"), text: "A distinct hidden item" };
      const inherited = {
        ...item,
        id: TurnItemId.make("inherited"),
        threadId: ThreadId.make("parent"),
        text: "Inherited context",
      };
      const changed = {
        ...stored,
        snapshot: {
          ...stored.snapshot,
          projection: {
            ...projection,
            // Hidden items can precede visible ones in full or legacy projections.
            turnItems: [hidden, item],
            visibleTurnItems: [
              {
                position: 0,
                visibility: "inherited" as const,
                sourceThreadId: inherited.threadId,
                sourceItemId: inherited.id,
                item: inherited,
              },
              { ...projection.visibleTurnItems[0]!, position: 1 },
            ],
          },
        },
      };
      const compact = yield* encodeStoredThreadSnapshot(changed);
      const decoded = yield* decodeStoredThreadSnapshot(compact);
      expect(decoded.snapshot).toEqual(
        (yield* decodeLegacy(yield* encodeLegacy(changed))).snapshot,
      );
      expect(decoded.snapshot.projection.turnItems.map((row) => row.id)).toEqual([
        hidden.id,
        item.id,
      ]);
    }),
  );

  it.effect("reads existing caches and makes older decoders reject compact caches", () =>
    Effect.gen(function* () {
      const legacy = yield* encodeLegacy(stored);
      const decodedLegacy = yield* decodeStoredThreadSnapshot(legacy);
      expect(decodedLegacy).toEqual(yield* decodeLegacy(legacy));
      const recached = yield* encodeStoredThreadSnapshot({
        ...decodedLegacy,
        schemaVersion: ORCHESTRATION_THREAD_CACHE_SCHEMA_VERSION,
      });
      expect(recached.length).toBeLessThan(legacy.length / 2);
      expect((yield* decodeStoredThreadSnapshot(recached)).snapshot).toEqual(
        decodedLegacy.snapshot,
      );
      const compact = yield* encodeStoredThreadSnapshot(stored);
      expect(yield* decodeLegacy(compact).pipe(Effect.isFailure)).toBe(true);
      expect(yield* decodeStoredThreadSnapshot("invalid-json").pipe(Effect.isFailure)).toBe(true);
    }),
  );
});
