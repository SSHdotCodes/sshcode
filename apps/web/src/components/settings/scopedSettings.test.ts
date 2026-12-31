import {
  BackgroundActivitySettings,
  DEFAULT_SERVER_SETTINGS,
  EnvironmentAuthorizationError,
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  type ServerSettings,
  ServerSettingsPatch,
} from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { applyServerSettingsPatch } from "@t3tools/shared/serverSettings";
import * as Cause from "effect/Cause";
import * as Schema from "effect/Schema";
import * as Duration from "effect/Duration";
import { resolveWorktreeCleanup } from "@t3tools/shared/projectSettings";

import type { SidebarProjectSnapshot } from "../../sidebarProjectGrouping";
import {
  listProjectOverrides,
  persistScopedSettingsPatch,
  planProjectOverridesClear,
  planScopedSettingsClear,
  planScopedSettingsPatch,
  resolveScopedSettingsTargets,
  scopedSettingsAreMixed,
  scopedSettingsArriving,
  scopedSettingsSource,
  selectScopedSettingsEnvironments,
} from "./scopedSettings";
import {
  backgroundActivityOverrideSettings,
  backgroundActivitySharedPolicySettings,
} from "./SettingsPanels.logic";
import { resolveSettingsScope } from "./settingsScope";

const decodeServerPatch = Schema.decodeUnknownSync(ServerSettingsPatch);
const encodeServerPatch = Schema.encodeSync(ServerSettingsPatch);

function environment(
  id: string,
  options: {
    connected?: boolean;
    loaded?: boolean;
    settings?: Partial<ServerSettings>;
    projectOverrides?: boolean;
  } = {},
) {
  return {
    environmentId: EnvironmentId.make(id),
    label: id,
    connection: {
      phase: options.connected === false ? ("offline" as const) : ("connected" as const),
    },
    serverConfig:
      options.loaded === false
        ? null
        : {
            settings: { ...DEFAULT_SERVER_SETTINGS, ...options.settings },
            environment: {
              capabilities: { projectSettingsOverrides: options.projectOverrides !== false },
            },
          },
  };
}

const laptop = environment("Laptop");
const server = environment("Server");
const offline = environment("Offline", { connected: false });
const loading = environment("Loading", { loaded: false });
const environments = [laptop, server, offline, loading];
const all = resolveSettingsScope({}, [], environments);
const named = resolveSettingsScope({ machine: server.environmentId }, [], environments);

const projectId = ProjectId.make("project");
const laptopProjectId = ProjectId.make("laptop-project");
const member = {
  id: projectId,
  environmentId: server.environmentId,
  title: "Project",
  workspaceRoot: "/repo",
  physicalProjectKey: `${server.environmentId}:/repo`,
  environmentLabel: server.label,
  defaultModelSelection: null,
  scripts: [],
  createdAt: "2026-09-07T00:00:00.000Z",
  updatedAt: "2026-09-07T00:00:00.000Z",
};
const laptopMember = {
  ...member,
  id: laptopProjectId,
  environmentId: laptop.environmentId,
  physicalProjectKey: `${laptop.environmentId}:/repo`,
  environmentLabel: laptop.label,
};
const group: SidebarProjectSnapshot = {
  ...member,
  projectKey: "project-group",
  displayName: "Project",
  memberProjects: [member, laptopMember],
  memberProjectRefs: [
    { environmentId: server.environmentId, projectId },
    { environmentId: laptop.environmentId, projectId: laptopProjectId },
  ],
  groupedProjectCount: 2,
  environmentPresence: "remote-only",
  allRemoteMembersAreDesktopLocal: false,
  allRemoteMembersAreWsl: false,
  remoteEnvironmentLabels: [server.label, laptop.label],
};
const project = resolveSettingsScope({ project: group.projectKey }, [group], environments);
const checkout = resolveSettingsScope(
  { project: group.projectKey, machine: server.environmentId, checkout: member.physicalProjectKey },
  [group],
  environments,
);

describe("whether a page waits for settings", () => {
  const arriving = (
    phase: Parameters<
      typeof scopedSettingsArriving
    >[0]["environments"][number]["connection"]["phase"],
    options: { loaded?: boolean; primary?: string; inScope?: boolean; listPending?: boolean } = {},
  ) =>
    scopedSettingsArriving({
      environmentIds: options.inScope === false ? [] : [EnvironmentId.make("home")],
      environments: [
        { ...environment("home", { loaded: options.loaded === true }), connection: { phase } },
      ],
      primaryEnvironmentId: EnvironmentId.make(options.primary ?? "home"),
      listPending: options.listPending === true,
    });

  it("waits while a computer is on its first try, or connected and about to answer", () => {
    expect(arriving("connecting")).toBe(true);
    expect(arriving("connected")).toBe(true);
    expect(arriving("available")).toBe(true);
    expect(arriving("offline", { listPending: true })).toBe(true);
  });

  it("does not wait for a computer that is away, switched off or not part of the choice", () => {
    expect(arriving("reconnecting")).toBe(false);
    expect(arriving("offline")).toBe(false);
    expect(arriving("error")).toBe(false);
    expect(arriving("available", { primary: "other" })).toBe(false);
    expect(arriving("connecting", { inScope: false })).toBe(false);
    expect(arriving("connected", { loaded: true })).toBe(false);
  });
});

describe("scoped settings targets", () => {
  it("uses the named environment even when a different primary is available", () => {
    const selected = selectScopedSettingsEnvironments(named, environments, laptop.environmentId);
    expect(selected.environments).toEqual([server]);
    expect(selected.environment).toBe(server);
  });

  it("keeps an offline named environment selected without falling back to primary", () => {
    const scope = resolveSettingsScope({ machine: offline.environmentId }, [], environments);
    const selected = selectScopedSettingsEnvironments(scope, environments, laptop.environmentId);
    expect(selected.environments).toEqual([offline]);
    expect(selected.connectedEnvironments).toEqual([]);
    expect(selected.environment).toBeNull();
    expect(
      planScopedSettingsPatch(scope, environments, { enableProviderUpdateChecks: false }),
    ).toMatchObject({
      serverWrites: [],
      unavailableReason: "Connect Offline to save this setting.",
    });
  });

  it("prefers the selected primary as the aggregate representative without including disconnected targets", () => {
    const selected = selectScopedSettingsEnvironments(all, environments, server.environmentId);
    expect(selected.environment).toBe(server);
    expect(selected.environments).toEqual(environments);
    expect(selected.connectedEnvironments).toEqual([laptop, server]);
  });

  it("resolves each member's effective settings and source at project scope", () => {
    const overridden = environment("Server", {
      settings: {
        defaultAutoPull: false,
        projectSettingsOverrides: { [projectId]: { defaultAutoPull: true } },
      },
    });
    const targets = resolveScopedSettingsTargets(project, [laptop, overridden]);
    expect(targets.map((target) => [target.projectId, target.settings.defaultAutoPull])).toEqual([
      [projectId, true],
      [laptopProjectId, false],
    ]);
    expect(scopedSettingsSource(targets, ["defaultAutoPull"])).toBe("mixed");
    expect(scopedSettingsSource([targets[0]!], ["defaultAutoPull"])).toBe("project");
    expect(scopedSettingsSource(targets, ["enableProviderUpdateChecks"])).toBe("environment");
    expect(scopedSettingsAreMixed(targets, ["defaultAutoPull"])).toBe(true);
  });
});

