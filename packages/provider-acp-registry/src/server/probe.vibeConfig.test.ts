// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { ProviderInstanceId } from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as TestProviderHost from "@t3tools/provider-testing/TestProviderHost";

import { AcpRegistrySettings } from "../settings.ts";
import * as AcpRegistrySupport from "./AcpRegistrySupport.ts";
import { checkAcpRegistryProviderStatus } from "./driver.ts";
import { probeAcpRegistryConfiguration } from "./probe.ts";

/**
 * A stand-in for Mistral Vibe 3.2.4's ACP server, offline. Like the real one, it loads the
 * user's config.toml when a session starts and treats `session/set_config_option` for
 * `model` (and `thinking`) as a change of the user's default: it re-reads the file, drops
 * comments and formatting (Vibe re-serializes canonical TOML) and saves it with an atomic
 * temp-file rename. There is no session-only switch over ACP.
 */
const FAKE_VIBE_AGENT = String.raw`
import * as fs from "node:fs";
import * as path from "node:path";
import * as readline from "node:readline";

const home = process.env.VIBE_HOME ?? path.join(process.env.HOME, ".vibe");
const configPath = path.join(home, "config.toml");
const LEVELS = { "glm-5-4": ["off", "low", "high"], "devstral-2": [], "mistral-medium-3": ["off", "high"] };
let active = null;
let thinking = null;

// Started like SSHCode's session wrapper (python -IB -c <main>), Vibe keeps model picks in memory.
const sessionOnly =
  process.argv[2] === "-IB" && process.argv[3] === "-c" && process.argv[4].includes("session_only");
if (process.env.FAKE_VIBE_LAUNCH_LOG !== undefined)
  fs.appendFileSync(process.env.FAKE_VIBE_LAUNCH_LOG, (sessionOnly ? "session" : "direct") + "\n");

const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
const readActive = () => /^active_model\s*=\s*"([^"]+)"/mu.exec(fs.readFileSync(configPath, "utf8"))?.[1];
const save = (key, value) => {
  if (sessionOnly) return;
  const lines = fs
    .readFileSync(configPath, "utf8")
    .split("\n")
    .filter((line) => line.trim() !== "" && !line.trim().startsWith("#"))
    .filter((line) => !line.startsWith(key + " "));
  const temporary = path.join(home, ".config.toml." + process.pid + "." + Date.now() + ".tmp");
  fs.writeFileSync(temporary, [key + ' = "' + value + '"', ...lines].join("\n") + "\n");
  fs.renameSync(temporary, configPath);
  fs.appendFileSync(process.env.FAKE_VIBE_WRITE_LOG, key + "=" + value + "\n");
};
const configOptions = () => [
  {
    id: "model",
    name: "Model",
    category: "model",
    type: "select",
    currentValue: active,
    options: Object.entries(LEVELS).map(([alias, levels]) => ({
      value: alias,
      name: alias,
      description: alias,
      _meta: { thinking_levels: levels },
    })),
  },
  {
    id: "thinking",
    name: "Thinking",
    category: "thought_level",
    type: "select",
    currentValue: thinking ?? "off",
    options: LEVELS[active].map((level) => ({ value: level, name: level })),
  },
];

readline.createInterface({ input: process.stdin }).on("line", (line) => {
  const request = JSON.parse(line);
  if (request.id === undefined) return;
  const { id, method, params } = request;
  switch (method) {
    case "initialize":
      return send({ id, result: { protocolVersion: 1, agentCapabilities: {}, authMethods: [] } });
    case "session/new": {
      active = readActive();
      thinking = LEVELS[active][0] ?? null;
      const ownerEdit = process.env.FAKE_VIBE_OWNER_EDIT;
      // The owner saves their config from an editor while this session is open.
      if (ownerEdit !== undefined) fs.writeFileSync(configPath, ownerEdit);
      send({ id, result: { sessionId: "vibe-session-1", configOptions: configOptions() } });
      return send({
        method: "session/update",
        params: {
          sessionId: "vibe-session-1",
          update: { sessionUpdate: "available_commands_update", availableCommands: [] },
        },
      });
    }
    case "session/set_config_option": {
      if (params.configId === "model" && LEVELS[params.value] !== undefined) {
        active = params.value;
        thinking = LEVELS[active][0] ?? null;
        save("active_model", active);
      } else if (params.configId === "thinking" && LEVELS[active].includes(params.value)) {
        thinking = params.value;
        save("thinking", thinking);
      } else {
        return send({ id, error: { code: -32602, message: "Unsupported config option" } });
      }
      return send({ id, result: { configOptions: configOptions() } });
    }
    case "session/delete":
    case "session/close":
      return send({ id, result: {} });
    default:
      return send({ id, error: { code: -32601, message: "Method not found: " + method } });
  }
});
`;

const OWNER_CONFIG = `# Owner's Vibe defaults. Synthetic fixture.
active_model = "glm-5-4"

[[models]]
alias = "glm-5-4"
provider = "zai"

[[models]]
alias = "devstral-2"
provider = "mistral"

[[models]]
alias = "mistral-medium-3"
provider = "mistral"
`;

