import { describe, expect, it, vi } from "vite-plus/test";
import { chatRowDetailsFor } from "@t3tools/client-runtime/chat-row-details";
import { EnvironmentId } from "@t3tools/contracts";
import { compileResolvedKeybindingsConfig } from "@t3tools/shared/keybindings";

import {
  filterAvailableSettingsSearchItems,
  getSettingsSearchTargetScope,
  getThreadAutoSettlementSearchAvailability,
  isSettingsOverviewVisible,
  isSettingsSearchScopeAvailable,
  resolveMovedSettingsPath,
  searchableSetting,
  searchSettings,
  searchSettingsAndSections,
  searchSettingsSections,
  SETTINGS_NAV_GROUPS,
  SETTINGS_SEARCH_ITEMS,
  SETTINGS_SECTION_LABELS,
  type SettingsPath,
  type SettingsSearchItem,
} from "./settingsSearch";

const ITEMS: ReadonlyArray<SettingsSearchItem> = [
  {
    id: "word-wrap",
    title: "Word wrap",
    to: "/settings/general",
    searchTerms: ["long lines in code previews"],
  },
  {
    id: "network-access",
    title: "Network access",
    to: "/settings/connections",
    searchTerms: ["remote pairing backend"],
  },
  {
    id: "providers",
    title: "Providers",
    to: "/settings/providers",
    searchTerms: ["claude codex agents"],
  },
  {
    id: "provider-updates",
    title: "Update checks",
    to: "/settings/general",
  },
  {
    id: "automatic-updates",
    title: "Automatic updates",
    to: "/settings/general",
  },
];

