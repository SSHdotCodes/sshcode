import { describe, expect, it } from "vite-plus/test";
import {
  AuthAccessWriteScope,
  AuthAdministrativeScopes,
  AuthOwnerConnectScopes,
  AuthSettingsWriteScope,
  AuthStandardClientScopes,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProviderModel,
  ThreadId,
  CommandId,
  EnvironmentId,
  MessageId,
  RunId,
  ScheduledTaskId,
  type HarnessDefaultsState,
  type OrchestrationV2Command,
  type OrchestrationV2CreationSource,
  type OrchestrationV2ThreadLaunchInput,
  ProjectId,
} from "@t3tools/contracts";
import { mergeModelEfforts } from "@t3tools/shared/harnessDefaults";
import * as DateTime from "effect/DateTime";
import { applyHarnessDefaults } from "../provider/harnessDefaults.ts";
import { selectedByOwner, personalEffort, sentEffort, sentInOwnChat } from "./pickerChoice.ts";
const id = ThreadId.make("own");
const model = "gemini-4-neon";
const effort = { id: "thought_level", value: "high", pickedAt: 200 };
const selection = {
  instanceId: ProviderInstanceId.make("antigravity"),
  model,
  options: [{ id: "thought_level", value: "high" }],
};
const shell = {
  id,
  createdBy: "user",
  creationSource: "web",
  modelSelection: selection,
  lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: id },
} as const;
const command = {
  type: "thread.model-selection.set",
  threadId: id,
  commandId: CommandId.make("choice"),
  modelSelection: selection,
  modelPick: { model, effort },
} as const;
const available = {
  slug: model,
  name: "Neon",
  isCustom: false,
  capabilities: {
    optionDescriptors: [
      {
        type: "select",
        id: "thought_level",
        role: "reasoning",
        label: "Thinking",
        options: ["medium", "high", "xhigh", "max"].map((id) => ({ id, label: id })),
        currentValue: "medium",
        promptInjectedValues: ["max"],
      },
    ],
  },
} as const;
describe("choices in a personal chat", () => {
  it("requires both an explicit tap and a confirmed human-created root chat", () => {
    for (const creationSource of ["web", "mobile"] as const) {
      const choice = selectedByOwner(command, { ...shell, creationSource });
      expect(personalEffort(choice!, available)).toEqual({
        [model]: { value: "high", pickedAt: 200 },
      });
    }
    const { modelPick, ...automatic } = command;
    expect(selectedByOwner(automatic, shell)).toBeUndefined();
    expect(
      selectedByOwner({ ...command, modelPick: { ...modelPick, model: "other" } }, shell),
    ).toBeUndefined();
    expect(selectedByOwner(command, null)).toBeUndefined();
    expect(
      selectedByOwner(command, { ...shell, modelSelection: { ...selection, model: "different" } }),
    ).toBeUndefined();
  });
  it("app-owned Overview and model manager chats are not personal, whatever their title", () => {
    for (const helper of ["overview-6f1d", "models:6f1d"]) {
      const helperId = ThreadId.make(helper);
      const chat = {
        ...shell,
        id: helperId,
        title: "Neon plans",
        lineage: { ...shell.lineage, rootThreadId: helperId },
      };
      expect(selectedByOwner({ ...command, threadId: helperId }, chat)).toBeUndefined();
    }
    const titled = { ...shell, title: "Overview" };
    expect(selectedByOwner(command, titled)).toBeDefined();
  });
  it("subagents, independent agent chats, scheduled, health, imported or automatic runs cannot teach a default", () => {
    for (const tweak of [
      { createdBy: "agent" as const },
      { createdBy: "system" as const },
      ...(["provider", "mcp", "server", "workflows"] as OrchestrationV2CreationSource[]).map(
        (creationSource) => ({ creationSource }),
      ),
      { historyOrigin: "v1_import" as const },
      { createdChatPreview: "" },
      {
        lineage: {
          ...shell.lineage,
          parentThreadId: ThreadId.make("lead"),
          relationshipToParent: "subagent" as const,
        },
      },
      { lineage: { ...shell.lineage, rootThreadId: ThreadId.make("other") } },
    ])
      expect(selectedByOwner(command, { ...shell, ...tweak })).toBeUndefined();
  });
  it("does not learn from inferred, hidden, prompt-only or mismatched options", () => {
    for (const value of ["xhigh", "max", "unknown", "not an effort", null]) {
      const picked = { ...effort, value };
      const options =
        value === "xhigh" || value === null ? selection.options : [{ id: "thought_level", value }];
      expect(
        personalEffort(
          { selection: { ...selection, options }, pick: { model, effort: picked } },
          available,
        ),
      ).toBeUndefined();
    }
    expect(
      personalEffort({ selection, pick: { model, modelPickedAt: 500 } }, available),
    ).toBeUndefined();
    expect(
      personalEffort(
        {
          selection: { ...selection, options: [] },
          pick: { model, effort: { ...effort, value: null } },
        },
        available,
      ),
    ).toEqual({ [model]: { value: null, pickedAt: 200 } });
  });
});