describe("scoped settings writes", () => {
  it("sends each computer its own background profile even when it cannot read edit instructions", () => {
    const first = applyServerSettingsPatch(DEFAULT_SERVER_SETTINGS, {
      backgroundActivity: { profile: "custom", overrides: { pauseWhenOnBattery: true } },
    });
    const second = applyServerSettingsPatch(DEFAULT_SERVER_SETTINGS, {
      backgroundActivity: {
        profile: "custom",
        baseProfile: "performance",
        overrides: {
          automaticGitFetchInterval: Duration.seconds(95),
          providerHealthRefreshInterval: Duration.seconds(77),
        },
      },
    });
    const computers = [
      environment("Laptop", { settings: first }),
      environment("Server", { settings: second }),
    ];
    const decodeOlderPatch = Schema.decodeUnknownSync(
      Schema.Struct({
        backgroundActivity: BackgroundActivitySettings,
      }),
    );
    for (const patch of [
      backgroundActivityOverrideSettings(first, { pauseWhenHostLocked: false }),
      backgroundActivityOverrideSettings(first, {
        providerHealthRefreshInterval: Duration.seconds(105),
      }),
      backgroundActivityOverrideSettings(first, { automaticGitFetchInterval: undefined }),
      {
        backgroundActivity: {
          ...backgroundActivitySharedPolicySettings(first, "battery-saver"),
          edit: "baseProfile" as const,
        },
      },
    ]) {
      const plan = planScopedSettingsPatch(all, computers, patch);
      expect(plan.serverWrites).toHaveLength(2);
      for (const write of plan.serverWrites) {
        const encoded = encodeServerPatch(write.patch);
        const expected = applyServerSettingsPatch(write.previous, patch).backgroundActivity;
        const older = decodeOlderPatch(encoded);
        expect(older.backgroundActivity).not.toHaveProperty("edit");
        expect(applyServerSettingsPatch(write.previous, older).backgroundActivity).toEqual(
          expected,
        );
        expect(
          applyServerSettingsPatch(write.previous, decodeServerPatch(encoded)).backgroundActivity,
        ).toEqual(expected);
      }
    }
  });

  it("keeps both background switches when two windows start from the same settings", () => {
    const shown = DEFAULT_SERVER_SETTINGS;
    const battery = backgroundActivityOverrideSettings(shown, {
      pauseWhenOnBattery: true,
    });
    const locked = backgroundActivityOverrideSettings(shown, {
      pauseWhenHostLocked: false,
    });
    const roundTrip = (patch: ServerSettingsPatch) => decodeServerPatch(encodeServerPatch(patch));
    const first = applyServerSettingsPatch(shown, roundTrip(battery));
    const saved = applyServerSettingsPatch(first, roundTrip(locked));
    expect(saved.backgroundActivity.overrides).toEqual({
      pauseWhenOnBattery: true,
      pauseWhenHostLocked: false,
    });
    expect(applyServerSettingsPatch(saved, roundTrip(battery))).toEqual(saved);
    const profile = applyServerSettingsPatch(
      saved,
      roundTrip({
        backgroundActivity: {
          profile: "custom",
          baseProfile: "performance",
          overrides: {},
          edit: "baseProfile",
        },
      }),
    );
    expect(profile.backgroundActivity.baseProfile).toBe("performance");
    expect(profile.backgroundActivity.overrides).toEqual(saved.backgroundActivity.overrides);
  });

  it("resets only the chosen interval on the latest background profile", () => {
    const shown = applyServerSettingsPatch(DEFAULT_SERVER_SETTINGS, {
      automaticGitFetchInterval: Duration.seconds(45),
    });
    const reset = backgroundActivityOverrideSettings(shown, {
      automaticGitFetchInterval: undefined,
    });
    const latest = applyServerSettingsPatch(shown, {
      backgroundActivity: { baseProfile: "performance" },
    });
    const changed = applyServerSettingsPatch(latest, {
      providerHealthRefreshInterval: Duration.seconds(90),
    });
    const saved = applyServerSettingsPatch(changed, reset);
    expect(saved.backgroundActivityProfile).toBe("performance");
    expect(Duration.toSeconds(saved.automaticGitFetchInterval)).toBe(15);
    expect(Duration.toSeconds(saved.providerHealthRefreshInterval)).toBe(90);
  });

  it("builds a storage edit from each computer even when Off needs a complete policy", () => {
    const second = environment("Server", {
      settings: {
        worktreeCleanup: { mode: "off" },
        storageCleanup: { ...DEFAULT_SERVER_SETTINGS.storageCleanup, worktreeAfterDays: 14 },
      },
    });
    const plan = planScopedSettingsPatch(all, [laptop, second], (current) => ({
      storageCleanup: { worktreeAfterDays: current.storageCleanup.worktreeAfterDays ?? 30 },
    }));
    expect(
      plan.serverWrites.map(
        ({ previous, patch }) =>
          resolveWorktreeCleanup(applyServerSettingsPatch(previous, patch), null).worktreeAfterDays,
      ),
    ).toEqual([30, 14]);
  });

  it("edits the effective machine policy without changing other machines' rules", () => {
    const custom = environment("Laptop", {
      settings: {
        worktreeCleanup: {
          mode: "custom",
          rules: {
            worktreeAfterDays: 12,
            worktreeSettledAfterDays: null,
            worktreeOnDelete: true,
            worktreeOnMerge: true,
            worktreeUnchanged: false,
            worktreeKeepWhen: "uncommitted-changes",
          },
        },
      },
    });
    const disabled = environment("Server", {
      settings: { worktreeCleanup: { mode: "off" } },
    });
    const targets = [custom, disabled];
    const plan = planScopedSettingsPatch(all, targets, {
      storageCleanup: { worktreeOnDelete: false },
    });
    const policies = plan.serverWrites.map((write, index) =>
      resolveWorktreeCleanup(
        applyServerSettingsPatch(targets[index]!.serverConfig!.settings, write.patch),
        null,
      ),
    );
    expect(policies).toEqual([
      {
        worktreeAfterDays: 12,
        worktreeSettledAfterDays: null,
        worktreeOnDelete: false,
        worktreeOnMerge: true,
        worktreeUnchanged: false,
        worktreeKeepWhen: "uncommitted-changes",
      },
      {
        worktreeAfterDays: null,
        worktreeSettledAfterDays: null,
        worktreeOnDelete: false,
        worktreeOnMerge: false,
        worktreeUnchanged: false,
        worktreeKeepWhen: "uncommitted-changes",
      },
    ]);
  });
  it("isolates a formerly shared server preference to the named environment", async () => {
    const persistServer = vi.fn().mockResolvedValue({ _tag: "Success" });
    const persistClient = vi.fn();
    await persistScopedSettingsPatch(
      planScopedSettingsPatch(named, environments, { sidebarAutoSettleOnMerge: false }),
      persistServer,
      persistClient,
    );
    expect(persistServer.mock.calls).toEqual([
      [
        {
          environmentId: server.environmentId,
          input: { patch: { sidebarAutoSettleOnMerge: false } },
        },
      ],
    ]);
    expect(persistClient).not.toHaveBeenCalled();
  });

  it("writes an aggregate preference only to connected environments with loaded configuration", async () => {
    const persistServer = vi.fn().mockResolvedValue({ _tag: "Success" });
    const persistClient = vi.fn();
    await persistScopedSettingsPatch(
      planScopedSettingsPatch(all, environments, { enableProviderUpdateChecks: false }),
      persistServer,
      persistClient,
    );
    expect(persistServer.mock.calls.map(([input]) => input.environmentId)).toEqual([
      laptop.environmentId,
      server.environmentId,
    ]);
    expect(persistClient).not.toHaveBeenCalled();
  });

  describe("an environment that saves but drops keys it does not know", () => {
    // Laptop knows every key; Server is an older build that keeps its settings as they were.
    const upgradedLaptop = (saved: Partial<ServerSettings>) =>
      vi.fn(async ({ environmentId }: { environmentId: EnvironmentId }) => ({
        _tag: "Success" as const,
        value: {
          ...DEFAULT_SERVER_SETTINGS,
          ...(environmentId === laptop.environmentId ? saved : {}),
        },
      }));
    const outcome = async (
      plan: ReturnType<typeof planScopedSettingsPatch>,
      persistServer: ReturnType<typeof upgradedLaptop>,
    ) => {
      const result = await persistScopedSettingsPatch(plan, persistServer, vi.fn());
      return {
        saved: result.savedEnvironments.map(({ label }) => label),
        failed: result.failedEnvironments.map(({ label, message }) => ({ label, message })),
      };
    };
    const unsupported = [
      {
        label: server.label,
        message: "Update SSHCode on this computer to use this setting.",
      },
    ];

    it("reports a dropped toggle", async () => {
      expect(
        await outcome(
          planScopedSettingsPatch(all, environments, { reviewGuidesEnabled: true }),
          upgradedLaptop({ reviewGuidesEnabled: true }),
        ),
      ).toEqual({ saved: [laptop.label], failed: unsupported });
    });

    it("reports dropped text but accepts the server trimming it", async () => {
      expect(
        await outcome(
          planScopedSettingsPatch(all, environments, { reviewGuideInstructions: " Read tests " }),
          upgradedLaptop({ reviewGuideInstructions: "Read tests" }),
        ),
      ).toEqual({ saved: [laptop.label], failed: unsupported });
    });

    it("does not report an interval change of which the server keeps only what differs from the profile", async () => {
      const plan = (settings: ServerSettings) =>
        planScopedSettingsPatch(
          all,
          [{ ...laptop, serverConfig: { ...laptop.serverConfig!, settings } }],
          backgroundActivityOverrideSettings(settings, {
            automaticGitFetchInterval: Duration.seconds(45),
          }),
        );
      const first = plan(DEFAULT_SERVER_SETTINGS);
      const saved = applyServerSettingsPatch(DEFAULT_SERVER_SETTINGS, first.serverWrites[0]!.patch);
      expect(await outcome(first, upgradedLaptop(saved))).toEqual({
        saved: [laptop.label],
        failed: [],
      });
      // A server that kept its old intervals is still reported.
      expect((await outcome(first, upgradedLaptop({}))).saved).toEqual([]);
    });

    it("accepts a pause switch that another window's new profile makes the default", async () => {
      const shown = DEFAULT_SERVER_SETTINGS;
      const plan = planScopedSettingsPatch(
        all,
        [laptop, server],
        backgroundActivityOverrideSettings(shown, { pauseWhenHostLowPower: false }),
      );
      const latest = applyServerSettingsPatch(shown, {
        backgroundActivity: { profile: "performance", overrides: {} },
      });
      const saved = applyServerSettingsPatch(latest, plan.serverWrites[0]!.patch);
      expect(saved.backgroundActivity).toEqual(latest.backgroundActivity);
      // The older server kept Balanced and ignored the same edit.
      expect(await outcome(plan, upgradedLaptop(saved))).toEqual({
        saved: [laptop.label],
        failed: unsupported,
      });
    });

    it("checks a reset against the saved profile, and detects an ignored reset", async () => {
      const shown = applyServerSettingsPatch(DEFAULT_SERVER_SETTINGS, {
        backgroundActivity: {
          profile: "custom",
          baseProfile: "balanced",
          overrides: {
            automaticGitFetchInterval: Duration.seconds(85),
            pauseWhenHostLocked: false,
          },
        },
      });
      const plan = planScopedSettingsPatch(
        all,
        [environment("Laptop", { settings: shown })],
        backgroundActivityOverrideSettings(shown, { automaticGitFetchInterval: undefined }),
      );
      const latest = applyServerSettingsPatch(shown, {
        backgroundActivity: { baseProfile: "performance", edit: "baseProfile" },
      });
      const saved = applyServerSettingsPatch(latest, plan.serverWrites[0]!.patch);
      expect((await outcome(plan, upgradedLaptop(saved))).saved).toEqual([laptop.label]);
      expect((await outcome(plan, upgradedLaptop(shown))).saved).toEqual([]);
    });

    it("reports a dropped key inside a project override", async () => {
      expect(
        await outcome(
          planScopedSettingsPatch(project, environments, { defaultAutoPull: true }),
          upgradedLaptop({
            projectSettingsOverrides: { [laptopProjectId]: { defaultAutoPull: true } },
          }),
        ),
      ).toEqual({ saved: [laptop.label], failed: unsupported });
    });

    it("reports a nested key dropped beside one that saved", async () => {
      const patch = { defaultAutoPull: true, enableAgentBrowserAccess: false };
      const persistServer = vi.fn(async ({ environmentId }: { environmentId: EnvironmentId }) => ({
        _tag: "Success" as const,
        value: {
          ...DEFAULT_SERVER_SETTINGS,
          projectSettingsOverrides:
            environmentId === laptop.environmentId
              ? { [laptopProjectId]: patch }
              : { [projectId]: { defaultAutoPull: true } },
        },
      }));
      expect(
        await outcome(planScopedSettingsPatch(project, environments, patch), persistServer),
      ).toEqual({ saved: [laptop.label], failed: unsupported });
    });

    it("accepts a write that matches what the environment already had", async () => {
      expect(
        await outcome(
          planScopedSettingsPatch(all, environments, { reviewGuidesEnabled: false }),
          upgradedLaptop({}),
        ),
      ).toEqual({ saved: [laptop.label, server.label], failed: [] });
    });
  });

  it("persists client keys locally at any scope alongside server keys", async () => {
    const persistServer = vi.fn().mockResolvedValue({ _tag: "Success" });
    const persistClient = vi.fn();
    await persistScopedSettingsPatch(
      planScopedSettingsPatch(named, environments, {
        diffIgnoreWhitespace: false,
        enableProviderUpdateChecks: false,
      }),
      persistServer,
      persistClient,
    );
    expect(persistClient).toHaveBeenCalledExactlyOnceWith({ diffIgnoreWhitespace: false });
    expect(persistServer).toHaveBeenCalledExactlyOnceWith({
      environmentId: server.environmentId,
      input: { patch: { enableProviderUpdateChecks: false } },
    });
  });

  it("keeps other windows' project edits across changes and resets made from the same snapshot", async () => {
    const initial = environment("Server", {
      settings: { projectSettingsOverrides: { [projectId]: { defaultAutoPull: true } } },
    });
    const clients = [initial];
    const prefix = planScopedSettingsPatch(checkout, clients, { branchNamePrefix: "patch/" });
    const workspace = planScopedSettingsPatch(checkout, clients, { defaultThreadEnvMode: "local" });
    const reset = planScopedSettingsClear(checkout, clients, ["defaultAutoPull"]);
    for (const edits of [
      [prefix, workspace, reset],
      [reset, prefix, workspace],
    ]) {
      let saved = initial.serverConfig!.settings;
      for (const plan of edits) {
        const result = await persistScopedSettingsPatch(
          plan,
          async ({ input }) => {
            const patch = decodeServerPatch(input.patch);
            saved = applyServerSettingsPatch(saved, patch);
            return { _tag: "Success", value: saved };
          },
          vi.fn(),
        );
        expect(result.failedEnvironments).toEqual([]);
      }
      expect(saved.projectSettingsOverrides[projectId]).toEqual({
        branchNamePrefix: "patch/",
        defaultThreadEnvMode: "local",
      });
    }
  });

  it("uses each checkout's effective settings even when two share a computer", () => {
    const otherId = ProjectId.make("other");
    const scope = {
      ...project,
      members: [
        ...project.members,
        { ...member, id: otherId, physicalProjectKey: "Server:/other" },
      ],
    };
    const computer = environment("Server", {
      settings: {
        branchNamePrefix: "server/",
        projectSettingsOverrides: { [projectId]: { branchNamePrefix: "checkout/" } },
      },
    });
    const plan = planScopedSettingsPatch(scope, [laptop, computer], (current) => ({
      branchNamePrefix: current.branchNamePrefix + "fix/",
    }));
    expect(plan.serverWrites).toHaveLength(2);
    const saved = plan.serverWrites.flatMap(({ previous, patch }) => {
      const settings = applyServerSettingsPatch(
        previous,
        decodeServerPatch(encodeServerPatch(patch)),
      );
      return Object.values(settings.projectSettingsOverrides).map(
        (entry) => entry.branchNamePrefix,
      );
    });
    expect(saved).toEqual([
      "checkout/fix/",
      "server/fix/",
      laptop.serverConfig!.settings.branchNamePrefix + "fix/",
    ]);
  });

  it("does not skip another computer when the first updater has nothing to change", () => {
    const other = environment("Server", { settings: { defaultAutoPull: true } });
    const plan = planScopedSettingsPatch(all, [laptop, other], (current) =>
      current.defaultAutoPull ? { defaultAutoPull: false } : {},
    );
    expect(plan.serverWrites.map((write) => write.environmentId)).toEqual([other.environmentId]);
  });

  it("keeps different field edits on one computer separate and reports that computer once", async () => {
    const otherId = ProjectId.make("other");
    const scope = {
      ...project,
      members: [member, { ...member, id: otherId, physicalProjectKey: "Server:/other" }],
    };
    const plan = planScopedSettingsPatch(scope, [server], (_, target) =>
      target.projectId === projectId ? { branchNamePrefix: "feature/" } : { defaultAutoPull: true },
    );
    let current = DEFAULT_SERVER_SETTINGS;
    const result = await persistScopedSettingsPatch(
      plan,
      async ({ input }) => {
        current = applyServerSettingsPatch(current, input.patch);
        return { _tag: "Success", value: current };
      },
      vi.fn(),
    );
    expect(current.projectSettingsOverrides).toEqual({
      [projectId]: { branchNamePrefix: "feature/" },
      [otherId]: { defaultAutoPull: true },
    });
    expect(result.savedEnvironmentCount).toBe(1);
  });

  it("writes project overrides into each member's entry on its environment", () => {
    const withExisting = environment("Server", {
      settings: {
        projectSettingsOverrides: { [projectId]: { enableAgentBrowserAccess: false } },
      },
    });
    const plan = planScopedSettingsPatch(project, [laptop, withExisting], {
      defaultAutoPull: true,
    });
    expect(plan.unavailableReason).toBeNull();
    expect(plan.serverWrites).toEqual([
      {
        environmentId: server.environmentId,
        label: server.label,
        previous: expect.anything(),
        patch: {
          projectSettingsOverrideKeys: ["defaultAutoPull"],
          projectSettingsOverrides: {
            [projectId]: { enableAgentBrowserAccess: false, defaultAutoPull: true },
          },
        },
      },
      {
        environmentId: laptop.environmentId,
        label: laptop.label,
        previous: expect.anything(),
        patch: {
          projectSettingsOverrideKeys: ["defaultAutoPull"],
          projectSettingsOverrides: { [laptopProjectId]: { defaultAutoPull: true } },
        },
      },
    ]);
    expect(
      planScopedSettingsPatch(checkout, [laptop, server], { defaultAutoPull: true }),
    ).toMatchObject({
      serverWrites: [{ environmentId: server.environmentId }],
    });
  });

  it.each(["project", "computer"])(
    "keeps both %s cleanup switches off after overlapping edits",
    async (kind) => {
      const policy = {
        mode: "custom",
        rules: {
          ...resolveWorktreeCleanup(DEFAULT_SERVER_SETTINGS, null),
          worktreeOnMerge: true,
          worktreeOnDelete: true,
        },
      } as const;
      const local = kind === "project";
      const target = environment("Server", {
        settings: local
          ? { projectSettingsOverrides: { [projectId]: { worktreeCleanup: policy } } }
          : { worktreeCleanup: policy },
      });
      const shown = target.serverConfig!.settings;
      const change = (rules: { worktreeOnMerge?: boolean; worktreeOnDelete?: boolean }) => {
        return planScopedSettingsPatch(
          local ? checkout : named,
          [target],
          local ? { worktreeCleanup: { mode: "custom", rules } } : { storageCleanup: rules },
        );
      };
      const first = applyServerSettingsPatch(
        shown,
        change({ worktreeOnDelete: false }).serverWrites[0]!.patch,
      );
      const second = change({ worktreeOnMerge: false });
      const patch = decodeServerPatch(encodeServerPatch(second.serverWrites[0]!.patch));
      const saved = applyServerSettingsPatch(first, patch);
      expect(resolveWorktreeCleanup(saved, local ? projectId : null)).toMatchObject({
        worktreeOnMerge: false,
        worktreeOnDelete: false,
      });
      expect(applyServerSettingsPatch(saved, patch)).toEqual(saved);
      const result = await persistScopedSettingsPatch(
        second,
        async () => ({ _tag: "Success", value: saved }),
        vi.fn(),
      );
      expect(result.savedEnvironmentCount).toBe(1);
    },
  );

  it("a delayed cleanup edit cannot turn a project's automatic deletion back on", async () => {
    const target = environment("Server", {
      settings: {
        projectSettingsOverrides: {
          [projectId]: {
            worktreeCleanup: {
              mode: "custom",
              rules: resolveWorktreeCleanup(DEFAULT_SERVER_SETTINGS, null),
            },
          },
        },
      },
    });
    const edit = planScopedSettingsPatch(checkout, [target], {
      worktreeCleanup: { mode: "custom", rules: { worktreeOnDelete: true } },
    });
    const stale = edit.serverWrites[0]!.patch;
    const off = planScopedSettingsPatch(checkout, [target], {
      worktreeCleanup: { mode: "off" },
    }).serverWrites[0]!.patch;
    const switchedOff = applyServerSettingsPatch(target.serverConfig!.settings, off);
    expect(applyServerSettingsPatch(switchedOff, stale)).toEqual(switchedOff);
    expect(
      applyServerSettingsPatch(DEFAULT_SERVER_SETTINGS, stale).projectSettingsOverrides,
    ).toEqual({});
    const result = await persistScopedSettingsPatch(
      edit,
      async () => ({ _tag: "Success", value: switchedOff }),
      vi.fn(),
    );
    expect(result.savedEnvironmentCount).toBe(0);
    expect(result.failedEnvironments[0]?.message).toContain("cleanup");
  });

  it.each(["custom first", "custom last"])(
    "edits inherited, off and custom checkouts together (%s) without reviving a stale policy",
    async (order) => {
      const inherited = ProjectId.make("inherited");
      const off = ProjectId.make("off");
      const target = environment("Server", {
        settings: {
          storageCleanup: { ...DEFAULT_SERVER_SETTINGS.storageCleanup, worktreeAfterDays: 30 },
          projectSettingsOverrides: {
            [off]: { worktreeCleanup: { mode: "off" } },
            [projectId]: {
              worktreeCleanup: {
                mode: "custom",
                rules: {
                  ...resolveWorktreeCleanup(DEFAULT_SERVER_SETTINGS, null),
                  worktreeAfterDays: 8,
                  worktreeOnMerge: true,
                },
              },
            },
          },
        },
      });
      const ids = [projectId, inherited, off];
      if (order === "custom last") ids.reverse();
      const scope = {
        ...project,
        members: ids.map((id) => ({ ...member, id, physicalProjectKey: `Server:/${id}` })),
      };
      const plan = planScopedSettingsPatch(scope, [target], {
        worktreeCleanup: { mode: "custom", rules: { worktreeOnDelete: true } },
      });
      const shown = target.serverConfig!.settings;
      const patch = decodeServerPatch(encodeServerPatch(plan.serverWrites[0]!.patch));
      const saved = applyServerSettingsPatch(shown, patch);
      for (const id of ids) {
        expect(resolveWorktreeCleanup(saved, id)).toEqual({
          ...resolveWorktreeCleanup(shown, id),
          worktreeOnDelete: true,
        });
      }
      const result = await persistScopedSettingsPatch(
        plan,
        async () => ({ _tag: "Success", value: saved }),
        vi.fn(),
      );
      expect(result.savedEnvironmentCount).toBe(1);
      const switchedOff = applyServerSettingsPatch(shown, {
        projectSettingsOverrides: { [projectId]: { worktreeCleanup: { mode: "off" } } },
      });
      const late = applyServerSettingsPatch(switchedOff, patch);
      expect(late.projectSettingsOverrides[projectId]).toEqual({
        worktreeCleanup: { mode: "off" },
      });
      const refused = await persistScopedSettingsPatch(
        plan,
        async () => ({ _tag: "Success", value: late }),
        vi.fn(),
      );
      expect(refused.failedEnvironments[0]?.message).toContain("cleanup");
    },
  );

  it("switches to Custom after another window switched to Off", () => {
    const custom = {
      mode: "custom" as const,
      rules: resolveWorktreeCleanup(DEFAULT_SERVER_SETTINGS, null),
    };
    const target = environment("Server", {
      settings: { projectSettingsOverrides: { [projectId]: { worktreeCleanup: custom } } },
    });
    const plan = planScopedSettingsPatch(checkout, [target], {
      worktreeCleanup: { mode: "custom", rules: {} },
    });
    const patch = decodeServerPatch(encodeServerPatch(plan.serverWrites[0]!.patch));
    const switchedOff = applyServerSettingsPatch(target.serverConfig!.settings, {
      projectSettingsOverrides: { [projectId]: { worktreeCleanup: { mode: "off" } } },
    });
    expect(
      applyServerSettingsPatch(switchedOff, patch).projectSettingsOverrides[projectId],
    ).toEqual({ worktreeCleanup: custom });
  });

  it("keeps each project's other cleanup rules when changing one rule across machines", () => {
    const machine = environment("Laptop", {
      settings: {
        storageCleanup: { ...DEFAULT_SERVER_SETTINGS.storageCleanup, worktreeAfterDays: 30 },
      },
    });
    const customized = environment("Server", {
      settings: {
        projectSettingsOverrides: {
          [projectId]: {
            defaultAutoPull: true,
            worktreeCleanup: {
              mode: "custom",
              rules: {
                worktreeAfterDays: 8,
                worktreeSettledAfterDays: null,
                worktreeOnDelete: false,
                worktreeOnMerge: true,
                worktreeUnchanged: false,
                worktreeKeepWhen: "uncommitted-changes",
              },
            },
          },
        },
      },
    });
    const plan = planScopedSettingsPatch(project, [machine, customized], {
      worktreeCleanup: { mode: "custom", rules: { worktreeOnDelete: true } },
    });
    const settledPlan = planScopedSettingsPatch(project, [machine, customized], {
      worktreeCleanup: { mode: "custom", rules: { worktreeSettledAfterDays: 0 } },
    });
    expect(
      settledPlan.serverWrites.map((write) => write.patch.projectSettingsOverrides),
    ).toMatchObject([
      { [projectId]: { worktreeCleanup: { rules: { worktreeSettledAfterDays: 0 } } } },
      { [laptopProjectId]: { worktreeCleanup: { rules: { worktreeSettledAfterDays: 0 } } } },
    ]);
    expect(plan.serverWrites.map((write) => write.patch.projectSettingsOverrides)).toEqual([
      {
        [projectId]: {
          defaultAutoPull: true,
          worktreeCleanup: {
            mode: "custom",
            rules: {
              worktreeAfterDays: 8,
              worktreeSettledAfterDays: null,
              worktreeOnDelete: true,
              worktreeOnMerge: true,
              worktreeUnchanged: false,
              worktreeKeepWhen: "uncommitted-changes",
            },
          },
        },
      },
      {
        [laptopProjectId]: {
          worktreeCleanup: {
            mode: "custom",
            rules: {
              worktreeAfterDays: 30,
              worktreeSettledAfterDays: null,
              worktreeOnDelete: true,
              worktreeOnMerge: false,
              worktreeUnchanged: false,
              worktreeKeepWhen: "uncommitted-changes",
            },
          },
        },
      },
    ]);
    expect(
      planScopedSettingsClear(checkout, [customized], ["worktreeCleanup"]).serverWrites[0]?.patch,
    ).toEqual({
      projectSettingsOverrideKeys: ["worktreeCleanup"],
      projectSettingsOverrides: { [projectId]: { defaultAutoPull: true } },
    });
    expect(
      planScopedSettingsPatch(project, [machine, customized], {
        storageCleanup: { browserArtifactsAfterDays: 8 },
      }).serverWrites,
    ).toEqual([]);
  });

  it("scopes agent device access to projects while keeping hub and hosts environment-wide", () => {
    const plan = planScopedSettingsPatch(project, [laptop, server], {
      enableAgentDeviceAccess: true,
    });
    expect(plan.serverWrites.map((write) => write.patch)).toEqual([
      {
        projectSettingsOverrideKeys: ["enableAgentDeviceAccess"],
        projectSettingsOverrides: { [projectId]: { enableAgentDeviceAccess: true } },
      },
      {
        projectSettingsOverrideKeys: ["enableAgentDeviceAccess"],
        projectSettingsOverrides: { [laptopProjectId]: { enableAgentDeviceAccess: true } },
      },
    ]);
    for (const patch of [{ enableDeviceSupport: true }, { deviceHosts: [] }]) {
      expect(planScopedSettingsPatch(project, environments, patch).serverWrites).toEqual([]);
    }
  });

  it("refuses environment-wide keys and older servers at project scope", () => {
    expect(
      planScopedSettingsPatch(project, environments, { enableProviderUpdateChecks: false }),
    ).toMatchObject({
      serverWrites: [],
      unavailableReason: "This setting is for the whole computer, so a project can’t change it.",
    });
    const legacy = environment("Server", { projectOverrides: false });
    expect(
      planScopedSettingsPatch(checkout, [laptop, legacy], { defaultAutoPull: true }),
    ).toMatchObject({ serverWrites: [], unavailableReason: expect.stringContaining("update") });
  });

  it("clears overrides per member and removes an emptied entry", () => {
    const withOverrides = environment("Server", {
      settings: {
        projectSettingsOverrides: {
          [projectId]: { defaultAutoPull: true, enableAgentBrowserAccess: false },
        },
      },
    });
    const plan = planScopedSettingsClear(checkout, [laptop, withOverrides], ["defaultAutoPull"]);
    expect(plan.serverWrites).toEqual([
      {
        environmentId: server.environmentId,
        label: server.label,
        previous: expect.anything(),
        patch: {
          projectSettingsOverrideKeys: ["defaultAutoPull"],
          projectSettingsOverrides: { [projectId]: { enableAgentBrowserAccess: false } },
        },
      },
    ]);
    expect(
      planScopedSettingsClear(
        checkout,
        [laptop, withOverrides],
        ["defaultAutoPull", "enableAgentBrowserAccess"],
      ).serverWrites[0]?.patch,
    ).toEqual({
      projectSettingsOverrideKeys: ["defaultAutoPull", "enableAgentBrowserAccess"],
      projectSettingsOverrides: { [projectId]: null },
    });
  });

  it("never substitutes an environment-default write for an invalid scope", () => {
    const scope = resolveSettingsScope({ machine: "removed" }, [group], environments);
    const plan = planScopedSettingsPatch(scope, environments, { enableAgentBrowserAccess: false });
    expect(plan.serverWrites).toEqual([]);
    expect(plan.hasClientWrite).toBe(false);
    expect(plan.unavailableReason).not.toBeNull();
  });

  it("waits for every target and identifies both RPC failures and rejected writes", async () => {
    const third = environment("Third");
    const fourth = environment("Fourth");
    const selected = [...environments, third, fourth];
    const scope = resolveSettingsScope({}, [], selected);
    const persistServer = vi
      .fn()
      .mockResolvedValueOnce({ _tag: "Success" })
      .mockResolvedValueOnce({
        _tag: "Failure",
        cause: Cause.fail(
          new EnvironmentAuthorizationError({
            requiredScope: "settings:write",
            message: "This connection lacks permission to change settings.",
          }),
        ),
      })
      .mockRejectedValueOnce(new Error("Disconnected during save"))
      .mockResolvedValueOnce({ _tag: "Success" });
    const result = await persistScopedSettingsPatch(
      planScopedSettingsPatch(scope, selected, { enableAgentBrowserAccess: false }),
      persistServer,
      vi.fn(),
    );
    expect(result.savedEnvironmentCount).toBe(2);
    expect(result.savedEnvironments.map(({ label }) => label)).toEqual([
      laptop.label,
      fourth.label,
    ]);
    expect(result.failedEnvironments.map(({ message }) => message)).toEqual([
      "This connection lacks permission to change settings.",
      "Disconnected during save",
    ]);
    expect(result.failedEnvironments.map(({ label }) => label)).toEqual([
      server.label,
      third.label,
    ]);
    expect(persistServer).toHaveBeenCalledTimes(4);
  });
});

