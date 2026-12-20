import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  DEFAULT_PROVIDER_HEALTH_REFRESH_INTERVAL,
  DEFAULT_SERVER_SETTINGS,
  ProviderInstanceId,
} from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as HttpClient from "effect/http/HttpClient";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ProviderLatestVersions from "@t3tools/provider-core/server/ProviderLatestVersions";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import { PROVIDER_STAT_CACHE_MAX_AGE_MS } from "@t3tools/provider-core/server/snapshotProbe";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as TestProviderHost from "@t3tools/provider-testing/TestProviderHost";
import type { PiSettings } from "../settings.ts";
import { PiDriver } from "./driver.ts";

const layerTest = Layer.mergeAll(
  TestProviderHost.layer({
    cwd: "/machine",
    settings: { ...DEFAULT_SERVER_SETTINGS, enableProviderUpdateChecks: false },
    runBackgroundWork: false,
  }),
  IdAllocator.layer,
  McpProviderSessions.layer,
  ProviderLatestVersions.layer,
  Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make(() => Effect.die("Unexpected HTTP")),
  ),
).pipe(Layer.provideMerge(NodeServices.layer));

const decodeRequest = Schema.decodeSync(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
);
const encoder = new TextEncoder();
const personalSkill = {
  name: "skill:personal",
  source: "skill",
  sourceInfo: { scope: "user", path: "/home/.pi/agent/skills/personal/SKILL.md" },
};

// Respond through the real stdio transport, with a distinct command catalog for each cwd.
const makePiSpawner = Effect.fnUntraced(function* (
  discovery: { readonly state?: unknown; readonly models?: ReadonlyArray<unknown> } = {},
) {
  const pendingCommand = yield* Deferred.make<void>();
  const launches: Array<ChildProcess.StandardCommand> = [];
  const spawner = ChildProcessSpawner.make((command) =>
    Effect.gen(function* () {
      assert.isTrue(ChildProcess.isStandardCommand(command));
      if (!ChildProcess.isStandardCommand(command)) return yield* Effect.die("Unexpected pipeline");
      launches.push(command);
      const version = command.args.includes("--version");
      const stdout = yield* Queue.unbounded<Uint8Array>();
      const cwd = command.options.cwd;
      return ChildProcessSpawner.makeHandle({
        // Outside the valid PID range, so transport cleanup cannot signal a real process.
        pid: ChildProcessSpawner.ProcessId(999_999_999),
        exitCode: version ? Effect.succeed(ChildProcessSpawner.ExitCode(0)) : Effect.never,
        isRunning: Effect.succeed(!version),
        kill: () => Effect.void,
        unref: Effect.succeed(Effect.void),
        stdin: Sink.forEach((chunk: Uint8Array) => {
          const request = decodeRequest(new TextDecoder().decode(chunk).trim());
          if (cwd === "/pending" && request.type === "get_commands") {
            return Deferred.succeed(pendingCommand, undefined).pipe(Effect.asVoid);
          }
          const failed = cwd === "/failed" && request.type === "get_commands";
          const data =
            request.type === "get_commands"
              ? {
                  commands: [
                    personalSkill,
                    ...(cwd?.endsWith("/pi-status-probe")
                      ? []
                      : [
                          {
                            name: `skill:${cwd?.slice(1)}`,
                            source: "skill",
                            sourceInfo: {
                              scope: "project",
                              path: `${cwd}/.agents/skills/SKILL.md`,
                            },
                          },
                          { name: `prompt-${cwd?.slice(1)}`, source: "prompt" },
                        ]),
                  ],
                }
              : request.type === "get_available_models"
                ? { models: discovery.models ?? [{ provider: "test", id: "model" }] }
                : request.type === "get_state"
                  ? (discovery.state ?? {})
                  : {};
          return Queue.offer(
            stdout,
            encoder.encode(
              `${JSON.stringify({ type: "response", id: request.id, success: !failed, data, ...(failed ? { error: "commands unavailable" } : {}) })}\n`,
            ),
          ).pipe(Effect.asVoid);
        }),
        stdout: version ? Stream.succeed(encoder.encode("pi 1.0.2\n")) : Stream.fromQueue(stdout),
        stderr: Stream.empty,
        all: Stream.empty,
        getInputFd: () => Sink.drain,
        getOutputFd: () => Stream.empty,
      });
    }),
  );
  return { spawner, launches, pendingCommand };
});

