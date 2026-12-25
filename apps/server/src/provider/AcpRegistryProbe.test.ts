// @effect-diagnostics nodeBuiltinImport:off
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { ProviderInstanceId } from "@t3tools/contracts";
import { AcpRegistrySettings } from "@t3tools/provider-acp-registry/settings";
import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";
import * as EffectAcpErrors from "effect-acp/errors";

import type * as AcpSessionRuntime from "@t3tools/provider-acp/server/AcpSessionRuntime";
import {
  acpRegistryProbeFailure,
  acpRegistryProbeResult,
  listAcpRegistrySessions,
  logoutAcpRegistry,
  normalizeAcpRegistryAuthMethods,
  rewriteDevinSkillMentions,
  normalizeAcpRegistryCommands,
  probeAcpRegistryConfiguration,
} from "@t3tools/provider-acp-registry/testing";
import * as AcpRegistrySupport from "@t3tools/provider-acp-registry/server/AcpRegistrySupport";

const instanceId = ProviderInstanceId.make("acpRegistry_codex");
const __dirname = NodePath.dirname(NodeURL.fileURLToPath(import.meta.url));
const mockAgentPath = NodePath.join(__dirname, "../../scripts/acp-mock-agent.ts");
const decodeSettings = Schema.decodeSync(AcpRegistrySettings);

