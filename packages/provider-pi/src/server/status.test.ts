import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";

import { checkPiProviderStatus, MINIMUM_PI_VERSION } from "./status.ts";

const encoder = new TextEncoder();
const decodeRpcRequest = Schema.decodeSync(
  Schema.fromJsonString(Schema.Struct({ id: Schema.String, type: Schema.String })),
);
const encodeJsonLine = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

function processHandle(input: {
  readonly stdout?: string;
  readonly stderr?: string;
  readonly exitCode?: number;
  /** Holds stdout and the exit back until it completes, like a CLI slow to answer. */
  readonly answered?: Effect.Effect<void>;
}) {
  const answered = input.answered ?? Effect.void;
  const bytes = (value: string | undefined) =>
    value === undefined || value.length === 0
      ? Stream.empty
      : Stream.succeed(encoder.encode(value));
  return ChildProcessSpawner.makeHandle({
    pid: ChildProcessSpawner.ProcessId(900_000_001),
    exitCode: Effect.as(answered, ChildProcessSpawner.ExitCode(input.exitCode ?? 0)),
    isRunning: Effect.succeed(false),
    kill: () => Effect.void,
    unref: Effect.succeed(Effect.void),
    stdin: Sink.drain,
    stdout: Stream.unwrap(Effect.as(answered, bytes(input.stdout))),
    stderr: bytes(input.stderr),
    all: Stream.empty,
    getInputFd: () => Sink.drain,
    getOutputFd: () => Stream.empty,
  });
}

function piProbeSpawner(version: string) {
  return ChildProcessSpawner.make((command) => {
    const args = ChildProcess.isStandardCommand(command) ? command.args : [];
    return Effect.succeed(
      args.includes("--version")
        ? processHandle({ stdout: `pi ${version}\n` })
        : processHandle({ stderr: "RPC startup failed", exitCode: 1 }),
    );
  });
}

const STARTUP_DIALOG = `${encodeJsonLine({
  type: "extension_ui_request",
  id: "ui-1",
  method: "select",
  title: "Allow project MCP server “github”?",
  options: ["Don't allow", "Allow"],
})}\n`;

const piDiscoverySpawner = (
  inventory: unknown,
  options: {
    /** Without `--no-approve`, print a project-trust dialog and exit 0 as Pi 1.x does. */
    readonly startupDialog?: boolean;
    /** What `--no-approve` lists once project-local extensions are skipped. */
    readonly declinedProjectInventory?: unknown;
  } = {},
) =>
  Effect.gen(function* () {
    let listed = inventory;
    const stdout = yield* Queue.unbounded<Uint8Array, Cause.Done>();
    let stdinBuffer = "";
    const stdin = Sink.forEach((chunk: Uint8Array) =>
      Effect.gen(function* () {
        stdinBuffer += new TextDecoder().decode(chunk);
        while (true) {
          const newline = stdinBuffer.indexOf("\n");
          if (newline === -1) return;
          const line = stdinBuffer.slice(0, newline);
          stdinBuffer = stdinBuffer.slice(newline + 1);
          if (line.length === 0) continue;
          const request = decodeRpcRequest(line);
          const data =
            request.type === "get_available_models"
              ? listed
              : request.type === "get_commands"
                ? { commands: [] }
                : {};
          yield* Queue.offer(
            stdout,
            encoder.encode(
              `${encodeJsonLine({ type: "response", id: request.id, command: request.type, success: true, data })}\n`,
            ),
          );
        }
      }),
    );
    return ChildProcessSpawner.make((command) => {
      const args = ChildProcess.isStandardCommand(command) ? command.args : [];
      if (
        options.startupDialog === true &&
        !args.includes("--version") &&
        !args.includes("--no-approve")
      ) {
        return Effect.succeed(processHandle({ stdout: STARTUP_DIALOG }));
      }
      if (args.includes("--no-approve") && options.declinedProjectInventory !== undefined) {
        listed = options.declinedProjectInventory;
      }
      return Effect.succeed(
        args.includes("--version")
          ? processHandle({ stdout: "pi 0.84.3\n" })
          : ChildProcessSpawner.makeHandle({
              ...processHandle({}),
              exitCode: Effect.never,
              isRunning: Effect.succeed(true),
              stdin,
              stdout: Stream.fromQueue(stdout),
            }),
      );
    });
  });

