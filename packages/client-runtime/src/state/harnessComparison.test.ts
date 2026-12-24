import {
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerConfig,
  type ServerProvider,
} from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";
import {
  compareHarnesses,
  comparisonSummary,
  launchCompaction,
  sessionConfiguration,
} from "./harnessComparison.ts";

const instanceId = ProviderInstanceId.make("claudeAgent");
const provider = {
  driver: ProviderDriverKind.make("claudeAgent"),
  instanceId,
  displayName: "Claude",
  installed: true,
  enabled: true,
  status: "ready",
  version: "2.10.1",
  models: [
    {
      slug: "opus",
      isCustom: false,
      name: "Opus",
      isDefault: true,
      capabilities: {
        optionDescriptors: [
          {
            id: "effort",
            type: "select",
            label: "Effort",
            currentValue: "xhigh",
            options: [
              { id: "high", label: "High" },
              { id: "xhigh", label: "Extra high" },
            ],
          },
        ],
      },
    },
  ],
  skills: [{ name: "mac", enabled: true, path: "/local/test" }],
  checkedAt: "2026-12-15T01:00:00.000Z",
  auth: { status: "authenticated" },
  slashCommands: [],
  nativeAutoCompactTokens: 512_000,
  homeInstructions: { name: "CLAUDE.md", signature: "home", machineNote: false },
} satisfies ServerProvider;
function host(label: string, p: ServerProvider = provider, override = "") {
  return {
    label,
    serverConfig: {
      settings: {
        providerInstances: { [instanceId]: { config: { autoCompactWindow: override } } },
      },
      environment: { serverVersion: "3810" },
      providers: [p],
    } as unknown as ServerConfig,
  };
}

it("compares personal levels on default and non-default agy models until both choices arrive", () => {
  const agy = (synced: boolean, harnessValue?: string): ServerProvider => ({
    ...provider,
    driver: ProviderDriverKind.make("antigravity"),
    instanceId: ProviderInstanceId.make("antigravity"),
    models: ["Neon", "Flash"].map((name, i) => ({
      name,
      slug: name.toLowerCase(),
      isCustom: false,
      isDefault: i === 0,
      capabilities: {
        optionDescriptors: [
          {
            id: "thought_level",
            type: "select",
            label: "Level",
            currentValue: synced ? "high" : "medium",
            ...(synced ? { effortSource: "personal" as const } : {}),
            ...(harnessValue ? { harnessValue } : {}),
            options: [
              { id: "medium", label: "Medium" },
              { id: "high", label: "High" },
            ],
          },
        ],
      },
    })),
  });
  const report = compareHarnesses([host("Mac", agy(true)), host("Workstation", agy(false))]);
  expect(
    report.groups
      .at(-1)
      ?.rows.filter((r) => r.different)
      .map((r) => r.label),
  ).toEqual(["Default effort", "Flash effort"]);
  expect(
    compareHarnesses([host("Mac", agy(true)), host("Workstation", agy(true))]).differences,
  ).toBe(0);
  const masked = compareHarnesses([
    host("Mac", agy(true, "medium")),
    host("Workstation", agy(true)),
  ]);
  expect(
    masked.groups.flatMap((g) => g.rows).find((r) => r.label === "Default effort"),
  ).toMatchObject({
    different: true,
    values: [
      { text: "high", note: "Your choice · SSHCode default medium" },
      { text: "high", note: "Your choice" },
    ],
  });
  expect(
    compareHarnesses([host("Mac", agy(true, "medium")), host("Workstation", agy(true, "medium"))])
      .differences,
  ).toBe(0);
});

