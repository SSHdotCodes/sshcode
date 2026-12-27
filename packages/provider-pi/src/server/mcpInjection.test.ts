import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { EnvironmentId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import { STEP_CODE_FLAVOR } from "./flavor.ts";

import {
  PI_T3_MCP_EXTENSION_FILENAME,
  T3_MCP_BEARER_ENV,
  T3_MCP_URL_ENV,
  T3_PI_RUNTIME_MODE_ENV,
  T3_PI_MCP_EXTENSION_PATH_ENV,
} from "./mcpExtensionSource.ts";
import {
  buildPiRpcLaunch,
  writePiMcpFile,
  materializePiT3McpExtension,
  resolvePiLaunchArgs,
} from "./mcpInjection.ts";

const threadId = ThreadId.make("thread-pi-t3-mcp");

const mcpSession = {
  environmentId: EnvironmentId.make("environment-pi-t3-mcp"),
  threadId,
  providerSessionId: "mcp-session-pi",
  providerInstanceId: ProviderInstanceId.make("pi"),
  endpoint: "http://127.0.0.1:43123/mcp",
  authorizationHeader: "Bearer secret-pi-token",
  browserToolsAvailable: true,
};

describe("pi T3 MCP injection", () => {
  it.effect("passes just a private file path to Pi and cleans up if it never reads the file", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Effect.scoped(
        Effect.gen(function* () {
          const session = {
            ...mcpSession,
            tools: {
              fingerprint: "fixture",
              disabledSkills: [],
              servers: [
                {
                  name: "docs",
                  transport: {
                    type: "http" as const,
                    url: "https://fixture.invalid",
                    headers: [{ name: "Authorization", value: "fixture-secret", sensitive: false }],
                  },
                },
              ],
            },
          };
          const file = yield* writePiMcpFile(session);
          assert.isDefined(file);
          assert.equal((yield* fs.stat(file!)).mode & 0o777, 0o600);
          assert.include(yield* fs.readFileString(file!), "fixture-secret");
          const launch = buildPiRpcLaunch({
            launchArgs: [],
            environment: { SSHC_APP_SESSION_MCP: "stale" },
            mcpSession: session,
            extensionPath: "/fixture/extension",
            userMcpFile: file,
          });
          assert.equal(launch.env.SSHC_APP_SESSION_MCP_FILE, file);
          assert.isUndefined(launch.env.SSHC_APP_SESSION_MCP);
          assert.isFalse(
            Object.values(launch.env).some((value) => value?.includes("fixture-secret")),
          );
          return file!;
        }),
      );
      assert.isFalse(yield* fs.exists(path));
    }).pipe(Effect.provide(NodeServices.layer)),
  );
  it("always adds the permission bridge and configures MCP when available", () => {
    const resolvedArgs = resolvePiLaunchArgs(
      "--extension=/home/user/.pi/agent/extensions/demo.ts --session-dir=/tmp/pi-sessions --provider=anthropic --model=claude-sonnet --tools='' --name=-review --extension-flag=kept",
    );
    assert.isTrue(resolvedArgs.ok);
    if (!resolvedArgs.ok) return;
    const launch = buildPiRpcLaunch({
      launchArgs: resolvedArgs.args,
      environment: { PATH: "/usr/bin" },
      mcpSession,
      extensionPath: "/tmp/cache/pi-t3-mcp-extension.ts",
      runtimeMode: "approval-required",
    });
    assert.deepEqual(launch.args, [
      "--mode",
      "rpc",
      "--extension",
      "/home/user/.pi/agent/extensions/demo.ts",
      "--session-dir",
      "/tmp/pi-sessions",
      "--provider",
      "anthropic",
      "--model",
      "claude-sonnet",
      "--tools",
      "",
      "--name",
      "-review",
      "--extension-flag=kept",
      "--extension",
      "/tmp/cache/pi-t3-mcp-extension.ts",
    ]);
    assert.notInclude(launch.args, "--no-extensions");
    assert.equal(launch.env[T3_MCP_URL_ENV], "http://127.0.0.1:43123/mcp");
    assert.equal(launch.env[T3_MCP_BEARER_ENV], "secret-pi-token");
    assert.equal(launch.env[T3_PI_RUNTIME_MODE_ENV], "approval-required");
    assert.equal(launch.env[T3_PI_MCP_EXTENSION_PATH_ENV], "/tmp/cache/pi-t3-mcp-extension.ts");

    const permissionOnly = buildPiRpcLaunch({
      launchArgs: [],
      environment: {
        [T3_MCP_URL_ENV]: "http://127.0.0.1:9999/stale",
        [T3_MCP_BEARER_ENV]: "stale-token",
        [T3_PI_MCP_EXTENSION_PATH_ENV]: "/stale/extension.ts",
      },
      mcpSession: undefined,
      extensionPath: "/tmp/cache/pi-t3-mcp-extension.ts",
      runtimeMode: "auto-accept-edits",
    });
    assert.deepEqual(permissionOnly.args, [
      "--mode",
      "rpc",
      "--extension",
      "/tmp/cache/pi-t3-mcp-extension.ts",
    ]);
    assert.isFalse(permissionOnly.hasT3Mcp);
    assert.isUndefined(permissionOnly.env[T3_MCP_URL_ENV]);
    assert.isUndefined(permissionOnly.env[T3_MCP_BEARER_ENV]);
    assert.equal(permissionOnly.env[T3_PI_RUNTIME_MODE_ENV], "auto-accept-edits");
    assert.equal(
      permissionOnly.env[T3_PI_MCP_EXTENSION_PATH_ENV],
      "/tmp/cache/pi-t3-mcp-extension.ts",
    );
  });

  it("falls back to Pi's first supported mode for legacy auto threads", () => {
    const launch = buildPiRpcLaunch({
      launchArgs: [],
      environment: {},
      mcpSession: undefined,
      extensionPath: "/tmp/cache/pi-t3-mcp-extension.ts",
      runtimeMode: "auto",
    });

    assert.equal(launch.env[T3_PI_RUNTIME_MODE_ENV], "approval-required");
  });

  it("passes a persisted Pi session as a single path and keeps the permission extension", () => {
    const sessionPath = "/fake/work space/chat.jsonl";
    const extensionPath = "/tmp/cache/pi-t3-mcp-extension.ts";
    const { args } = buildPiRpcLaunch({
      sessionPath,
      launchArgs: [],
      environment: {},
      mcpSession: undefined,
      extensionPath,
    });
    assert.deepEqual(args, [
      "--mode",
      "rpc",
      "--session",
      sessionPath,
      "--extension",
      extensionPath,
    ]);
  });

  it("forces tools and user extensions off for unattended text generation", () => {
    const launch = buildPiRpcLaunch({
      launchArgs: [
        "--tools",
        "read,write",
        "--extension",
        "/home/user/.pi/agent/extensions/demo.ts",
        "--extension=./second.ts",
        "--provider",
        "anthropic",
      ],
      environment: {},
      mcpSession,
      extensionPath: "/tmp/cache/pi-t3-mcp-extension.ts",
      sessionPath: "/fake/persisted.jsonl",
      ephemeral: true,
      disableExtensions: true,
      disableTools: true,
    });
    assert.deepEqual(launch.args, [
      "--mode",
      "rpc",
      "--no-session",
      "--provider",
      "anthropic",
      "--no-extensions",
      "--no-tools",
    ]);
    assert.isFalse(launch.hasT3Mcp);
    assert.deepInclude(resolvePiLaunchArgs("--mode text"), {
      ok: false,
      message: "Pi launch argument '--mode' is controlled by SSHCode and cannot be overridden.",
    });
    assert.deepInclude(resolvePiLaunchArgs("--session old.jsonl"), { ok: false });
    assert.deepInclude(resolvePiLaunchArgs("prompt pi immediately"), { ok: false });
    assert.deepInclude(resolvePiLaunchArgs("--plan @instructions.md"), { ok: false });
  });

  it("rejects a positional prompt after --no-mcp, which takes no value", () => {
    assert.deepInclude(resolvePiLaunchArgs("--no-mcp 'fix the bug'"), {
      ok: false,
      message: "Pi launch arguments cannot include positional prompt 'fix the bug'.",
    });
    assert.deepEqual(resolvePiLaunchArgs("--no-mcp"), { ok: true, args: ["--no-mcp"] });
  });

  it("rejects --provider without --model, which Pi 1.0 refuses at startup", () => {
    const rejection = {
      ok: false,
      message: "Pi launch argument '--provider' requires '--model'.",
    };
    assert.deepInclude(resolvePiLaunchArgs("--provider openrouter"), rejection);
    assert.deepInclude(resolvePiLaunchArgs("--provider=openrouter --models gpt-6"), rejection);
    assert.isTrue(resolvePiLaunchArgs("--provider openrouter --model=deepseek/v4").ok);
    assert.isTrue(resolvePiLaunchArgs("--model deepseek/v4").ok);
  });

  it.effect("materializes the MCP bridge with namespaced tool registration", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const cacheDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-pi-extensions-" });
      const mcpDest = yield* materializePiT3McpExtension(cacheDir);
      assert.isTrue(mcpDest.endsWith(PI_T3_MCP_EXTENSION_FILENAME));
      const mcpSource = yield* fs.readFileString(mcpDest);
      assert.include(mcpSource, "export default async function t3McpExtension");
      assert.include(mcpSource, "before_agent_start");
      assert.include(mcpSource, 'pi.on("tool_call"');
      assert.include(mcpSource, "Allow ${event.toolName}?");
      assert.include(mcpSource, '"mcp-protocol-version"');
      assert.include(mcpSource, '"tools/call"');
      assert.include(mcpSource, "mcp__t3-code__");
      assert.include(mcpSource, "mcp__t3_code__");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});