const settings = {
  enabled: true,
  binaryPath: "pi",
  launchArgs: "",
  customModels: [],
} as const;

describe("PiProvider", () => {
  it.effect("requires the first published Pi version with entries and settlement hooks", () =>
    Effect.gen(function* () {
      const snapshot = yield* checkPiProviderStatus(settings).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, piProbeSpawner("0.80.3")),
      );
      assert.equal(snapshot.status, "error");
      assert.equal(snapshot.version, "0.80.3");
      assert.include(snapshot.message ?? "", `Pi ${MINIMUM_PI_VERSION} or newer`);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("keeps compatible Pi selectable when optional discovery fails", () =>
    Effect.gen(function* () {
      const snapshot = yield* checkPiProviderStatus(settings).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, piProbeSpawner("0.84.3")),
      );
      assert.equal(snapshot.status, "ready");
      assert.equal(snapshot.auth.status, "unknown");
      assert.deepEqual(
        snapshot.models.map((model) => model.slug),
        ["default"],
      );
      assert.include(snapshot.message ?? "", "could not refresh its models and commands");
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect.each([
    { launchArgs: "", startupDialog: true, models: ["default", "anthropic/claude-opus"] },
    { launchArgs: "--approve", startupDialog: true, models: ["default"] },
    {
      launchArgs: "",
      startupDialog: false,
      models: ["default", "anthropic/claude-opus", "project/local-model"],
    },
  ])(
    "keeps project trust unless a startup dialog blocks discovery (dialog: $startupDialog, launch args '$launchArgs')",
    (row) =>
      Effect.gen(function* () {
        const spawner = yield* piDiscoverySpawner(
          {
            models: [
              { provider: "anthropic", id: "claude-opus" },
              { provider: "project", id: "local-model" },
            ],
          },
          {
            startupDialog: row.startupDialog,
            declinedProjectInventory: { models: [{ provider: "anthropic", id: "claude-opus" }] },
          },
        );
        const snapshot = yield* checkPiProviderStatus({
          ...settings,
          launchArgs: row.launchArgs,
        }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));
        assert.deepEqual(
          snapshot.models.map((model) => model.slug),
          row.models,
        );
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("names the extension that keeps Pi from starting", () =>
    Effect.gen(function* () {
      const spawner = ChildProcessSpawner.make((command) =>
        Effect.succeed(
          ChildProcess.isStandardCommand(command) && command.args.includes("--version")
            ? processHandle({ stdout: "pi 0.84.3\n" })
            : processHandle({
                exitCode: 1,
                stderr:
                  'Error: Failed to load extension "/home/me/.pi/agent/extensions/mine.ts": Failed to load extension: Cannot find module \'no-such-module\'\nRequire stack:\n- /home/me/.pi/agent/extensions/mine.ts\nHint: Start without extensions using "pi -ne".\n',
              }),
        ),
      );
      const snapshot = yield* checkPiProviderStatus(settings).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      );
      assert.equal(snapshot.status, "warning");
      assert.equal(
        snapshot.message,
        "Pi cannot start: its extension “mine” did not load: Cannot find module 'no-such-module'.",
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("reports only the models returned by successful Pi discovery", () =>
    Effect.gen(function* () {
      const spawner = yield* piDiscoverySpawner({
        models: [{ provider: "anthropic", id: "claude-sonnet-4" }],
      });
      const snapshot = yield* checkPiProviderStatus(settings).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      );
      assert.equal(snapshot.status, "ready");
      assert.equal(snapshot.auth.status, "authenticated");
      assert.deepEqual(
        snapshot.models.map((model) => model.slug),
        ["default", "anthropic/claude-sonnet-4"],
      );
      assert.equal(snapshot.models[1]?.subProvider, "anthropic");
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("names Step models for people when the CLI reports their ids as names", () =>
    Effect.gen(function* () {
      const spawner = yield* piDiscoverySpawner({
        models: [
          { provider: "step", id: "step-5", name: "step-5" },
          { provider: "step", id: "step-3.5-flash-2603" },
          { provider: "step", id: "step-5-preview", name: "Step Five Preview" },
          { provider: "anthropic", id: "claude-sonnet-4" },
        ],
      });
      const snapshot = yield* checkPiProviderStatus(settings).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      );
      assert.deepEqual(
        snapshot.models.slice(1).map((model) => model.name),
        ["Step 5", "Step 3.5 Flash 2603", "Step Five Preview", "anthropic/claude-sonnet-4"],
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect.each([
    {
      label: "answers after 6 s",
      versionDelay: "6 seconds",
      status: "ready",
      version: "0.84.3",
      message: "could not refresh its models and commands",
      probesAfterVersion: true,
    },
    {
      label: "never answers",
      versionDelay: "Infinity",
      status: "error",
      version: null,
      message: "Pi is installed, but `pi --version` took too long to answer.",
      probesAfterVersion: false,
    },
  ] as const)("gives `pi --version` 10 s when it $label", (row) =>
    Effect.gen(function* () {
      const spawned: Array<string> = [];
      const spawner = ChildProcessSpawner.make((command) => {
        const args = ChildProcess.isStandardCommand(command) ? command.args : [];
        spawned.push(args.join(" "));
        return Effect.succeed(
          args.includes("--version")
            ? processHandle({ stdout: "pi 0.84.3\n", answered: Effect.sleep(row.versionDelay) })
            : processHandle({ stderr: "RPC startup failed", exitCode: 1 }),
        );
      });
      const fiber = yield* checkPiProviderStatus(settings).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.forkChild,
      );
      yield* TestClock.adjust("10 seconds");
      const snapshot = yield* Fiber.join(fiber);
      assert.equal(snapshot.status, row.status);
      assert.equal(snapshot.version, row.version);
      assert.include(snapshot.message ?? "", row.message);
      assert.equal(spawned.length > 1, row.probesAfterVersion);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("reports a known unauthenticated inventory when Pi returns no usable models", () =>
    Effect.gen(function* () {
      const spawner = yield* piDiscoverySpawner({ models: [] });
      const snapshot = yield* checkPiProviderStatus(settings).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      );
      assert.equal(snapshot.status, "warning");
      assert.equal(snapshot.auth.status, "unauthenticated");
      assert.deepEqual(
        snapshot.models.map((model) => model.slug),
        ["default"],
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect.each([
    ["missing models", {}],
    ["non-array models", { models: {} }],
    ["missing model provider", { models: [{ id: "claude-sonnet-4" }] }],
    ["missing model id", { models: [{ provider: "anthropic" }] }],
    ["empty model provider", { models: [{ provider: "", id: "claude-sonnet-4" }] }],
    ["empty model id", { models: [{ provider: "anthropic", id: "" }] }],
    [
      "mixed valid and invalid models",
      { models: [{ provider: "anthropic", id: "claude-sonnet-4" }, { provider: "openrouter" }] },
    ],
  ] as const)("reports unknown authentication when Pi discovery returns %s", (_label, inventory) =>
    Effect.gen(function* () {
      const spawner = yield* piDiscoverySpawner(inventory);
      const snapshot = yield* checkPiProviderStatus(settings).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      );
      assert.equal(snapshot.status, "ready");
      assert.equal(snapshot.auth.status, "unknown");
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});
