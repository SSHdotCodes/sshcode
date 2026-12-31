import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { vi } from "vite-plus/test";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Path from "effect/Path";
import * as HostProcess from "@t3tools/shared/HostProcess";

import { mergeProviderInstanceEnvironment } from "./instanceEnvironment.ts";

describe("mergeProviderInstanceEnvironment", () => {
  it.effect("does not let extendEnv restore a server credential at the process boundary", () =>
    Effect.gen(function* () {
      vi.stubEnv("T3CODE_DEV_AUTH_TOKEN", undefined);
      const env = yield* mergeProviderInstanceEnvironment(undefined, {});
      vi.stubEnv("T3CODE_DEV_AUTH_TOKEN", "test-administrative-token");
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const output = yield* spawner.string(
        ChildProcess.make(
          process.execPath,
          ["-e", "process.stdout.write(String(process.env.T3CODE_DEV_AUTH_TOKEN === undefined))"],
          { env, extendEnv: true },
        ),
      );
      expect(output).toBe("true");
    }).pipe(
      Effect.ensuring(Effect.sync(() => vi.unstubAllEnvs())),
      Effect.scoped,
      Effect.provide(NodeServices.layer),
    ),
  );
  it.effect("gives the provider its chat tools without the live server configuration", () =>
    Effect.gen(function* () {
      const server = [
        "T3CODE_TRACE_FILE",
        "T3CODE_OTLP_HEADERS",
        "T3CODE_RELAY_CONNECTOR_ENV_FILE",
        "T3CODE_RELAY_CONNECTOR_UNIT",
        "T3CODE_HOME",
        "T3CODE_PORT",
        "T3CODE_AUTO_BOOTSTRAP_PROJECT_FROM_CWD",
        "T3CODE_RESTART_JOBS",
      ];
      const tools = [
        "T3CODE_THREAD_ID",
        "T3CODE_CLI_PATH",
        "TMPDIR",
        "TEMP",
        "TMP",
        "T3CODE_CHAT_TEMP_ROOT",
        "T3CODE_CODEX_APP_SERVER",
      ];
      for (const key of server) vi.stubEnv(key, "server");
      const env = yield* mergeProviderInstanceEnvironment(
        undefined,
        Object.fromEntries(tools.map((key) => [key, "chat"])),
      );
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const output = yield* spawner.string(
        ChildProcess.make(
          process.execPath,
          [
            "-e",
            "process.stdout.write(JSON.stringify(process.argv.slice(1).map(k => process.env[k] ?? null)))",
            ...server,
            ...tools,
          ],
          { env, extendEnv: true },
        ),
      );
      expect(JSON.parse(output)).toEqual([...server.map(() => null), ...tools.map(() => "chat")]);
    }).pipe(
      Effect.ensuring(Effect.sync(() => vi.unstubAllEnvs())),
      Effect.scoped,
      Effect.provide(NodeServices.layer),
    ),
  );
  it.effect("strips server credentials from inherited and configured environments", () =>
    Effect.gen(function* () {
      const base = {
        T3CODE_DEV_AUTH_TOKEN: "admin",
        T3CODE_RELAY_CLIENT_OTLP_TRACES_TOKEN: "relay",
        T3_SERVICE_LAUNCHER_CONTEXT: "{}",
        PATH: "/bin",
        OPENAI_API_KEY: "provider",
      };
      for (const overrides of [
        undefined,
        [{ name: "T3CODE_DEV_AUTH_TOKEN", value: "override", sensitive: true }],
      ]) {
        const env = yield* mergeProviderInstanceEnvironment(overrides, base);
        expect(env.T3CODE_DEV_AUTH_TOKEN).toBeUndefined();
        expect(env.T3CODE_RELAY_CLIENT_OTLP_TRACES_TOKEN).toBeUndefined();
        expect(env.T3_SERVICE_LAUNCHER_CONTEXT).toBeUndefined();
        expect(env.PATH).toBe("/bin");
        expect(env.OPENAI_API_KEY).toBe("provider");
        // Effect's spawn merge spreads explicit undefined values over process.env.
        expect({ ...base, ...env }.T3CODE_DEV_AUTH_TOKEN).toBeUndefined();
      }
      expect(base.T3CODE_DEV_AUTH_TOKEN).toBe("admin");
    }),
  );
  it.effect.each([
    { value: "~/.account", tail: ".account" },
    { value: "~\\.account\\work", tail: ".account\\work" },
  ])("expands configured provider homes set to $value", ({ value, tail }) =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const baseEnv = {
        CODEX_HOME: "~/.inherited-codex",
        CLAUDE_CONFIG_DIR: "~/.inherited-claude",
        GROK_HOME: "~/.inherited-grok",
      };
      const environment = yield* mergeProviderInstanceEnvironment(
        [
          { name: "CODEX_HOME", value, sensitive: false },
          { name: "CLAUDE_CONFIG_DIR", value, sensitive: false },
          { name: "GROK_HOME", value, sensitive: false },
          { name: "CUSTOM_VALUE", value, sensitive: false },
        ],
        baseEnv,
      );

      expect(environment).toEqual({
        CODEX_HOME: path.join("/home/ada", tail),
        CLAUDE_CONFIG_DIR: path.join("/home/ada", tail),
        GROK_HOME: path.join("/home/ada", tail),
        CUSTOM_VALUE: value,
      });
      expect(baseEnv).toEqual({
        CODEX_HOME: "~/.inherited-codex",
        CLAUDE_CONFIG_DIR: "~/.inherited-claude",
        GROK_HOME: "~/.inherited-grok",
      });
    }).pipe(
      Effect.provideService(HostProcess.HomeDirectory, "/home/ada"),
      Effect.provide(NodeServices.layer),
    ),
  );

  it.effect("leaves inherited provider homes unchanged", () =>
    Effect.gen(function* () {
      const baseEnv = { CODEX_HOME: "~/.codex", CLAUDE_CONFIG_DIR: "~\\.claude" };

      expect(
        yield* mergeProviderInstanceEnvironment(
          [{ name: "CUSTOM_VALUE", value: "~/.custom", sensitive: false }],
          baseEnv,
        ),
      ).toEqual({ ...baseEnv, CUSTOM_VALUE: "~/.custom" });
    }),
  );

  it.effect("overrides inherited environment values and preserves empty strings", () =>
    Effect.gen(function* () {
      expect(
        yield* mergeProviderInstanceEnvironment(
          [
            { name: "OPENROUTER_API_KEY", value: "sk-or-test", sensitive: true },
            { name: "ANTHROPIC_API_KEY", value: "", sensitive: false },
          ],
          { ANTHROPIC_API_KEY: "inherited", PATH: "/bin" },
        ),
      ).toMatchObject({
        OPENROUTER_API_KEY: "sk-or-test",
        ANTHROPIC_API_KEY: "",
        PATH: "/bin",
      });
    }),
  );
});