describe("scoped settings mixed values", () => {
  it("compares only requested settings across connected targets", () => {
    const changed = environment("Changed", { settings: { enableAgentBrowserAccess: false } });
    const targets = resolveScopedSettingsTargets(all, [laptop, changed]);
    expect(scopedSettingsAreMixed(targets, ["enableAgentBrowserAccess"])).toBe(true);
    expect(scopedSettingsAreMixed(targets, ["enableProviderUpdateChecks"])).toBe(false);
    expect(scopedSettingsAreMixed([], ["enableAgentBrowserAccess"])).toBe(false);
  });

  it("treats independently decoded equal nested settings as the same value", () => {
    const style = {
      ...DEFAULT_SERVER_SETTINGS.sourceControlWritingStyle,
      mode: "custom" as const,
      customInstructions: "Use plain language",
    };
    const first = environment("First", { settings: { sourceControlWritingStyle: { ...style } } });
    const second = environment("Second", { settings: { sourceControlWritingStyle: { ...style } } });
    const targets = resolveScopedSettingsTargets(all, [first, second]);
    expect(scopedSettingsAreMixed(targets, ["sourceControlWritingStyle"])).toBe(false);
  });
});

describe("project overrides at environment scope", () => {
  const laptop = EnvironmentId.make("laptop");
  const desk = EnvironmentId.make("desk");
  const fleet = ProjectId.make("fleet");
  const t3 = ProjectId.make("t3");
  const environment = (
    environmentId: EnvironmentId,
    overrides: ServerSettings["projectSettingsOverrides"],
  ) => ({
    environmentId,
    label: environmentId,
    connection: { phase: "connected" as const },
    serverConfig: {
      settings: { ...DEFAULT_SERVER_SETTINGS, projectSettingsOverrides: overrides },
      environment: { capabilities: { projectSettingsOverrides: true } },
    },
  });

  it("lists only the projects that override the keys", () => {
    const entries = listProjectOverrides(
      [
        environment(laptop, {
          [fleet]: { defaultAutoPull: true, defaultThreadEnvMode: "local" },
          [t3]: { defaultThreadEnvMode: "local" },
        }),
        environment(desk, { [fleet]: { defaultAutoPull: false } }),
      ],
      ["defaultAutoPull"],
    );
    expect(entries).toEqual([
      { environmentId: laptop, projectId: fleet },
      { environmentId: desk, projectId: fleet },
    ]);
  });

  it("clears only those keys and drops entries that become empty", () => {
    const plan = planProjectOverridesClear(
      [
        environment(laptop, {
          [fleet]: { defaultAutoPull: true, defaultThreadEnvMode: "local" },
          [t3]: { defaultAutoPull: true },
        }),
      ],
      [
        { environmentId: laptop, projectId: fleet },
        { environmentId: laptop, projectId: t3 },
      ],
      ["defaultAutoPull"],
    );
    expect(plan.serverWrites).toEqual([
      {
        environmentId: laptop,
        label: laptop,
        previous: expect.anything(),
        patch: {
          projectSettingsOverrideKeys: ["defaultAutoPull"],
          projectSettingsOverrides: { [fleet]: { defaultThreadEnvMode: "local" }, [t3]: null },
        },
      },
    ]);
  });
});

