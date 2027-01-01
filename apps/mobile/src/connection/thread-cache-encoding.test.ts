import {
  ORCHESTRATION_THREAD_CACHE_SCHEMA_VERSION,
  StoredOrchestrationThreadSnapshot,
} from "@t3tools/client-runtime/platform";
import {
  EnvironmentId,
  MessageId,
  ProviderDriverKind,
  ThreadId,
  TurnItemId,
  type OrchestrationV2ThreadProjection,
  RunId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { describe, it } from "@effect/vitest";
import { expect } from "vite-plus/test";

import {
  v2Projection,
  v2Now,
} from "../../../../packages/client-runtime/src/state/orchestrationV2TestFixtures";
import {
  decodeStoredThreadSnapshot,
  encodeStoredThreadSnapshot as encodeOptional,
  MOBILE_THREAD_CACHE_SCHEMA_VERSION,
  firstScreenRows,
} from "./thread-cache-encoding";

it("keeps a real exchange when sixteen recent events collapse to one tool row", () => {
  const tools = Array.from({ length: 90 }, (_, id) => ({ item: { type: "tool_call" }, id }));
  const user = { item: { type: "user_message" }, id: 91 };
  const agent = { item: { type: "assistant_message" }, id: 92 };
  expect(firstScreenRows([user, agent, ...tools])).toEqual([user, agent, ...tools.slice(-16)]);
  expect(firstScreenRows([user, ...tools, agent])).toEqual([user, ...tools.slice(-15), agent]);
  expect(firstScreenRows([user])).toEqual([user]);
  expect(firstScreenRows([])).toEqual([]);
});

const encodeStoredThreadSnapshot = (stored: typeof StoredOrchestrationThreadSnapshot.Type) =>
  encodeOptional(stored).pipe(
    Effect.map((raw) => {
      if (raw === undefined) throw new Error("Expected fixture to fit the cache");
      return raw.payload;
    }),
  );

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
  creationSource: "mobile" as const,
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
  creationSource: "mobile" as const,
};
const projection: OrchestrationV2ThreadProjection = {
  ...v2Projection,
  rolledBackRuns: { count: 2, lastId: RunId.make("undone") },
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

describe("mobile thread cache encoding", () => {
  it.effect(
    "stores a small first screen while retaining all saved rows and the exact history cursor",
    () =>
      Effect.gen(function* () {
        const rows = Array.from({ length: 40 }, (_, index) => {
          const next = {
            ...item,
            id: TurnItemId.make(`item-${index}`),
            ordinal: index + 1,
            messageId: MessageId.make(`message-${index}`),
            text: `${index}: ${"context ".repeat(500)}`,
          };
          return {
            ...projection.visibleTurnItems[0]!,
            position: index,
            sourceItemId: next.id,
            item: next,
          };
        });
        const complete = {
          ...stored,
          snapshot: {
            ...stored.snapshot,
            projection: {
              ...projection,
              turnItems: rows.map((row) => row.item),
              visibleTurnItems: rows,
              messages: rows.map((row) => ({
                ...message,
                id: row.item.messageId,
                text: row.item.text,
              })),
            },
          },
        };
        const record = yield* encodeOptional(complete);
        if (!record?.firstScreen) throw new Error("Expected a separate chat preview");
        const { payload: raw, firstScreen: previewRaw } = record;
        expect(JSON.parse(raw)).not.toHaveProperty("firstScreen");
        const preview = yield* decodeStoredThreadSnapshot(previewRaw);
        expect(preview.snapshot.projection.visibleTurnItems.map((row) => row.sourceItemId)).toEqual(
          rows.slice(-16).map((row) => row.sourceItemId),
        );
        expect(preview.snapshot).not.toHaveProperty("historyCursor");
        expect(preview.snapshot.projection.messages).toHaveLength(16);
        const decoded = yield* decodeStoredThreadSnapshot(raw);
        expect(decoded.snapshot).toEqual(
          (yield* decodeLegacy(yield* encodeLegacy(complete))).snapshot,
        );
        expect(decoded.snapshot.projection.visibleTurnItems).toHaveLength(40);
        // Pre-upgrade copies included the preview in the full row.
        const old = JSON.stringify({ ...JSON.parse(raw), firstScreen: previewRaw });
        expect((yield* decodeStoredThreadSnapshot(old)).snapshot).toEqual(decoded.snapshot);
        expect(JSON.parse(raw).schemaVersion).toBe(MOBILE_THREAD_CACHE_SCHEMA_VERSION);
      }),
  );
  it.effect("stores bodies once and restores the full projection and resume metadata", () =>
    Effect.gen(function* () {
      const full = yield* encodeLegacy(stored);
      const compact = yield* encodeStoredThreadSnapshot(stored);
      expect(compact.length).toBeLessThan(full.length / 2);
      expect(compact.match(/Message with substantial context/g)).toHaveLength(100);
      const decoded = yield* decodeStoredThreadSnapshot(compact);
      expect(decoded.schemaVersion).toBe(MOBILE_THREAD_CACHE_SCHEMA_VERSION);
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

  it.effect("preserves forward-compatible unknown turn item filtering and fallback decoding", () =>
    Effect.gen(function* () {
      const compact = yield* encodeStoredThreadSnapshot(stored);
      const parsed = JSON.parse(compact);
      parsed.snapshot.projection.visibleTurnItems.push({
        position: 1,
        visibility: "local",
        sourceThreadId: projection.thread.id,
        sourceItemId: "future-item",
        item: {
          ...parsed.snapshot.projection.visibleTurnItems[0].item,
          id: "future-item",
          type: "future_unknown_item_kind",
        },
      });
      // Unknown keys on an existing item should fall back to Effect Schema and be stripped.
      parsed.snapshot.projection.messages[0].unknownFutureField = 123;
      const decoded = yield* decodeStoredThreadSnapshot(JSON.stringify(parsed));
      expect(decoded.snapshot.projection.visibleTurnItems).toHaveLength(1);
      expect(decoded.snapshot.projection.messages[0]).not.toHaveProperty("unknownFutureField");

      // Corrupt known item type still fails cleanly.
      parsed.snapshot.projection.visibleTurnItems[0].item.ordinal = -5;
      expect(yield* decodeStoredThreadSnapshot(JSON.stringify(parsed)).pipe(Effect.isFailure)).toBe(
        true,
      );
    }),
  );

  it.effect("reads the items agent programs make with the compiled decoder", () =>
    Effect.gen(function* () {
      const native = {
        ...item,
        nativeItemRef: {
          driver: ProviderDriverKind.make("codex"),
          nativeId: "call_1",
          strength: "strong" as const,
        },
      };
      const saved = {
        ...stored,
        snapshot: {
          ...stored.snapshot,
          projection: {
            ...projection,
            turnItems: [native],
            visibleTurnItems: [{ ...projection.visibleTurnItems[0]!, item: native }],
          },
        },
      };
      const decoded = yield* decodeStoredThreadSnapshot(yield* encodeStoredThreadSnapshot(saved));
      expect(decoded.snapshot).toEqual((yield* decodeLegacy(yield* encodeLegacy(saved))).snapshot);
      const read = decoded.snapshot.projection.visibleTurnItems[0]!.item;
      // Only the compiled decoder shares equal times. The schema takes four times as long.
      expect(read.startedAt).toBe(read.updatedAt);
    }),
  );

  it.effect("rejects unsafe turn item ordinals matching Schema", () =>
    Effect.gen(function* () {
      const invalid = Number.MAX_SAFE_INTEGER + 1;
      const canonical = JSON.parse(yield* encodeLegacy(stored));
      canonical.snapshot.projection.turnItems[0].ordinal = invalid;
      expect((yield* Effect.result(decodeLegacy(JSON.stringify(canonical))))._tag).toBe("Failure");
      const compact = JSON.parse(yield* encodeStoredThreadSnapshot(stored));
      compact.snapshot.projection.visibleTurnItems[0].item.ordinal = invalid;
      expect((yield* Effect.result(decodeStoredThreadSnapshot(JSON.stringify(compact))))._tag).toBe(
        "Failure",
      );
    }),
  );
});

it.effect("does not cache a projection over the JSON budget", () =>
  Effect.gen(function* () {
    const huge = {
      ...stored,
      snapshot: {
        ...stored.snapshot,
        projection: {
          ...projection,
          messages: [{ ...message, text: "x".repeat(5 * 1024 * 1024) }],
        },
      },
    };
    expect(yield* encodeOptional(huge)).toBeUndefined();
  }),
);
