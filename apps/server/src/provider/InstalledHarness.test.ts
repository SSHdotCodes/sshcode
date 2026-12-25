// @effect-diagnostics nodeBuiltinImport:off - synchronous fixtures: a fake Qwen launcher and its update record in temp folders.
import { it, expect } from "vite-plus/test";
import { ProviderDriverKind } from "@t3tools/contracts";
import {
  commandVersion,
  configuredHarness,
  verifiedNpmIdentity,
  parseHarnessRelease,
  releaseUrl,
  identifyInstalledHarness,
  maintenanceForInstalled,
} from "./InstalledHarness.ts";
import { HarnessUpdateDeferredError } from "./HarnessRollout.ts";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import { useTempDirs } from "@t3tools/shared/testing/tempDirs";
import { verifyStartup } from "./HarnessHandshake.ts";

const makeTempDir = useTempDirs();

it("reads each publisher's stable channel, not the fallback installer's channel", () => {
  expect(
    parseHarnessRelease("hermes", '{"tag_name":"v1.0.6","draft":false,"prerelease":false}'),
  ).toBe("1.0.6");
  expect(
    parseHarnessRelease("hermes", '{"tag_name":"v1.0.7","draft":true,"prerelease":false}'),
  ).toBeNull();
  expect(parseHarnessRelease("vibePython", '{"info":{"version":"3.2.4"}}')).toBe("3.2.4");
  expect(parseHarnessRelease("grokUnified", "2.0.21\n")).toBe("2.0.21");
  expect(releaseUrl("opencode", "linux", "x64")).toContain(encodeURIComponent("@opencode/cli"));
  expect(releaseUrl("grokUnified", "linux", "x64")).toContain("/unified/latest");
  for (const tool of ["devin", "stepCode", "agy"] as const) {
    expect(parseHarnessRelease(tool, '{"version":"3000.17.20"}')).toBe("3000.17.20");
    expect(parseHarnessRelease(tool, '{"version":"2.1.0-beta"}')).toBeNull();
    expect(parseHarnessRelease(tool, "Not a release")).toBeNull();
  }
  expect(releaseUrl("agy", "darwin", "arm64")).toContain("/darwin_arm64.json");
  expect(releaseUrl("agy", "linux", "x64")).toContain("/linux_amd64.json");
  for (const [tool, name] of [
    ["kimiCode", "@moonshot-ai/kimi-code"],
    ["@minimax-ai/code-acp", "@minimax-ai/code-acp"],
  ] as const) {
    expect(parseHarnessRelease(tool, JSON.stringify({ name, version: "2.10.1" }))).toBe("2.10.1");
    expect(
      parseHarnessRelease(tool, JSON.stringify({ name: "another", version: "2.10.1" })),
    ).toBeNull();
    expect(releaseUrl(tool, "linux", "x64")).toBe(
      "https://registry.npmjs.org/" + encodeURIComponent(name) + "/latest",
    );
  }
});

it("requires a managed path and driver, including patched local Kimi and Vibe commands", () => {
  const home = "/Users/demo";
  const remote = (driver: string, name: string) =>
    identifyInstalledHarness("Remote", home, driver, {
      binaryPath: home + "/.local/share/sshcode/providers/" + name,
    });
  expect(remote("stepCode", "stepcode/step")?.tool).toBe("stepCode");
  expect(remote("claudeAgent", "node_modules/.bin/claude")?.tool).toBe("@anthropic-ai/claude-code");
  expect(remote("opencode", "node_modules/.bin/opencode")?.tool).toBe("opencode");
  expect(remote("codex", "node_modules/.bin/claude")).toBeUndefined();
  const mac = (commandPath: string) =>
    identifyInstalledHarness("Mac", home, "acpRegistry", { commandPath, agentId: "devin" });
  expect(mac("~/.local/bin/devin")?.tool).toBe("devin");
  expect(mac("~/.t3/tools/kimi-code-steer/bin/kimi-steer")?.tool).toBe("kimiCode");
  expect(mac("~/.t3/tools/vibe-steer/bin/vibe-steer")?.tool).toBe("vibePython");
  expect(mac("~/.local/bin/hermes")?.tool).toBe("hermes");
  for (const path of [
    "devin",
    "/tmp/.local/bin/devin",
    "~/test/../.local/bin/devin",
    "~/.local/bin/devin other",
    "/tmp/hermes",
    "~/.local/bin/devin\n--flag",
  ])
    expect(mac(path)).toBeUndefined();
});

it("never takes ownership of a separately pinned account, even on the same driver", () => {
  const home = "/Users/demo";
  const account = (config: unknown) =>
    ({ driver: "claudeAgent", enabled: true, config }) as NonNullable<
      Parameters<typeof configuredHarness>[3]
    >;
  const identify = (id: string, config: unknown) =>
    configuredHarness("Mac", home, "claudeAgent", account(config), id);
  expect(identify("claudeAgent", {})?.command).toBe(home + "/.local/bin/claude");
  expect(identify("claudeAgent_work", {})).toBeUndefined();
  expect(identify("claudeAgent_qwen4", {})).toBeUndefined();
  expect(
    identify("claudeAgent_qwen4", { binaryPath: "~/.local/share/claude/versions/2.1.325" }),
  ).toBeUndefined();
  expect(
    identify("claudeAgent", { binaryPath: "~/.local/bin/claude", pinnedVersion: "2.1.325" }),
  ).toBeUndefined();
  expect(identify("claudeAgent", { binaryPath: "/usr/local/claude" })).toBeUndefined();
  expect(configuredHarness("Mac", home, "codex", undefined, "codex")?.tool).toBe("@openai/codex");
  expect(configuredHarness("Mac", home, "stepCode", undefined, "stepCode")?.command).toBe(
    home + "/.stepcode/bin/step",
  );
  expect(configuredHarness("Mac", home, "codex", undefined, "personal")).toBeUndefined();
});