describe("null patches at project scope", () => {
  it("removes the override for keys that cannot store null and keeps it for keys that can", () => {
    const environmentId = EnvironmentId.make("laptop");
    const projectId = ProjectId.make("fleet");
    const scope = {
      kind: "project" as const,
      group: {} as never,
      environmentId: null,
      label: "fleet",
      members: [{ id: projectId, environmentId } as never],
      environmentIds: [environmentId],
    };
    const environments = [
      {
        environmentId,
        label: "Laptop",
        connection: { phase: "connected" as const },
        serverConfig: {
          settings: {
            ...DEFAULT_SERVER_SETTINGS,
            projectSettingsOverrides: {
              [projectId]: { defaultThreadEnvMode: "worktree" as const, defaultAutoPull: true },
            },
          },
          environment: { capabilities: { projectSettingsOverrides: true } },
        },
      },
    ];
    expect(
      planScopedSettingsPatch(scope, environments, { defaultThreadEnvMode: null }).serverWrites[0]
        ?.patch,
    ).toEqual({
      projectSettingsOverrideKeys: ["defaultThreadEnvMode"],
      projectSettingsOverrides: { [projectId]: { defaultAutoPull: true } },
    });
    expect(
      planScopedSettingsPatch(scope, environments, { defaultModelSelection: null }).serverWrites[0]
        ?.patch,
    ).toEqual({
      projectSettingsOverrideKeys: ["defaultModelSelection"],
      projectSettingsOverrides: {
        [projectId]: {
          defaultThreadEnvMode: "worktree",
          defaultAutoPull: true,
          defaultModelSelection: null,
        },
      },
    });
  });
});

