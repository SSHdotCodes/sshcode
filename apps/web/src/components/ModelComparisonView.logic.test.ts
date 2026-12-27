import { createMemoryHistory, createRootRoute, createRouter } from "@tanstack/react-router";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { describe, expect, it, vi } from "vite-plus/test";
import {
  type ChatTabsCommand,
  CommandId,
  EnvironmentId,
  OrchestrationV2DispatchCommandError,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
  type ServerProvider,
  type ServerProviderModel,
} from "@t3tools/contracts";
import { DEFAULT_UNIFIED_SETTINGS } from "@t3tools/contracts/settings";
import {
  arriveAtComparison,
  comparisonModelPresentation,
  startCompared,
  sendFollowUpToCompared,
  useComparisonFollowUps,
} from "./ModelComparisonView.logic";
import { toastManager } from "./ui/toast";

function provider(
  instanceId = "account",
  models: ReadonlyArray<ServerProviderModel> = [],
): ServerProvider {
  return {
    instanceId: ProviderInstanceId.make(instanceId),
    driver: ProviderDriverKind.make("codex"),
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-10-26T12:00:00.000Z",
    models,
    slashCommands: [],
    skills: [],
  };
}
const model: ServerProviderModel = {
  slug: "live-model-id",
  name: "Catalog Model",
  shortName: "Short Name",
  isCustom: false,
  capabilities: {},
};
const selection = { instanceId: ProviderInstanceId.make("account"), model: model.slug };
const display = (snapshot: ServerProvider | undefined, selected = selection) =>
  comparisonModelPresentation({
    provider: snapshot,
    selection: selected,
    settings: DEFAULT_UNIFIED_SETTINGS,
  });

describe("comparison model presentation", () => {
  it("uses the picker's short name and responds to live catalog updates", () => {
    expect(display(provider("account", [model])).name).toBe("Short Name");
    expect(display(provider("account", [{ ...model, shortName: "Updated Name" }])).name).toBe(
      "Updated Name",
    );
  });
  it("keeps names scoped to the selected provider instance", () => {
    const other = provider("other", [{ ...model, shortName: "Other Account Name" }]);
    expect(display(other).name).toBe(model.slug);
    expect(display(other, { ...selection, instanceId: other.instanceId }).name).toBe(
      "Other Account Name",
    );
  });
  it("falls back to the id only when the instance or model name is missing", () => {
    expect(display(undefined).name).toBe(model.slug);
    expect(display(provider()).name).toBe(model.slug);
    const { shortName: _shortName, ...named } = model;
    expect(display(provider("account", [named])).name).toBe("Catalog Model");
  });
  it("retains a live catalog name when an instance reports a custom model", () => {
    expect(display(provider("account", [{ ...model, isCustom: true }])).name).toBe("Short Name");
  });
  it("strips the same provider qualifier as the picker", () => {
    expect(
      display(
        provider("account", [{ ...model, subProvider: "Vendor", shortName: "Vendor / Short" }]),
      ).name,
    ).toBe("Short");
  });
  it("shows catalog option labels and defaults instead of raw saved values", () => {
    const snapshot = provider("account", [
      {
        ...model,
        capabilities: {
          optionDescriptors: [
            {
              id: "effort",
              label: "Effort",
              type: "select",
              options: [
                { id: "balanced", label: "Balanced", isDefault: true },
                { id: "deep", label: "Deep" },
              ],
            },
          ],
        },
      },
    ]);
    expect(display(snapshot).traits?.label).toBe("Balanced");
    const selected = comparisonModelPresentation({
      provider: snapshot,
      selection: { ...selection, options: [{ id: "effort", value: "deep" }] },
      settings: DEFAULT_UNIFIED_SETTINGS,
    });
    expect(selected.traits?.label).toBe("Deep");
    expect(display(provider("account", [model])).traits).toBeNull();
  });
  it("preserves the picker's speed icon presentation", () => {
    const snapshot = provider("account", [
      {
        ...model,
        capabilities: { optionDescriptors: [{ id: "fastMode", label: "Fast", type: "boolean" }] },
      },
    ]);
    const result = comparisonModelPresentation({
      provider: snapshot,
      selection: { ...selection, options: [{ id: "fastMode", value: true }] },
      settings: DEFAULT_UNIFIED_SETTINGS,
    });
    expect(result.traits).toMatchObject({ label: "Fast", speedIcon: "fast" });
  });
});