const create = (config: Partial<PiSettings> = {}, enabled = true) =>
  PiDriver.create({
    instanceId: ProviderInstanceId.make("pi-workspace-test"),
    displayName: "My Pi",
    accentColor: "#abcdef",
    environment: [{ name: "PI_CODING_AGENT_DIR", value: "/isolated-pi", sensitive: false }],
    enabled,
    config: { ...PiDriver.defaultConfig(), binaryPath: "custom-pi", ...config },
  });

it.layer(layerTest)("PiDriver workspace discovery", (it) => {
  it.effect("keeps each workspace's skills and commands separate from the machine catalog", () =>
    Effect.gen(function* () {
      const { spawner, launches } = yield* makePiSpawner();
      const instance = yield* create({ launchArgs: '--approve --skill "extra skill"' }).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      );
      yield* instance.snapshot.refresh;
      assert.isDefined(instance.snapshotForCwd);
      const [first, second] = yield* Effect.all(
        [instance.snapshotForCwd!("/first"), instance.snapshotForCwd!("/second")],
        { concurrency: "unbounded" },
      );
      assert.deepEqual(
        first.skills.map((skill) => skill.name),
        ["personal", "first"],
      );
      assert.deepEqual(
        second.skills.map((skill) => skill.name),
        ["personal", "second"],
      );
      assert.deepEqual(
        first.slashCommands.map((command) => command.name),
        ["compact", "prompt-first"],
      );
      const machine = yield* instance.snapshot.getSnapshot;
      assert.deepEqual(
        machine.skills.map((skill) => skill.name),
        ["personal"],
      );
      assert.deepEqual(
        machine.slashCommands.map((command) => command.name),
        ["compact"],
      );
      assert.equal(first.instanceId, instance.instanceId);
      assert.equal(first.displayName, "My Pi");
      assert.equal(first.accentColor, "#abcdef");
      assert.deepEqual(first.models, machine.models);
      assert.isFalse(launches.some((launch) => launch.options.cwd === "/machine"));
      assert.isTrue(launches.some((launch) => launch.options.cwd?.endsWith("/pi-status-probe")));
      const workspaceLaunch = launches.find((launch) => launch.options.cwd === "/first");
      assert.isDefined(workspaceLaunch);
      assert.equal(workspaceLaunch!.command, "custom-pi");
      assert.includeMembers(
        [...workspaceLaunch!.args],
        ["--approve", "--skill", "extra skill", "--no-session"],
      );
      assert.equal(workspaceLaunch!.options.env?.PI_CODING_AGENT_DIR, "/isolated-pi");
    }).pipe(Effect.scoped),
  );

  it.effect("does not run a disabled provider's workspace probe", () =>
    Effect.gen(function* () {
      const instance = yield* create({}, false).pipe(
        Effect.provideService(
          ChildProcessSpawner.ChildProcessSpawner,
          ChildProcessSpawner.make(() => Effect.die("Disabled Pi must not spawn")),
        ),
      );
      assert.isDefined(instance.snapshotForCwd);
      const workspace = yield* instance.snapshotForCwd!("/first");
      assert.isFalse(workspace.enabled);
      assert.deepEqual(workspace.skills, []);
    }).pipe(Effect.scoped),
  );

  it.effect.each([true, false])(
    "limits discovered thinking defaults to the known active model, known=%s",
    (known) =>
      Effect.gen(function* () {
        const { spawner } = yield* makePiSpawner({
          state: {
            thinkingLevel: "high",
            ...(known ? { model: { provider: "test", id: "model" } } : {}),
          },
          models: [
            { provider: "test", id: "model", reasoning: true },
            { provider: "other", id: "model", reasoning: true },
            { provider: "test", id: "other", reasoning: true },
          ],
        });
        const instance = yield* create().pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        );
        yield* instance.snapshot.refresh;
        const snapshot = yield* instance.snapshot.getSnapshot;
        assert.deepEqual(
          snapshot.models.map((model) => [
            model.slug,
            (model.capabilities?.optionDescriptors ?? []).flatMap((descriptor) =>
              descriptor.type === "select"
                ? descriptor.options.filter((option) => option.isDefault).map((option) => option.id)
                : [],
            ),
          ]),
          [
            ["default", []],
            ["test/model", known ? ["high"] : []],
            ["other/model", []],
            ["test/other", []],
          ],
        );
      }).pipe(Effect.scoped),
  );

  it.effect("lists a model added to models.json at the next file check", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "pi-models-" });
      const dir = `${root}/agent `;
      yield* fs.makeDirectory(dir);
      const file = `${dir}/models.json`;
      yield* fs.writeFileString(file, "{}");
      const models: Array<unknown> = [{ provider: "test", id: "model" }];
      const { spawner } = yield* makePiSpawner({ models });
      const instance = yield* PiDriver.create({
        instanceId: ProviderInstanceId.make("pi-models-file-test"),
        displayName: "My Pi",
        accentColor: "#abcdef",
        environment: [{ name: "PI_CODING_AGENT_DIR", value: dir, sensitive: false }],
        enabled: true,
        config: { ...PiDriver.defaultConfig(), binaryPath: "custom-pi" },
      }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));
      yield* instance.snapshot.refresh;
      const slugs = instance.snapshot.getSnapshot.pipe(
        Effect.map((snapshot) => snapshot.models.map((model) => model.slug)),
      );
      assert.notInclude(yield* slugs, "test/added");
      // The file check and the refresh it starts do real file and process I/O, which the test
      // clock doesn't wait for: give each step real time to finish.
      const settle = Effect.sleep("50 millis").pipe(TestClock.withLive);
      yield* TestClock.adjust("30 seconds");
      // The check that just ran must read the old file, or it records the new one as unchanged.
      yield* settle;
      models.push({ provider: "test", id: "added" });
      yield* fs.writeFileString(file, JSON.stringify({ providers: { test: { models: [] } } }));
      yield* TestClock.adjust("30 seconds");
      for (let i = 0; i < 60 && !(yield* slugs).includes("test/added"); i++) yield* settle;
      assert.include(yield* slugs, "test/added");
    }).pipe(Effect.scoped),
  );

  it.effect(
    "fails command discovery instead of returning an empty successful workspace catalog",
    () =>
      Effect.gen(function* () {
        const { spawner } = yield* makePiSpawner();
        const instance = yield* create().pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        );
        yield* instance.snapshot.refresh;
        assert.isDefined(instance.snapshotForCwd);
        const error = yield* Effect.flip(instance.snapshotForCwd!("/failed"));
        assert.equal(error._tag, "ProviderDriverError");
        assert.equal(error.instanceId, instance.instanceId);
        assert.deepEqual(
          (yield* instance.snapshot.getSnapshot).skills.map((skill) => skill.name),
          ["personal"],
        );
      }).pipe(Effect.scoped),
  );

  it.effect("times out workspace discovery that needs interactive input", () =>
    Effect.gen(function* () {
      const { spawner, pendingCommand } = yield* makePiSpawner();
      const instance = yield* create().pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      );
      const probe = yield* instance.snapshotForCwd!("/pending").pipe(Effect.flip, Effect.forkChild);
      yield* Deferred.await(pendingCommand);
      yield* TestClock.adjust("15 seconds");
      const error = yield* Fiber.join(probe);
      assert.equal(error._tag, "ProviderDriverError");
      assert.include(error.detail, "workspace commands");
    }).pipe(Effect.scoped),
  );

  it.effect(
    "caches inventory across refreshes while binary and agent files are unchanged",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "pi-stat-cache-" });
        const agentDir = `${root}/agent`;
        const binaryPath = `${root}/pi`;
        yield* fs.makeDirectory(agentDir, { recursive: true });
        yield* fs.writeFileString(binaryPath, "#!/bin/sh\n");
        yield* fs.chmod(binaryPath, 0o755);
        yield* fs.writeFileString(`${agentDir}/models.json`, "{}");
        yield* fs.writeFileString(`${agentDir}/auth.json`, "{}");
        const { spawner, launches } = yield* makePiSpawner();
        const host = yield* ProviderHost.ProviderHost;
        const instance = yield* PiDriver.create({
          instanceId: ProviderInstanceId.make("pi-cache-test"),
          displayName: "My Pi",
          enabled: true,
          environment: [{ name: "PI_CODING_AGENT_DIR", value: agentDir, sensitive: false }],
          config: { ...PiDriver.defaultConfig(), binaryPath },
        }).pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
          Effect.provideService(ProviderHost.ProviderHost, {
            ...host,
            initialProbeReady: Effect.never,
            shouldRunBackgroundWork: () => Effect.succeed(true),
          }),
        );

        const initial = yield* instance.snapshot.refresh;
        assert.equal(initial.status, "ready");
        const afterFirst = launches.length;
        assert.equal(afterFirst, 2); // --version + --mode rpc

        // A refresh before max age reuses the stat cache.
        yield* TestClock.adjust(`${PROVIDER_STAT_CACHE_MAX_AGE_MS - 1_000} millis`);
        assert.equal(launches.length, afterFirst);
        yield* instance.snapshot.refresh;
        assert.equal(launches.length, afterFirst);

        // Editing auth.json invalidates the stat cache immediately.
        yield* fs.writeFileString(`${agentDir}/auth.json`, '{"updated":true}');
        yield* instance.snapshot.refresh;
        assert.equal(launches.length, afterFirst + 2);

        // Advancing past max age with unchanged files re-verifies once on refresh.
        yield* TestClock.adjust(`${PROVIDER_STAT_CACHE_MAX_AGE_MS} millis`);
        yield* instance.snapshot.refresh;
        assert.equal(launches.length, afterFirst + 4);
      }).pipe(Effect.scoped),
  );
  it.effect("re-probes a ready Pi on its periodic timer so an upgraded binary is noticed", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "pi-periodic-" });
      const agentDir = `${root}/agent`;
      const binaryPath = `${root}/pi`;
      yield* fs.makeDirectory(agentDir, { recursive: true });
      yield* fs.writeFileString(binaryPath, "#!/bin/sh\n");
      yield* fs.chmod(binaryPath, 0o755);
      const { spawner: baseSpawner, launches } = yield* makePiSpawner();
      const periodicProbe = yield* Deferred.make<void>();
      let armed = false;
      const spawner = ChildProcessSpawner.make((command) =>
        baseSpawner.spawn(command).pipe(
          Effect.tap(() => (armed ? Deferred.succeed(periodicProbe, undefined) : Effect.void)),
        ),
      );
      const host = yield* ProviderHost.ProviderHost;
      const instance = yield* PiDriver.create({
        instanceId: ProviderInstanceId.make("pi-periodic-test"),
        displayName: "My Pi",
        enabled: true,
        environment: [{ name: "PI_CODING_AGENT_DIR", value: agentDir, sensitive: false }],
        config: { ...PiDriver.defaultConfig(), binaryPath },
      }).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.provideService(ProviderHost.ProviderHost, {
          ...host,
          initialProbeReady: Effect.never,
          shouldRunBackgroundWork: () => Effect.succeed(true),
        }),
      );

      const initial = yield* instance.snapshot.refresh;
      assert.equal(initial.status, "ready");
      const afterFirst = launches.length;

      // The upgrade replaces the binary and touches none of the watched agent files.
      yield* fs.writeFileString(binaryPath, "#!/bin/sh\n# upgraded\n");
      armed = true;
      yield* TestClock.adjust(DEFAULT_PROVIDER_HEALTH_REFRESH_INTERVAL);
      // Real IO runs the probe, so wait on its launch rather than on the clock.
      yield* Deferred.await(periodicProbe).pipe(Effect.timeout("3 seconds"), TestClock.withLive);
      assert.isAbove(launches.length, afterFirst);
    }).pipe(Effect.scoped),
  );
  it.effect("re-probes after invalidateCaches even though nothing changed on disk", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "pi-invalidate-" });
      const agentDir = `${root}/agent`;
      const binaryPath = `${root}/pi`;
      yield* fs.makeDirectory(agentDir, { recursive: true });
      yield* fs.writeFileString(binaryPath, "#!/bin/sh\n");
      yield* fs.chmod(binaryPath, 0o755);
      const { spawner, launches } = yield* makePiSpawner();
      const host = yield* ProviderHost.ProviderHost;
      const instance = yield* PiDriver.create({
        instanceId: ProviderInstanceId.make("pi-invalidate-test"),
        displayName: "My Pi",
        enabled: true,
        environment: [{ name: "PI_CODING_AGENT_DIR", value: agentDir, sensitive: false }],
        config: { ...PiDriver.defaultConfig(), binaryPath },
      }).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.provideService(ProviderHost.ProviderHost, {
          ...host,
          initialProbeReady: Effect.never,
          shouldRunBackgroundWork: () => Effect.succeed(false),
        }),
      );

      yield* instance.snapshot.refresh;
      const afterFirst = launches.length;
      yield* instance.snapshot.refresh;
      assert.equal(launches.length, afterFirst);

      // Forced refreshes (model picker, a sign-in failure) call this before they refresh.
      assert.isDefined(instance.invalidateCaches);
      yield* instance.invalidateCaches!;
      yield* instance.snapshot.refresh;
      assert.isAbove(launches.length, afterFirst);
    }).pipe(Effect.scoped),
  );
});