describe("partial object patches at project scope", () => {
  it("does not carry old options into a different model on a checkout", () => {
    const instanceId = ProviderInstanceId.make("codex");
    const before = { instanceId, model: "one", options: [{ id: "effort", value: "high" }] };
    const after = { instanceId, model: "two" };
    const computer = environment("Server", {
      settings: {
        textGenerationModelSelection: before,
        sourceControlWriterModelSelection: before,
        reviewGuideModelSelection: before,
      },
    });
    const edit = {
      textGenerationModelSelection: after,
      sourceControlWriterModelSelection: after,
      reviewGuideModelSelection: after,
    };
    const plan = planScopedSettingsPatch(checkout, [computer], edit);
    const saved = applyServerSettingsPatch(
      computer.serverConfig!.settings,
      plan.serverWrites[0]!.patch,
    );
    expect(saved.projectSettingsOverrides[projectId]).toEqual(edit);
  });

  it("keeps project instructions and the template switch changed in different windows", () => {
    const plan = (
      sourceControlWritingStyle: NonNullable<ServerSettingsPatch["sourceControlWritingStyle"]>,
    ) => {
      const result = planScopedSettingsPatch(checkout, [server], { sourceControlWritingStyle });
      return decodeServerPatch(encodeServerPatch(result.serverWrites[0]!.patch));
    };
    const instructions = plan({ mode: "custom", customInstructions: "Put the summary first" });
    const templates = plan({ followChangeRequestTemplates: false });
    for (const [first, second] of [
      [instructions, templates],
      [templates, instructions],
    ] as const) {
      const latest = applyServerSettingsPatch(DEFAULT_SERVER_SETTINGS, first);
      const saved = applyServerSettingsPatch(latest, second);
      expect(saved.projectSettingsOverrides[projectId]?.sourceControlWritingStyle).toEqual({
        mode: "custom",
        customInstructions: "Put the summary first",
        followChangeRequestTemplates: false,
      });
    }
  });

  it("completes a writing style field patch from the target's effective value", () => {
    const environmentId = EnvironmentId.make("laptop");
    const projectId = ProjectId.make("fleet");
    const member = {
      id: projectId,
      environmentId,
      physicalProjectKey: "laptop:/repo",
      environmentLabel: "Laptop",
      title: "fleet",
      workspaceRoot: "/repo",
      defaultModelSelection: null,
      scripts: [],
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    };
    const settings = {
      ...DEFAULT_SERVER_SETTINGS,
      projectSettingsOverrides: {
        [projectId]: {
          sourceControlWritingStyle: {
            mode: "custom" as const,
            customInstructions: "Keep it short.",
            followChangeRequestTemplates: false,
          },
        },
      },
    };
    const plan = planScopedSettingsPatch(
      {
        kind: "project",
        group: {} as never,
        environmentId: null,
        label: "fleet",
        members: [member as never],
        environmentIds: [environmentId],
      },
      [
        {
          environmentId,
          label: "Laptop",
          connection: { phase: "connected" },
          serverConfig: {
            settings,
            environment: { capabilities: { projectSettingsOverrides: true } },
          },
        },
      ],
      { sourceControlWritingStyle: { customInstructions: "Be terse." } },
    );
    expect(plan.serverWrites[0]?.patch).toEqual({
      projectSettingsOverrideKeys: ["sourceControlWritingStyle"],
      projectWritingStyleKeys: ["customInstructions"],
      projectSettingsOverrides: {
        [projectId]: {
          sourceControlWritingStyle: {
            mode: "custom",
            customInstructions: "Be terse.",
            followChangeRequestTemplates: false,
          },
        },
      },
    });
  });
});