it("compares effective defaults, skill names and instructions without exposing home paths or fingerprints", () => {
  const workstation = {
    ...provider,
    version: "2.10.2",
    skills: [{ name: "workstation", enabled: true, path: "/workstation/test" }],
    homeInstructions: { ...provider.homeInstructions, machineNote: true },
  };
  const report = compareHarnesses([host("Mac"), host("Workstation", workstation, "600000")]);
  const rows = report.groups.at(-1)!.rows;
  expect(rows.filter((r) => r.different).map((r) => r.label)).toEqual([
    "Version",
    "Auto-compact",
    "Enabled skills",
  ]);
  expect(rows.find((r) => r.label === "Auto-compact")?.values).toEqual([
    { text: "512,000", note: "settings.json" },
    { text: "600,000", note: "SSHCode" },
  ]);
  expect(rows.find((r) => r.label === "Default effort")?.values[1]?.text).toBe("xhigh");
  expect(rows.find((r) => r.label === "Home instructions")?.values[1]?.note).toBe(
    "Plus machine notes",
  );
  expect(rows.find((r) => r.label === "Enabled skills")?.values[0]?.note).toBe("Extra here · mac");
  expect(JSON.stringify(report)).not.toMatch(/signature|\/local\/|\/workstation\//u);
});

it("keeps what it knows on screen while a harness is checked again", () => {
  const checking: ServerProvider = { ...provider, refreshing: true };
  const older: ServerProvider = { ...checking, version: "2.9.0" };
  const summary = (...hosts: ReturnType<typeof host>[]) =>
    comparisonSummary(compareHarnesses(hosts));
  expect(summary(host("Mac", checking))).toBe(summary(host("Mac")));
  expect(summary(host("Mac"), host("Tower"))).toBe("No differences found");
  // "No differences" is a claim about every harness, so it waits for the check.
  expect(summary(host("Mac", checking), host("Tower"))).toBe("Checking harnesses…");
  expect(summary(host("Mac"), host("Tower", older))).toBe(
    "1 difference across 2 computers · checking…",
  );
});
it("does not assume missing data is a mismatch or merge two accounts with the same label", () => {
  const { nativeAutoCompactTokens: _tokens, homeInstructions: _instructions, ...older } = provider;
  expect(compareHarnesses([host("Mac"), host("Workstation", older)]).differences).toBe(0);
  const other = { ...provider, instanceId: ProviderInstanceId.make("second") };
  const separate = compareHarnesses([host("Mac"), host("Workstation", other)]);
  expect(separate.groups).toHaveLength(3);
  expect(separate.differences).toBe(2);
  expect(launchCompaction({ ...provider, nativeAutoCompactTokens: null }, {})).toBeNull();
});

it("labels a running session's report separately from the selected effort and next launch", () => {
  const chosen = { instanceId, model: "opus", options: [{ id: "effort", value: "high" }] };
  const observed = { ...chosen, options: [{ id: "effort", value: "medium" }] };
  const current = sessionConfiguration(host("Mac").serverConfig, chosen, observed, {
    maxTokens: 368_000,
    autoCompactThreshold: 335_000,
    compactsAutomatically: true,
  })!;
  expect(current.changed).toBe(true);
  expect(current.rows).toContainEqual({ label: "Reported effort", text: "medium" });
  expect(current.rows).toContainEqual({ label: "Selected effort", text: "high" });
  expect(current.rows).toContainEqual({
    label: "New session window",
    text: "512,000 · settings.json",
  });
  const same = sessionConfiguration(host("Mac").serverConfig, chosen, observed, {
    maxTokens: 512_000,
    autoCompactThreshold: 479_000,
    compactsAutomatically: true,
  })!;
  expect(same.changed).toBe(false);
  expect(same.rows).toContainEqual({ label: "Reported window", text: "512,000" });
  expect(same.rows).toContainEqual({ label: "Compacts at", text: "479,000" });
  const old = sessionConfiguration(host("Mac").serverConfig, chosen, observed, {
    maxTokens: 1_000_000,
  })!;
  expect(old.changed).toBe(false);
  expect(old.rows.some((r) => r.label === "Reported window")).toBe(false);
  const disabled = sessionConfiguration(host("Mac").serverConfig, chosen, observed, {
    maxTokens: 512_000,
    compactsAutomatically: false,
  })!;
  expect(disabled.rows).toContainEqual({ label: "Auto-compact", text: "Off" });
  const noReport = sessionConfiguration(
    host("Mac").serverConfig,
    chosen,
    {
      ...observed,
      instanceId: ProviderInstanceId.make("old"),
    },
    null,
  )!;
  expect(noReport.changed).toBe(false);
  expect(noReport.rows.some((r) => r.label.startsWith("Reported"))).toBe(false);
});

function machines(mac: ServerProvider[], workstation: ServerProvider[]) {
  return [mac, workstation].map((providers, i) => ({
    label: i === 0 ? "My laptop" : "Office",
    serverConfig: {
      ...host("host").serverConfig,
      providers,
      environment: {
        serverVersion: i === 0 ? "3821" : "3821+abcdef0123456789",
        platform: { os: i === 0 ? "darwin" : "linux" },
      },
    } as unknown as ServerConfig,
  }));
}
it("counts missing runtime skills as differences even if the Mac installed them", () => {
  const plus = { ...provider, instanceId: ProviderInstanceId.make("extra") };
  const mac = {
    ...provider,
    skills: [
      ...provider.skills,
      {
        name: "docs",
        path: "/me/.codex/plugins/cache/openai-primary-runtime/documents/skills/docs/SKILL.md",
        enabled: true,
      },
    ],
  };
  const report = compareHarnesses(machines([mac, plus], [provider]));
  expect(report.differences).toBe(1);
  expect(
    report.groups
      .flatMap((g) => g.rows)
      .flatMap((r) => r.values)
      .map((v) => v.note),
  ).toContain("Configured on Mac");
  expect(JSON.stringify(report.groups)).toContain("Extra here · docs");
  expect(JSON.stringify(report.groups)).not.toContain("Mac only");
  const linux = {
    ...provider,
    skills: [...provider.skills, { name: "docs", path: "/linux/docs", enabled: true }],
  };
  expect(compareHarnesses(machines([mac], [linux])).differences).toBe(0);
  expect(JSON.stringify(report.groups)).not.toContain("/me/");
  expect(compareHarnesses(machines([mac], [{ ...provider, skills: [] }])).differences).toBe(1);
  expect(compareHarnesses(machines([mac], [{ ...provider, enabled: false }])).differences).toBe(1);
});
it("keeps model changes within an integration visible when computer-only catalogs differ", () => {
  const model = (slug: string) => ({ ...provider.models[0]!, name: slug, slug, isDefault: false });
  const one = {
    ...provider,
    driver: ProviderDriverKind.make("opencode"),
    models: [...provider.models, model("ollama/local")],
  };
  const two = { ...one, models: [...provider.models, model("github-copilot/extra")] };
  expect(compareHarnesses(machines([one], [two])).differences).toBe(0);
  expect(
    compareHarnesses(machines([one], [{ ...two, models: [...two.models, model("ollama/second")] }]))
      .differences,
  ).toBe(1);
});
it("collapses only duplicate ACP discovery aliases of a skill the peer reports", () => {
  const make = (names: string[]) => ({
    ...provider,
    driver: ProviderDriverKind.make("acpRegistry"),
    skills: names.map((name) => ({
      enabled: true,
      name,
      path: "acp://skill/" + encodeURIComponent(name),
    })),
  });
  const two = make(["common"]);
  expect(
    compareHarnesses(machines([make(["codex:common", "agents:common"])], [two])).differences,
  ).toBe(0);
  expect(compareHarnesses(machines([make(["codex:common"])], [two])).differences).toBe(1);
});

it("keeps a missing vendor-synced skill visible", () => {
  const mobile = {
    name: "widget",
    enabled: true,
    path: "/home/.claude/skills/synced/id/widget/SKILL.md",
  };
  const mac = { ...provider, skills: [...provider.skills, mobile] };
  expect(compareHarnesses(machines([mac], [provider])).differences).toBe(1);
  expect(
    compareHarnesses(
      machines(
        [{ ...mac, skills: [...mac.skills, { ...mobile, path: "/project/widget" }] }],
        [provider],
      ),
    ).differences,
  ).toBe(1);
});

it("shows one reason per enabled Mac desktop integration while keeping portable drift visible", () => {
  const codex = { ...provider, driver: ProviderDriverKind.make("codex") };
  const mac = {
    ...codex,
    desktopPlugins: [
      "messages",
      "unified-computer-use",
      "browser",
      "computer-use",
      "codex-app-tools",
    ] as const,
  };
  const report = compareHarnesses(
    machines([mac, { ...mac, instanceId: ProviderInstanceId.make("codex_work") }], [codex]),
  );
  expect(report.differences).toBe(0);
  const group = report.groups.find((g) => g.id === "desktop-plugins")!;
  expect(group.rows.map((r) => r.label)).toEqual([
    "Messages",
    "Unified Computer Use",
    "Browser",
    "Computer Use",
    "Codex App Tools",
  ]);
  expect(
    group.rows.every(
      (r) => r.values[0]?.text === "Mac only" && r.values[0]?.reason && r.values[1]?.text === "—",
    ),
  ).toBe(true);
  expect(group.rows[0]?.values[0]?.reason).toContain("Apple");
  expect(group.rows[3]?.values[0]?.reason).toContain("Accessibility");
  expect(
    compareHarnesses(machines([codex], [mac])).groups.some((g) => g.id === "desktop-plugins"),
  ).toBe(false);
});
