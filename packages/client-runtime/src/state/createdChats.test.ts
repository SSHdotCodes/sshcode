import {
  EnvironmentId,
  MessageId,
  ORCHESTRATION_V2_WS_METHODS,
  RunId,
  RuntimeRequestId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { Atom, AtomRegistry } from "effect/reactivity";
import { describe, expect, it } from "@effect/vitest";
import {
  AVAILABLE_CONNECTION_STATE,
  ConnectionTransientError,
  type SupervisorConnectionState,
} from "../connection/model.ts";
import * as EnvironmentRegistry from "../connection/registry.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import type * as RpcSession from "../rpc/session.ts";
import { resolveChatStatus } from "./chatOrder.ts";
import { createCreatedChatShellAtoms } from "./createdChats.ts";
import { presentThreadShell, type EnvironmentThreadShell } from "./models.ts";
import { v2ThreadShell } from "./orchestrationV2TestFixtures.ts";
import type { EnvironmentShellState } from "./shell.ts";
import { createdChatPresentation } from "./subagentDisplay.ts";

const item = {
  title: "Created chat title",
  targetModel: "qa-balanced",
  targetProviderInstanceId: v2ThreadShell.providerInstanceId,
};
describe("created chat cards", () => {
  it.each([
    ["idle", "Starting"],
    ["preparing", "Starting"],
    ["starting", "Starting"],
    ["running", "Working"],
    // Its reply is done and its files are being saved: every turn ends through this state.
    ["waiting", "Working"],
    ["completed", "Done"],
    ["failed", "Failed"],
    ["cancelled", "Stopped"],
    ["interrupted", "Stopped"],
    ["rolled_back", "Stopped"],
  ] as const)("reads %s from the chat itself", (status, statusLabel) => {
    const chat = createdChatPresentation(item, {
      ...v2ThreadShell,
      title: "Renamed chat",
      status,
      activityRunStatus: null,
    });
    expect(chat.title).toBe("Renamed chat");
    expect(chat.statusLabel).toBe(statusLabel);
    expect(chat.canOpenThread).toBe(true);
  });
  it("waits, like its row in the chat list, while work it started will wake it", () => {
    const held = {
      ...v2ThreadShell,
      latestRunId: RunId.make("run:created"),
      status: "completed" as const,
      activityRunStatus: null,
      pendingBackgroundTasks: [{ taskId: "subagent", kind: "subagent" as const }],
    };
    const row = presentThreadShell(EnvironmentId.make("mac"), held);
    expect(resolveChatStatus(row)).toBe("waiting");
    expect(createdChatPresentation(item, held)).toMatchObject({
      statusLabel: "Waiting",
      live: true,
    });
    // A dev server it left running does not hold it.
    expect(
      createdChatPresentation(item, {
        ...held,
        pendingBackgroundTasks: [{ taskId: "dev", kind: "command" }],
      }),
    ).toMatchObject({ statusLabel: "Done", live: false });
    // Also after a Stop, and while a turn in progress only waits for that work.
    for (const waiting of [
      { ...held, status: "interrupted" as const },
      { ...held, status: "running" as const, activityRunStatus: "running" as const },
    ]) {
      expect(resolveChatStatus(presentThreadShell(EnvironmentId.make("mac"), waiting))).toBe(
        "waiting",
      );
      expect(createdChatPresentation(item, waiting)).toMatchObject({
        statusLabel: "Waiting",
        live: true,
      });
    }
  });
  it("still works while a failed try is followed by another one by itself", () => {
    expect(
      createdChatPresentation(item, {
        ...v2ThreadShell,
        status: "failed",
        activityRunStatus: null,
        providerRetryAt: "2026-08-01T11:03:00.000Z",
      }).statusLabel,
    ).toBe("Working");
  });
  it("shows a first-line failure and retains the latest reply preview", () => {
    const chat = createdChatPresentation(item, {
      ...v2ThreadShell,
      status: "failed",
      activityRunStatus: null,
      lastError: "Budget exhausted. Add credits.\nMore diagnostics",
      createdChatPreview: "Starting the simulation",
      latestVisibleMessage: {
        id: MessageId.make("message:created"),
        role: "assistant",
        text: "Starting the simulation",
        updatedAt: v2ThreadShell.updatedAt,
      },
    });
    expect(chat.detail).toBe("Budget exhausted. Add credits.");
    expect(chat.preview).toBe("Starting the simulation");
  });
  it("preserves the creation title and disables a deleted chat, including old receipts", () => {
    expect(createdChatPresentation(item, null)).toMatchObject({
      title: item.title,
      statusLabel: "Chat deleted",
      canOpenThread: false,
    });
    expect(
      createdChatPresentation(item, { ...v2ThreadShell, deletedAt: v2ThreadShell.updatedAt }),
    ).toMatchObject({ statusLabel: "Chat deleted", canOpenThread: false });
    expect(createdChatPresentation(item, undefined)).toMatchObject({
      title: item.title,
      statusLabel: "Starting",
      canOpenThread: true,
    });
  });
  it("uses the current activity and pending request even if the latest run is a queued follow-up", () => {
    expect(
      createdChatPresentation(item, {
        ...v2ThreadShell,
        status: "queued",
        activityRunStatus: "running",
      }).statusLabel,
    ).toBe("Working");
    expect(
      createdChatPresentation(item, {
        ...v2ThreadShell,
        pendingRuntimeRequest: {
          id: RuntimeRequestId.make("request:created"),
          kind: "user_input",
          createdAt: v2ThreadShell.updatedAt,
        },
      }).statusLabel,
    ).toBe("Needs you");
  });
});

describe("a created chat that is not in the chat list", () => {
  const environmentId = EnvironmentId.make("created-chats");
  const connected: SupervisorConnectionState = {
    ...AVAILABLE_CONNECTION_STATE,
    desired: true,
    network: "online",
    phase: "connected",
    attempt: 1,
    generation: 1,
  };

  it.effect(
    "keeps its last known state while the connection is away and while it is asked again",
    () =>
      Effect.gen(function* () {
        let asked = 0;
        const client = {
          // Only the first lookup is answered, like a slow line after a reconnect.
          [ORCHESTRATION_V2_WS_METHODS.getThreadShell]: () =>
            Effect.suspend(() =>
              ++asked === 1
                ? Effect.succeed({ ...v2ThreadShell, status: "completed" })
                : Effect.never,
            ),
        };
        const state = yield* SubscriptionRef.make(connected);
        const session = yield* SubscriptionRef.make(
          Option.some({ client } as unknown as RpcSession.RpcSession),
        );
        const supervisor = {
          target: { environmentId, label: "Far" },
          state,
          session,
        } as unknown as EnvironmentSupervisor.EnvironmentSupervisor["Service"];
        const runtime = Atom.runtime(
          Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, {
            run: (_id: EnvironmentId, effect: Effect.Effect<unknown>) =>
              Effect.provideService(
                effect,
                EnvironmentSupervisor.EnvironmentSupervisor,
                supervisor,
              ),
            followStream: (_id: EnvironmentId, stream: Stream.Stream<unknown>) =>
              Stream.provideService(
                stream,
                EnvironmentSupervisor.EnvironmentSupervisor,
                supervisor,
              ),
          } as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"]),
        );
        const shell = Atom.make({
          generation: 1,
          removedAt: new Map(),
        } as unknown as EnvironmentShellState);
        const row = Atom.make<EnvironmentThreadShell | null>(null);
        const atom = createCreatedChatShellAtoms(
          runtime,
          () => shell,
          () => row,
        )({ environmentId, threadId: v2ThreadShell.id });
        const registry = AtomRegistry.make();
        yield* Effect.addFinalizer(() => Effect.sync(() => registry.dispose()));
        const labels: string[] = [];
        registry.subscribe(
          atom,
          (value) => labels.push(createdChatPresentation(item, value).statusLabel),
          { immediate: true },
        );
        const settle = Effect.repeat(Effect.yieldNow, { times: 20 });
        yield* settle;
        expect(labels).toEqual(["Starting", "Done"]);

        // The computer goes away: the lookup fails, the last answer still stands.
        yield* SubscriptionRef.set(state, {
          ...connected,
          phase: "offline",
          lastFailure: new ConnectionTransientError({ reason: "transport", detail: "Offline." }),
        });
        yield* settle;
        expect(labels.at(-1)).toBe("Done");
        // It is back with a new snapshot, and the new lookup is still on its way.
        yield* SubscriptionRef.set(state, { ...connected, generation: 2 });
        registry.set(shell, {
          generation: 2,
          removedAt: new Map(),
        } as unknown as EnvironmentShellState);
        yield* settle;
        expect(asked).toBeGreaterThan(1);
        expect(new Set(labels.slice(1))).toEqual(new Set(["Done"]));
      }),
  );
});