it("routes legacy model preference keys exclusively to the selected environment", () => {
  const patch = {
    favorites: [{ provider: ProviderInstanceId.make("codex"), model: "sol" }],
    providerModelPreferences: {},
  };
  const plan = planScopedSettingsPatch(named, environments, patch);
  expect(plan.clientPatch).toEqual({});
  expect(plan.hasClientWrite).toBe(false);
  expect(plan.serverWrites).toEqual([
    {
      environmentId: server.environmentId,
      label: server.label,
      previous: expect.anything(),
      patch,
    },
  ]);
});

it("writes the workflow beta switch to the selected server instead of client preferences", () => {
  const plan = planScopedSettingsPatch(named, environments, { workflowsBeta: true });
  expect(plan.clientPatch).toEqual({});
  expect(plan.serverWrites.map(({ environmentId, patch }) => ({ environmentId, patch }))).toEqual([
    { environmentId: server.environmentId, patch: { workflowsBeta: true } },
  ]);
});

it("keeps an unconfirmed write notice when a second write to the same computer is refused", async () => {
  const plan = {
    hasClientWrite: false,
    clientPatch: {},
    unavailableReason: null,
    serverWrites: [
      {
        environmentId: server.environmentId,
        label: server.label,
        previous: DEFAULT_SERVER_SETTINGS,
        patch: { addProjectBaseDirectory: "/one" },
      },
      {
        environmentId: server.environmentId,
        label: server.label,
        previous: DEFAULT_SERVER_SETTINGS,
        patch: { addProjectBaseDirectory: "/two" },
      },
    ],
  };
  const persistServer = vi
    .fn()
    .mockResolvedValueOnce({ _tag: "Failure" as const, cause: Cause.interrupt() })
    .mockResolvedValueOnce({
      _tag: "Failure" as const,
      cause: Cause.fail(new Error("Permission denied.")),
    });
  const outcome = await persistScopedSettingsPatch(plan, persistServer, vi.fn());
  // Both the unconfirmed write (message: null) and the explicit refusal must be represented.
  expect(outcome.failedEnvironments.some((entry) => entry.message === null)).toBe(true);
});