it("verifies the exact Muse release even when the CLI also names its base version", () => {
  expect(commandVersion("muse", "Muse v1.5.0 (1.5.0-R11039.1)")).toBe("1.5.0-R11039.1");
  expect(commandVersion("muse", "Muse 1.5.0")).toBeUndefined();
  expect(commandVersion("stepCode", "step 0.2.0")).toBe("0.2.0");
});

it("keeps the same local Undo path offline and never upgrades an unverifiable launcher", () => {
  const target = configuredHarness("Mac", "/Users/owner", "codex", undefined, "codex")!;
  const driver = ProviderDriverKind.make("codex");
  const prior = { provider: driver, packageName: null, update: null };
  const normal = maintenanceForInstalled(target, driver, "1.2.3", "1.2.4", prior);
  for (const caps of [
    maintenanceForInstalled(target, driver, "1.2.3", null, prior),
    maintenanceForInstalled(target, driver, null, "1.2.4", prior),
  ]) {
    expect(caps.latestVersion).toBeNull();
    expect(caps.update?.installation?.entry).toBe(normal.update!.installation!.entry);
    expect(caps.update?.lockKey).toBe(normal.update!.lockKey);
  }
});

it("keeps the last accepted publisher and repository and never loses recorded provenance", () => {
  const current = { repo: "owner/project", publisher: "owner", provenance: true };
  expect(verifiedNpmIdentity({ ...current, unexpected: "ignored" }, current)).toEqual(current);
  expect(verifiedNpmIdentity(current, { ...current, provenance: false })).toEqual(current);
  for (const change of [
    { publisher: "changed" },
    { repo: "other/project" },
    { provenance: false },
    { provenance: undefined },
    { publisher: "" },
  ]) {
    expect(() => verifiedNpmIdentity({ ...current, ...change }, current)).toThrow(
      "Unverified npm release",
    );
  }
});

it("manages Qwen directly only at the remote providers launcher, never on the Mac", () => {
  const home = "/home/demo";
  const qwen = (machine: "Mac" | "Remote", commandPath: string) =>
    identifyInstalledHarness(machine, home, "acpRegistry", { agentId: "qwen-code", commandPath });
  // AcpRegistrySupport pins chat launches of exactly this command on an enrolled remote host.
  const managed = home + "/.local/share/sshcode/providers/node_modules/.bin/qwen";
  expect(qwen("Remote", managed)?.tool).toBe("@qwen-code/qwen-code");
  for (const other of [
    managed,
    home + "/.local/bin/qwen",
    "/opt/homebrew/bin/qwen",
    "qwen",
    home + "/.t3/tools/qwen-code/0.30.6/npm/bin/qwen",
  ])
    expect(qwen("Mac", other)).toBeUndefined();
  for (const other of [home + "/.local/bin/qwen", "/usr/local/bin/qwen", "qwen"])
    expect(qwen("Remote", other)).toBeUndefined();
});

it("checks a staged Qwen in a fresh home that Qwen's own self-update cannot reach", async () => {
  const root = NodeFS.realpathSync(makeTempDir("sshcode-qwen-check-"));
  const pkg = root + "/node_modules/@qwen-code/qwen-code";
  NodeFS.mkdirSync(pkg, { recursive: true });
  NodeFS.mkdirSync(root + "/node_modules/.bin");
  NodeFS.writeFileSync(pkg + "/package.json", JSON.stringify({ type: "module" }));
  // Like Qwen's npm launcher: a self-update recorded for this real path replaces the package.
  NodeFS.writeFileSync(
    pkg + "/cli.js",
    `#!${process.execPath}
import fs from "node:fs";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
const entry = fs.realpathSync(fileURLToPath(import.meta.url));
const home = process.env.QWEN_HOME ?? process.env.HOME + "/.qwen";
const hash = createHash("sha256").update(entry).digest("hex").slice(0, 16);
if (fs.existsSync(home + "/updates/npm/" + hash + "/active.json")) process.exit(3);
const answers = [{ id: 1, result: { protocolVersion: 1 } }, { id: 2, result: { sessionId: "one" } }];
process.stdin.on("data", () => process.stdout.write(JSON.stringify(answers.shift()) + "\\n"));
`,
    { mode: 0o755 },
  );
  NodeFS.symlinkSync("../@qwen-code/qwen-code/cli.js", root + "/node_modules/.bin/qwen");
  const hash = NodeCrypto.createHash("sha256")
    .update(pkg + "/cli.js")
    .digest("hex")
    .slice(0, 16);
  NodeFS.mkdirSync(root + "/qwen/updates/npm/" + hash, { recursive: true });
  NodeFS.writeFileSync(root + "/qwen/updates/npm/" + hash + "/active.json", "{}");
  const inherited = process.env.QWEN_HOME;
  process.env.QWEN_HOME = root + "/qwen";
  try {
    await verifyStartup(
      "@qwen-code/qwen-code",
      root + "/node_modules/.bin/qwen",
      AbortSignal.timeout(30_000),
      undefined,
      "Remote",
    );
  } finally {
    if (inherited === undefined) delete process.env.QWEN_HOME;
    else process.env.QWEN_HOME = inherited;
  }
});
