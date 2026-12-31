import { afterEach, describe, expect, it } from "@effect/vitest";
import { DEFAULT_AGENT_TOOL_POLICY, DEFAULT_BOT_PERMISSIONS } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import {
  agentToolListVisible,
  callerIsClaudeBot,
  withBotAlwaysLoad,
} from "../mcp/AgentToolCatalog.ts";
import * as AgentToolPolicy from "../mcp/AgentToolPolicy.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as ChatControls from "../sessionBoxes/chatControls.ts";
import {
  localLeads,
  privateToolChat,
  registerThreadLinkAndLineageCheck,
  resetBotsRuntimeForTests,
  setBotThreads,
} from "./botsRuntime.ts";

const BOT = "thread:bot:test";
const scope = (threadId: string) =>
  ({
    thread: { threadId, providerInstanceId: "codex" },
    capabilities: new Set(["orchestration"]),
  }) as unknown as McpInvocationContext.McpInvocationScope;
const visible = (name: string, threadId: string) =>
  agentToolListVisible(DEFAULT_AGENT_TOOL_POLICY, name, scope(threadId), ChatControls.make().store);

describe("bot tool visibility", () => {
  afterEach(() => resetBotsRuntimeForTests());
  it("names the chats a subagent works for on this computer, and no others", () => {
    const edges = new Map<string, [parent: string, kind: string, environment?: string]>([
      ["child", ["root", "subagent"]],
      ["grandchild", ["child", "subagent"]],
      ["fork", ["root", "fork"]],
      ["below-fork", ["fork", "subagent"]],
      ["remote", ["root", "subagent", "environment:mac"]],
      ["orphan", ["gone", "subagent"]],
      ["loop-a", ["loop-b", "subagent"]],
      ["loop-b", ["loop-a", "subagent"]],
    ]);
    // Before the index is there, nobody has a lead.
    expect(localLeads("child")).toEqual([]);
    registerThreadLinkAndLineageCheck({
      isLive: (id) => id !== "gone",
      isLinked: () => false,
      lineageOf: (id) => {
        const edge = edges.get(id);
        return edge
          ? {
              parentThreadId: edge[0],
              relationshipToParent: edge[1],
              ...(edge[2] ? { parentEnvironmentId: edge[2] } : {}),
            }
          : undefined;
      },
    });
    expect(localLeads("root")).toEqual([]);
    expect(localLeads("grandchild")).toEqual(["child", "root"]);
    // A fork is its own chat; what it starts works for it, not for the chat it came from.
    expect(localLeads("fork")).toEqual([]);
    expect(localLeads("below-fork")).toEqual(["fork"]);
    // A lead on the other computer, a deleted one, and a chain that bites its tail.
    expect(localLeads("remote")).toEqual([]);
    expect(localLeads("orphan")).toEqual([]);
    expect(localLeads("loop-a")).toEqual(["loop-b"]);
  });
  it("requires a live, entirely private local chain before giving a tool access", () => {
    const live = new Set(["root", "child", "remote", "orphan", "grandchild", "fork"]);
    const parent = new Map([
      ["child", "root"],
      ["remote", "unknown"],
      ["grandchild", "child"],
      ["fork", "root"],
      ["orphan", "gone"],
    ]);
    let linked = false;
    expect(privateToolChat("root")).toBe(false);
    registerThreadLinkAndLineageCheck({
      isLive: (id) => live.has(id),
      isLinked: (id) => id === "root" && linked,
      lineageOf: (id) =>
        parent.has(id)
          ? {
              parentThreadId: parent.get(id)!,
              relationshipToParent: id === "fork" ? "fork" : "subagent",
              ...(id === "remote" ? { parentEnvironmentId: "paired" } : {}),
            }
          : undefined,
    });
    expect(privateToolChat("grandchild")).toBe(true);
    for (const id of ["orphan", "remote", "unknown"]) expect(privateToolChat(id)).toBe(false);
    linked = true;
    expect(privateToolChat("fork")).toBe(false);
    expect(privateToolChat("grandchild")).toBe(false);
    linked = false;
    live.delete("child");
    expect(privateToolChat("grandchild")).toBe(false);
  });

  it("lists bot tools only in a bot's chat and message_bot only elsewhere", () => {
    setBotThreads({
      active: true,
      threads: new Map([[BOT, { permissions: DEFAULT_BOT_PERMISSIONS }]]),
    });
    expect(visible("bot_memory", BOT)).toBe(true);
    expect(visible("watch_chats", "chat")).toBe(false);
    expect(visible("message_bot", "chat")).toBe(true);
    expect(visible("message_bot", BOT)).toBe(false);
    expect(visible("create_threads", BOT)).toBe(true);
    resetBotsRuntimeForTests();
    expect(visible("message_bot", "chat")).toBe(false);
  });

  it.effect("a bot without Manage chats can't list or call chat-changing tools", () =>
    Effect.gen(function* () {
      setBotThreads({
        active: true,
        threads: new Map([
          [
            BOT,
            {
              permissions: {
                ...DEFAULT_BOT_PERMISSIONS,
                manageChats: false,
                startSubagents: false,
              },
            },
          ],
        ]),
      });
      for (const name of [
        "create_threads",
        "t3_thread_send",
        "t3_thread_update",
        "t3_thread_interrupt",
      ])
        expect(visible(name, BOT), name).toBe(false);
      expect(visible("t3_thread_read", BOT)).toBe(true);
      // Other chats keep them.
      expect(visible("create_threads", "chat")).toBe(true);
      // Use subagents off turns subagents off in the bot's chat only.
      const controls = ChatControls.make().store;
      expect(controls.subagentsEnabled(BOT)).toBe(false);
      expect(controls.subagentsEnabled("chat")).toBe(true);
      // A session that cached the list is refused at call time.
      const refused = yield* AgentToolPolicy.refuseUnavailableAgentTool("t3_thread_send").pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, scope(BOT)),
      );
      expect(refused?.content).toEqual([
        { type: "text", text: "Managing chats is off for this bot in Settings > Bots." },
      ]);
    }),
  );

  it("asks Claude Code to load a bot's everyday tools up front, only in its own chat", () => {
    setBotThreads({
      active: true,
      threads: new Map([[BOT, { permissions: DEFAULT_BOT_PERMISSIONS }]]),
    });
    const instances = { claudeAgent_work: { driver: "claudeAgent" }, codex: { driver: "codex" } };
    const on = (threadId: string, providerInstanceId: string) =>
      callerIsClaudeBot(instances, { thread: { threadId, providerInstanceId } } as never);
    expect(on(BOT, "claudeAgent_work")).toBe(true);
    expect(on(BOT, "claudeAgent")).toBe(true);
    expect(on(BOT, "codex")).toBe(false);
    expect(on("chat", "claudeAgent_work")).toBe(false);
    expect(withBotAlwaysLoad({ name: "watch_chats", _meta: { other: 1 } })).toEqual({
      name: "watch_chats",
      _meta: { other: 1, "anthropic/alwaysLoad": true },
    });
    expect(withBotAlwaysLoad({ name: "delegate_task" })).toEqual({ name: "delegate_task" });
  });

  it.effect("D-2: hides and refuses message_bot in linked chats and their subagents", () =>
    Effect.gen(function* () {
      setBotThreads({
        active: true,
        threads: new Map([[BOT, { permissions: DEFAULT_BOT_PERMISSIONS }]]),
      });
      const linkedIds = new Set(["linked-root"]);
      const lineages = new Map<
        string,
        { parentThreadId: string | null; relationshipToParent: string | null }
      >([
        ["linked-sub", { parentThreadId: "linked-root", relationshipToParent: "subagent" }],
        ["linked-fork", { parentThreadId: "linked-root", relationshipToParent: "fork" }],
      ]);
      registerThreadLinkAndLineageCheck({
        isLive: () => true,
        isLinked: (id) => linkedIds.has(id),
        lineageOf: (id) => lineages.get(id),
      });

      expect(visible("message_bot", "private-chat")).toBe(true);
      expect(visible("message_bot", "linked-root")).toBe(false);
      expect(visible("message_bot", "linked-sub")).toBe(false);
      // A fork of a linked chat is a chat of its own (matching sharedOrLinkedChat).
      expect(visible("message_bot", "linked-fork")).toBe(true);

      // Cached tool calls from linked chats are refused by AgentToolPolicy too.
      for (const blocked of ["linked-root", "linked-sub"]) {
        const refused = yield* AgentToolPolicy.refuseUnavailableAgentTool("message_bot").pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, scope(blocked)),
        );
        expect(refused?.isError, blocked).toBe(true);
      }
      const allowed = yield* AgentToolPolicy.refuseUnavailableAgentTool("message_bot").pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, scope("private-chat")),
      );
      expect(allowed).toBeUndefined();

      // Ending the link restores visibility.
      linkedIds.clear();
      expect(visible("message_bot", "linked-root")).toBe(true);
    }),
  );
});
