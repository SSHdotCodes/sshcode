import { describe, expect, it } from "@effect/vitest";
import {
  DEFAULT_SERVER_SETTINGS,
  OrchestrationV2ShellStreamItem,
  OrchestrationV2ShellSnapshotJson,
  OrchestrationV2ThreadProjectionJson,
  OrchestrationV2ThreadStreamItem,
  ORCHESTRATION_V2_WS_METHODS,
  ServerSettings,
  WS_METHODS,
  WsRpcGroup,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Rpc from "effect/rpc/Rpc";
import * as Schema from "effect/Schema";

import {
  v2Projection,
  v2ShellSnapshot,
  v2ThreadShell,
} from "../state/orchestrationV2TestFixtures.ts";
import { decodeShellSnapshotFastEffect, withFastStreamCodecs } from "./fastCodec.ts";

const codecFor = withFastStreamCodecs(Schema.toCodecJson);
const list = Schema.encodeSync(OrchestrationV2ShellSnapshotJson)({
  ...v2ShellSnapshot,
  threads: [v2ThreadShell],
});
const row = list.threads[0]!;
const settings = Schema.encodeSync(Schema.toCodecJson(ServerSettings))(
  DEFAULT_SERVER_SETTINGS,
) as object;
const opened = Schema.encodeSync(OrchestrationV2ThreadProjectionJson)(v2Projection);

const readChunk = (schema: Schema.Top, values: ReadonlyArray<unknown>) =>
  Schema.decodeUnknownEffect(
    codecFor(Schema.NonEmptyArray(schema)) as unknown as Schema.Codec<ReadonlyArray<any>>,
  )(values);
const readAnswer = (method: string, value: unknown) =>
  Effect.gen(function* () {
    const rpc = WsRpcGroup.requests.get(method as never) as unknown as Rpc.AnyWithProps;
    const codec = codecFor(Rpc.exitSchema(rpc)) as unknown as Schema.Codec<Exit.Exit<any>>;
    const answer = yield* Schema.decodeUnknownEffect(codec)({ _tag: "Success", value });
    return yield* answer;
  });

describe("words of a newer server", () => {
  it.effect("keeps every other setting, and never reads a mode as more than asking first", () =>
    Effect.gen(function* () {
      const script = { id: "dev", name: "Dev", command: "run", runOnWorktreeCreate: false };
      const sent = {
        ...settings,
        subagentGrading: false,
        responseStreamingMode: "words-of-2027",
        defaultProjectScripts: [{ ...script, icon: "of-2027" }],
        defaultRuntimeMode: "full-access-on-weekends",
        projectSettingsOverrides: {
          one: { defaultRuntimeMode: "new-mode", newWorktreesStartFromOrigin: false },
          two: { branchNamingMode: "poetic", newWorktreesStartFromOrigin: false },
        },
        modelRankings: [
          {
            id: "coding",
            name: "Coding",
            entries: [{ id: "one", family: "opus", label: "One", tier: "S+" }],
            order: ["one"],
            comparisons: [],
          },
        ],
        mcpServers: {
          far: { transport: { type: "pigeon", coop: 4 } },
          near: { transport: { type: "stdio", command: "tool" } },
        },
      };
      const before = JSON.stringify(sent);
      for (const method of [WS_METHODS.serverGetSettings, WS_METHODS.serverUpdateSettings]) {
        const read: typeof ServerSettings.Type = yield* readAnswer(method, sent);
        expect(read.subagentGrading).toBe(false);
        expect(read.defaultProjectScripts).toEqual([{ ...script, icon: "play" }]);
        expect(read.responseStreamingMode).toBe(DEFAULT_SERVER_SETTINGS.responseStreamingMode);
        expect(read.defaultRuntimeMode).toBe("approval-required");
        expect(read.projectSettingsOverrides).toEqual({
          one: { defaultRuntimeMode: "approval-required", newWorktreesStartFromOrigin: false },
          two: { newWorktreesStartFromOrigin: false },
        });
        expect(Object.keys(read.mcpServers)).toEqual(["near"]);
        expect(read.modelRankings[0]!.entries).toEqual([
          { id: "one", family: "opus", label: "One" },
        ]);
      }
      expect(JSON.stringify(sent)).toBe(before);
    }),
  );

  it.effect("keeps the chat list, and each chat as far as it can be read", () =>
    Effect.gen(function* () {
      const read = yield* decodeShellSnapshotFastEffect({
        ...list,
        threads: [
          row,
          { ...row, id: "state", status: "dreaming", runtimeMode: "new", creationSource: "watch" },
          {
            ...row,
            id: "asks",
            status: "waiting",
            pendingRuntimeRequest: { id: "r", kind: "riddle", createdAt: row.createdAt },
            replyAttention: "applause",
          },
          { ...row, id: "last" },
        ],
      });
      expect(read.threads.map(({ id }) => id)).toEqual([row.id, "state", "asks", "last"]);
      expect(read.threads[1]).toMatchObject({
        status: "idle",
        runtimeMode: "approval-required",
        creationSource: "server",
      });
      expect(read.threads[2]).toMatchObject({ status: "waiting", pendingRuntimeRequest: null });
      expect(read.threads[2]!.replyAttention).toBeUndefined();
    }),
  );

  it.effect("leaves out a chat whose sharing it cannot read, never shows it as unshared", () =>
    Effect.gen(function* () {
      const remote = {
        role: "host",
        audience: "other",
        peerName: "Ada",
        peerWorking: false,
        policy: { incoming: "hold", folder: "off", showModel: true },
        state: "active",
      };
      const link = { id: "l", anchorThreadId: row.id, memberIds: [row.id] };
      const chat = (id: string, change: object) => {
        const threadLink = { ...link, remote: { ...remote, ...change } };
        return { ...row, id, threadLink, threadLinks: [threadLink] };
      };
      const threads = [chat("known", {}), chat("shared", { state: "of-2027" })];
      const read = yield* decodeShellSnapshotFastEffect({ ...list, threads });
      expect(read.threads.map(({ id }) => id)).toEqual(["known"]);

      const update = { kind: "thread.updated", sequence: 4, location: "active" };
      const items = threads.map((thread) => ({ ...update, thread }));
      const updates = yield* readChunk(OrchestrationV2ShellStreamItem, items);
      expect(updates.map(({ thread }) => thread.id)).toEqual(["known"]);
    }),
  );

  it.effect("skips one update it cannot read and goes on with the next", () =>
    Effect.gen(function* () {
      const update = { kind: "thread.updated", sequence: 4, location: "active", thread: row };
      const odd = { ...update, location: "attic" };
      expect(yield* readChunk(OrchestrationV2ShellStreamItem, [odd])).toEqual([]);
      const both = yield* readChunk(OrchestrationV2ShellStreamItem, [
        odd,
        { ...update, sequence: 5 },
      ]);
      expect(both.map(({ sequence }) => sequence)).toEqual([5]);
    }),
  );

  it.effect("opens a chat whose mode it does not know", () =>
    Effect.gen(function* () {
      const read = yield* readAnswer(ORCHESTRATION_V2_WS_METHODS.getThreadProjection, {
        ...opened,
        thread: { ...opened.thread, interactionMode: "duet" },
      });
      expect(read.thread).toMatchObject({ title: "Thread", interactionMode: "plan" });
    }),
  );

  it.effect("still refuses what is broken rather than new", () =>
    Effect.gen(function* () {
      const update = { kind: "thread.updated", sequence: 4, location: "active", thread: row };
      for (const [schema, item] of [
        [OrchestrationV2ShellStreamItem, { ...update, thread: { ...row, title: 5 } }],
        [OrchestrationV2ShellStreamItem, { ...update, thread: { ...row, status: undefined } }],
        [OrchestrationV2ShellStreamItem, { ...update, thread: { ...row, status: 7 } }],
        [OrchestrationV2ShellStreamItem, { kind: "of-2027" }],
        [OrchestrationV2ThreadStreamItem, { kind: "of-2027" }],
      ] as const) {
        expect(Exit.isFailure(yield* Effect.exit(readChunk(schema, [item])))).toBe(true);
      }
      const answer = readAnswer(WS_METHODS.serverGetSettings, { ...settings, subagentGrading: 3 });
      expect(Exit.isFailure(yield* Effect.exit(answer))).toBe(true);
    }),
  );
});