const instanceId = ProviderInstanceId.make("acpRegistry_mistral-vibe");
const decodeSettings = Schema.decodeSync(AcpRegistrySettings);
const settings = decodeSettings({ agentId: "mistral-vibe" });

/** A disposable home holding a Vibe config, the fake agent, and a catalog that launches it. */
const makeVibeFixture = (agentEnvironment: Record<string, string> = {}) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-vibe-probe-" });
    const home = NodePath.join(root, "home");
    const vibeHome = NodePath.join(home, ".vibe");
    const configPath = NodePath.join(vibeHome, "config.toml");
    const agentPath = NodePath.join(root, "fake-vibe-acp.mjs");
    const writeLog = NodePath.join(root, "persisted-writes.log");
    NodeFS.mkdirSync(vibeHome, { recursive: true });
    NodeFS.writeFileSync(configPath, OWNER_CONFIG);
    NodeFS.writeFileSync(agentPath, FAKE_VIBE_AGENT);
    const environment: NodeJS.ProcessEnv = {
      PATH: process.env.PATH,
      HOME: home,
      VIBE_HOME: vibeHome,
    };
    const catalog = AcpRegistrySupport.AcpRegistryCatalog.of({
      search: () => Effect.die("unused search"),
      prepare: () => Effect.die("unused prepare"),
      maintenance: () => Effect.die("unused maintenance"),
      pruneManagedVersions: () => Effect.die("unused prune"),
      uninstallManagedBinary: () => Effect.die("unused uninstall"),
      inspect: () =>
        Effect.succeed({
          status: "ready",
          agentId: "mistral-vibe",
          version: "3.2.4",
          distribution: "uvx",
        } as const),
      // Like the real resolver, the agent inherits the instance environment it is given.
      resolve: (_settings, _cwd, environment) =>
        Effect.succeed({
          agent: {
            id: "mistral-vibe",
            name: "Mistral Vibe",
            version: "3.2.4",
            description: "Offline stand-in for Vibe's ACP server",
            distribution: { uvx: { package: "mistral-vibe==3.2.4" } },
          },
          distribution: "uvx" as const,
          spawn: {
            command: process.execPath,
            args: [agentPath],
            env: { ...environment, ...agentEnvironment, FAKE_VIBE_WRITE_LOG: writeLog },
          },
        }),
    });
    /** Every default the agent saved, as `key=value`. */
    const persistedWrites = () =>
      NodeFS.existsSync(writeLog)
        ? NodeFS.readFileSync(writeLog, "utf8").split("\n").filter(Boolean)
        : [];
    return { root, home, configPath, environment, catalog, persistedWrites };
  });

const SESSION_MODELS = ["glm-5-4", "devstral-2", "mistral-medium-3"];

const fileIdentity = (path: string) => {
  const stat = NodeFS.statSync(path);
  return { ino: stat.ino, size: stat.size, mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs };
};

const strayVibeFiles = (vibeHome: string) =>
  NodeFS.readdirSync(vibeHome).filter((name) => name !== "config.toml");

/**
 * A local agent the owner saved under another ID, launching Vibe through the real catalog:
 * a pinned launcher script whose venv Python is the offline stand-in.
 */
const makeLocalVibeFixture = (agentId: string) =>
  Effect.gen(function* () {
    const fixture = yield* makeVibeFixture();
    const python = NodePath.join(fixture.root, "vibe", "venv", "bin", "python");
    const launcher = NodePath.join(fixture.root, "vibe", "bin", "vibe");
    const launchLog = NodePath.join(fixture.root, "launches.log");
    NodeFS.mkdirSync(NodePath.dirname(python), { recursive: true });
    NodeFS.mkdirSync(NodePath.dirname(launcher), { recursive: true });
    NodeFS.writeFileSync(
      python,
      `#!/bin/sh\nexec "${process.execPath}" "${NodePath.join(fixture.root, "fake-vibe-acp.mjs")}" "$@"\n`,
      { mode: 0o700 },
    );
    NodeFS.writeFileSync(launcher, `#!/bin/sh\nexec "${python}" -m vibe.acp.entrypoint "$@"\n`, {
      mode: 0o700,
    });
    const writeLog = NodePath.join(fixture.root, "persisted-writes.log");
    const environment = {
      ...fixture.environment,
      FAKE_VIBE_WRITE_LOG: writeLog,
      FAKE_VIBE_LAUNCH_LOG: launchLog,
    };
    const catalog = yield* AcpRegistrySupport.makeAcpRegistryCatalog({
      cacheDir: NodePath.join(fixture.root, "cache"),
      toolsDir: NodePath.join(fixture.root, "tools"),
      registryUrl: "https://registry.test/registry.json",
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          TestProviderHost.layer().pipe(Layer.provide(NodeServices.layer)),
          Layer.succeed(HostProcess.Platform, "linux"),
          Layer.succeed(HostProcess.Architecture, "x64"),
          Layer.succeed(HostProcess.Environment, environment),
          Layer.succeed(
            HttpClient.HttpClient,
            HttpClient.make(() => Effect.die("a local agent never reads the registry")),
          ),
        ),
      ),
    );
    const launches = () =>
      NodeFS.existsSync(launchLog)
        ? NodeFS.readFileSync(launchLog, "utf8").split("\n").filter(Boolean)
        : [];
    return {
      ...fixture,
      environment,
      catalog,
      launches,
      settings: decodeSettings({
        agentId,
        source: "local",
        commandPath: launcher,
      }),
    };
  });