describe("searchSettings", () => {
  it("finds update checks and restart behavior by the Updates heading", () => {
    expect(searchSettings("updates").map((item) => item.id)).toEqual(
      expect.arrayContaining(["provider-update-checks", "continue-threads-after-server-update"]),
    );
  });

  it("finds both chat settings by their Usage limits heading", () => {
    expect(searchSettings("usage limits").map((item) => item.id)).toEqual(
      expect.arrayContaining(["snooze-limited-threads", "auto-resume-limited-threads"]),
    );
  });

  it("matches titles, sections, and remembered setting details", () => {
    expect(searchSettings("word", ITEMS).map((item) => item.id)).toEqual(["word-wrap"]);
    expect(searchSettings("network", ITEMS).map((item) => item.id)).toEqual(["network-access"]);
    expect(searchSettings("connections", ITEMS).map((item) => item.id)).toEqual(["network-access"]);
    expect(searchSettings("claude", ITEMS).map((item) => item.id)).toEqual(["providers"]);
    expect(searchSettings("long lines", ITEMS).map((item) => item.id)).toEqual(["word-wrap"]);
  });

  it("matches normalized title substrings", () => {
    expect(searchSettings("  WORD   WRAP  ", ITEMS).map((item) => item.id)).toEqual(["word-wrap"]);
    expect(searchSettings("glass").map((item) => item.id)).toEqual(["setting-glass-opacity"]);
    expect(searchSettings("panel animations").map((item) => item.id)).toEqual(["panel-animations"]);
    expect(searchSettings("thè\u{1ab0}mes")[0]?.id).toBe("theme");
    const localeLowerCase = vi.spyOn(String.prototype, "toLocaleLowerCase").mockReturnValue("gıt");
    try {
      expect(searchSettings("GIT")[0]?.id).toBe("git-fetch-interval");
      expect(localeLowerCase).not.toHaveBeenCalled();
    } finally {
      localeLowerCase.mockRestore();
    }
    expect(searchSettings("xyzzy")).toEqual([]);
  });

  it.each([
    ["Delete settled worktrees", "storage-worktrees"],
    ["Reclaim space", "storage-delete-now"],
    ["Checkouts", "project-overview"],
    ["Resource monitor", "diagnostics"],
    ["ChatGPT account", "providers"],
    ["Tool groups", "tools"],
    ["All SSHCode tools", "tools"],
    ["Enable Computer use", "computer-use"],
    ["Enable network access", "network-access"],
    ["Use advanced theme colors", "theme"],
    ["Pause when the computer is locked", "background-activity"],
    ["Pause when the computer saves power", "background-activity"],
    ["Pause when your device saves power", "background-activity"],
    ["Pause on battery", "background-activity"],
    ["Power check while idle", "background-activity"],
    ["Power check while in use", "background-activity"],
    ["Subagent grading", "subagent-grading"],
    ["Default choice", "providers"],
    ["Task category", "model-rankings"],
    ["Third-party notices", "open-source-licenses"],
    ["OS permissions", "computer-use"],
    ["Use SSHCode in another app (MCP)", "outside-agents"],
  ])("finds the row titled %s, which has no entry of its own", (title, id) => {
    expect(searchSettings(title).map((item) => item.id)).toContain(id);
  });

  it("does not suggest unavailable chat invitations", () => {
    expect(searchSettings("Link chats with other computers")).toEqual([]);
  });

  it.each([
    ["Last user message", "project-order"],
    ["Ctrl + Enter always", "send-shortcut"],
    ["Cmd + Enter always", "send-shortcut"],
    ["⌘ + Enter always", "send-shortcut"],
    ["Show finished paragraphs", "response-streaming"],
    ["Wait for the full response", "response-streaming"],
    ["System default", "time-format"],
    ["Red & green (default)", "diff-color-scheme"],
    ["Notifications only", "thread-notifications"],
    ["Sound only", "thread-notifications"],
    ["Only when a chat needs you", "notification-sound"],
    ["Also when a chat finishes", "notification-sound"],
    ["Keep composer context visible in active chats", "composer-context"],
    ["Share right panel width across all chats", "shared-panel-width"],
    ["Confirm chat unpinning", "unpin-confirmation"],
    ["Confirm chat archiving", "archive-confirmation"],
    ["Confirm chat deletion", "delete-confirmation"],
    ["Disable animations", "panel-animations"],
    ["Stop animations", "panel-animations"],
    ["Harness defaults", "default-harness"],
    ["Last used", "default-harness"],
    ["Pause checks", "background-activity"],
    ["When to run", "background-activity"],
    ["Visible chats", "legacy-sidebar"],
    ["Sort chats", "legacy-sidebar"],
  ])("finds the control for %s", (label, id) => {
    expect(searchSettings(label).map((item) => item.id)).toContain(id);
  });

  it.each(chatRowDetailsFor("web"))("finds the row checkbox for $label", ({ label }) => {
    expect(searchSettings(label).map((item) => item.id)).toContain("chat-row-details");
  });

  it.each([
    ["MCP servers", "mcp-servers"],
    ["Add server", "mcp-servers"],
    ["Skill defaults", "skills"],
  ])("jumps to %s instead of scrolling past it to tool groups", (query, id) => {
    const [item] = searchSettings(query);
    expect(item?.targetId ?? item?.id).toBe(id);
    expect(item?.to).toBe("/settings/tools");
  });

  it("keeps catalog order for multiple title matches", () => {
    expect(searchSettings("update", ITEMS).map((item) => item.id)).toEqual([
      "provider-updates",
      "automatic-updates",
    ]);
  });

  it("matches query words across fields and ranks the strongest result first", () => {
    expect(searchSettings("pairing remote", ITEMS).map((item) => item.id)).toEqual([
      "network-access",
    ]);
    expect(
      searchSettings("remote pairing")
        .slice(0, 2)
        .map((item) => item.id),
    ).toEqual(["network-access", "connections-environment"]);
  });

  it("takes a question less literally when nothing has every word", () => {
    const paths = SETTINGS_NAV_GROUPS.flatMap((group) => group.paths);
    const search = (query: string) =>
      searchSettingsAndSections(query, SETTINGS_SEARCH_ITEMS, paths);
    expect(search("time format")).not.toEqual([]);
    expect(search("how do i change the time format")).toEqual(search("time format"));
    expect(search("where are the shorcuts")).toEqual(search("shortcuts"));
    expect(search("notificatons")).toEqual(search("notifications"));
    expect(search("where is the wedding plan")).toEqual([]);
  });

  it("returns no results for an empty query", () => {
    expect(searchSettings("   ", ITEMS)).toEqual([]);
  });

  it("hides desktop-only settings from browser search", () => {
    expect(SETTINGS_SEARCH_ITEMS.some((item) => item.id === "quit-confirmation")).toBe(true);
    expect(searchSettings("hold to quit")).toEqual([]);
    expect(searchSettings("wsl")).toEqual([]);
    expect(searchSettings("update track")).toEqual([]);
    expect(searchSettings("menu bar status")).toEqual([]);
    expect(searchSettings("keep awake").map((item) => item.id)).toEqual([
      "keep-server-awake-while-agents-work",
    ]);
  });

  it("finds the About update rows", () => {
    expect(searchSettings("check for updates").map((item) => item.id)).toContain("app-version");
    expect(SETTINGS_SEARCH_ITEMS.find((item) => item.id === "update-track")).toMatchObject({
      title: "Update track",
      to: "/settings/general",
      releaseChannelOnly: true,
    });
  });

  it("hides macOS-only settings on other platforms", () => {
    vi.stubGlobal("navigator", { platform: "Win32" });
    try {
      expect(searchSettings("font smoothing")).toEqual([]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("registers the WSL backend as a desktop-only setting", () => {
    expect(SETTINGS_SEARCH_ITEMS.find((item) => item.id === "wsl-backend")).toMatchObject({
      id: "wsl-backend",
      title: "WSL backend",
      to: "/settings/connections",
      desktopOnly: true,
      windowsOnly: true,
    });
  });

  it("hides settings whose controls are unavailable", () => {
    const available = filterAvailableSettingsSearchItems({
      hasCloudPublicConfig: false,
      hasEnvironment: false,
      hasProviderSettingsEnvironment: false,
      hasMacProviderSettingsEnvironment: false,
      canManageLocalBackend: false,
      isWslSettingsRowVisible: false,
      hasThreadAutoSettlement: false,
    });

    const gatedIds = new Set<string>([
      "follow-change-request-templates",
      "git-fetch-interval",
      "network-access",
      "mcp-servers",
      "skill-defaults",
      "publish-agent-activity",
      "provider-health-check-interval",
      "cursor-keychain-usage",
      "source-control-writer-model",
      "review-guide-model",
      "review-guide-instructions",
      "source-control-writing-style",
      "t3-connect",
      "hold-webhooks-while-offline",
      "tailscale-https",
      "wsl-backend",
      "auto-settle-inactive-threads",
      "auto-settle-merged-threads",
      "days-before-auto-settle",
    ]);
    expect(available.map((item) => item.id).filter((id) => gatedIds.has(id))).toEqual([]);
  });

  it("offers suggestion settings only on computers that can pick a model", () => {
    const suggestions = (hasAutoModelRouting: boolean) =>
      filterAvailableSettingsSearchItems({
        hasCloudPublicConfig: false,
        hasEnvironment: true,
        hasProviderSettingsEnvironment: true,
        hasMacProviderSettingsEnvironment: false,
        canManageLocalBackend: false,
        isWslSettingsRowVisible: false,
        hasThreadAutoSettlement: false,
        hasAutoModelRouting,
      })
        .map((item) => item.id)
        .filter((id) => id.startsWith("auto-model"));
    expect(suggestions(false)).toEqual([]);
    expect(suggestions(true)).toEqual(["auto-model", "auto-model-decision"]);
  });

  it("offers Cursor Keychain settings only when a macOS provider environment is available", () => {
    const availability = {
      hasCloudPublicConfig: false,
      hasEnvironment: true,
      hasProviderSettingsEnvironment: true,
      hasMacProviderSettingsEnvironment: false,
      canManageLocalBackend: false,
      isWslSettingsRowVisible: false,
      hasThreadAutoSettlement: false,
    };
    const itemIds = (macAvailable: boolean) =>
      filterAvailableSettingsSearchItems({
        ...availability,
        hasMacProviderSettingsEnvironment: macAvailable,
      }).map((item) => item.id);
    expect(itemIds(false)).not.toContain("cursor-keychain-usage");
    expect(itemIds(true)).toContain("cursor-keychain-usage");
  });

  it("offers what needs a second computer only when there is one, like its section", () => {
    const itemIds = (hasSeveralComputers: boolean) =>
      filterAvailableSettingsSearchItems({
        hasCloudPublicConfig: false,
        hasEnvironment: true,
        hasProviderSettingsEnvironment: true,
        hasMacProviderSettingsEnvironment: false,
        canManageLocalBackend: false,
        isWslSettingsRowVisible: false,
        hasThreadAutoSettlement: false,
        hasSeveralComputers,
      })
        .map((item) => item.id)
        .filter((id) => id === "load-balancing" || id === "github-routing");
    expect(itemIds(false)).toEqual([]);
    expect(itemIds(true)).toEqual(["load-balancing", "github-routing"]);
  });

  it("keeps the local toggle searchable without offering hidden host publishing controls", () => {
    const availability = {
      hasCloudPublicConfig: true,
      hasEnvironment: true,
      hasProviderSettingsEnvironment: true,
      hasMacProviderSettingsEnvironment: false,
      canManageLocalBackend: false,
      isWslSettingsRowVisible: false,
      hasThreadAutoSettlement: false,
    };
    const remoteOnly = filterAvailableSettingsSearchItems({
      ...availability,
      localEnvironmentDisabled: true,
    }).map((item) => item.id);
    expect(remoteOnly).toContain("local-environment");
    expect(remoteOnly).not.toContain("t3-connect");
    expect(remoteOnly).not.toContain("publish-agent-activity");
    expect(remoteOnly).not.toContain("wsl-backend");
    // Browsers without access:write still render CloudLinkRow for their host.
    const browser = filterAvailableSettingsSearchItems(availability).map((item) => item.id);
    expect(browser).toContain("publish-agent-activity");
  });

  it("offers webhook holding only while the managed tunnel is on, like its row", () => {
    const availability = {
      hasCloudPublicConfig: true,
      hasEnvironment: true,
      hasProviderSettingsEnvironment: true,
      hasMacProviderSettingsEnvironment: false,
      canManageLocalBackend: true,
      isWslSettingsRowVisible: false,
      hasThreadAutoSettlement: false,
    };
    const itemIds = (managedTunnelActive: boolean) =>
      filterAvailableSettingsSearchItems({ ...availability, managedTunnelActive }).map(
        (item) => item.id,
      );
    expect(itemIds(false)).not.toContain("hold-webhooks-while-offline");
    expect(itemIds(true)).toContain("hold-webhooks-while-offline");
  });

  it("shows automatic settlement settings when the server supports them", () => {
    const available = filterAvailableSettingsSearchItems({
      hasCloudPublicConfig: false,
      hasEnvironment: false,
      hasProviderSettingsEnvironment: false,
      hasMacProviderSettingsEnvironment: false,
      canManageLocalBackend: false,
      isWslSettingsRowVisible: false,
      hasThreadAutoSettlement: true,
    });

    expect(searchSettings("auto-settle", available).map((item) => item.id)).toEqual([
      "auto-settle-inactive-threads",
      "auto-settle-merged-threads",
      "days-before-auto-settle",
      "auto-settle-keep-pull-requests",
    ]);
  });

  it("finds keybinding commands by label, command id, and default key", () => {
    expect(searchSettings("toggle sidebar")[0]?.id).toBe("keybinding-sidebar.toggle");
    expect(searchSettings("sidebar.toggle")[0]?.id).toBe("keybinding-sidebar.toggle");
    expect(searchSettings("mod+b")[0]?.id).toBe("keybinding-sidebar.toggle");
    expect(searchSettings("copy link")[0]).toMatchObject({
      id: "keybinding-thread.copyReference",
      to: "/settings/keybindings",
    });
  });

  it("finds a shortcut by its keys as people write them", () => {
    const everyPage = Object.keys(SETTINGS_SECTION_LABELS) as SettingsPath[];
    for (const [platform, queries] of [
      ["MacIntel", ["cmd+b", "⌘B", "cmd b", "⌘ b"]],
      ["Win32", ["ctrl+b", "Ctrl B"]],
    ] as const) {
      vi.stubGlobal("navigator", { platform });
      for (const query of queries) {
        const [first] = searchSettingsAndSections(query, SETTINGS_SEARCH_ITEMS, everyPage);
        expect([query, first]).toMatchObject([
          query,
          { item: { id: "keybinding-sidebar.toggle" } },
        ]);
      }
    }
    // Keys nothing is bound to, and a key that is only a word here.
    for (const query of ["cmd ,", "Ctrl ,", "option", "c#"])
      expect(searchSettingsAndSections(query, SETTINGS_SEARCH_ITEMS, everyPage)).toEqual([]);
    vi.unstubAllGlobals();
  });

  it("ranks keybinding commands after other settings", () => {
    const ids = searchSettings("model").map((item) => item.id);
    expect(ids[0]).toBe("default-harness");
    expect(ids.indexOf("keybinding-modelPicker.toggle")).toBeGreaterThan(
      ids.indexOf("text-generation-model"),
    );
  });

  it("finds edited and newly bound shortcuts and restores the defaults after reset", () => {
    const custom = compileResolvedKeybindingsConfig([
      { command: "notes.open", key: "mod+shift+y" },
      { command: "thread.stop", key: "mod+shift+j" },
    ]);
    const available = (keybindings: typeof custom) =>
      filterAvailableSettingsSearchItems({
        hasCloudPublicConfig: false,
        hasEnvironment: true,
        hasProviderSettingsEnvironment: true,
        hasMacProviderSettingsEnvironment: false,
        canManageLocalBackend: false,
        isWslSettingsRowVisible: false,
        hasThreadAutoSettlement: true,
        keybindings,
      });
    const items = available(custom);
    try {
      for (const [platform, modifier] of [
        ["Win32", "Ctrl"],
        ["MacIntel", "Cmd"],
      ] as const) {
        vi.stubGlobal("navigator", { platform });
        const previous = modifier + "+Shift+I";
        expect(searchSettings(modifier + "+Shift+Y", items)[0]?.id).toBe("keybinding-notes.open");
        expect(searchSettings(previous, items).map((item) => item.id)).not.toContain(
          "keybinding-notes.open",
        );
        const newlyBound = searchSettings(modifier + "+Shift+J", items).find(
          (item) => item.id === "keybinding-thread.stop",
        );
        expect(newlyBound).toBeDefined();
        expect(newlyBound?.targetId).toBeUndefined();
        expect(searchSettings(previous, available([]))[0]?.id).toBe("keybinding-notes.open");
      }
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("sends commands without a default binding to the section", () => {
    expect(searchSettings("thread.stop")[0]).toMatchObject({
      id: "keybinding-thread.stop",
      targetId: "keybindings",
    });
    expect(searchSettings("sidebar.toggle")[0]?.targetId).toBeUndefined();
  });

  it("keeps catalog result ids unique", () => {
    const ids = SETTINGS_SEARCH_ITEMS.map((item) => item.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("serves anchor props to panels from the catalog", () => {
    expect(searchableSetting("word-wrap")).toEqual({ id: "word-wrap", title: "Word wrap" });
    expect(searchableSetting("archive")).toEqual({ id: "archive", title: "Archived chats" });
  });

  it("keeps environment settings discoverable without a primary environment", () => {
    const available = filterAvailableSettingsSearchItems({
      hasCloudPublicConfig: false,
      hasEnvironment: true,
      hasProviderSettingsEnvironment: true,
      hasMacProviderSettingsEnvironment: false,
      canManageLocalBackend: false,
      isWslSettingsRowVisible: false,
      hasThreadAutoSettlement: true,
    });
    expect(searchSettings("writing style", available)[0]?.id).toBe("source-control-writing-style");
    expect(searchSettings("auto-settle", available)).toHaveLength(4);
  });
});

describe("settings search targets", () => {
  it.each(["handoff-brief", "handoff-brief-writer"])(
    "opens %s from every environment selection, as the chat's handoff menu links it",
    (id) => {
      const target = getSettingsSearchTargetScope(id)!;
      expect(isSettingsSearchScopeAvailable(target.scope, "all")).toBe(true);
      expect(isSettingsSearchScopeAvailable(target.scope, "environment")).toBe(true);
    },
  );
  it("requires an environment for the resolved telemetry export destination", () => {
    const result = searchSettings("OpenTelemetry export").find(
      (item) => item.id === "telemetry-export",
    )!;
    const target = getSettingsSearchTargetScope(result.targetId ?? result.id)!;
    expect(isSettingsSearchScopeAvailable(target.scope, "all")).toBe(false);
    expect(isSettingsSearchScopeAvailable(target.scope, "project")).toBe(false);
    expect(isSettingsSearchScopeAvailable(target.scope, "environment")).toBe(true);
  });
  it.each([
    "auto-settle-inactive-threads",
    "auto-settle-merged-threads",
    "days-before-auto-settle",
  ])("retains the capability requirement for %s", (targetId) => {
    expect(getSettingsSearchTargetScope(targetId)).toMatchObject({
      scope: "project-defaults",
      requiresThreadAutoSettlement: true,
    });
  });

  it("treats device-local rows as reachable from every selection", () => {
    const setting = getSettingsSearchTargetScope("time-format")!;
    expect(setting).toEqual({ title: "Time format", scope: null });
    expect(isSettingsSearchScopeAvailable(setting.scope, "project")).toBe(true);
    expect(isSettingsSearchScopeAvailable(setting.scope, "all")).toBe(true);
    expect(getSettingsSearchTargetScope("appearance")).toMatchObject({ scope: null });
    expect(getSettingsSearchTargetScope("missing-setting")).toBeNull();
  });

  it.each(["all", "environment", "project", "checkout"] as const)(
    "makes browser access editable at the %s scope",
    (kind) => {
      const setting = getSettingsSearchTargetScope("agent-browser-access")!;
      expect(isSettingsSearchScopeAvailable(setting.scope, kind)).toBe(true);
      expect(isSettingsSearchScopeAvailable(setting.scope, "unavailable")).toBe(false);
    },
  );

  it("lets project-scopable rows resolve at every server-backed scope", () => {
    const model = getSettingsSearchTargetScope("text-generation-model")!;
    expect(isSettingsSearchScopeAvailable(model.scope, "all")).toBe(true);
    expect(isSettingsSearchScopeAvailable(model.scope, "environment")).toBe(true);
    expect(isSettingsSearchScopeAvailable(model.scope, "project")).toBe(true);
  });

  it("reaches source control discovery and git fetch interval from the default scope", () => {
    for (const id of ["source-control", "git-fetch-interval"]) {
      const item = getSettingsSearchTargetScope(id)!;
      expect(isSettingsSearchScopeAvailable(item.scope, "all")).toBe(true);
      expect(isSettingsSearchScopeAvailable(item.scope, "environment")).toBe(true);
      expect(isSettingsSearchScopeAvailable(item.scope, "project")).toBe(false);
    }
  });

  it.each(["auto-model", "auto-model-decision"])(
    "explains the scope when %s is missing in a project",
    (id) => {
      const target = getSettingsSearchTargetScope(id)!;
      expect(isSettingsSearchScopeAvailable(target.scope, "project")).toBe(false);
      expect(isSettingsSearchScopeAvailable(target.scope, "all")).toBe(true);
    },
  );

  it("keeps environment-wide settings out of project scopes", () => {
    const updates = getSettingsSearchTargetScope("provider-update-checks")!;
    expect(updates.scope).toBe("environment-defaults");
    expect(isSettingsSearchScopeAvailable(updates.scope, "environment")).toBe(true);
    expect(isSettingsSearchScopeAvailable(updates.scope, "all")).toBe(true);
    expect(isSettingsSearchScopeAvailable(updates.scope, "project")).toBe(false);
    const streaming = getSettingsSearchTargetScope("response-streaming")!;
    expect(streaming.scope).toBe("project-defaults");
    expect(isSettingsSearchScopeAvailable(streaming.scope, "project")).toBe(true);
    for (const id of ["legacy-plan-mode", "legacy-context-window-indicator", "legacy-sidebar"]) {
      expect(getSettingsSearchTargetScope(id)!.scope).toBeNull();
    }
  });
});

describe("auto-settlement search availability", () => {
  function environment(id: string, { connected = true, loaded = true, supported = true } = {}) {
    return {
      environmentId: EnvironmentId.make(id),
      connection: { phase: connected ? ("connected" as const) : ("offline" as const) },
      serverConfig: loaded
        ? { environment: { capabilities: { threadAutoSettlement: supported } } }
        : null,
    };
  }

  const capable = environment("capable");
  const unsupported = environment("unsupported", { supported: false });
  const offline = environment("offline", { connected: false });
  const loading = environment("loading", { loaded: false });
  const environments = [capable, unsupported, offline, loading];

  it("keeps results discoverable when one connected environment supports them", () => {
    const availability = getThreadAutoSettlementSearchAvailability(environments);
    expect(availability.eligibleEnvironmentIds).toEqual([capable.environmentId]);
    const items = filterAvailableSettingsSearchItems({
      hasCloudPublicConfig: false,
      hasEnvironment: true,
      hasProviderSettingsEnvironment: true,
      hasMacProviderSettingsEnvironment: false,
      canManageLocalBackend: false,
      isWslSettingsRowVisible: false,
      hasThreadAutoSettlement: availability.eligibleEnvironmentIds.length > 0,
    });
    expect(searchSettings("auto-settle", items).map((item) => item.id)).toEqual([
      "auto-settle-inactive-threads",
      "auto-settle-merged-threads",
      "days-before-auto-settle",
      "auto-settle-keep-pull-requests",
    ]);
  });

  it("offers only capable environments when an aggregate has mixed capabilities", () => {
    expect(
      getThreadAutoSettlementSearchAvailability(environments, {
        kind: "all",
        environmentIds: environments.map((entry) => entry.environmentId),
      }),
    ).toEqual({ eligibleEnvironmentIds: [capable.environmentId], isTargetAvailable: false });
  });

  it("allows a capable named environment regardless of other environments' capabilities", () => {
    expect(
      getThreadAutoSettlementSearchAvailability(environments, {
        kind: "environment",
        environmentIds: [capable.environmentId],
      }).isTargetAvailable,
    ).toBe(true);
  });

  it.each([unsupported, offline, loading])(
    "does not render the target on $environmentId or silently fall back",
    (selected) => {
      expect(
        getThreadAutoSettlementSearchAvailability(environments, {
          kind: "environment",
          environmentIds: [selected.environmentId],
        }),
      ).toEqual({ eligibleEnvironmentIds: [capable.environmentId], isTargetAvailable: false });
    },
  );

  it("offers a capable environment instead of a dead target at an unavailable scope", () => {
    expect(
      getThreadAutoSettlementSearchAvailability(environments, {
        kind: "unavailable",
        environmentIds: [capable.environmentId],
      }),
    ).toEqual({ eligibleEnvironmentIds: [capable.environmentId], isTargetAvailable: false });
  });

  it("ignores offline and unloaded targets when all connected targets support the setting", () => {
    const selected = [capable, offline, loading];
    expect(
      getThreadAutoSettlementSearchAvailability(selected, {
        kind: "all",
        environmentIds: selected.map((entry) => entry.environmentId),
      }).isTargetAvailable,
    ).toBe(true);
  });

  it("offers no unavailable environments when none can render the setting", () => {
    const selected = [unsupported, offline, loading];
    expect(
      getThreadAutoSettlementSearchAvailability(selected, {
        kind: "all",
        environmentIds: selected.map((entry) => entry.environmentId),
      }),
    ).toEqual({ eligibleEnvironmentIds: [], isTargetAvailable: false });
    expect(getThreadAutoSettlementSearchAvailability([]).eligibleEnvironmentIds).toEqual([]);
  });
});

describe("settings sidebar scope", () => {
  it("shows Overview only for project and checkout targets", () => {
    expect(isSettingsOverviewVisible({})).toBe(false);
    expect(isSettingsOverviewVisible({ machine: "remote" })).toBe(false);
    expect(isSettingsOverviewVisible({ project: "project" })).toBe(true);
    expect(isSettingsOverviewVisible({ project: "project", checkout: "checkout" })).toBe(true);
  });
});

describe("settings regroup", () => {
  it("puts every page except Diagnostics in exactly one sidebar group", () => {
    const grouped = SETTINGS_NAV_GROUPS.flatMap((group) => group.paths);
    expect(new Set(grouped).size).toBe(grouped.length);
    expect(grouped.toSorted()).toEqual(
      Object.keys(SETTINGS_SECTION_LABELS)
        .filter((path) => path !== "/settings/diagnostics")
        .toSorted(),
    );
  });

  it("sends old links to rows that moved pages", () => {
    expect(resolveMovedSettingsPath("/settings/general", "#time-format")).toBe("/settings/chats");
    expect(resolveMovedSettingsPath("/settings/general", "quit-confirmation")).toBe(
      "/settings/chats",
    );
    expect(resolveMovedSettingsPath("/settings/general", "skills")).toBe("/settings/tools");
    expect(resolveMovedSettingsPath("/settings/appearance", "diff-color-scheme")).toBe(
      "/settings/chats",
    );
    expect(resolveMovedSettingsPath("/settings/integrations", "api-keys")).toBe(
      "/settings/providers",
    );
  });

  it("leaves rows that stayed put and unknown anchors alone", () => {
    expect(resolveMovedSettingsPath("/settings/general", "background-activity")).toBeNull();
    expect(resolveMovedSettingsPath("/settings/chats", "time-format")).toBeNull();
    expect(resolveMovedSettingsPath("/settings/projects", "project-defaults")).toBeNull();
    expect(resolveMovedSettingsPath("/settings/general", "")).toBeNull();
  });
});

it.each([
  ["heavy commands", "agents-heavy-slots"],
  ["parallel tests", "agents-heavy-slots"],
  ["how many subagents", "agents-subagents"],
  ["shorter answers", "agents-replies"],
  ["keep chats with a pr", "auto-settle-keep-pull-requests"],
  ["auto archive", "auto-settle-inactive-threads"],
  ["hide models", "providers"],
  ["add account", "providers"],
  ["install Gemini", "providers"],
  ["rename provider", "providers"],
  ["training", "providers"],
  ["text size", "interface-font"],
  ["enter to send", "send-shortcut"],
  ["composer slash menu", "skills-in-slash-menu"],
  ["composer spelling", "composer-autocorrect"],
  ["composer panel width", "shared-panel-width"],
  ["spellcheck", "composer-autocorrect"],
  ["thinking", "default-harness"],
  ["yolo", "default-permissions"],
  ["commit message", "source-control-writing-style"],
  ["browser login", "browser-profiles"],
  ["use sshcode in another app", "outside-agents"],
  ["cron", "scheduled-tasks"],
])("finds the setting someone means by %j", (query, id) => {
  expect(searchSettings(query).map((item) => item.id)).toContain(id);
});

describe("page results", () => {
  const allPaths = SETTINGS_NAV_GROUPS.flatMap((group) => group.paths);

  it("offers a page by its label or the words people use for it", () => {
    expect(searchSettingsSections("Restore device defaults", allPaths)).toEqual([
      "/settings/general",
    ]);
    expect(searchSettingsSections("appearance", allPaths)).toEqual(["/settings/appearance"]);
    expect(searchSettingsSections("dark mode", allPaths)).toEqual(["/settings/appearance"]);
    expect(searchSettingsSections("pair phone", allPaths)).toEqual(["/settings/connections"]);
    expect(searchSettingsSections("shortcuts", allPaths)).toEqual(["/settings/keybindings"]);
    expect(searchSettingsSections("Browser & devices", allPaths)).toEqual([
      "/settings/integrations",
    ]);
  });

  it("offers only pages the sidebar shows, and nothing for one letter", () => {
    expect(searchSettingsSections("appearance", allPaths)).toEqual(["/settings/appearance"]);
    expect(
      searchSettingsSections(
        "appearance",
        allPaths.filter((path) => path !== "/settings/appearance"),
      ),
    ).toEqual([]);
    expect(searchSettingsSections("a", allPaths)).toEqual([]);
    expect(searchSettingsSections("zzzz", allPaths)).toEqual([]);
  });

  it("lists pages before settings without repeating a page as a setting", () => {
    const results = searchSettingsAndSections("keybindings", SETTINGS_SEARCH_ITEMS, allPaths);
    expect(results[0]).toEqual({ kind: "page", to: "/settings/keybindings" });
    expect(
      results.some((result) => result.kind === "setting" && result.item.title === "Keybindings"),
    ).toBe(false);
    expect(results.filter((result) => result.kind === "setting").length).toBeGreaterThan(0);
  });

  it.each([
    ["branch name", "Worktree branch naming"],
    ["password", "API keys"],
    ["rename project", "Project overview"],
    ["every morning", "Scheduled tasks"],
    ["ping me when done", "Chat notifications"],
    ["mute", "Chat notifications"],
    ["kill", "Diagnostics"],
  ])("answers %s, asked the way people say it, with %s", (query, title) => {
    expect(searchSettings(query)[0]?.title).toBe(title);
  });

  it.each([
    ["second computer", "/settings/connections"],
    ["reset settings", "/settings/general"],
    ["plugins", "/settings/tools"],
  ] as const)("answers %s with the page %s", (query, path) => {
    expect(
      searchSettingsSections(
        query,
        SETTINGS_NAV_GROUPS.flatMap((group) => group.paths),
      ),
    ).toEqual([path]);
  });

  it("leads common setup searches to the page and the row that does it", () => {
    const ids = (query: string) =>
      searchSettingsAndSections(query, SETTINGS_SEARCH_ITEMS, allPaths).map((result) =>
        result.kind === "page" ? result.to : result.item.id,
      );
    expect(ids("pair phone").slice(0, 2)).toEqual([
      "/settings/connections",
      "connections-environment",
    ]);
    expect(ids("add computer").slice(0, 2)).toEqual([
      "/settings/connections",
      "remote-environments",
    ]);
    expect(ids("Gemini sign in")[0]).toBe("/settings/providers");
    expect(ids("Antigravity login")[0]).toBe("/settings/providers");
    expect(ids("qwertyuiop")).toEqual([]);
  });
});