type Dispatch = Extract<OrchestrationV2Command, { type: "message.dispatch" }>;
const claude = ProviderInstanceId.make("claudeAgent");
const haiku = {
  slug: "claude-haiku-5-5",
  name: "Haiku 5.5",
  isCustom: false,
  capabilities: {
    optionDescriptors: [
      {
        type: "select",
        id: "effort",
        label: "Effort",
        options: ["low", "medium", "high", "xhigh", "max"].map((id) => ({ id, label: id })),
        currentValue: "medium",
        promptInjectedValues: ["max"],
      },
      { type: "boolean", id: "fastMode", label: "Fast" },
    ],
  },
} as const;
const ownerDesktop = {
  subject: "desktop-bootstrap",
  method: "bearer-access-token",
  desktopBootstrap: true,
  scopes: AuthAdministrativeScopes,
} as const;
const ownerPhone = {
  subject: "cloud-connect",
  method: "dpop-access-token",
  proofKeyThumbprint: "synthetic-phone",
  scopes: AuthOwnerConnectScopes,
} as const;
const ownerPaired = {
  subject: "one-time-token",
  method: "bearer-access-token",
  scopes: [AuthSettingsWriteScope, AuthAccessWriteScope],
} as const;
const chat = (id: string, title: string, creationSource: OrchestrationV2CreationSource = "web") => {
  const threadId = ThreadId.make(id);
  return {
    id: threadId,
    title,
    createdBy: "user" as const,
    creationSource,
    lineage: {
      parentThreadId: null,
      relationshipToParent: null,
      rootThreadId: threadId,
    },
  };
};
// The owner's real chat happens to carry the app's title; Overview's own chat does not.
const realChat = chat("thread-real", "Overview", "mobile");
const overviewChat = chat("overview-2b7c", "Haiku plans");
const dispatch = (
  threadId: ThreadId,
  messageId: string,
  extra: Partial<Dispatch> = {},
): Dispatch => ({
  type: "message.dispatch",
  commandId: CommandId.make(`send:${messageId}`),
  createdBy: "user",
  creationSource: "web",
  threadId,
  messageId: MessageId.make(messageId),
  text: "synthetic",
  attachments: [],
  dispatchMode: { type: "start_immediately" },
  ...extra,
});
const sentRun = (
  threadId: ThreadId,
  messageId: string,
  at: number,
  options: ReadonlyArray<{ id: string; value: string | boolean }>,
  model: string = haiku.slug,
) => ({
  threadId,
  userMessageId: MessageId.make(messageId),
  requestedAt: DateTime.makeUnsafe(at),
  modelSelection: { instanceId: claude, model, options },
});
const level = (value: string) => [{ id: "effort", value }];
const empty: HarnessDefaultsState = { harnesses: {} };
const projectedModel = (
  model: ServerProviderModel,
  instanceId: ProviderInstanceId,
  driver: ProviderDriverKind,
  state: HarnessDefaultsState,
) =>
  applyHarnessDefaults(
    [
      {
        instanceId,
        driver,
        enabled: true,
        installed: true,
        version: null,
        status: "ready",
        auth: { status: "authenticated" },
        checkedAt: "2026-12-19T00:00:00Z",
        models: [model],
        slashCommands: [],
        skills: [],
      },
    ],
    state,
  )[0]!.models[0]!;