describe("Step Code launch policy", () => {
  it("leaves Full access to the native preset, forwards env policy to subagents, and maps apply_patch as an edit", () => {
    const build = (
      runtimeMode: "full-access" | "auto" | "auto-accept-edits" | "approval-required",
    ) =>
      buildPiRpcLaunch({
        flavor: STEP_CODE_FLAVOR,
        launchArgs: [],
        environment: {
          STEP_APPROVAL_MODE: "confirm",
          STEP_PERMISSION_MODE: "strict",
          STEP_NONINTERACTIVE_APPROVAL: "deny",
        },
        mcpSession,
        extensionPath: "/tmp/cache/pi-t3-mcp-extension.ts",
        runtimeMode,
      });
    const full = build("full-access");
    assert.equal(full.env.STEP_PERMISSION_PRESET, "full-access");
    assert.isUndefined(full.env.STEP_APPROVAL_MODE);
    assert.isUndefined(full.env.STEP_PERMISSION_MODE);
    assert.isUndefined(full.env.STEP_NONINTERACTIVE_APPROVAL);
    assert.equal(full.env.STEP_NON_INTERACTIVE_APPROVAL, "allow");
    assert.equal(full.env.STEP_NON_INTERACTIVE_DENIAL, "continue");
    assert.notInclude(full.args, "--approval-mode");

    const edits = build("auto-accept-edits");
    assert.equal(edits.env.STEP_PERMISSION_PRESET, "ask");
    assert.equal(edits.env.STEP_APPROVAL_MODE, "confirm");
    assert.equal(edits.env.STEP_NON_INTERACTIVE_APPROVAL, "deny");
    assert.equal(edits.env.STEP_NON_INTERACTIVE_DENIAL, "continue");
    assert.includeMembers(
      [...edits.args],
      ["confirm", "write_file=allow", "edit_file=allow", "apply_patch=allow"],
    );

    const supervised = build("approval-required");
    assert.equal(supervised.env.STEP_PERMISSION_PRESET, "ask");
    assert.equal(supervised.env.STEP_APPROVAL_MODE, "confirm");
    assert.equal(supervised.env.STEP_NON_INTERACTIVE_APPROVAL, "deny");
    assert.equal(supervised.env.STEP_NON_INTERACTIVE_DENIAL, "continue");
    assert.notInclude(supervised.args, "write_file=allow");
    assert.notInclude(supervised.args, "apply_patch=allow");
    assert.include(supervised.args, "confirm");

    const auto = build("auto");
    assert.equal(auto.env.STEP_PERMISSION_PRESET, "approve-for-me");
    assert.equal(auto.env.STEP_APPROVAL_MODE, "auto");
    assert.equal(auto.env.STEP_NON_INTERACTIVE_APPROVAL, "allow");
    assert.equal(auto.env.STEP_NON_INTERACTIVE_DENIAL, "continue");
    assert.include(auto.args, "auto");
  });

  it("keeps Step's saved settings, even when the parent had Full access", () => {
    const environment = {
      STEP_CODING_AGENT_DIR: "/profiles/step/agent",
      STEPCODE_AUTH_PATH: "/profiles/auth.json",
      STEP_PERMISSION_PRESET: "full-access",
      STEP_NON_INTERACTIVE_APPROVAL: "allow",
    };
    for (const runtimeMode of [
      "approval-required",
      "auto-accept-edits",
      "auto",
      undefined,
    ] as const) {
      const { env } = buildPiRpcLaunch({
        flavor: STEP_CODE_FLAVOR,
        launchArgs: [],
        environment,
        mcpSession,
        extensionPath: undefined,
        ...(runtimeMode ? { runtimeMode } : {}),
      });
      assert.equal(env.STEP_CODING_AGENT_DIR, environment.STEP_CODING_AGENT_DIR);
      assert.equal(env.STEPCODE_AUTH_PATH, environment.STEPCODE_AUTH_PATH);
      assert.equal(env.STEP_PERMISSION_PRESET, runtimeMode === "auto" ? "approve-for-me" : "ask");
      if (runtimeMode !== "auto") assert.equal(env.STEP_NON_INTERACTIVE_APPROVAL, "deny");
    }
  });
});