describe("ACP Registry checks against Mistral Vibe's config", () => {
  it.live(
    "a provider check discovers Vibe's models without rewriting the owner's config.toml",
    () =>
      Effect.gen(function* () {
        const fixture = yield* makeVibeFixture();
        const bytesBefore = NodeFS.readFileSync(fixture.configPath);
        const identityBefore = fileIdentity(fixture.configPath);

        const snapshot = yield* checkAcpRegistryProviderStatus(
          {
            instanceId,
            displayName: undefined,
            accentColor: undefined,
            continuationKey: "acpRegistry:mistral-vibe",
            settings,
            cwd: fixture.root,
            environment: fixture.environment,
            // The background refresh publishes discovery while it works, as the driver does.
            onDiscovery: () => Effect.void,
          },
          probeAcpRegistryConfiguration,
        ).pipe(Effect.provideService(AcpRegistrySupport.AcpRegistryCatalog, fixture.catalog));

        expect(snapshot.status).toBe("ready");
        expect(snapshot.models.map((model) => model.slug)).toEqual(
          expect.arrayContaining(SESSION_MODELS),
        );
        expect(fixture.persistedWrites()).toEqual([]);
        expect(NodeFS.readFileSync(fixture.configPath, "utf8")).toBe(bytesBefore.toString("utf8"));
        expect(fileIdentity(fixture.configPath)).toEqual(identityBefore);
        expect(strayVibeFiles(NodePath.dirname(fixture.configPath))).toEqual([]);
      }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
    30_000,
  );

  it.live(
    "an owner's edit saved while a check's session is open survives the check",
    () =>
      Effect.gen(function* () {
        const ownerEdit = OWNER_CONFIG.replace(
          'active_model = "glm-5-4"',
          '# Switched by hand while T3 was checking.\nactive_model = "devstral-2"',
        );
        const fixture = yield* makeVibeFixture({ FAKE_VIBE_OWNER_EDIT: ownerEdit });

        const result = yield* probeAcpRegistryConfiguration({
          instanceId,
          settings,
          cwd: fixture.root,
          environment: fixture.environment,
        }).pipe(Effect.provideService(AcpRegistrySupport.AcpRegistryCatalog, fixture.catalog));

        // The check still lists every model its session offered, on the one it started on.
        expect(result.probe.currentModelId).toBe("glm-5-4");
        expect(result.probe.models.map((model) => model.id)).toEqual(SESSION_MODELS);
        expect(
          result.probe.models.find((model) => model.id === "devstral-2")?.reasoningEffort,
        ).toBeNull();
        expect(
          result.probe.models.find((model) => model.id === "mistral-medium-3")?.reasoningEffort,
        ).toMatchObject({
          id: "thinking",
          role: "reasoning",
          options: [
            { id: "off", label: "Off" },
            { id: "high", label: "High" },
          ],
        });
        expect(fixture.persistedWrites()).toEqual([]);
        expect(NodeFS.readFileSync(fixture.configPath, "utf8")).toBe(ownerEdit);
      }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
    30_000,
  );

  it.live(
    'a local Vibe agent saved as "vibe" is checked in a session that leaves config.toml alone',
    () =>
      Effect.gen(function* () {
        const fixture = yield* makeLocalVibeFixture("vibe");
        const bytesBefore = NodeFS.readFileSync(fixture.configPath);
        const identityBefore = fileIdentity(fixture.configPath);

        const result = yield* probeAcpRegistryConfiguration({
          instanceId: ProviderInstanceId.make("acpRegistry_vibe"),
          settings: fixture.settings,
          cwd: fixture.root,
          environment: fixture.environment,
        }).pipe(Effect.provideService(AcpRegistrySupport.AcpRegistryCatalog, fixture.catalog));

        expect(result.probe.models.map((model) => model.id)).toEqual(SESSION_MODELS);
        // Started through the session-only wrapper and never switched models to probe.
        expect(fixture.launches()).toEqual(["session"]);
        expect(fixture.persistedWrites()).toEqual([]);
        expect(NodeFS.readFileSync(fixture.configPath)).toEqual(bytesBefore);
        expect(fileIdentity(fixture.configPath)).toEqual(identityBefore);
        expect(strayVibeFiles(NodePath.dirname(fixture.configPath))).toEqual([]);
      }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
    30_000,
  );
});