/** What the WS boundary does after an accepted send, in order. */
const afterSend = (
  state: HarnessDefaultsState,
  send: Parameters<typeof sentEffort>[1],
  run: Parameters<typeof sentEffort>[2],
  thread: Parameters<typeof sentInOwnChat>[0],
  session: Parameters<typeof sentEffort>[0] = ownerDesktop,
) => {
  const driver = ProviderDriverKind.make("claudeAgent");
  const effort = sentEffort(
    session,
    send,
    run,
    projectedModel(haiku, claude, driver, state),
    driver,
  );
  return effort && run && sentInOwnChat(thread, run.threadId)
    ? mergeModelEfforts(state, effort, Number.MAX_SAFE_INTEGER)
    : state;
};
const haikuEffort = (state: HarnessDefaultsState) => state.modelEfforts?.[haiku.slug];

describe("levels in effect on the owner's own sends", () => {
  it("never learns a Codex mode from a send, even when a stale client sends it explicitly", () => {
    const model = "gpt-6.3-astra";
    const instanceId = ProviderInstanceId.make("codex_work");
    const driver = ProviderDriverKind.make("codex");
    const id = "reasoningEffort";
    const raw = {
      name: model,
      slug: model,
      isCustom: false,
      capabilities: {
        optionDescriptors: [
          {
            id,
            label: "Reasoning",
            type: "select" as const,
            options: ["persistent", "auto", "high", "xhigh"].map((id) => ({
              id,
              label: id,
              isDefault: id === "high",
            })),
          },
        ],
      },
    };
    const harness = { harnesses: { [instanceId]: { options: { reasoningEffort: "xhigh" } } } };
    const selection = (value?: string) => ({
      instanceId,
      model,
      options: value ? [{ id, value }] : [],
    });
    const run = (value?: string) => ({
      ...sentRun(realChat.id, "first", 100, []),
      modelSelection: selection(value),
    });
    for (const [state, current] of [
      [empty, "high"],
      [harness, "xhigh"],
    ] as const) {
      const projected = projectedModel(raw, instanceId, driver, state);
      for (const value of [undefined, current, "persistent", "auto"]) {
        for (const [session, creationSource] of [
          [ownerDesktop, "web"],
          [ownerPhone, "mobile"],
        ] as const) {
          const send = dispatch(realChat.id, "first", { creationSource });
          expect(sentEffort(session, send, run(value), projected, driver)).toBeUndefined();
          const launch = {
            commandId: send.commandId,
            projectId: ProjectId.make("project"),
            creationSource,
            title: "New chat",
            modelSelection: selection(value),
            runtimeMode: "full-access",
            interactionMode: "default",
            workspaceStrategy: { type: "root" },
            initialMessage: { messageId: send.messageId, text: "hello", attachments: [] },
          } as const;
          expect(sentEffort(session, launch, run(value), projected, driver)).toBeUndefined();
        }
      }
    }
    expect(
      sentEffort(
        ownerDesktop,
        dispatch(realChat.id, "first"),
        run("high"),
        projectedModel(raw, instanceId, driver, harness),
        driver,
      ),
    ).toEqual({
      [model]: { value: "high", pickedAt: 100 },
    });
    const picked = { id, value: "persistent", pickedAt: 101 };
    expect(
      personalEffort({ selection: selection(picked.value), pick: { model, effort: picked } }, raw),
    ).toEqual({ [model]: { value: "persistent", pickedAt: 101 } });
  });

  it("an Overview chat at high plus the owner's real chat at xhigh gives xhigh", () => {
    const real = (at: number) =>
      [
        dispatch(realChat.id, `real-${at}`),
        sentRun(realChat.id, `real-${at}`, at, level("xhigh")),
        realChat,
      ] as const;
    const overview = (at: number) =>
      [
        dispatch(overviewChat.id, `overview-${at}`),
        sentRun(overviewChat.id, `overview-${at}`, at, level("high")),
        overviewChat,
      ] as const;
    // Overview asked last, and first.
    let state = afterSend(afterSend(empty, ...real(100)), ...overview(200));
    expect(haikuEffort(state)).toEqual({ value: "xhigh", pickedAt: 100 });
    state = afterSend(afterSend(empty, ...overview(100)), ...real(200));
    expect(haikuEffort(state)).toEqual({ value: "xhigh", pickedAt: 200 });
    // Overview alone teaches nothing, so the default stays the catalog's.
    expect(afterSend(empty, ...overview(300))).toBe(empty);
  });

  it("only the owner's own clients teach; QA and dev tabs, CLI pairings, guests and MCP do not", () => {
    const send = dispatch(realChat.id, "m1");
    const run = sentRun(realChat.id, "m1", 100, level("xhigh"));
    for (const session of [ownerDesktop, ownerPhone, ownerPaired])
      expect(haikuEffort(afterSend(empty, send, run, realChat, session))?.value).toBe("xhigh");
    for (const session of [
      { subject: "administrative-bootstrap", method: "browser-session-cookie" as const },
      { subject: "reusable-dev-token", method: "browser-session-cookie" as const },
      { subject: "reusable-dev-token-child", method: "bearer-access-token" as const },
      { subject: "cli-issued-session", method: "bearer-access-token" as const },
      { subject: "workstation-controller", method: "bearer-access-token" as const },
      { subject: "guest:share-1", method: "browser-session-cookie" as const },
      { subject: "mcp-client", method: "bearer-access-token" as const },
    ].map((session) => ({ ...session, scopes: AuthAdministrativeScopes })))
      expect(afterSend(empty, send, run, realChat, session)).toBe(empty);
    // An ordinary paired browser has no owner grant.
    expect(
      afterSend(empty, send, run, realChat, {
        subject: "one-time-token",
        method: "bearer-access-token",
        scopes: AuthStandardClientScopes,
      }),
    ).toBe(empty);
  });

  it("only a plain message from web or mobile counts as the owner's send", () => {
    const run = sentRun(realChat.id, "m1", 100, level("xhigh"));
    for (const creationSource of ["web", "mobile"] as const)
      expect(
        haikuEffort(
          afterSend(empty, dispatch(realChat.id, "m1", { creationSource }), run, realChat),
        ),
      ).toEqual({ value: "xhigh", pickedAt: 100 });
    for (const extra of [
      { createdBy: "agent" as const },
      { createdBy: "system" as const },
      ...(["mcp", "provider", "server", "workflows"] as const).map((creationSource) => ({
        creationSource,
      })),
      { scheduledTaskId: ScheduledTaskId.make("task") },
      { senderThreadId: ThreadId.make("lead") },
      {
        notification: {
          source: { kind: "delegated_task" as const, taskIds: [] },
          outcome: "completed" as const,
          summary: "done",
        },
      },
      { delegatedCompletion: { parentRunId: RunId.make("r0"), generation: 1, taskIds: [] } },
      { steerExistingOnly: true },
      { restartContinuationOfRunId: RunId.make("r0") },
      { usageLimitContinuationOfRunId: RunId.make("r0") },
      { providerRetryContinuationOfRunId: RunId.make("r0") },
      { manualContinuationOfRunId: RunId.make("r0") },
      { continueWorkOfRunId: RunId.make("r0") },
      { usageLimitRecoveryRequestId: CommandId.make("recovery") },
    ] satisfies ReadonlyArray<Partial<Dispatch>>)
      expect(afterSend(empty, dispatch(realChat.id, "m1", extra), run, realChat)).toBe(empty);
  });

  it("agent picks, subagents, remote children, schedules, imports and app chats never teach", () => {
    const at = DateTime.makeUnsafe(50);
    for (const thread of [
      { ...realChat, agentSelectionAt: at },
      { ...realChat, createdBy: "agent" as const, creationSource: "mcp" as const },
      { ...realChat, creationSource: "server" as const },
      { ...realChat, historyOrigin: "native" as const },
      { ...realChat, historyOrigin: "v1_import" as const },
      {
        ...realChat,
        lineage: {
          ...realChat.lineage,
          parentThreadId: ThreadId.make("lead"),
          relationshipToParent: "subagent" as const,
        },
      },
      {
        ...realChat,
        lineage: { ...realChat.lineage, parentEnvironmentId: EnvironmentId.make("env-mac") },
      },
      { ...realChat, lineage: { ...realChat.lineage, rootThreadId: ThreadId.make("other") } },
      { ...realChat, id: ThreadId.make("models:1") },
      null,
    ])
      expect(
        afterSend(
          empty,
          dispatch(realChat.id, "m1"),
          sentRun(realChat.id, "m1", 100, level("xhigh")),
          thread,
        ),
      ).toBe(empty);
  });

  it("uses the selection on that send's run, never the chat's later selection", () => {
    const later = { ...realChat, modelSelection: { instanceId: claude, model: haiku.slug } };
    expect(
      haikuEffort(
        afterSend(
          empty,
          dispatch(realChat.id, "m1"),
          sentRun(realChat.id, "m1", 100, level("high")),
          later,
        ),
      ),
    ).toEqual({ value: "high", pickedAt: 100 });
    // A run from another message or another chat is not this send's.
    for (const run of [
      sentRun(realChat.id, "m2", 100, level("high")),
      sentRun(ThreadId.make("thread-elsewhere"), "m1", 100, level("high")),
      undefined,
    ])
      expect(afterSend(empty, dispatch(realChat.id, "m1"), run, realChat)).toBe(empty);
  });

  it("a send at the current default teaches nothing, and a newer synced pick still wins", () => {
    const send = dispatch(realChat.id, "m1");
    const at = (value: string, when = 200) => sentRun(realChat.id, "m1", when, level(value));
    const personal: HarnessDefaultsState = {
      harnesses: {},
      modelEfforts: { [haiku.slug]: { value: "xhigh", pickedAt: 50 } },
    };
    expect(afterSend(personal, send, at("xhigh"), realChat)).toBe(personal);
    expect(haikuEffort(afterSend(personal, send, at("high"), realChat))).toEqual({
      value: "high",
      pickedAt: 200,
    });
    // The catalog default and an SSHCode fallback are already in effect.
    expect(afterSend(empty, send, at("medium"), realChat)).toBe(empty);
    const fallback: HarnessDefaultsState = {
      harnesses: { [claude]: { options: { effort: "high" } } },
    };
    expect(afterSend(fallback, send, at("high"), realChat)).toBe(fallback);
    // After a dated reset the fallback is in effect again.
    const reset: HarnessDefaultsState = {
      ...fallback,
      modelEfforts: { [haiku.slug]: { value: null, pickedAt: 50 } },
    };
    expect(afterSend(reset, send, at("high"), realChat)).toBe(reset);
    expect(haikuEffort(afterSend(reset, send, at("xhigh"), realChat))?.value).toBe("xhigh");
    // The other computer's newer pick outranks an older send.
    const synced: HarnessDefaultsState = {
      harnesses: {},
      modelEfforts: { [haiku.slug]: { value: "high", pickedAt: 300 } },
    };
    expect(afterSend(synced, send, at("xhigh", 200), realChat)).toBe(synced);
  });

  it("speed, prompt-only, unsupported, duplicate or mismatched options never teach effort", () => {
    const send = dispatch(realChat.id, "m1");
    const fast = { id: "fastMode", value: true };
    expect(
      haikuEffort(
        afterSend(
          empty,
          send,
          sentRun(realChat.id, "m1", 100, [fast, ...level("xhigh")]),
          realChat,
        ),
      ),
    ).toEqual({ value: "xhigh", pickedAt: 100 });
    for (const options of [
      [fast],
      [],
      level("max"),
      level("ultra"),
      [...level("xhigh"), ...level("high")],
    ])
      expect(afterSend(empty, send, sentRun(realChat.id, "m1", 100, options), realChat)).toBe(
        empty,
      );
    expect(
      afterSend(empty, send, sentRun(realChat.id, "m1", 100, level("xhigh"), "other"), realChat),
    ).toBe(empty);
  });

  it("a new chat's first message teaches unless its own tap receipt already did", () => {
    const launch = (extra: Partial<OrchestrationV2ThreadLaunchInput> = {}) =>
      ({
        commandId: CommandId.make("launch"),
        threadId: realChat.id,
        projectId: ProjectId.make("project"),
        title: "New chat",
        modelSelection: { instanceId: claude, model: haiku.slug, options: level("xhigh") },
        runtimeMode: "full-access",
        interactionMode: "default",
        workspaceStrategy: { type: "root" },
        initialMessage: { messageId: MessageId.make("first"), text: "synthetic", attachments: [] },
        ...extra,
      }) satisfies OrchestrationV2ThreadLaunchInput;
    const run = sentRun(realChat.id, "first", 100, level("xhigh"));
    expect(haikuEffort(afterSend(empty, launch(), run, realChat))?.value).toBe("xhigh");
    expect(
      haikuEffort(
        afterSend(
          empty,
          launch({ creationSource: "mobile", modelPick: { model: haiku.slug, modelPickedAt: 90 } }),
          run,
          realChat,
        ),
      )?.value,
    ).toBe("xhigh");
    for (const input of [
      launch({
        modelPick: {
          model: haiku.slug,
          effort: { id: "effort", value: "xhigh", pickedAt: 90 },
        },
      }),
      launch({ creationSource: "mcp" }),
      launch({ initialMessage: undefined }),
    ])
      expect(afterSend(empty, input, run, realChat)).toBe(empty);
  });
});
