import { it } from "@effect/vitest";
import {
  AuthAccessWriteScope,
  AuthSessionId,
  AuthSettingsWriteScope,
  CommandId,
  ProviderInstanceId,
  RunId,
  ThreadId,
  type OrchestrationV2Command,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2ThreadShell,
  type ServerProvider,
  type ThreadAutoModel,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { describe, expect } from "vite-plus/test";

import type { AuthenticatedSession } from "../auth/EnvironmentAuth.ts";
import { liveThreadShell } from "../mcp/McpToolAccess.testkit.ts";
import type { ModelRoutingHookShape } from "./ModelRoutingHook.ts";
import { withOwnerRoutingSignals } from "./ownerSignals.ts";

const codex = ProviderInstanceId.make("codex");
const rootId = ThreadId.make("thread:root");
const childId = ThreadId.make("thread:child");

const ownerDesktop: AuthenticatedSession = {
  sessionId: AuthSessionId.make("owner-desktop"),
  subject: "desktop-bootstrap",
  method: "browser-session-cookie",
  scopes: [AuthSettingsWriteScope],
  desktopBootstrap: true,
};
const ownerPhone: AuthenticatedSession = {
  sessionId: AuthSessionId.make("owner-phone"),
  subject: "one-time-token",
  method: "browser-session-cookie",
  scopes: [AuthSettingsWriteScope, AuthAccessWriteScope],
};
const agentClient: AuthenticatedSession = {
  sessionId: AuthSessionId.make("agent"),
  subject: "mcp-client",
  method: "browser-session-cookie",
  scopes: [AuthSettingsWriteScope],
};
const guest: AuthenticatedSession = {
  sessionId: AuthSessionId.make("guest"),
  subject: "guest:friend",
  method: "browser-session-cookie",
  scopes: [AuthSettingsWriteScope],
};
/** A paired controller: settings write, but not the owner's access grant. */
const controller: AuthenticatedSession = {
  sessionId: AuthSessionId.make("controller"),
  subject: "one-time-token",
  method: "browser-session-cookie",
  scopes: [AuthSettingsWriteScope],
};

const runId = RunId.make("run:answered");
const codexProvider = (patch: Partial<ServerProvider> = {}) =>
  ({
    instanceId: codex,
    driver: "codex",
    enabled: true,
    installed: true,
    status: "ready",
    auth: { status: "authenticated" },
    models: [],
    ...patch,
  }) as unknown as ServerProvider;
const said = (text: string, createdBy: "user" | "agent" = "user") =>
  ({ role: "user", createdBy, text }) as OrchestrationV2ConversationMessage;

const rootChat = (model: string, patch: Partial<OrchestrationV2ThreadShell> = {}) => ({
  ...liveThreadShell(rootId),
  modelSelection: { instanceId: codex, model },
  latestRunId: runId,
  ...patch,
});

const subagentChat = (patch: Partial<OrchestrationV2ThreadShell["lineage"]> = {}) => ({
  ...liveThreadShell(childId),
  createdBy: "agent" as const,
  creationSource: "mcp" as const,
  modelSelection: { instanceId: codex, model: "gpt-6.2-sol" },
  lineage: {
    rootThreadId: rootId,
    parentThreadId: rootId,
    relationshipToParent: "subagent" as const,
    ...patch,
  },
});

const pick = (
  model: string,
  patch: { readonly modelPick?: unknown; readonly threadId?: ThreadId } = {},
): OrchestrationV2Command =>
  ({
    type: "thread.model-selection.set",
    commandId: CommandId.make("command:pick"),
    threadId: patch.threadId ?? rootId,
    modelSelection: { instanceId: codex, model },
    modelPick: "modelPick" in patch ? patch.modelPick : { model, modelPickedAt: 1_700_000_000_000 },
  }) as OrchestrationV2Command;

const interrupt = (
  threadId: ThreadId,
  flags: { holdQueue?: boolean; keepHelpers?: boolean; sendQueuedRunId?: RunId } = {
    holdQueue: true,
  },
): OrchestrationV2Command => ({
  type: "run.interrupt",
  commandId: CommandId.make("command:stop"),
  threadId,
  runId: RunId.make("run:live"),
  ...flags,
});

/** Runs one client command through the wrapper with a projection that changes on commit. */
const run = (input: {
  readonly session: AuthenticatedSession;
  readonly command: OrchestrationV2Command;
  readonly before: OrchestrationV2ThreadShell | null;
  readonly after?: OrchestrationV2ThreadShell | null;
  readonly providers?: ReadonlyArray<ServerProvider>;
  readonly messages?: ReadonlyArray<OrchestrationV2ConversationMessage>;
  readonly autoModel?: ThreadAutoModel;
}) =>
  Effect.gen(function* () {
    const switches: unknown[] = [];
    const stops: unknown[] = [];
    let committed = false;
    const hook: ModelRoutingHookShape = {
      enabled: true,
      suggest: () => Effect.succeed(null),
      shadowAutoDecision: () => Effect.void,
      observeModelSwitch: (signal) => Effect.sync(() => void switches.push(signal)),
      observeSubagentCancelled: (signal) => Effect.sync(() => void stops.push(signal)),
    };
    const result = yield* withOwnerRoutingSignals(
      Effect.sync(() => {
        committed = true;
        return { sequence: 7 };
      }),
      {
        session: input.session,
        command: input.command,
        getThreadShell: () =>
          Effect.sync(() => (committed ? (input.after ?? input.before) : input.before)),
        getProviders: Effect.succeed(input.providers ?? [codexProvider()]),
        getRunStart: (_threadId, requested) =>
          Effect.succeed({
            autoModel: input.autoModel,
            messages: requested === runId ? (input.messages ?? [said("Fix the build")]) : [],
          }),
        hook,
      },
    );
    expect(result).toEqual({ sequence: 7 });
    return { switches, stops };
  });

describe("owner model-routing signals", () => {
  it.effect("a picker change on the owner's own root chat counts, from Mac or phone", () =>
    Effect.gen(function* () {
      for (const session of [ownerDesktop, ownerPhone]) {
        const { switches } = yield* run({
          session,
          command: pick("gpt-6.3-astra"),
          before: rootChat("gpt-6.2-sol"),
          after: rootChat("gpt-6.3-astra"),
          messages: [
            said("Make the settings page calmer"),
            said("Subagent finished: port 80", "agent"),
          ],
        });
        expect(switches).toEqual([
          {
            threadId: rootId,
            previousModel: "gpt-6.2-sol",
            nextModel: "gpt-6.3-astra",
            // His own last message, not one an agent or the app sent.
            message: "Make the settings page calmer",
            fromAuto: false,
          },
        ]);
      }
    }),
  );

  it.effect("a change away from the model Auto picked is told apart", () =>
    Effect.gen(function* () {
      const change = (autoModel: ThreadAutoModel) =>
        run({
          session: ownerDesktop,
          command: pick("gpt-6.3-astra"),
          before: rootChat("gpt-6.2-sol"),
          after: rootChat("gpt-6.3-astra"),
          autoModel,
        }).pipe(Effect.map(({ switches }) => switches));
      const auto = (picked: boolean, model: string): ThreadAutoModel => ({
        picked,
        modelSelection: { instanceId: codex, model },
      });
      expect(yield* change(auto(true, "gpt-6.2-sol"))).toMatchObject([{ fromAuto: true }]);
      // Auto had no answer in time, or the chat had already moved on from its pick.
      expect(yield* change(auto(false, "gpt-6.2-sol"))).toMatchObject([{ fromAuto: false }]);
      expect(yield* change(auto(true, "gpt-6.1"))).toMatchObject([{ fromAuto: false }]);
    }),
  );

  it.effect(
    "a change the owner had to make, or made before any answer, says nothing about taste",
    () =>
      Effect.gen(function* () {
        const change = (
          before: Partial<OrchestrationV2ThreadShell>,
          providers?: ReadonlyArray<ServerProvider>,
          messages?: ReadonlyArray<OrchestrationV2ConversationMessage>,
        ) =>
          run({
            session: ownerDesktop,
            command: pick("gpt-6.3-astra"),
            before: rootChat("gpt-6.2-sol", before),
            after: rootChat("gpt-6.3-astra", before),
            ...(providers ? { providers } : {}),
            ...(messages ? { messages } : {}),
          }).pipe(Effect.map(({ switches }) => switches));
        expect(yield* change({})).toHaveLength(1);
        expect(yield* change({ latestRunId: null })).toEqual([]);
        expect(yield* change({ lastErrorClass: "usage_limit" })).toEqual([]);
        // The turn broke off: any other model would do.
        expect(yield* change({ lastErrorClass: "transport_error" })).toEqual([]);
        expect(yield* change({ status: "failed" })).toEqual([]);
        // Signed out, or its account is gone.
        expect(
          yield* change({}, [
            codexProvider({ status: "error", auth: { status: "unauthenticated" } }),
          ]),
        ).toEqual([]);
        expect(yield* change({}, [])).toEqual([]);
        // A run the owner did not write leaves the kind of job unknown.
        expect(yield* change({}, undefined, [said("Subagent finished", "agent")])).toEqual([]);
      }),
  );

  it.effect(
    "model changes that are not the owner's picker on their own root chat never count",
    () =>
      Effect.gen(function* () {
        const switched = { before: rootChat("gpt-6.2-sol"), after: rootChat("gpt-6.3-astra") };
        const cases = [
          // Agents, guests and controllers.
          { session: agentClient, command: pick("gpt-6.3-astra"), ...switched },
          { session: guest, command: pick("gpt-6.3-astra"), ...switched },
          { session: controller, command: pick("gpt-6.3-astra"), ...switched },
          // No picker receipt: account balancing, a retry, a reused selection.
          {
            session: ownerDesktop,
            command: pick("gpt-6.3-astra", { modelPick: undefined }),
            ...switched,
          },
          // Same model, only the effort changed.
          {
            session: ownerDesktop,
            command: pick("gpt-6.2-sol"),
            before: rootChat("gpt-6.2-sol"),
            after: rootChat("gpt-6.2-sol"),
          },
          // A subagent's chat, even when the owner picks for it.
          {
            session: ownerDesktop,
            command: pick("gpt-6.3-astra", { threadId: childId }),
            before: subagentChat(),
            after: {
              ...subagentChat(),
              modelSelection: { instanceId: codex, model: "gpt-6.3-astra" },
            },
          },
          // Chats an agent or a schedule (server) created.
          {
            session: ownerDesktop,
            command: pick("gpt-6.3-astra"),
            before: rootChat("gpt-6.2-sol", { createdBy: "agent", creationSource: "mcp" }),
            after: rootChat("gpt-6.3-astra", { createdBy: "agent", creationSource: "mcp" }),
          },
          {
            session: ownerDesktop,
            command: pick("gpt-6.3-astra"),
            before: rootChat("gpt-6.2-sol", { creationSource: "server" }),
            after: rootChat("gpt-6.3-astra", { creationSource: "server" }),
          },
          // The change did not land (another selection won).
          {
            session: ownerDesktop,
            command: pick("gpt-6.3-astra"),
            before: rootChat("gpt-6.2-sol"),
            after: rootChat("gpt-6.2-sol"),
          },
        ];
        for (const input of cases) {
          const { switches, stops } = yield* run(input);
          expect(switches).toEqual([]);
          expect(stops).toEqual([]);
        }
      }),
  );

  it.effect("the owner's Stop on a subagent is reported with its parent and model", () =>
    Effect.gen(function* () {
      const { stops, switches } = yield* run({
        session: ownerPhone,
        command: interrupt(childId),
        before: subagentChat(),
      });
      expect(stops).toEqual([{ parentThreadId: rootId, taskId: childId, model: "gpt-6.2-sol" }]);
      expect(switches).toEqual([]);
    }),
  );

  it.effect("stops that are not the owner's Stop on a local subagent never count", () =>
    Effect.gen(function* () {
      const cases = [
        { session: agentClient, command: interrupt(childId), before: subagentChat() },
        { session: guest, command: interrupt(childId), before: subagentChat() },
        { session: controller, command: interrupt(childId), before: subagentChat() },
        // Stopping their own root chat is not a subagent stop.
        { session: ownerDesktop, command: interrupt(rootId), before: rootChat("gpt-6.2-sol") },
        // "Send queued now" and reply-only interrupts are not Stop.
        {
          session: ownerDesktop,
          command: interrupt(childId, { keepHelpers: true }),
          before: subagentChat(),
        },
        {
          session: ownerDesktop,
          command: interrupt(childId, {
            keepHelpers: true,
            sendQueuedRunId: RunId.make("run:queued"),
          }),
          before: subagentChat(),
        },
        { session: ownerDesktop, command: interrupt(childId, {}), before: subagentChat() },
        // A fork is not a subagent; a remote child's lead is on another server.
        {
          session: ownerDesktop,
          command: interrupt(childId),
          before: subagentChat({ relationshipToParent: "fork" }),
        },
        {
          session: ownerDesktop,
          command: interrupt(childId),
          before: subagentChat({ parentEnvironmentId: "env:tower" as never }),
        },
        // Unknown chat.
        { session: ownerDesktop, command: interrupt(childId), before: null },
      ];
      for (const input of cases) {
        const { stops } = yield* run(input);
        expect(stops).toEqual([]);
      }
    }),
  );

  it.effect("a failed command reports nothing", () =>
    Effect.gen(function* () {
      const stops: unknown[] = [];
      const hook: ModelRoutingHookShape = {
        enabled: true,
        suggest: () => Effect.succeed(null),
        shadowAutoDecision: () => Effect.void,
        observeSubagentCancelled: (signal) => Effect.sync(() => void stops.push(signal)),
      };
      const exit = yield* withOwnerRoutingSignals(Effect.fail("refused" as const), {
        session: ownerDesktop,
        command: interrupt(childId),
        getThreadShell: () => Effect.succeed(subagentChat()),
        getProviders: Effect.succeed([]),
        getRunStart: () => Effect.succeed({ messages: [] }),
        hook,
      }).pipe(Effect.exit);
      expect(exit._tag).toBe("Failure");
      expect(stops).toEqual([]);
    }),
  );
});