describe("ACP Registry probe", () => {
  it.live(
    "removes only the disposable probe session and strips bridge credentials from the child",
    () =>
      Effect.gen(function* () {
        const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "acp-probe-test-"));
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => NodeFS.rmSync(directory, { recursive: true, force: true })),
        );
        const previousToken = process.env.T3_ACP_MCP_FAKE_AMBIENT;
        process.env.T3_ACP_MCP_FAKE_AMBIENT = "fake-ambient-token";
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            if (previousToken === undefined) delete process.env.T3_ACP_MCP_FAKE_AMBIENT;
            else process.env.T3_ACP_MCP_FAKE_AMBIENT = previousToken;
          }),
        );
        const requestLog = NodePath.join(directory, "requests");
        const envLog = NodePath.join(directory, "environment");
        const catalog = AcpRegistrySupport.AcpRegistryCatalog.of({
          search: () => Effect.die("unused"),
          prepare: () => Effect.die("unused"),
          inspect: () => Effect.die("unused"),
          maintenance: () => Effect.die("unused maintenance"),
          pruneManagedVersions: () => Effect.die("unused"),
          uninstallManagedBinary: () => Effect.die("unused"),
          resolve: (_settings, _cwd, environment) => {
            expect(
              Object.keys(environment ?? {}).some((key) => key.startsWith("T3_ACP_MCP_")),
            ).toBe(false);
            return Effect.succeed({
              agent: {
                id: "mock-agent",
                name: "Mock",
                version: "1.0.0",
                description: "Mock",
                distribution: {},
              },
              distribution: "binary",
              spawn: {
                command: process.execPath,
                args: [mockAgentPath],
                env: {
                  T3_ACP_V2_MANAGEMENT: "1",
                  T3_ACP_REQUEST_LOG_PATH: requestLog,
                  T3_ACP_ENV_LOG_PATH: envLog,
                  T3_ACP_MCP_FAKE_TOKEN: "fake-token",
                },
              },
            });
          },
        });
        yield* probeAcpRegistryConfiguration({
          instanceId,
          settings: decodeSettings({ agentId: "mock-agent" }),
          cwd: process.cwd(),
          environment: process.env,
        }).pipe(Effect.provideService(AcpRegistrySupport.AcpRegistryCatalog, catalog));
        expect(JSON.parse(NodeFS.readFileSync(envLog, "utf8"))).toEqual([]);
        const requests = NodeFS.readFileSync(requestLog, "utf8")
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line));
        const deletes = requests.filter((request) => request.method === "session/delete");
        expect(deletes.map((request) => request.params.sessionId)).toEqual(["mock-session-1"]);
      }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
  );
  it("returns advertised auth methods and de-duplicated models", () => {
    const result = acpRegistryProbeResult(instanceId, {
      sessionId: "probe-session",
      initializeResult: {
        protocolVersion: 1,
        agentCapabilities: {
          loadSession: true,
          auth: { logout: {} },
          sessionCapabilities: { list: {}, resume: {} },
        },
        authMethods: [
          { id: "chatgpt", name: "ChatGPT" },
          {
            id: "api-key",
            name: "API key",
            type: "env_var",
            vars: [{ name: "OPENAI_API_KEY", label: "OpenAI API key" }],
          },
          { id: "login", name: "Terminal login", type: "terminal" },
        ],
      },
      sessionSetupResult: {
        sessionId: "probe-session",
        configOptions: [
          {
            id: "model",
            name: "Model",
            category: "model",
            type: "select",
            currentValue: "gpt-5.4",
            options: [
              { value: "gpt-5.4", name: "GPT-5.4" },
              { value: "gpt-5.4", name: "Duplicate" },
            ],
          },
          {
            id: "effort",
            name: "Effort",
            category: "thought_level",
            type: "select",
            currentValue: "high",
            options: [{ value: "high", name: "High" }],
          },
          {
            id: "mode",
            name: "Mode",
            category: "mode",
            type: "select",
            currentValue: "ask",
            options: [{ value: "ask", name: "Ask" }],
          },
        ],
      },
      modelConfigId: "model",
    } satisfies AcpSessionRuntime.AcpSessionRuntimeStartResult);

    expect(result).toEqual({
      instanceId,
      ready: true,
      icon: null,
      authMethods: [
        { id: "chatgpt", name: "ChatGPT", description: null, type: "agent" },
        {
          id: "api-key",
          name: "API key",
          description: null,
          type: "env_var",
          envVarNames: ["OPENAI_API_KEY"],
        },
        { id: "login", name: "Terminal login", description: null, type: "terminal" },
      ],
      models: [{ id: "gpt-5.4", name: "GPT-5.4", description: null }],
      currentModelId: "gpt-5.4",
      configOptions: [
        {
          id: "effort",
          label: "Effort",
          type: "select",
          options: [{ id: "high", label: "High" }],
          currentValue: "high",
          role: "reasoning",
        },
        {
          id: "mode",
          label: "Mode",
          type: "select",
          options: [{ id: "ask", label: "Ask" }],
          currentValue: "ask",
        },
      ],
      modelOptionIds: ["effort"],
      sessionManagement: {
        canList: true,
        canLoad: true,
        canResume: true,
        canLogout: true,
        canDelete: false,
        canConfigureProviders: false,
      },
    });
  });

  it("composes runnable terminal auth commands from the resolved spawn recipe", () => {
    const methods = normalizeAcpRegistryAuthMethods(
      [
        {
          id: "login",
          name: "Terminal login",
          type: "terminal",
          args: ["auth", "log in"],
          env: { FORCE_TTY: "1" },
        },
      ],
      { command: "/opt/agents/devin", args: ["--acp"] },
    );

    expect(methods).toEqual([
      {
        id: "login",
        name: "Terminal login",
        description: null,
        type: "terminal",
        command: "FORCE_TTY=1 /opt/agents/devin --acp auth 'log in'",
      },
    ]);
  });

  it("omits unsafe truncated auth commands instead of publishing broken shell", () => {
    const methods = normalizeAcpRegistryAuthMethods(
      [
        {
          id: "login",
          name: "Terminal login",
          type: "terminal",
          args: ["x".repeat(2_048)],
        },
      ],
      { command: "/opt/agents/devin", args: ["--acp"] },
    );

    expect(methods[0]).not.toHaveProperty("command");
  });

  it("omits overlong opaque auth method and environment variable ids", () => {
    const methods = normalizeAcpRegistryAuthMethods([
      { id: "x".repeat(129), name: "Invalid" },
      {
        id: "api-key",
        name: "API key",
        type: "env_var",
        vars: [
          { name: "y".repeat(129), label: "Invalid" },
          { name: "OPENAI_API_KEY", label: "OpenAI API key" },
        ],
      },
    ]);

    expect(methods).toEqual([
      {
        id: "api-key",
        name: "API key",
        description: null,
        type: "env_var",
        envVarNames: ["OPENAI_API_KEY"],
      },
    ]);
  });

  it("falls back to model-category configuration options", () => {
    const result = acpRegistryProbeResult(instanceId, {
      sessionId: "probe-session",
      initializeResult: { protocolVersion: 1 },
      sessionSetupResult: {
        sessionId: "probe-session",
        configOptions: [
          {
            id: "model",
            name: "Model",
            category: "model",
            type: "select",
            currentValue: "sonnet",
            options: [
              { value: "sonnet", name: "Sonnet", description: "Balanced" },
              { value: "haiku", name: "Haiku" },
            ],
          },
        ],
      },
      modelConfigId: "model",
    } satisfies AcpSessionRuntime.AcpSessionRuntimeStartResult);

    expect(result.models).toEqual([
      { id: "sonnet", name: "Sonnet", description: "Balanced" },
      { id: "haiku", name: "Haiku", description: null },
    ]);
    expect(result.currentModelId).toBe("sonnet");
  });

  it("reads models from the older session model state when no model option exists", () => {
    const result = acpRegistryProbeResult(instanceId, {
      sessionId: "probe-session",
      initializeResult: { protocolVersion: 1 },
      sessionSetupResult: {
        sessionId: "probe-session",
        models: {
          currentModelId: "kimi-code/k3.1-pro,thinking",
          availableModels: [
            { modelId: "kimi-code/k3.1-pro", name: "k3.1-pro" },
            { modelId: "kimi-code/k3.1-pro,thinking", name: "k3.1-pro (thinking)" },
          ],
        },
      },
      modelConfigId: undefined,
    } satisfies AcpSessionRuntime.AcpSessionRuntimeStartResult);

    expect(result.models).toEqual([
      { id: "kimi-code/k3.1-pro", name: "k3.1-pro", description: null },
      { id: "kimi-code/k3.1-pro,thinking", name: "k3.1-pro (thinking)", description: null },
    ]);
    expect(result.currentModelId).toBe("kimi-code/k3.1-pro,thinking");
  });

  it("omits overlong opaque model ids instead of publishing mutated ids", () => {
    const result = acpRegistryProbeResult(instanceId, {
      sessionId: "probe-session",
      initializeResult: { protocolVersion: 1 },
      sessionSetupResult: {
        sessionId: "probe-session",
        configOptions: [
          {
            id: "model",
            name: "Model",
            category: "model",
            type: "select",
            currentValue: "x".repeat(129),
            options: [
              { value: "x".repeat(129), name: "Too long" },
              { value: "valid", name: "Valid" },
            ],
          },
        ],
      },
      modelConfigId: "model",
    } satisfies AcpSessionRuntime.AcpSessionRuntimeStartResult);

    expect(result.models).toEqual([{ id: "valid", name: "Valid", description: null }]);
    expect(result.currentModelId).toBeNull();
  });

  it("preserves grouped model values and advertises reasoning choices", () => {
    const codexModel = '["codex","gpt-6.1-sol"]';
    const goModel = '["opencode-go","deepseek-v4.1-flash"]';
    const result = acpRegistryProbeResult(instanceId, {
      sessionId: "probe-session",
      initializeResult: { protocolVersion: 1 },
      sessionSetupResult: {
        sessionId: "probe-session",
        configOptions: [
          {
            id: "model",
            name: "Model",
            category: "model",
            type: "select",
            currentValue: goModel,
            options: [
              {
                groupId: "codex",
                name: "Codex",
                options: [{ value: codexModel, name: "GPT-6.1 Sol" }],
              },
              {
                groupId: "opencode-go",
                name: "OpenCode Go",
                options: [{ value: goModel, name: "DeepSeek V4.1 Flash" }],
              },
            ],
          },
          {
            id: "reasoning",
            name: "Reasoning",
            category: "thought_level",
            type: "select",
            currentValue: "high",
            options: [
              {
                groupId: "effort",
                name: "Effort",
                options: [
                  { value: "medium", name: "Medium" },
                  { value: "high", name: "High" },
                ],
              },
            ],
          },
        ],
      },
      modelConfigId: "model",
    } satisfies AcpSessionRuntime.AcpSessionRuntimeStartResult);

    expect(result.models).toEqual([
      { id: codexModel, name: "GPT-6.1 Sol", description: null },
      { id: goModel, name: "DeepSeek V4.1 Flash", description: null },
    ]);
    expect(result.currentModelId).toBe(goModel);
    expect(result.configOptions).toEqual([
      {
        id: "reasoning",
        label: "Reasoning",
        type: "select",
        currentValue: "high",
        options: [
          { id: "medium", label: "Medium" },
          { id: "high", label: "High" },
        ],
        role: "reasoning",
      },
    ]);
  });

  it.each(["config option", "session model state"] as const)(
    "retains the current model beyond the catalog cap from %s",
    (source) => {
      const models = Array.from({ length: 257 }, (_, index) => ({
        modelId: `model-${index}`,
        name: `Model ${index}`,
      }));
      const result = acpRegistryProbeResult(instanceId, {
        sessionId: "probe-session",
        initializeResult: { protocolVersion: 1 },
        sessionSetupResult: {
          sessionId: "probe-session",
          ...(source === "config option"
            ? {
                configOptions: [
                  {
                    id: "model",
                    name: "Model",
                    category: "model",
                    type: "select",
                    currentValue: "model-256",
                    options: models.map(({ modelId, name }) => ({ value: modelId, name })),
                  },
                ],
              }
            : { models: { currentModelId: "model-256", availableModels: models } }),
        },
        modelConfigId: source === "config option" ? "model" : undefined,
      } satisfies AcpSessionRuntime.AcpSessionRuntimeStartResult);

      expect(result.models).toHaveLength(256);
      expect(result.models[0]?.id).toBe("model-0");
      expect(result.models.at(-1)?.id).toBe("model-256");
      expect(result.currentModelId).toBe("model-256");
    },
  );

  it("keeps every distinct advertised command and de-duplicates the rest", () => {
    const commands = normalizeAcpRegistryCommands([
      {
        name: "create_plan",
        description: " Create a plan ",
        input: { type: "text", hint: " topic " },
      },
      { name: "CREATE_PLAN", description: "duplicate" },
      ...Array.from({ length: 140 }, (_, index) => ({
        name: `command_${index}`,
        description: "",
      })),
      { name: "$late-skill", description: "Advertised after 128 commands" },
    ]);

    expect(commands.slashCommands).toHaveLength(141);
    expect(commands.slashCommands.at(-1)).toEqual({ name: "command_139" });
    expect(commands.slashCommands[0]).toEqual({
      name: "create_plan",
      description: "Create a plan",
      input: { hint: "topic" },
    });
    expect(
      commands.slashCommands.filter((command) => command.name.toLowerCase() === "create_plan"),
    ).toHaveLength(1);
    expect(commands.skills.map((skill) => skill.name)).toEqual(["late-skill"]);
  });

  it("routes commands an agent lists as skills (Qwen Code) to the skill menu", () => {
    expect(
      normalizeAcpRegistryCommands(
        [
          { name: "run-on-server", description: "Deploy to my servers" },
          { name: "status", description: "show version info" },
        ],
        { availableSkills: ["run-on-server"] },
      ),
    ).toEqual({
      slashCommands: [{ name: "status", description: "show version info" }],
      skills: [
        {
          name: "run-on-server",
          description: "Deploy to my servers",
          path: "acp://skill/run-on-server",
          scope: "agent",
          enabled: true,
        },
      ],
    });
  });

  it("recognizes Devin skill commands and rewrites only their inline mentions", () => {
    const commands = normalizeAcpRegistryCommands([
      { name: "full-send", description: "Ship it", _meta: { "cognition.ai/category": "Skills" } },
      { name: "plan", description: "Plan first", _meta: { "cognition.ai/category": "Session" } },
    ]);
    expect(commands.slashCommands).toEqual([{ name: "plan", description: "Plan first" }]);
    expect(commands.skills).toEqual([
      {
        name: "full-send",
        description: "Ship it",
        path: "acp://skill/full-send",
        scope: "agent",
        enabled: true,
      },
    ]);
    const names = new Set(commands.skills.map((skill) => skill.name));
    expect(
      rewriteDevinSkillMentions("Please $full-send from $HOME, keep $plan and /usr", names),
    ).toBe("Please /full-send from $HOME, keep $plan and /usr");
  });

  it("routes dollar-prefixed ACP commands to the provider skill menu", () => {
    expect(
      normalizeAcpRegistryCommands([
        { name: "$workspace-skill", description: "Run the workspace skill" },
        { name: "$WORKSPACE-SKILL", description: "duplicate" },
        { name: "$", description: "empty" },
        { name: "review", description: "Review changes" },
      ]),
    ).toEqual({
      slashCommands: [{ name: "review", description: "Review changes" }],
      skills: [
        {
          name: "workspace-skill",
          description: "Run the workspace skill",
          path: "acp://skill/workspace-skill",
          scope: "agent",
          enabled: true,
        },
      ],
    });
  });

  it.effect("captures commands advertised just after session creation", () =>
    Effect.gen(function* () {
      const result = yield* probeAcpRegistryConfiguration({
        instanceId,
        settings: decodeSettings({ agentId: "mock-agent" }),
        cwd: process.cwd(),
        environment: process.env,
      });

      expect(result.slashCommands).toEqual([
        {
          name: "review",
          description: "Review the current changes",
          input: { hint: "focus" },
        },
      ]);
      expect(result.skills).toEqual([
        {
          name: "workspace-skill",
          description: "Run the workspace skill",
          path: "acp://skill/workspace-skill",
          scope: "agent",
          enabled: true,
        },
      ]);
    }).pipe(
      Effect.provideService(
        AcpRegistrySupport.AcpRegistryCatalog,
        AcpRegistrySupport.AcpRegistryCatalog.of({
          search: () => Effect.die("unused search"),
          prepare: () => Effect.die("unused prepare"),
          inspect: () => Effect.die("unused inspect"),
          maintenance: () => Effect.die("unused maintenance"),
          pruneManagedVersions: () => Effect.die("unused"),
          uninstallManagedBinary: () => Effect.die("unused uninstall"),
          resolve: () =>
            Effect.succeed({
              agent: {
                id: "mock-agent",
                name: "Mock Agent",
                version: "1.0.0",
                description: "ACP probe test agent",
                distribution: { npx: { package: "mock-agent@1.0.0" } },
              },
              distribution: "npx",
              spawn: {
                command: "node",
                args: [mockAgentPath],
                env: {
                  ...process.env,
                  T3_ACP_COMMAND_ADVERTISEMENT_DELAY_MS: "25",
                },
              },
            }),
        }),
      ),
      Effect.provide(NodeServices.layer),
      Effect.scoped,
    ),
  );

  it.effect("includes package resolution in the probe timeout", () =>
    Effect.gen(function* () {
      const resolveStarted = yield* Deferred.make<void>();
      const catalog = AcpRegistrySupport.AcpRegistryCatalog.of({
        search: () => Effect.die("unused search"),
        prepare: () => Effect.die("unused prepare"),
        inspect: () => Effect.die("unused inspect"),
        maintenance: () => Effect.die("unused maintenance"),
        pruneManagedVersions: () => Effect.die("unused"),
        uninstallManagedBinary: () => Effect.die("unused uninstall"),
        resolve: () =>
          Deferred.succeed(resolveStarted, undefined).pipe(Effect.andThen(Effect.never)),
      });
      const probe = yield* probeAcpRegistryConfiguration({
        instanceId,
        settings: decodeSettings({ agentId: "slow-agent" }),
        cwd: process.cwd(),
        environment: process.env,
      }).pipe(
        Effect.provideService(AcpRegistrySupport.AcpRegistryCatalog, catalog),
        Effect.flip,
        Effect.forkChild({ startImmediately: true }),
      );

      yield* Deferred.await(resolveStarted);
      yield* TestClock.adjust("60 seconds");

      expect(yield* Fiber.join(probe)).toMatchObject({
        reason: "probe_failed",
        message: expect.stringContaining("within 60 seconds"),
      });
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
  );

  it.effect("lists native sessions and logs out through generic ACP lifecycle methods", () => {
    const catalog = AcpRegistrySupport.AcpRegistryCatalog.of({
      search: () => Effect.die("unused search"),
      prepare: () => Effect.die("unused prepare"),
      inspect: () => Effect.die("unused inspect"),
      maintenance: () => Effect.die("unused maintenance"),
      pruneManagedVersions: () => Effect.die("unused"),
      uninstallManagedBinary: () => Effect.die("unused uninstall"),
      resolve: () =>
        Effect.succeed({
          agent: {
            id: "mock-agent",
            name: "Mock Agent",
            version: "1.0.0",
            description: "ACP session management test agent",
            distribution: { npx: { package: "mock-agent@1.0.0" } },
          },
          distribution: "npx" as const,
          spawn: {
            command: "node",
            args: [mockAgentPath],
            env: {
              ...process.env,
              T3_ACP_SESSION_LIFECYCLE: "1",
              T3_ACP_AUTH_METHOD_ID: "mock-login",
            },
          },
        }),
    });
    const input = {
      instanceId,
      settings: decodeSettings({ agentId: "mock-agent" }),
      cwd: process.cwd(),
      environment: process.env,
    };

    return Effect.gen(function* () {
      const listed = yield* listAcpRegistrySessions(input);
      expect(listed).toMatchObject({
        canLoad: true,
        canResume: true,
        nextCursor: null,
        sessions: [
          {
            sessionId: "mock-session-1",
            cwd: process.cwd(),
            importedThreadId: null,
          },
        ],
      });
      yield* logoutAcpRegistry(input);
    }).pipe(
      Effect.provideService(AcpRegistrySupport.AcpRegistryCatalog, catalog),
      Effect.provide(NodeServices.layer),
      Effect.scoped,
    );
  });

  it.effect("preserves the ACP method error for unsupported session management", () => {
    const catalog = AcpRegistrySupport.AcpRegistryCatalog.of({
      search: () => Effect.die("unused search"),
      prepare: () => Effect.die("unused prepare"),
      inspect: () => Effect.die("unused inspect"),
      maintenance: () => Effect.die("unused maintenance"),
      pruneManagedVersions: () => Effect.die("unused"),
      uninstallManagedBinary: () => Effect.die("unused uninstall"),
      resolve: () =>
        Effect.succeed({
          agent: {
            id: "mock-agent",
            name: "Mock Agent",
            version: "1.0.0",
            description: "ACP unsupported management test agent",
            distribution: { npx: { package: "mock-agent@1.0.0" } },
          },
          distribution: "npx" as const,
          spawn: {
            command: "node",
            args: [mockAgentPath],
            env: { ...process.env, T3_ACP_OMIT_SESSION_LIST_HANDLER: "1" },
          },
        }),
    });

    return Effect.gen(function* () {
      const failure = yield* listAcpRegistrySessions({
        instanceId,
        settings: decodeSettings({ agentId: "mock-agent" }),
        cwd: process.cwd(),
        environment: process.env,
      }).pipe(Effect.flip);

      expect(failure).toMatchObject({
        reason: "session_list_unsupported",
        message: "This agent has no list of its sessions.",
        cause: { _tag: "AcpRequestError", code: -32601 },
      });
    }).pipe(
      Effect.provideService(AcpRegistrySupport.AcpRegistryCatalog, catalog),
      Effect.provide(NodeServices.layer),
      Effect.scoped,
    );
  });

  it("distinguishes authentication failures from generic probe failures", () => {
    const advertised = normalizeAcpRegistryAuthMethods([
      { id: "grok-login", name: "Log in with Grok" },
    ]);
    const cause = new EffectAcpErrors.AcpRequestError({
      code: -32000,
      errorMessage: "login required",
    });
    const authFailure = acpRegistryProbeFailure(cause, advertised);
    expect(authFailure.reason).toBe("authentication_failed");
    expect(authFailure.message).toBe(
      "This agent is not signed in, or its sign-in did not work. Sign in again.",
    );
    expect(authFailure.cause).toBe(cause);
    expect(authFailure.authMethods).toEqual([
      {
        id: "grok-login",
        name: "Log in with Grok",
        description: null,
        type: "agent",
      },
    ]);
    expect(
      acpRegistryProbeFailure(
        new EffectAcpErrors.AcpTransportError({
          detail: "Authentication required",
          cause: "credentials missing",
        }),
      ).reason,
    ).toBe("authentication_failed");
    const genericCause = new EffectAcpErrors.AcpTransportError({
      detail: "connection closed",
      cause: "closed",
    });
    const genericFailure = acpRegistryProbeFailure(genericCause);
    expect(genericFailure.reason).toBe("probe_failed");
    expect(genericFailure.message).toBe(
      "This agent did not start a test chat. Check that its program works in a terminal, then try again.",
    );
    expect(genericFailure.cause).toBe(genericCause);
    expect(
      acpRegistryProbeFailure(
        new EffectAcpErrors.AcpTransportError({
          detail: "Failed while logging request",
          cause: "logging failed",
        }),
      ).reason,
    ).toBe("probe_failed");
  });
});