describe("starting compared chats", () => {
  const ids = ["opus", "sol", "grok"].map((id) => ThreadId.make(id));
  const comparison = { id: "compare", title: "Build", threadIds: ids };
  /** A computer that has a group's chats only once they started, and may accept a group early. */
  const computer = (early: boolean) => {
    const chats = new Set<ThreadId>();
    const groups = new Map<string, ReadonlyArray<ThreadId>>();
    const update = async (command: ChatTabsCommand) => {
      if (command.action === "continue-comparison") return groups.delete(command.comparisonId);
      if (command.action !== "compare") return false;
      const { id, threadIds } = command.comparison;
      if (!threadIds.every((chat) => chats.has(chat)) && !(early && chats.size === 0)) return false;
      groups.set(id, threadIds);
      return true;
    };
    const start = async (started: ReadonlyArray<ThreadId>, uncertain = false) => {
      for (const id of started) chats.add(id);
      return { started, uncertain };
    };
    return { groups, update, start };
  };

  it("has them grouped when the window goes away before they all started", async () => {
    const { groups, update } = computer(true);
    const starting = vi.fn(() => new Promise<never>(() => {}));
    void startCompared({ comparison, update, start: starting });
    await vi.waitFor(() => expect(starting).toHaveBeenCalled());
    expect([...groups]).toEqual([["compare", ids]]);
  });

  it("groups them afterwards on a computer that has to have them first", async () => {
    const { groups, update, start } = computer(false);
    const started = [ids[0]!, ids[2]!];
    expect(await startCompared({ comparison, update, start: () => start(started) })).toEqual({
      started,
      grouped: true,
    });
    expect([...groups]).toEqual([["compare", started]]);
  });

  it("ends the group of a single chat, unless another may have started", async () => {
    for (const uncertain of [false, true]) {
      const { groups, update, start } = computer(true);
      const only = [ids[1]!];
      expect(
        await startCompared({ comparison, update, start: () => start(only, uncertain) }),
      ).toEqual({ started: only, grouped: false });
      expect(groups.size).toBe(uncertain ? 1 : 0);
    }
  });
});

describe("arriving at a started comparison", () => {
  const chat = scopeThreadRef(EnvironmentId.make("computer"), ThreadId.make("first"));
  const sendFromDraft = async () => {
    const router = createRouter({
      routeTree: createRootRoute(),
      history: createMemoryHistory({ initialEntries: ["/draft/one"] }),
    });
    await router.load();
    return { router, sentFrom: router.state.location.pathname };
  };

  it("opens it for someone still on the draft", async () => {
    const { router, sentFrom } = await sendFromDraft();
    arriveAtComparison(router, sentFrom, chat);
    await vi.waitFor(() => expect(router.state.location.pathname).toBe("/computer/first"));
  });

  it("leaves someone in another chat there and offers to open it", async () => {
    const add = vi.spyOn(toastManager, "add");
    const { router, sentFrom } = await sendFromDraft();
    router.history.push("/computer/other");
    await router.load();
    arriveAtComparison(router, sentFrom, chat);
    await router.load();
    expect(router.state.location.pathname).toBe("/computer/other");
    const toast = add.mock.calls.at(-1)![0];
    expect(toast.title).toBe("Comparison started");
    toast.actionProps?.onClick?.({} as never);
    await vi.waitFor(() => expect(router.state.location.pathname).toBe("/computer/first"));
    add.mockRestore();
  });
});

describe("a follow-up to all compared chats", () => {
  const members = ["opus", "sol"].map((model) => ({
    id: ThreadId.make(model),
    modelSelection: { model },
  }));
  const followUp = () => useComparisonFollowUps.getState().compare;

  it("goes again only to the chats without it, as the same message", async () => {
    const got: Array<readonly [string, string]> = [];
    let off = true;
    const send = (text: string) =>
      sendFollowUpToCompared({
        key: "compare",
        text,
        members,
        send: async ({ id }, { messageId }) => {
          got.push([id, messageId]);
          if (off && id === "sol") throw new Error("Account is off.");
        },
      });
    expect(await send("And tests?")).toBe(false);
    expect(followUp()).toMatchObject({ error: "sol: Account is off.", sending: false });
    expect([...followUp()!.missing.keys()]).toEqual(["sol"]);
    off = false;
    expect(await send("And tests?")).toBe(true);
    expect(got.map(([id]) => id)).toEqual(["opus", "sol", "sol"]);
    expect(got[2]![1]).toBe(got[1]![1]);
    expect(followUp()).toBeUndefined();
    // The same words later are a new follow-up.
    await send("And tests?");
    expect(got.map(([id]) => id).slice(3)).toEqual(["opus", "sol"]);
  });

  it("can retry a refused follow-up even when the server remembers the refusal", async () => {
    const accepted: string[] = [];
    let refused: string | undefined;
    const send = () =>
      sendFollowUpToCompared({
        key: "refused",
        text: "Include a sketch.",
        members,
        send: async ({ id }, { messageId }) => {
          if (id === "sol") refused ??= messageId;
          if (messageId === refused)
            throw new OrchestrationV2DispatchCommandError({
              commandId: CommandId.make(`compare-follow-up:${messageId}`),
              commandType: "message.dispatch",
              notAccepted: true,
              message: "Still preparing this chat.",
            });
          accepted.push(id);
        },
      });
    expect(await send()).toBe(false);
    expect(await send()).toBe(true);
    expect(accepted).toEqual(["opus", "sol"]);
  });

  it("starts over when the text changed, and never sends twice at once", async () => {
    const got: string[] = [];
    let open = () => {};
    const gate = new Promise<void>((resolve) => (open = resolve));
    const send = (text: string, fails: boolean) =>
      sendFollowUpToCompared({
        key: "compare",
        text,
        members,
        send: async ({ id }) => {
          got.push(`${id}: ${text}`);
          await gate;
          if (fails) throw new Error("Offline.");
        },
      });
    const first = send("One", true);
    expect(await send("One", true)).toBe(false);
    open();
    await first;
    expect(await send("Two", false)).toBe(true);
    expect(got).toEqual(["opus: One", "sol: One", "opus: Two", "sol: Two"]);
  });
});
