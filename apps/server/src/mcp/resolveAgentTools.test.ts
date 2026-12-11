import {
  expandEnvironmentReferences,
  missingMcpReferenceWarnings,
} from "./mcpEnvironmentReferences.ts";
import {
  DEFAULT_SERVER_SETTINGS,
  ProjectId,
  ProviderInstanceId,
  type ServerProvider,
  type ServerSettings,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { listAgentTools, resolveAgentTools } from "./resolveAgentTools.ts";

const projectId = ProjectId.make("project-a");
const claude = ProviderInstanceId.make("claudeAgent");
const codex = ProviderInstanceId.make("codex");

const skill = (name: string, enabled = true) => ({ name, path: `/skills/${name}`, enabled });
const provider = (
  instanceId: ProviderInstanceId,
  skills: ReturnType<typeof skill>[],
): ServerProvider => ({ instanceId, skills }) as unknown as ServerProvider;

const settings = {
  ...DEFAULT_SERVER_SETTINGS,
  mcpServers: {
    github: {
      enabled: false,
      transport: { type: "http", url: "https://api.example.com/mcp", headers: [] },
    },
    docs: {
      enabled: true,
      transport: { type: "stdio", command: "node", args: ["docs.mjs"], env: [] },
    },
  },
  disabledSkills: ["grill-me"],
  projectSettingsOverrides: {
    [projectId]: {
      mcpServers: {
        tracker: {
          enabled: true,
          transport: { type: "stdio", command: "tracker-mcp", args: [], env: [] },
        },
      },
    },
  },
} satisfies ServerSettings;

it("fingerprints only the tools each driver consumes", () => {
  for (const driver of [
    "claudeAgent",
    "codex",
    "opencode",
    "cursor",
    "pi",
    "acp",
    "antigravity",
    "muse",
  ]) {
    const original = resolveAgentTools(settings, projectId, undefined, driver);
    const skills = resolveAgentTools(
      { ...settings, disabledSkills: ["added-skill"] },
      projectId,
      undefined,
      driver,
    );
    const servers = resolveAgentTools(settings, projectId, { mcpServers: { docs: false } }, driver);
    expect(skills.fingerprint !== original.fingerprint).toBe(
      ["claudeAgent", "codex", "opencode"].includes(driver),
    );
    expect(servers.fingerprint).not.toBe(original.fingerprint);
  }
});

describe("listAgentTools", () => {
  it("shows the thread's switches next to what settings give", () => {
    const overrides = { mcpServers: { github: true, docs: false }, skills: { "grill-me": true } };
    const listed = listAgentTools({
      settings,
      projectId,
      overrides,
      providers: [
        provider(claude, [skill("grill-me"), skill("Review"), skill("off-in-provider", false)]),
        provider(codex, [skill("review")]),
      ],
    });

    expect(listed.mcpServers).toEqual([
      {
        name: "docs",
        summary: "node",
        definedBy: "settings",
        settingsEnabled: true,
        enabled: false,
      },
      {
        name: "github",
        summary: "https://api.example.com/mcp",
        definedBy: "settings",
        settingsEnabled: false,
        enabled: true,
      },
      {
        name: "tracker",
        summary: "tracker-mcp",
        definedBy: "project",
        settingsEnabled: true,
        enabled: true,
      },
    ]);
    // Skills are one row per name across providers; one a provider turned off is not offered.
    expect(listed.skills).toEqual([
      { name: "grill-me", providers: [claude], settingsEnabled: false, enabled: true },
      { name: "Review", providers: [claude, codex], settingsEnabled: true, enabled: true },
    ]);
    // Sessions get the same answer the list shows.
    expect(
      resolveAgentTools(settings, projectId, overrides, "codex").servers.map(
        (server) => server.name,
      ),
    ).toEqual(["github", "tracker"]);
  });

  it("lists a provider's skills for the thread's folder when it scanned one, as the composer does", () => {
    const claudeInFolder = {
      ...provider(claude, [skill("machine-only")]),
      workspaceSnapshots: [{ cwd: "/work", skills: [skill("lint")] }],
    } as unknown as ServerProvider;
    const listed = (cwd: string | undefined) =>
      listAgentTools({
        settings,
        projectId: null,
        overrides: undefined,
        providers: [claudeInFolder],
        cwd,
      }).skills.map((row) => row.name);
    expect(listed("/work")).toEqual(["lint"]);
    expect(listed("/elsewhere")).toEqual(["machine-only"]);
  });
});

it("reports each missing variable once per cache period across servers and turns", () => {
  const newlyMissing = missingMcpReferenceWarnings(600_000);
  const transport = {
    type: "http",
    url: "https://example.org",
    headers: [{ name: "Authorization", value: "${A}", sensitive: true }],
  } as const;
  const { servers, missing } = expandEnvironmentReferences(
    [
      { name: "docs", transport },
      { name: "tracker", transport },
    ],
    () => undefined,
  );
  expect(servers).toEqual([]);
  expect(missing).toEqual(["A"]);
  expect(newlyMissing(missing, 0)).toEqual(["A"]);
  expect(newlyMissing(["A", "B"], 599_999)).toEqual(["B"]);
  expect(newlyMissing(["A", "B"], 600_000)).toEqual(["A"]);
  expect(newlyMissing(["B"], 1_199_999)).toEqual(["B"]);
});
