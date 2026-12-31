import { defaultHeavySlots } from "./heavy/slots.ts";
import { readHeavySettings } from "./heavy/queue.ts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  DEFAULT_RUNTIME_MODE,
  DEFAULT_SERVER_SETTINGS,
  ModelSelection,
  ProjectId,
  ProjectScript,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderInstanceMutation,
  SharedKeyId,
  resolveProviderInstanceEnabled,
  ServerSettings,
  ServerSettingsPatch,
  UsageLimitSourceId,
} from "@t3tools/contracts";
import { createModelSelection } from "@t3tools/shared/model";
import { providerInstanceEdit } from "@t3tools/shared/serverSettings";
import { assert, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Exit from "effect/Exit";
import * as Duration from "effect/Duration";
import * as FileSystem from "effect/FileSystem";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as SqlClient from "effect/sql/SqlClient";
import * as ServerSecretStore from "./auth/ServerSecretStore.ts";
import { SECRET_REDACTED } from "./settingsSecrets.ts";
import { sourceControlHostSecretName } from "./sourceControl/sourceControlHostSecrets.ts";
import * as ServerConfig from "./config.ts";
import * as SqlitePersistence from "./persistence/Sqlite.ts";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as ServerSettingsModule from "./serverSettings.ts";
import { FileWatch } from "./watchFiles.ts";
import { resolveProviderInstanceTerminalEnvironment } from "./terminal/Manager.ts";

const decodeSettingsPatch = Schema.decodeUnknownEffect(ServerSettingsPatch);
const decodeProviderMutation = Schema.decodeUnknownSync(ProviderInstanceMutation);
const decodeServerSettings = Schema.decodeUnknownEffect(ServerSettings);
const decodeServerSettingsJson = Schema.decodeUnknownEffect(Schema.fromJsonString(ServerSettings));
const encodeModelSelectionJson = Schema.encodeEffect(Schema.fromJsonString(ModelSelection));
const encodeProjectScriptsJson = Schema.encodeEffect(
  Schema.fromJsonString(Schema.Array(ProjectScript)),
);

const layerServerSettings = () =>
  ServerSettingsModule.layer.pipe(
    Layer.provide(ServerSecretStore.layer),
    Layer.provideMerge(Layer.fresh(SqlitePersistence.layerMemory)),
    Layer.provideMerge(
      Layer.fresh(
        ServerConfig.layerTest(process.cwd(), {
          prefix: "t3code-server-settings-test-",
        }),
      ),
    ),
  );

// Keep the real writes, notifications through the service's directory watch and its debounce.
// Report a write when it lands, so the next part of a staged edit need not wait on macOS.
const layerWithReportedWrites = () =>
  layerServerSettings().pipe(
    Layer.provideMerge(
      Layer.effectContext(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const writes = yield* PubSub.unbounded<string>();
          const files = FileSystem.FileSystem.of({
            ...fs,
            writeFileString: (file, text, options) =>
              fs
                .writeFileString(file, text, options)
                .pipe(Effect.tap(() => PubSub.publish(writes, file))),
            rename: (from, to) =>
              fs.rename(from, to).pipe(Effect.tap(() => PubSub.publish(writes, to))),
          });
          return Context.make(FileSystem.FileSystem, files).pipe(
            Context.add(FileWatch, (directory, names) =>
              PubSub.subscribe(writes).pipe(
                Effect.map((subscription) =>
                  Stream.fromSubscription(subscription).pipe(
                    Stream.filter((file) => path.dirname(file) === directory),
                    Stream.map((file) => path.basename(file)),
                    Stream.filter((name) => names.includes(name)),
                  ),
                ),
              ),
            ),
          );
        }),
      ),
    ),
  );

/** Like `layerServerSettings`, but also exposes the secret store for assertions. */
const layerServerSettingsWithSecrets = () =>
  ServerSettingsModule.layer.pipe(
    Layer.provideMerge(ServerSecretStore.layer),
    Layer.provideMerge(Layer.fresh(SqlitePersistence.layerMemory)),
    Layer.provideMerge(
      Layer.fresh(
        ServerConfig.layerTest(process.cwd(), {
          prefix: "t3code-server-settings-test-",
        }),
      ),
    ),
  );

const layerFailingSecretStore = (cause: ServerSecretStore.SecretStoreError) =>
  Layer.succeed(
    ServerSecretStore.ServerSecretStore,
    ServerSecretStore.ServerSecretStore.of({
      get: () => Effect.fail(cause),
      set: () => Effect.void,
      create: () => Effect.void,
      getOrCreateRandom: () => Effect.succeed(new Uint8Array()),
      remove: () => Effect.void,
    }),
  );

const recordProviderUsage = (provider: string, instanceId: string | null = provider) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`
      INSERT INTO projection_thread_sessions (
        thread_id,
        status,
        provider_name,
        provider_instance_id,
        updated_at
      )
      VALUES (
        ${`thread-${instanceId ?? provider}`},
        ${"ready"},
        ${provider},
        ${instanceId},
        ${"2026-08-25T00:00:00.000Z"}
      )
    `;
  });

it.layer(NodeServices.layer)("server settings", (it) => {
  it.effect("shares machine-sized slots with the CLI and preserves explicit choices", () =>
    Effect.gen(function* () {
      const service = yield* ServerSettingsModule.ServerSettingsService;
      const { baseDir, settingsPath } = yield* ServerConfig.ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      assert.equal((yield* service.getSettings).heavySlots, defaultHeavySlots);
      assert.equal(readHeavySettings(baseDir).heavySlots, defaultHeavySlots);
      yield* service.updateSettings({ heavyRemote: "runner" });
      assert.isUndefined(JSON.parse(yield* fs.readFileString(settingsPath)).heavySlots);
      for (const slots of [2, defaultHeavySlots]) {
        yield* service.updateSettings({ heavySlots: slots });
        yield* service.updateSettings({ heavyRemote: "other runner" });
        assert.equal(JSON.parse(yield* fs.readFileString(settingsPath)).heavySlots, slots);
        assert.equal(readHeavySettings(baseDir).heavySlots, slots);
      }
    }).pipe(Effect.provide(layerServerSettings())),
  );

  it.effect("initializes a fresh server with the build's new-chat default", () =>
    Effect.gen(function* () {
      const service = yield* ServerSettingsModule.ServerSettingsService;
      const { settingsPath } = yield* ServerConfig.ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      assert.isFalse(yield* fs.exists(settingsPath));
      assert.equal((yield* service.getSettings).defaultRuntimeMode, DEFAULT_RUNTIME_MODE);
      if (DEFAULT_RUNTIME_MODE === "full-access") {
        assert.isFalse(yield* fs.exists(settingsPath));
      } else {
        assert.equal(
          JSON.parse(yield* fs.readFileString(settingsPath)).defaultRuntimeMode,
          DEFAULT_RUNTIME_MODE,
        );
        // An ordinary settings write reloads the on-disk value and keeps it explicit.
        assert.equal(
          (yield* service.updateSettings({ enableProviderUpdateChecks: false })).defaultRuntimeMode,
          DEFAULT_RUNTIME_MODE,
        );
        assert.equal(
          JSON.parse(yield* fs.readFileString(settingsPath)).defaultRuntimeMode,
          DEFAULT_RUNTIME_MODE,
        );
      }
    }).pipe(Effect.provide(layerServerSettings())),
  );

  it.effect.each(["settings.json", "client-settings.json"])(
    "keeps Full access for an upgrade with %s and no saved mode",
    (file) =>
      Effect.gen(function* () {
        const service = yield* ServerSettingsModule.ServerSettingsService;
        const { settingsPath, stateDir } = yield* ServerConfig.ServerConfig;
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        yield* fs.writeFileString(path.join(stateDir, file), "{}");
        assert.equal((yield* service.getSettings).defaultRuntimeMode, "full-access");
        if (DEFAULT_RUNTIME_MODE !== "full-access") {
          assert.equal(
            JSON.parse(yield* fs.readFileString(settingsPath)).defaultRuntimeMode,
            "full-access",
          );
          yield* service.updateSettings({
            rememberChatRuntimeMode: { mode: DEFAULT_RUNTIME_MODE },
          });
          assert.equal(
            JSON.parse(yield* fs.readFileString(settingsPath)).defaultRuntimeMode,
            DEFAULT_RUNTIME_MODE,
          );
          assert.equal(
            (yield* service.updateSettings({})).defaultRuntimeMode,
            DEFAULT_RUNTIME_MODE,
          );
        }
      }).pipe(Effect.provide(layerServerSettings())),
  );

  it.effect.each(["v1", "v2"])(
    "keeps Full access for an upgrade with a %s chat and no settings file",
    (version) =>
      Effect.gen(function* () {
        const service = yield* ServerSettingsModule.ServerSettingsService;
        const { settingsPath } = yield* ServerConfig.ServerConfig;
        const fs = yield* FileSystem.FileSystem;
        const sql = yield* SqlClient.SqlClient;
        const timestamp = "2026-01-01T00:00:00.000Z";
        if (version === "v1") {
          yield* sql`
            INSERT INTO projection_threads
              (thread_id, project_id, title, model_selection_json, runtime_mode, interaction_mode, created_at, updated_at)
            VALUES ('thread', 'project', 'Thread', '{"instanceId":"codex","model":"model"}', 'full-access', 'default', ${timestamp}, ${timestamp})
          `;
        } else {
          yield* sql`
            INSERT INTO orchestration_v2_projection_threads
              (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode, created_at, updated_at, payload_json)
            VALUES ('thread', 'project', 'Thread', 'codex', 'full-access', 'default', ${timestamp}, ${timestamp}, '{}')
          `;
        }
        assert.isFalse(yield* fs.exists(settingsPath));
        assert.equal((yield* service.getSettings).defaultRuntimeMode, "full-access");
        if (DEFAULT_RUNTIME_MODE !== "full-access") {
          assert.equal(
            JSON.parse(yield* fs.readFileString(settingsPath)).defaultRuntimeMode,
            "full-access",
          );
        }
      }).pipe(Effect.provide(layerServerSettings())),
  );

  it.effect("retains an explicit mode and its project override when loading stored settings", () =>
    Effect.gen(function* () {
      const service = yield* ServerSettingsModule.ServerSettingsService;
      const { settingsPath } = yield* ServerConfig.ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      const projectId = ProjectId.make("existing-project");
      const stored = {
        defaultRuntimeMode: "approval-required",
        projectSettingsOverrides: { [projectId]: { defaultRuntimeMode: "auto-accept-edits" } },
      } as const;
      yield* fs.writeFileString(settingsPath, JSON.stringify(stored));
      const settings = yield* service.getSettings;
      assert.equal(settings.defaultRuntimeMode, stored.defaultRuntimeMode);
      assert.deepEqual(settings.projectSettingsOverrides, stored.projectSettingsOverrides);
    }).pipe(Effect.provide(layerServerSettings())),
  );

  it.effect("serializes concurrent model preference edits without cancelling duplicate adds", () =>
    Effect.gen(function* () {
      const service = yield* ServerSettingsModule.ServerSettingsService;
      const provider = ProviderInstanceId.make("codex_work");
      yield* Effect.all(
        [
          service.updateSettings({
            setModelFavorites: [{ provider, model: "sol", favorite: true }],
          }),
          service.updateSettings({
            setModelFavorites: [{ provider, model: "sol", favorite: true }],
          }),
          service.updateSettings({
            setModelFavorites: [{ provider, model: "luna", favorite: true }],
          }),
          service.updateSettings({ setModelsHidden: [{ provider, model: "astra", hidden: true }] }),
          service.updateSettings({ setModelsHidden: [{ provider, model: "luna", hidden: true }] }),
          service.updateSettings({
            setProviderModelOrder: { provider, modelOrder: ["luna", "sol"] },
          }),
        ],
        { concurrency: "unbounded" },
      );
      const settings = yield* service.getSettings;
      assert.deepEqual(settings.favorites?.map((entry) => entry.model).sort(), ["luna", "sol"]);
      assert.deepEqual(settings.providerModelPreferences?.[provider]?.hiddenModels.toSorted(), [
        "astra",
        "luna",
      ]);
      assert.deepEqual(settings.providerModelPreferences?.[provider]?.modelOrder, ["luna", "sol"]);
    }).pipe(Effect.provide(layerServerSettings())),
  );
  it.effect("retains concurrent chat-tip dismissals and persists only their resulting list", () =>
    Effect.gen(function* () {
      const service = yield* ServerSettingsModule.ServerSettingsService;
      const config = yield* ServerConfig.ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      yield* Effect.all(
        ["chat-a", "chat-b"].map((threadId) =>
          decodeSettingsPatch({ dismissAccountTipForThread: threadId }).pipe(
            Effect.flatMap(service.updateSettings),
          ),
        ),
        { concurrency: "unbounded" },
      );
      const settings = yield* service.getSettings;
      assert.deepEqual([...settings.accountTipDismissedThreads].sort(), ["chat-a", "chat-b"]);
      const savedText = yield* fs.readFileString(config.settingsPath);
      const saved = yield* decodeServerSettingsJson(savedText);
      assert.deepEqual(saved.accountTipDismissedThreads, settings.accountTipDismissedThreads);
      assert.equal(savedText.includes("dismissAccountTipForThread"), false);
      // A legacy device sends its own list of dismissals.
      yield* service.updateSettings({ accountTipDismissedThreads: ["legacy-chat"] });
      assert.deepEqual([...(yield* service.getSettings).accountTipDismissedThreads].sort(), [
        "chat-a",
        "chat-b",
        "legacy-chat",
      ]);
    }).pipe(Effect.provide(layerServerSettings())),
  );
  it.effect("persists and broadcasts model preferences to other connected clients", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const service = yield* ServerSettingsModule.ServerSettingsService;
        const config = yield* ServerConfig.ServerConfig;
        const fs = yield* FileSystem.FileSystem;
        const provider = ProviderInstanceId.make("codex_work");
        const patch = {
          favorites: [{ provider, model: "sol" }],
          providerModelPreferences: {
            [provider]: { hiddenModels: ["astra"], modelOrder: ["sol"] },
          },
        };
        const changes = yield* service.subscribeChanges;
        yield* service.updateSettings(patch);
        const received = Option.getOrThrow(yield* Stream.runHead(changes));
        assert.deepEqual(received.favorites, patch.favorites);
        assert.deepEqual(received.providerModelPreferences, patch.providerModelPreferences);
        const saved = yield* decodeServerSettingsJson(
          yield* fs.readFileString(config.settingsPath),
        );
        assert.deepEqual(saved.favorites, patch.favorites);
        assert.deepEqual(saved.providerModelPreferences, patch.providerModelPreferences);
        const hidden = yield* service.updateSettings({
          setModelsHidden: [{ provider, model: "sol", hidden: true }],
        });
        assert.deepEqual(hidden.providerModelPreferences?.[provider], {
          hiddenModels: ["astra", "sol"],
          modelOrder: ["sol"],
        });
        const shown = yield* service.updateSettings({
          setModelsHidden: [{ provider, model: "astra", hidden: false }],
        });
        assert.deepEqual(shown.providerModelPreferences?.[provider], {
          hiddenModels: ["sol"],
          modelOrder: ["sol"],
        });
        assert.deepEqual(
          (yield* decodeServerSettingsJson(yield* fs.readFileString(config.settingsPath)))
            .providerModelPreferences,
          shown.providerModelPreferences,
        );
        yield* service.updateSettings({ favorites: [], providerModelPreferences: {} });
        // An older device's delayed seed cannot undo a clear, even after persistence.
        const migrated = yield* service.updateSettings({ migrateModelPreferences: patch });
        assert.deepEqual(migrated.favorites, []);
        assert.deepEqual(migrated.providerModelPreferences, {});
      }),
    ).pipe(Effect.provide(layerServerSettings())),
  );
  it.effect("migrates saved token delivery to paragraph buffering without resetting settings", () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      const service = yield* ServerSettingsModule.ServerSettingsService;
      yield* fs.writeFileString(
        config.settingsPath,
        `{
          "responseStreamingMode": "token",
          "enableAgentBrowserAccess": false,
          "projectSettingsOverrides": {
            "legacy": { "responseStreamingMode": "token", "defaultAutoPull": true },
            "buffered": { "responseStreamingMode": "turn" },
            "inherited": { "defaultAutoPull": false }
          }
        }`,
      );

      const settings = yield* service.getSettings;
      assert.equal(settings.responseStreamingMode, "paragraph");
      assert.isFalse(settings.enableAgentBrowserAccess);
      assert.deepEqual(settings.projectSettingsOverrides, {
        [ProjectId.make("legacy")]: { responseStreamingMode: "paragraph", defaultAutoPull: true },
        [ProjectId.make("buffered")]: { responseStreamingMode: "turn" },
        [ProjectId.make("inherited")]: { defaultAutoPull: false },
      });

      yield* service.updateSettings({ responseStreamingMode: "turn" });
      const persisted = yield* decodeServerSettingsJson(
        yield* fs.readFileString(config.settingsPath),
      );
      assert.equal(persisted.responseStreamingMode, "turn");
      assert.deepEqual(persisted.projectSettingsOverrides, settings.projectSettingsOverrides);
    }).pipe(Effect.provide(layerServerSettings())),
  );
  it.effect("round-trips agent tool policy and keeps unknown tool and provider records", () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      const service = yield* ServerSettingsModule.ServerSettingsService;
      const provider = ProviderInstanceId.make("future_provider");
      yield* fs.writeFileString(
        config.settingsPath,
        JSON.stringify({
          agentToolPolicy: {
            enabled: false,
            tools: { future_tool: false },
            providers: { [provider]: { enabled: false, tools: { future_tool: true } } },
            unrelated: true,
          },
        }),
      );

      const settings = yield* service.getSettings;
      assert.deepEqual(Object.keys(settings.agentToolPolicy).toSorted(), [
        "enabled",
        "providers",
        "tools",
      ]);
      assert.isFalse(settings.agentToolPolicy.enabled);
      assert.deepEqual(settings.agentToolPolicy.tools, { future_tool: false });
      assert.deepEqual(settings.agentToolPolicy.providers[provider], {
        enabled: false,
        tools: { future_tool: true },
      });
      assert.deepEqual(
        ServerSettingsModule.redactServerSettingsForClient(settings).agentToolPolicy,
        settings.agentToolPolicy,
      );

      const kept = yield* service.updateSettings({ responseStreamingMode: "turn" });
      assert.deepEqual(kept.agentToolPolicy, settings.agentToolPolicy);
      const saved = yield* decodeServerSettingsJson(yield* fs.readFileString(config.settingsPath));
      assert.deepEqual(saved.agentToolPolicy, settings.agentToolPolicy);
      assert.isUndefined((saved.agentToolPolicy as { readonly unrelated?: unknown }).unrelated);

      const cleared = yield* service.updateSettings({
        agentToolPolicy: { enabled: true, tools: {}, providers: {} },
      });
      assert.deepEqual(cleared.agentToolPolicy, { enabled: true, tools: {}, providers: {} });
      assert.equal(cleared.responseStreamingMode, "turn");
    }).pipe(Effect.provide(layerServerSettings())),
  );
  it.effect("keeps a settings file whose agent tool provider id is not a slug", () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      const service = yield* ServerSettingsModule.ServerSettingsService;
      const raw = `{ "agentToolPolicy": { "providers": { "bad slug": { "enabled": false } } } }`;
      yield* fs.writeFileString(config.settingsPath, raw);

      const settings = yield* service.getSettings;
      assert.isTrue(settings.agentToolPolicy.enabled);
      assert.deepEqual(settings.agentToolPolicy.tools, {});
      assert.deepEqual(settings.agentToolPolicy.providers, {});
      assert.equal(yield* fs.readFileString(config.settingsPath), raw);
    }).pipe(Effect.provide(layerServerSettings())),
  );
  it.effect("imports the desktop workflows opt-in once and keeps a later server opt-out", () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig,
        fs = yield* FileSystem.FileSystem;
      const service = yield* ServerSettingsModule.ServerSettingsService;
      yield* fs.writeFileString(
        `${config.stateDir}/client-settings.json`,
        JSON.stringify({ workflowsBeta: true }),
      );
      assert.isTrue((yield* service.getSettings).workflowsBeta);
      assert.isTrue(JSON.parse(yield* fs.readFileString(config.settingsPath)).workflowsBeta);
      yield* service.updateSettings({ workflowsBeta: false });
      yield* service.updateSettings({ responseStreamingMode: "turn" });
      assert.isFalse((yield* service.getSettings).workflowsBeta);
      assert.isFalse(JSON.parse(yield* fs.readFileString(config.settingsPath)).workflowsBeta);
    }).pipe(Effect.provide(layerServerSettings())),
  );

  it.effect.each(["", "\0\0\0\0", "{broken", '{"workflowsBeta":"yes"}'])(
    "starts and saves beside a client-settings.json it cannot read: %j",
    (contents) =>
      Effect.gen(function* () {
        const config = yield* ServerConfig.ServerConfig;
        const fs = yield* FileSystem.FileSystem;
        const service = yield* ServerSettingsModule.ServerSettingsService;
        yield* fs.writeFileString(config.settingsPath, '{"responseStreamingMode":"turn"}');
        yield* fs.writeFileString(`${config.stateDir}/client-settings.json`, contents);
        yield* service.start;
        assert.equal((yield* service.getSettings).responseStreamingMode, "turn");
        yield* service.updateSettings({ responseStreamingMode: "paragraph" });
        assert.equal((yield* service.getSettings).responseStreamingMode, "paragraph");
      }).pipe(Effect.provide(layerServerSettings()), Effect.scoped),
  );

  it.effect("does not reread the legacy workflow preference after initialization", () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig,
        fs = yield* FileSystem.FileSystem;
      const service = yield* ServerSettingsModule.ServerSettingsService;
      yield* service.getSettings;
      yield* fs.writeFileString(`${config.stateDir}/client-settings.json`, "invalid JSON");
      yield* service.updateSettings({ workflowsBeta: true });
      assert.isTrue((yield* service.getSettings).workflowsBeta);
    }).pipe(Effect.provide(layerServerSettings())),
  );

  it.effect("defaults agent tool policy when the saved settings omit it", () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      const service = yield* ServerSettingsModule.ServerSettingsService;
      yield* fs.writeFileString(config.settingsPath, `{ "responseStreamingMode": "turn" }`);
      const settings = yield* service.getSettings;
      assert.equal(settings.responseStreamingMode, "turn");
      assert.deepEqual(settings.agentToolPolicy, {
        enabled: true,
        tools: {},
        providers: {},
      });
    }).pipe(Effect.provide(layerServerSettings())),
  );

  it.effect("saves through a symlinked settings file without replacing the link", () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const service = yield* ServerSettingsModule.ServerSettingsService;
      const dotfiles = yield* fs.makeTempDirectoryScoped({ prefix: "t3-settings-dotfiles-" });
      const linkedSettingsPath = path.join(dotfiles, "settings.json");
      yield* fs.writeFileString(linkedSettingsPath, `{ "responseStreamingMode": "turn" }`);
      yield* fs.remove(config.settingsPath, { force: true });
      yield* fs.symlink(linkedSettingsPath, config.settingsPath);

      yield* service.updateSettings({ responseStreamingMode: "paragraph" });

      assert.equal(yield* fs.readLink(config.settingsPath), linkedSettingsPath);
      const persisted = yield* decodeServerSettingsJson(
        yield* fs.readFileString(linkedSettingsPath),
      );
      assert.equal(persisted.responseStreamingMode, "paragraph");
    }).pipe(Effect.provide(layerServerSettings())),
  );

  it.effect(
    "a file replaced just as a settings save finishes reaches the next foreground check",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const { settingsPath } = yield* ServerConfig.ServerConfig;
        const service = yield* ServerSettingsModule.ServerSettingsService;
        yield* service.start;
        const changes = yield* service.subscribeChanges;
        yield* fs.writeFileString(settingsPath + ".next", '{"branchNamePrefix":"outside"}');
        yield* service.updateSettings({ branchNamePrefix: "saved" });
        assert.equal(yield* fs.readFileString(settingsPath), '{"branchNamePrefix":"outside"}');
        yield* service.checkForFileChanges!;
        assert.equal((yield* service.getSettings).branchNamePrefix, "outside");
        yield* service.checkForFileChanges!;
        yield* service.updateSettings({ branchNamePrefix: "after" });
        const prefixes = yield* changes.pipe(
          Stream.map((settings) => settings.branchNamePrefix),
          Stream.take(3),
          Stream.runCollect,
        );
        assert.deepEqual(prefixes, ["saved", "outside", "after"]);
      }).pipe(
        Effect.scoped,
        Effect.provide(layerServerSettings()),
        Effect.updateService(FileSystem.FileSystem, (fs) => ({
          ...fs,
          rename: (from, to) =>
            Effect.gen(function* () {
              yield* fs.rename(from, to);
              if (to.endsWith("settings.json") && (yield* fs.exists(to + ".next"))) {
                yield* fs.rename(to + ".next", to);
              }
            }),
        })),
      ),
  );

  it.effect("a foreground check picks up an outside settings edit even without reports", () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      const service = yield* ServerSettingsModule.ServerSettingsService;
      yield* fs.writeFileString(config.settingsPath, '{ "branchNamePrefix": "before" }');
      yield* service.start;
      const changes = yield* service.subscribeChanges;
      yield* writeFileStringAtomically({
        filePath: config.settingsPath,
        contents: '{ "branchNamePrefix": "outside" }',
      });
      yield* service.checkForFileChanges ?? Effect.void;
      assert.equal((yield* service.getSettings).branchNamePrefix, "outside");
      // A late notification or another window must not send it twice.
      yield* service.checkForFileChanges ?? Effect.void;
      yield* service.updateSettings({ branchNamePrefix: "after" });
      const prefixes = yield* changes.pipe(
        Stream.map((value) => value.branchNamePrefix),
        Stream.take(2),
        Stream.runCollect,
      );
      assert.deepEqual(prefixes, ["outside", "after"]);
    }).pipe(Effect.scoped, Effect.provide(layerServerSettings())),
  );

  it.effect("reloads when the destination of a symlinked settings file changes", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const config = yield* ServerConfig.ServerConfig;
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const service = yield* ServerSettingsModule.ServerSettingsService;
        const dotfiles = yield* fs.makeTempDirectoryScoped({ prefix: "t3-settings-dotfiles-" });
        const linkedSettingsPath = path.join(dotfiles, "settings.json");
        yield* fs.writeFileString(linkedSettingsPath, `{ "responseStreamingMode": "turn" }`);
        yield* fs.remove(config.settingsPath, { force: true });
        yield* fs.symlink(linkedSettingsPath, config.settingsPath);
        yield* service.start;
        const changes = yield* service.subscribeChanges;

        yield* writeFileStringAtomically({
          filePath: linkedSettingsPath,
          contents: `{ "responseStreamingMode": "paragraph" }`,
        });

        const change = yield* changes.pipe(Stream.runHead, Effect.timeout("30 seconds"));
        assert.equal(Option.getOrUndefined(change)?.responseStreamingMode, "paragraph");
      }),
    ).pipe(TestClock.withLive, Effect.provide(layerServerSettings())),
  );

  it.effect("follows a settings link that is repointed to another directory", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const config = yield* ServerConfig.ServerConfig;
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const service = yield* ServerSettingsModule.ServerSettingsService;
        const dotfiles = yield* fs.makeTempDirectoryScoped({ prefix: "t3-settings-dotfiles-" });
        const firstSettingsPath = path.join(dotfiles, "first", "settings.json");
        const secondSettingsPath = path.join(dotfiles, "second", "settings.json");
        yield* fs.makeDirectory(path.dirname(firstSettingsPath), { recursive: true });
        yield* fs.makeDirectory(path.dirname(secondSettingsPath), { recursive: true });
        yield* fs.writeFileString(firstSettingsPath, `{ "responseStreamingMode": "turn" }`);
        yield* fs.writeFileString(secondSettingsPath, `{ "responseStreamingMode": "paragraph" }`);
        yield* fs.remove(config.settingsPath, { force: true });
        yield* fs.symlink(firstSettingsPath, config.settingsPath);
        yield* service.start;

        const repointChanges = yield* service.subscribeChanges;
        yield* fs.remove(config.settingsPath);
        yield* fs.symlink(secondSettingsPath, config.settingsPath);
        const repointed = yield* repointChanges.pipe(Stream.runHead, Effect.timeout("30 seconds"));
        assert.equal(Option.getOrUndefined(repointed)?.responseStreamingMode, "paragraph");

        const editChanges = yield* service.subscribeChanges;
        yield* writeFileStringAtomically({
          filePath: secondSettingsPath,
          contents: `{ "responseStreamingMode": "turn" }`,
        });
        const edited = yield* editChanges.pipe(Stream.runHead, Effect.timeout("30 seconds"));
        assert.equal(Option.getOrUndefined(edited)?.responseStreamingMode, "turn");
      }),
    ).pipe(TestClock.withLive, Effect.provide(layerServerSettings())),
  );

  it.effect("reloads when a dangling settings link gets its destination", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const config = yield* ServerConfig.ServerConfig;
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const service = yield* ServerSettingsModule.ServerSettingsService;
        const dotfiles = yield* fs.makeTempDirectoryScoped({ prefix: "t3-settings-dotfiles-" });
        const linkedSettingsPath = path.join(dotfiles, "not-yet", "settings.json");
        yield* fs.remove(config.settingsPath, { force: true });
        yield* fs.symlink(linkedSettingsPath, config.settingsPath);
        yield* service.start;
        const changes = yield* service.subscribeChanges;

        yield* writeFileStringAtomically({
          filePath: linkedSettingsPath,
          contents: `{ "responseStreamingMode": "paragraph" }`,
        });

        const change = yield* changes.pipe(Stream.runHead, Effect.timeout("30 seconds"));
        assert.equal(Option.getOrUndefined(change)?.responseStreamingMode, "paragraph");
      }),
    ).pipe(TestClock.withLive, Effect.provide(layerServerSettings())),
  );

  it.effect("keeps the last good settings while the file is caught mid-write", () => {
    let parseFailed: Deferred.Deferred<void> | undefined;
    const logger = Logger.make(({ message }) => {
      if (
        String(message).includes("settings.json does not parse; keeping the last good settings") &&
        parseFailed !== undefined
      )
        Deferred.doneUnsafe(parseFailed, Exit.void);
    });
    return Effect.scoped(
      Effect.gen(function* () {
        parseFailed = yield* Deferred.make<void>();
        const config = yield* ServerConfig.ServerConfig;
        const fs = yield* FileSystem.FileSystem;
        const service = yield* ServerSettingsModule.ServerSettingsService;
        yield* fs.writeFileString(config.settingsPath, `{ "responseStreamingMode": "turn" }`);
        yield* service.start;
        const changes = yield* service.subscribeChanges;

        // An editor saving in place: the watcher reads half a file.
        yield* fs.writeFileString(config.settingsPath, `{ "responseStreamingMode": "par`);
        yield* Deferred.await(parseFailed).pipe(Effect.timeout("30 seconds"));
        assert.equal((yield* service.getSettings).responseStreamingMode, "turn");

        yield* fs.writeFileString(
          config.settingsPath,
          `{ "responseStreamingMode": "paragraph", "keepIdleClaudeChatsWarm": false }`,
        );
        // The first change after "turn" is the finished file, never the defaults.
        const change = yield* changes.pipe(
          Stream.filter((next) => next.responseStreamingMode !== "turn"),
          Stream.runHead,
          Effect.timeout("30 seconds"),
        );
        assert.equal(Option.getOrUndefined(change)?.keepIdleClaudeChatsWarm, false);
      }),
    ).pipe(
      TestClock.withLive,
      Effect.provide(
        Layer.merge(layerWithReportedWrites(), Logger.layer([logger], { mergeWithExisting: true })),
      ),
    );
  });

  it.effect("attaches the settings directory watch before start returns", () => {
    let attached = 0;
    const watchLayer = Layer.succeed(FileWatch, () =>
      Effect.sync(() => {
        attached += 1;
        return Stream.empty;
      }),
    );
    return Effect.gen(function* () {
      const service = yield* ServerSettingsModule.ServerSettingsService;
      yield* service.start;
      assert.equal(attached, 1);
    }).pipe(
      Effect.scoped,
      Effect.provide(layerServerSettings().pipe(Layer.provideMerge(watchLayer))),
    );
  });

  it.effect("a file that does not parse at startup still stops resuming threads", () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      const service = yield* ServerSettingsModule.ServerSettingsService;
      yield* fs.remove(config.settingsPath, { force: true });
      // Read before the file exists: those defaults are not last good settings.
      assert.isTrue((yield* service.getSettings).continueThreadsAfterServerUpdate);
      yield* fs.writeFileString(config.settingsPath, `{ "continueThreadsAfterServerUpdate": fal`);
      yield* service.start;
      assert.isFalse((yield* service.getSettings).continueThreadsAfterServerUpdate);
    }).pipe(Effect.scoped, TestClock.withLive, Effect.provide(layerServerSettings())),
  );

  it.effect("a save refused while the file is mid-write keeps the last good settings", () => {
    let parseFailed: Deferred.Deferred<void> | undefined;
    const logger = Logger.make(({ message }) => {
      if (
        String(message).includes("settings.json does not parse; keeping the last good settings") &&
        parseFailed !== undefined
      )
        Deferred.doneUnsafe(parseFailed, Exit.void);
    });
    return Effect.scoped(
      Effect.gen(function* () {
        parseFailed = yield* Deferred.make<void>();
        const config = yield* ServerConfig.ServerConfig;
        const fs = yield* FileSystem.FileSystem;
        const service = yield* ServerSettingsModule.ServerSettingsService;
        yield* fs.writeFileString(
          config.settingsPath,
          `{ "responseStreamingMode": "turn", "agentBehavior": { "tokens": "low" } }`,
        );
        yield* service.start;
        const changes = yield* service.subscribeChanges;
        yield* fs.writeFileString(config.settingsPath, `{ "responseStreamingMode": "par`);
        yield* Deferred.await(parseFailed).pipe(Effect.timeout("30 seconds"));

        const refused = yield* service
          .updateSettings({ branchNamePrefix: "feature" })
          .pipe(Effect.flip);
        assert.equal(refused._tag, "ServerSettingsError");
        const afterRefusal = yield* service.getSettings;
        assert.equal(afterRefusal.responseStreamingMode, "turn");
        assert.equal(afterRefusal.agentBehavior.tokens, "low");

        // A second partial write still sends no defaults.
        parseFailed = yield* Deferred.make<void>();
        yield* fs.writeFileString(config.settingsPath, `{ "responseStreamingMode": "para`);
        yield* Deferred.await(parseFailed).pipe(Effect.timeout("30 seconds"));
        yield* fs.writeFileString(
          config.settingsPath,
          `{ "responseStreamingMode": "paragraph", "keepIdleClaudeChatsWarm": false }`,
        );
        const change = yield* changes.pipe(
          Stream.filter((next) => next.responseStreamingMode !== "turn"),
          Stream.runHead,
          Effect.timeout("30 seconds"),
        );
        assert.equal(Option.getOrUndefined(change)?.keepIdleClaudeChatsWarm, false);
      }),
    ).pipe(
      TestClock.withLive,
      Effect.provide(
        Layer.merge(layerWithReportedWrites(), Logger.layer([logger], { mergeWithExisting: true })),
      ),
    );
  });

  it.effect("preserves context when reading a provider environment secret fails", () => {
    const platformCause = PlatformError.systemError({
      _tag: "PermissionDenied",
      module: "FileSystem",
      method: "readFile",
      pathOrDescriptor: "provider environment secret",
      description: "Secret backend unavailable.",
    });
    const cause = new ServerSecretStore.SecretStoreReadError({
      resource: "provider environment secret",
      cause: platformCause,
    });
    const layerConfig = Layer.fresh(
      ServerConfig.layerTest(process.cwd(), {
        prefix: "t3code-server-settings-secret-failure-test-",
      }),
    );
    const layerSettings = ServerSettingsModule.layer.pipe(
      Layer.provide(layerFailingSecretStore(cause)),
      Layer.provideMerge(Layer.fresh(SqlitePersistence.layerMemory)),
      Layer.provideMerge(layerConfig),
    );

    return Effect.gen(function* () {
      const serverConfig = yield* ServerConfig.ServerConfig;
      const fileSystem = yield* FileSystem.FileSystem;
      const serverSettings = yield* ServerSettingsModule.ServerSettingsService;
      yield* fileSystem.writeFileString(
        serverConfig.settingsPath,
        '{"providerInstances":{"codex_personal":{"driver":"codex","environment":[{"name":"OPENROUTER_API_KEY","value":"","sensitive":true,"valueRedacted":true}],"config":{}}}}',
      );

      const policy = yield* serverSettings.getProviderPolicy;
      assert.isTrue(
        resolveProviderInstanceEnabled(
          policy.providerInstances[ProviderInstanceId.make("codex_personal")]!,
        ),
      );
      const error = yield* Effect.flip(serverSettings.getSettings);

      assert.deepInclude(error, {
        _tag: "ServerSettingsError",
        operation: "read-secret",
        providerInstanceId: "codex_personal",
        environmentVariable: "OPENROUTER_API_KEY",
      });
      assert.strictEqual(error.cause, cause);
      assert.notInclude(error.message, cause.message);
    }).pipe(Effect.provide(layerSettings));
  });

  it.effect("skips provider history when no legacy providers exist", () =>
    Effect.gen(function* () {
      const serverSettings = yield* ServerSettingsModule.ServerSettingsService;
      const sql = yield* SqlClient.SqlClient;
      yield* sql`DROP TABLE projection_thread_sessions`;

      yield* serverSettings.getSettings;
    }).pipe(Effect.provide(layerServerSettings())),
  );

  it.effect("identifies provider history query failures during legacy provider migration", () =>
    Effect.gen(function* () {
      const serverConfig = yield* ServerConfig.ServerConfig;
      const serverSettings = yield* ServerSettingsModule.ServerSettingsService;
      const fileSystem = yield* FileSystem.FileSystem;
      const sql = yield* SqlClient.SqlClient;
      yield* fileSystem.writeFileString(
        serverConfig.settingsPath,
        JSON.stringify({ providers: { codex: { enabled: true } } }),
      );
      yield* sql`DROP TABLE projection_thread_sessions`;

      const error = yield* Effect.flip(serverSettings.getSettings);

      assert.deepInclude(error, {
        _tag: "ServerSettingsError",
        operation: "read-provider-history",
        settingsPath: serverConfig.settingsPath,
      });
    }).pipe(Effect.provide(layerServerSettings())),
  );

  it.effect("retries a failed settings read instead of keeping the failure", () =>
    Effect.gen(function* () {
      const serverConfig = yield* ServerConfig.ServerConfig;
      const fileSystem = yield* FileSystem.FileSystem;
      const serverSettings = yield* ServerSettingsModule.ServerSettingsService;
      // A directory where the file should be makes the read itself fail.
      yield* fileSystem.makeDirectory(serverConfig.settingsPath);

      const error = yield* Effect.flip(serverSettings.getSettings);
      assert.deepInclude(error, { _tag: "ServerSettingsError", operation: "read-file" });

      yield* fileSystem.remove(serverConfig.settingsPath, { recursive: true });
      yield* fileSystem.writeFileString(
        serverConfig.settingsPath,
        `{ "responseStreamingMode": "turn" }`,
      );

      const settings = yield* serverSettings.getSettings;
      assert.equal(settings.responseStreamingMode, "turn");
    }).pipe(Effect.provide(layerServerSettings())),
  );

  it.effect("decodes nested settings patches", () =>
    Effect.gen(function* () {
      assert.deepEqual(
        yield* decodeSettingsPatch({
          textGenerationModelSelection: {
            options: [{ id: "fastMode", value: false }],
          },
        }),
        {
          textGenerationModelSelection: {
            options: [{ id: "fastMode", value: false }],
          },
        },
      );
    }),
  );

  it.effect(
    "decodes legacy object-shaped textGenerationModelSelection.options from settings.json",
    () =>
      Effect.gen(function* () {
        const decoded = yield* decodeServerSettings({
          textGenerationModelSelection: {
            provider: ProviderDriverKind.make("codex"),
            model: "gpt-5.4-mini",
            options: { reasoningEffort: "low" },
          },
        });

        assert.deepEqual(decoded.textGenerationModelSelection, {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5.4-mini",
          options: [{ id: "reasoningEffort", value: "low" }],
        });
      }),
  );

  it.effect("deep merges nested settings updates without dropping siblings", () =>
    Effect.gen(function* () {
      const serverSettings = yield* ServerSettingsModule.ServerSettingsService;

      yield* serverSettings.updateSettings({
        observability: { otlpTracesUrl: "http://localhost:4318/v1/traces" },
        textGenerationModelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: DEFAULT_SERVER_SETTINGS.textGenerationModelSelection.model,
          options: createModelSelection(
            ProviderInstanceId.make("codex"),
            DEFAULT_SERVER_SETTINGS.textGenerationModelSelection.model,
            [
              { id: "reasoningEffort", value: "high" },
              { id: "fastMode", value: true },
            ],
          ).options!,
        },
      });

      const next = yield* serverSettings.updateSettings({
        observability: { otlpMetricsUrl: "http://localhost:4318/v1/metrics" },
        textGenerationModelSelection: {
          options: [{ id: "fastMode", value: false }],
        },
      });

      assert.equal(next.observability.otlpTracesUrl, "http://localhost:4318/v1/traces");
      assert.equal(next.observability.otlpMetricsUrl, "http://localhost:4318/v1/metrics");
      assert.deepEqual(
        next.textGenerationModelSelection,
        createModelSelection(
          ProviderInstanceId.make("codex"),
          DEFAULT_SERVER_SETTINGS.textGenerationModelSelection.model,
          [
            { id: "reasoningEffort", value: "high" },
            { id: "fastMode", value: false },
          ],
        ),
      );
    }).pipe(Effect.provide(layerServerSettings())),
  );

  it.effect("keeps an external settings edit that the watcher has not reloaded yet", () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      const serverSettings = yield* ServerSettingsModule.ServerSettingsService;
      yield* serverSettings.getSettings;

      yield* writeFileStringAtomically({
        filePath: config.settingsPath,
        contents: `{ "responseStreamingMode": "turn" }`,
      });
      yield* serverSettings.updateSettings({
        observability: { otlpTracesUrl: "http://localhost:4318/v1/traces" },
      });

      const saved = yield* decodeServerSettingsJson(yield* fs.readFileString(config.settingsPath));
      assert.equal(saved.responseStreamingMode, "turn");
      assert.equal(saved.observability.otlpTracesUrl, "http://localhost:4318/v1/traces");

      yield* writeFileStringAtomically({
        filePath: config.settingsPath,
        contents: `{ "responseStreamingMode": "paragraph" }`,
      });
      const instanceId = ProviderInstanceId.make("acpRegistry_kilo");
      yield* serverSettings.updateProviderInstance({
        operation: "upsert",
        instanceId,
        instance: {
          driver: ProviderDriverKind.make("acpRegistry"),
          displayName: "Kilo",
          config: { agentId: "kilo", distribution: "auto" },
        },
      });

      const afterProviderSave = yield* decodeServerSettingsJson(
        yield* fs.readFileString(config.settingsPath),
      );
      assert.equal(afterProviderSave.responseStreamingMode, "paragraph");
      assert.equal(afterProviderSave.providerInstances[instanceId]?.displayName, "Kilo");
    }).pipe(Effect.provide(layerServerSettings())),
  );

  it.effect("refuses to save over a settings file it cannot parse", () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      const serverSettings = yield* ServerSettingsModule.ServerSettingsService;
      yield* serverSettings.getSettings;
      const raw = `{ "responseStreamingMode": "turn", `;
      yield* fs.writeFileString(config.settingsPath, raw);

      const error = yield* Effect.flip(
        serverSettings.updateSettings({
          observability: { otlpTracesUrl: "http://localhost:4318/v1/traces" },
        }),
      );

      assert(error._tag === "ServerSettingsError");
      assert.equal(error.operation, "read-file");
      assert.equal(error.settingsPath, config.settingsPath);
      assert.instanceOf(error.cause, Error);
      assert.equal(yield* fs.readFileString(config.settingsPath), raw);
    }).pipe(Effect.provide(layerServerSettings())),
  );

  it.effect("saves over a settings file a power cut left blank", () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      const service = yield* ServerSettingsModule.ServerSettingsService;
      // Sixteen zero bytes: the size reached the disk, the contents did not.
      yield* fs.writeFileString(config.settingsPath, "\0".repeat(16));

      // The file may have said no to resuming, but that guess is not written down.
      assert.isFalse((yield* service.getSettings).continueThreadsAfterServerUpdate);
      yield* service.updateSettings({ removeAgentCreditsOnMerge: true });
      yield* service.updateSettings({ branchNamePrefix: "work" });
      assert.deepEqual(JSON.parse(yield* fs.readFileString(config.settingsPath)), {
        removeAgentCreditsOnMerge: true,
        branchNamePrefix: "work",
        ...(DEFAULT_RUNTIME_MODE === "full-access"
          ? {}
          : { defaultRuntimeMode: DEFAULT_RUNTIME_MODE }),
      });
    }).pipe(Effect.provide(layerServerSettings())),
  );

  it.effect("an older save keeps unknown choices and all readable Overview marks", () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      const service = yield* ServerSettingsModule.ServerSettingsService;
      const futureChoice = { value: "compact", at: 4 };
      const newer = { at: 3000 };
      yield* fs.writeFileString(
        config.settingsPath,
        JSON.stringify({
          sharedChoices: {
            futureChoice,
            overviewDone: { one: 1000, two: 2000, newer },
          },
        }),
      );
      assert.deepEqual((yield* service.getSettings).sharedChoices, {
        overviewDone: { one: 1000, two: 2000 },
      });
      yield* service.updateSettings({ sharedChoices: { overviewDone: { one: 900, three: 4000 } } });
      yield* service.updateSettings({ branchNamePrefix: "work" });
      const saved = JSON.parse(yield* fs.readFileString(config.settingsPath));
      assert.deepEqual(saved.sharedChoices, {
        futureChoice,
        overviewDone: { one: 1000, two: 2000, newer, three: 4000 },
      });
      yield* fs.writeFileString(
        config.settingsPath,
        JSON.stringify({ sharedChoices: { futureChoice } }),
      );
      yield* service.updateSettings({ sharedChoices: { followUp: { value: "steer", at: 5 } } });
      assert.deepEqual(JSON.parse(yield* fs.readFileString(config.settingsPath)).sharedChoices, {
        futureChoice,
        followUp: { value: "steer", at: 5 },
      });
    }).pipe(Effect.provide(layerServerSettings())),
  );

  it.effect("refuses to save over a file an editor has just emptied", () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      const service = yield* ServerSettingsModule.ServerSettingsService;
      yield* service.updateSettings({ removeAgentCreditsOnMerge: true });
      yield* fs.writeFileString(config.settingsPath, "");

      const error = yield* Effect.flip(service.updateSettings({ branchNamePrefix: "work" }));
      assert.equal(error._tag, "ServerSettingsError");
      assert.equal(yield* fs.readFileString(config.settingsPath), "");
      assert.isTrue((yield* service.getSettings).removeAgentCreditsOnMerge);
    }).pipe(Effect.provide(layerServerSettings())),
  );

  it.effect("has new settings on the disk before they replace the old file", () =>
    Effect.gen(function* () {
      const real = yield* FileSystem.FileSystem;
      const steps: string[] = [];
      const recording = FileSystem.FileSystem.of({
        ...real,
        open: (path, options) =>
          real.open(path, options).pipe(
            Effect.map((file): FileSystem.File =>
              Object.create(file, {
                sync: {
                  value: Effect.tap(file.sync, () => Effect.sync(() => steps.push("flush"))),
                },
              }),
            ),
          ),
        rename: (from, to) =>
          real.rename(from, to).pipe(Effect.tap(() => Effect.sync(() => steps.push("rename")))),
      });
      yield* Effect.gen(function* () {
        const service = yield* ServerSettingsModule.ServerSettingsService;
        yield* service.getSettings;
        steps.length = 0;
        yield* service.updateSettings({ branchNamePrefix: "work" });
      }).pipe(
        Effect.provide(
          layerServerSettings().pipe(
            Layer.provideMerge(Layer.succeed(FileSystem.FileSystem, recording)),
          ),
        ),
      );
      assert.deepEqual(steps, ["flush", "rename"]);
    }),
  );

  it.effect(
    "a project reset from a stale window keeps newer edits and unreadable servers on disk",
    () =>
      Effect.gen(function* () {
        const { settingsPath } = yield* ServerConfig.ServerConfig;
        const fs = yield* FileSystem.FileSystem;
        const service = yield* ServerSettingsModule.ServerSettingsService;
        const id = ProjectId.make("example");
        const mcpServers = { broken: { transport: { type: "future" } } };
        yield* fs.writeFileString(
          settingsPath,
          JSON.stringify({
            projectSettingsOverrides: { [id]: { branchNamePrefix: "work/", mcpServers } },
          }),
        );
        const reset = yield* decodeSettingsPatch({
          projectSettingsOverrides: { [id]: null },
          projectSettingsOverrideKeys: ["branchNamePrefix"],
        });
        yield* service.updateSettings({
          projectSettingsOverrides: { [id]: { branchNamePrefix: "work/", defaultAutoPull: true } },
        });
        yield* service.updateSettings(reset);
        const saved = yield* service.updateSettings(reset);
        assert.deepEqual(saved.projectSettingsOverrides[id], {
          defaultAutoPull: true,
          mcpServers: {},
        });
        assert.deepEqual(
          saved.mcpServerIssues?.map((issue) => issue.name),
          ["broken"],
        );
        const disk = JSON.parse(yield* fs.readFileString(settingsPath));
        assert.deepEqual(disk.projectSettingsOverrides[id], { defaultAutoPull: true, mcpServers });
        assert.isUndefined(disk.projectSettingsOverrideKeys);
      }).pipe(Effect.provide(layerServerSettings())),
  );

  it.effect("keeps newer workspace choices on disk until those choices are edited", () =>
    Effect.gen(function* () {
      const { settingsPath } = yield* ServerConfig.ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      const service = yield* ServerSettingsModule.ServerSettingsService;
      const id = ProjectId.make("example");
      const newer = {
        defaultThreadEnvMode: "future-workspace",
        worktreeSubmodules: "future-mode",
        environmentIcon: "future-icon",
      };
      const project = {
        worktreeSubmodules: "future-mode",
        disabledSkills: { example: "future-default" },
        futureChoice: 42,
      };
      yield* fs.writeFileString(
        settingsPath,
        JSON.stringify({
          ...newer,
          projectSettingsOverrides: { [id]: project },
        }),
      );
      const settings = yield* service.getSettings;
      assert.isNull(settings.defaultThreadEnvMode);
      assert.isNull(settings.worktreeSubmodules);
      assert.isNull(settings.environmentIcon);
      assert.isUndefined(settings.projectSettingsOverrides[id]?.worktreeSubmodules);
      assert.isUndefined(settings.projectSettingsOverrides[id]?.disabledSkills);
      const readDisk = fs.readFileString(settingsPath).pipe(Effect.map((raw) => JSON.parse(raw)));
      yield* service.updateSettings({
        projectSettingsOverrideKeys: ["defaultAutoPull"],
        projectSettingsOverrides: { [id]: { defaultAutoPull: true } },
      });
      const disk = yield* readDisk;
      assert.equal(disk.defaultThreadEnvMode, newer.defaultThreadEnvMode);
      assert.equal(disk.worktreeSubmodules, newer.worktreeSubmodules);
      assert.equal(disk.environmentIcon, newer.environmentIcon);
      assert.deepEqual(disk.projectSettingsOverrides[id], { ...project, defaultAutoPull: true });

      yield* service.updateSettings({
        defaultThreadEnvMode: "local",
        worktreeSubmodules: null,
        environmentIcon: null,
        projectSettingsOverrideKeys: ["worktreeSubmodules"],
        projectSettingsOverrides: { [id]: { defaultAutoPull: true } },
      });
      const edited = yield* readDisk;
      assert.equal(edited.defaultThreadEnvMode, "local");
      assert.isUndefined(edited.worktreeSubmodules);
      assert.isUndefined(edited.environmentIcon);
      assert.deepEqual(edited.projectSettingsOverrides[id], {
        disabledSkills: project.disabledSkills,
        futureChoice: 42,
        defaultAutoPull: true,
      });
      yield* service.updateSettings({ projectSettingsOverrides: { [id]: null } });
      assert.isUndefined((yield* readDisk).projectSettingsOverrides?.[id]);
    }).pipe(Effect.provide(layerServerSettings())),
  );

  it.effect(
    "applies only the skill switched, including a retry with different capitalization",
    () =>
      Effect.gen(function* () {
        const service = yield* ServerSettingsModule.ServerSettingsService;
        yield* service.updateSettings({ disabledSkills: ["Violet", "Indigo"] });
        const change = yield* decodeSettingsPatch({
          disabledSkills: ["Old"],
          disabledSkillName: "indigo",
        });
        yield* service.updateSettings(change);
        const retry = yield* service.updateSettings(change);
        assert.deepEqual(retry.disabledSkills, ["Violet"]);
        assert.isFalse("disabledSkillName" in retry);
      }).pipe(Effect.provide(layerServerSettings())),
  );

  it.effect("one item it cannot read leaves the rest of a list in use", () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      const service = yield* ServerSettingsModule.ServerSettingsService;
      const script = { name: "Setup", command: "pnpm i", icon: "build", runOnWorktreeCreate: true };
      const file = {
        // A newer build may know more icons than this one.
        defaultProjectScripts: [
          { ...script, id: "setup" },
          { ...script, id: "deploy", icon: "rocket" },
        ],
        providerModelPreferences: {
          codex: { hiddenModels: ["gpt-old"], modelOrder: [] },
          claudeAgent: { hiddenModels: "all" },
        },
      };
      yield* fs.writeFileString(config.settingsPath, JSON.stringify(file));

      const settings = yield* service.getSettings;
      assert.deepEqual(
        settings.defaultProjectScripts.map(({ id }) => id),
        ["setup"],
      );
      assert.deepEqual(settings.providerModelPreferences, {
        [ProviderInstanceId.make("codex")]: { hiddenModels: ["gpt-old"], modelOrder: [] },
      });
      yield* service.updateSettings({ branchNamePrefix: "work" });
      assert.deepEqual(JSON.parse(yield* fs.readFileString(config.settingsPath)), {
        ...file,
        branchNamePrefix: "work",
      });
    }).pipe(Effect.provide(layerServerSettings())),
  );

  it.effect("one value it cannot read leaves the project's other settings in use", () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      const service = yield* ServerSettingsModule.ServerSettingsService;
      const alpha = ProjectId.make("alpha");
      const beta = {
        defaultThreadEnvMode: "worktree",
        enableAgentDeviceAccess: false,
        providerInstances: { codex: { enabled: false }, grok: { enabled: true } },
        mcpServers: { deploy: { enabled: false }, search: { enabled: true } },
        responseStreamingMode: "by-the-word",
      };
      const file = {
        projectSettingsOverrides: {
          alpha: beta,
          beta,
          open: {
            defaultRuntimeMode: "full-access",
            enableAgentBrowserAccess: true,
            enableAgentDeviceAccess: true,
            continueThreadsAfterServerUpdate: true,
            responseStreamingMode: "by-the-word",
          },
        },
      };
      yield* fs.writeFileString(config.settingsPath, JSON.stringify(file));
      const readable = {
        defaultThreadEnvMode: "worktree",
        enableAgentDeviceAccess: false,
        providerInstances: { codex: { enabled: false } },
        mcpServers: { deploy: { enabled: false } },
      };

      // What was off stays off. What gives a project more than the machine has is not used.
      const settings = yield* service.getSettings;
      assert.deepEqual<unknown>(settings.projectSettingsOverrides, {
        alpha: readable,
        beta: readable,
      });

      // An unrelated save keeps the file's own values; an edit keeps what could be read.
      yield* service.updateSettings({ branchNamePrefix: "work" });
      const readProjects = fs
        .readFileString(config.settingsPath)
        .pipe(Effect.map((raw): unknown => JSON.parse(raw).projectSettingsOverrides));
      assert.deepEqual(yield* readProjects, file.projectSettingsOverrides);
      yield* service.updateSettings({
        projectSettingsOverrides: {
          [alpha]: { ...settings.projectSettingsOverrides[alpha], defaultAutoPull: true },
        },
      });
      assert.deepEqual(yield* readProjects, {
        ...file.projectSettingsOverrides,
        alpha: { ...readable, defaultAutoPull: true },
      });
      yield* service.updateSettings({ projectSettingsOverrides: { [alpha]: null } });
      const { alpha: _removed, ...others } = file.projectSettingsOverrides;
      assert.deepEqual(yield* readProjects, others);
    }).pipe(Effect.provide(layerServerSettings())),
  );

  it.effect("has a new key on the disk before the settings say it is stored", () =>
    Effect.gen(function* () {
      const real = yield* FileSystem.FileSystem;
      const steps: string[] = [];
      const kind = (path: string) =>
        path.endsWith("/secrets") ? "folder" : path.includes("/secrets/") ? "key" : "settings";
      const recording = FileSystem.FileSystem.of({
        ...real,
        open: (path, options) =>
          real.open(path, options).pipe(
            Effect.map((file): FileSystem.File =>
              Object.create(file, {
                sync: {
                  value: Effect.tap(file.sync, () =>
                    Effect.sync(() => steps.push(`flush ${kind(path)}`)),
                  ),
                },
              }),
            ),
          ),
        rename: (from, to) =>
          real
            .rename(from, to)
            .pipe(Effect.tap(() => Effect.sync(() => steps.push(`rename ${kind(to)}`)))),
      });
      yield* Effect.gen(function* () {
        const service = yield* ServerSettingsModule.ServerSettingsService;
        yield* service.getSettings;
        steps.length = 0;
        yield* service.updateSettings({
          providerInstances: {
            [ProviderInstanceId.make("codex_personal")]: {
              driver: ProviderDriverKind.make("codex"),
              environment: [{ name: "API_TOKEN", value: "made-up-token", sensitive: true }],
              config: {},
            },
          },
        });
      }).pipe(
        Effect.provide(
          layerServerSettings().pipe(
            Layer.provideMerge(Layer.succeed(FileSystem.FileSystem, recording)),
          ),
        ),
      );
      assert.deepEqual(steps, [
        "flush key",
        "rename key",
        "flush folder",
        "flush settings",
        "rename settings",
      ]);
    }),
  );

  it.effect("one value it cannot read leaves every other setting working and can be saved", () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      const service = yield* ServerSettingsModule.ServerSettingsService;
      const file = {
        // As a newer build might write them.
        responseStreamingMode: "by-the-word",
        providerInstances: {
          codex: { driver: "codex", displayName: "Work", config: { binaryPath: "/x" } },
          claude_2: { driver: 7, displayName: "From a newer build" },
        },
        projectSettingsOverrides: {
          alpha: { defaultThreadEnvMode: "worktree" },
          beta: { continueThreadsAfterServerUpdate: "ask" },
        },
        removeAgentCreditsOnMerge: false,
        github: { tokens: { "github.com": "kept" } },
      };
      const readFile = fs
        .readFileString(config.settingsPath)
        .pipe(Effect.map((raw): Record<string, unknown> => JSON.parse(raw)));
      yield* fs.writeFileString(config.settingsPath, JSON.stringify(file));

      const settings = yield* service.getSettings;
      const work = settings.providerInstances[ProviderInstanceId.make("codex")];
      assert.equal(work?.displayName, "Work");
      assert.deepEqual(Object.keys(settings.providerInstances), ["codex"]);
      assert.isFalse(settings.removeAgentCreditsOnMerge);
      assert.deepEqual(Object.keys(settings.projectSettingsOverrides), ["alpha"]);
      assert.equal(settings.responseStreamingMode, "paragraph");
      // Beta may have said no to resuming, so nothing is resumed on a guess.
      assert.isFalse(settings.continueThreadsAfterServerUpdate);
      assert.deepEqual(yield* readFile, file);

      // A save keeps what it cannot read and writes down none of the stand-ins.
      const saved = yield* service.updateSettings({ removeAgentCreditsOnMerge: true });
      assert.isTrue(saved.removeAgentCreditsOnMerge);
      const others = { ...file, removeAgentCreditsOnMerge: true };
      assert.deepEqual(yield* readFile, others);

      const taken = yield* Effect.flip(
        service.updateProviderInstance({
          operation: "create",
          instanceId: ProviderInstanceId.make("claude_2"),
          instance: { driver: ProviderDriverKind.make("claudeAgent") },
        }),
      );
      assert.equal(taken._tag, "ServerSettingsError");
      assert.deepEqual(yield* readFile, others);

      // A new choice replaces the unreadable one.
      yield* service.updateSettings({
        responseStreamingMode: "turn",
        continueThreadsAfterServerUpdate: true,
      });
      const { responseStreamingMode, providerInstances } = yield* readFile;
      assert.equal(responseStreamingMode, "turn");
      assert.deepEqual(providerInstances, file.providerInstances);
    }).pipe(Effect.provide(layerServerSettings())),
  );

  it.effect("unreadable permission and sharing values fail closed without saving stand-ins", () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      const service = yield* ServerSettingsModule.ServerSettingsService;
      const file = {
        defaultRuntimeMode: "future-strict",
        enableAgentBrowserAccess: "ask",
        autoModelDecision: "local-only",
        confineManagedTunnel: "strict",
        e2eSocket: "strict",
        agentToolPolicy: { enabled: false, providers: { "bad slug": { enabled: false } } },
        providerInstances: {
          codex: { driver: "codex", enabled: false, environment: "bad" },
        },
      };
      yield* fs.writeFileString(config.settingsPath, JSON.stringify(file));
      const settings = yield* service.getSettings;
      assert.equal(settings.defaultRuntimeMode, "approval-required");
      assert.isFalse(settings.enableAgentBrowserAccess);
      assert.isFalse(settings.autoModelDecision);
      assert.isTrue(settings.confineManagedTunnel);
      assert.isTrue(settings.e2eSocket);
      assert.isFalse(settings.agentToolPolicy.enabled);
      assert.isFalse(
        resolveProviderInstanceEnabled(
          settings.providerInstances[ProviderInstanceId.make("codex")]!,
        ),
      );
      // Saving an unrelated setting keeps every unreadable value on disk and writes no stand-in.
      yield* service.updateSettings({ removeAgentCreditsOnMerge: true });
      assert.deepEqual(JSON.parse(yield* fs.readFileString(config.settingsPath)), {
        ...file,
        removeAgentCreditsOnMerge: true,
      });
    }).pipe(Effect.provide(layerServerSettings())),
  );

  it.effect(
    "unreadable project restrictions fail closed and rollback keeps unknown top-level keys, per-entry maps, deletes, and reloads",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const config = yield* ServerConfig.ServerConfig;
          const fs = yield* FileSystem.FileSystem;
          const service = yield* ServerSettingsModule.ServerSettingsService;
          const readFile = fs
            .readFileString(config.settingsPath)
            .pipe(Effect.map((raw): Record<string, unknown> => JSON.parse(raw)));
          const file = {
            futureSettingFromNewerBuild: { strict: true },
            usagePlanPrices: { "codex:pro": 200, future: "free" },
            providerInstances: {
              claude_2: { driver: 7, displayName: "Future" },
            },
            projectSettingsOverrides: {
              beta: {
                enableAgentBrowserAccess: false,
                defaultRuntimeMode: "approval-required",
                responseStreamingMode: "by-the-word",
              },
            },
          };
          yield* fs.writeFileString(config.settingsPath, JSON.stringify(file));
          yield* service.start;
          const settings = yield* service.getSettings;
          assert.isFalse(settings.enableAgentBrowserAccess);
          assert.equal(settings.defaultRuntimeMode, "approval-required");
          assert.isFalse(settings.continueThreadsAfterServerUpdate);
          assert.deepEqual(settings.usagePlanPrices, { "codex:pro": 200 });

          // Editing a sibling price preserves the unreadable entry and unknown top-level key.
          yield* service.updateSettings({ usagePlanPrices: { "claude:max": 100 } });
          assert.deepEqual(yield* readFile, {
            ...file,
            // Beta's own restriction, in the form older builds read.
            projectAgentBrowserAccessOverrides: { beta: false },
            usagePlanPrices: { "codex:pro": 200, "claude:max": 100, future: "free" },
          });

          // Deleting an unreadable provider instance removes it rather than putting it back.
          yield* service.updateProviderInstance({
            operation: "remove",
            instanceId: ProviderInstanceId.make("claude_2"),
          });
          assert.isUndefined((yield* readFile).providerInstances);

          // An external edit while unreadable values remain on disk still reloads.
          const changes = yield* service.subscribeChanges;
          const disk = yield* readFile;
          yield* writeFileStringAtomically({
            filePath: config.settingsPath,
            contents: JSON.stringify({ ...disk, branchNamePrefix: "external" }),
          });
          const reloaded = yield* changes.pipe(Stream.runHead, Effect.timeout("30 seconds"));
          assert.equal(Option.getOrUndefined(reloaded)?.branchNamePrefix, "external");

          // Clean file with only an unknown top-level key from a newer build keeps normal resume
          // and preserves the unknown key across saves.
          yield* writeFileStringAtomically({
            filePath: config.settingsPath,
            contents: JSON.stringify({ futureSettingFromNewerBuild: { strict: true } }),
          });
          const clean = yield* changes.pipe(Stream.runHead, Effect.timeout("30 seconds"));
          assert.isTrue(Option.getOrUndefined(clean)?.continueThreadsAfterServerUpdate);
          yield* service.updateSettings({ removeAgentCreditsOnMerge: true });
          assert.deepEqual(yield* readFile, {
            futureSettingFromNewerBuild: { strict: true },
            removeAgentCreditsOnMerge: true,
            ...(DEFAULT_RUNTIME_MODE === "full-access"
              ? {}
              : { defaultRuntimeMode: "full-access" }),
          });
        }),
      ).pipe(TestClock.withLive, Effect.provide(layerWithReportedWrites())),
  );

  it.effect("a late project provider change or reset preserves other provider choices", () =>
    Effect.gen(function* () {
      const service = yield* ServerSettingsModule.ServerSettingsService;
      const id = ProjectId.make("demo");
      const work = ProviderInstanceId.make("codex_work");
      const other = ProviderInstanceId.make("codex_other");
      const latest = { [other]: { enabled: false } };
      yield* service.updateSettings({
        projectSettingsOverrides: { [id]: { providerInstances: latest } },
      });
      const onlyWork = {
        projectSettingsOverrideKeys: ["providerInstances"],
        projectProviderInstanceId: work,
      };
      const edit = yield* decodeSettingsPatch({
        ...onlyWork,
        projectSettingsOverrides: { [id]: { providerInstances: { [work]: { enabled: true } } } },
      });
      const changed = yield* service.updateSettings(edit);
      assert.deepEqual(changed.projectSettingsOverrides[id]?.providerInstances, {
        ...latest,
        [work]: { enabled: true },
      });
      const reset = yield* decodeSettingsPatch({
        ...onlyWork,
        projectSettingsOverrides: { [id]: null },
      });
      const cleared = yield* service.updateSettings(reset);
      assert.deepEqual(cleared.projectSettingsOverrides[id]?.providerInstances, latest);
    }).pipe(Effect.provide(layerServerSettings())),
  );

  it.effect("updates a single project server and refuses to rename it over a newer one", () =>
    Effect.gen(function* () {
      const service = yield* ServerSettingsModule.ServerSettingsService;
      const id = ProjectId.make("demo");
      const server = (command: string) => ({
        enabled: true,
        transport: { type: "stdio" as const, command, args: [], env: [] },
      });
      const latest = { notes: server("new"), calendar: server("calendar") };
      yield* service.updateSettings({ projectSettingsOverrides: { [id]: { mcpServers: latest } } });
      const change = yield* decodeSettingsPatch({
        projectSettingsOverrideKeys: ["mcpServers"],
        projectMcpServerEdit: { name: "notes", only: "enabled" },
        projectSettingsOverrides: {
          [id]: { mcpServers: { notes: { ...server("old"), enabled: false } } },
        },
      });
      yield* service.updateSettings(change);
      const move = yield* decodeSettingsPatch({
        projectSettingsOverrideKeys: ["mcpServers"],
        projectMcpServerEdit: { from: "notes", name: "calendar", only: "none" },
        projectSettingsOverrides: { [id]: { mcpServers: { calendar: server("old") } } },
      });
      assert.equal((yield* service.updateSettings(move).pipe(Effect.result))._tag, "Failure");
      assert.deepEqual((yield* service.getSettings).projectSettingsOverrides[id]?.mcpServers, {
        ...latest,
        notes: { ...server("new"), enabled: false },
      });
    }).pipe(Effect.provide(layerServerSettings())),
  );

  it.effect("a delayed device host removal touches only the entry shown for confirmation", () =>
    Effect.gen(function* () {
      const service = yield* ServerSettingsModule.ServerSettingsService;
      const host = { id: "one", label: "First", target: "first.invalid" };
      const other = { id: "two", label: "Second", target: "second.invalid" };
      const remove = yield* decodeSettingsPatch({ deviceHosts: [], expectedDeviceHosts: [host] });
      yield* service.updateSettings({ deviceHosts: [host, other] });
      yield* service.updateSettings(remove);
      const retried = yield* service.updateSettings(remove);
      assert.deepEqual(retried.deviceHosts, [other]);
      assert.isFalse("expectedDeviceHosts" in retried);
      const renamed = { ...host, label: "Changed" };
      yield* service.updateSettings({ deviceHosts: [renamed, other] });
      assert.equal((yield* service.updateSettings(remove).pipe(Effect.result))._tag, "Failure");
      assert.deepEqual((yield* service.getSettings).deviceHosts, [renamed, other]);
    }).pipe(Effect.provide(layerServerSettings())),
  );

  it.effect("a stale host editor neither revives a removed host nor discards a new one", () =>
    Effect.gen(function* () {
      const service = yield* ServerSettingsModule.ServerSettingsService;
      const host = { id: "one", label: "First", target: "first.invalid" };
      const other = { id: "two", label: "Second", target: "second.invalid" };
      const edit = yield* decodeSettingsPatch({
        deviceHosts: [{ ...host, label: "Edited" }],
        expectedDeviceHosts: [host],
      });
      const add = yield* decodeSettingsPatch({ deviceHosts: [host], expectedDeviceHosts: [] });
      yield* service.updateSettings({ deviceHosts: [other] });
      assert.equal((yield* service.updateSettings(edit).pipe(Effect.result))._tag, "Failure");
      yield* service.updateSettings(add);
      yield* service.updateSettings(edit);
      const retried = yield* service.updateSettings(edit);
      assert.deepEqual(retried.deviceHosts, [other, { ...host, label: "Edited" }]);
    }).pipe(Effect.provide(layerServerSettings())),
  );

  it.effect("renames the latest MCP server without replacing a name taken elsewhere", () =>
    Effect.gen(function* () {
      const service = yield* ServerSettingsModule.ServerSettingsService;
      const server = (command: string) => ({
        enabled: false,
        transport: { type: "stdio" as const, command, args: [], env: [] },
      });
      const rename = yield* decodeSettingsPatch({
        mcpServers: {
          notes: null,
          diary: { ...server("old"), enabled: true, from: "notes", only: "none" },
        },
      });
      yield* service.updateSettings({ mcpServers: { notes: server("latest") } });
      const moved = yield* service.updateSettings(rename);
      assert.deepEqual(moved.mcpServers, { diary: server("latest") });
      yield* service.updateSettings({ mcpServers: { notes: server("other") } });
      assert.equal((yield* service.updateSettings(rename).pipe(Effect.result))._tag, "Failure");
      assert.deepEqual((yield* service.getSettings).mcpServers, {
        notes: server("other"),
        diary: server("latest"),
      });
    }).pipe(Effect.provide(layerServerSettings())),
  );

  it.effect("a rename that comes twice is saved once, whatever the projects chose meanwhile", () =>
    Effect.gen(function* () {
      const service = yield* ServerSettingsModule.ServerSettingsService;
      const [own, reset] = [ProjectId.make("own"), ProjectId.make("reset")];
      const server = (command: string) => ({
        enabled: true,
        transport: { type: "stdio" as const, command, args: [], env: [] },
      });
      const off = { enabled: false };
      const rename = yield* decodeSettingsPatch({
        mcpServers: { notes: null, diary: { ...server("same"), from: "notes", only: "none" } },
        projectSettingsOverrideKeys: ["mcpServers"],
        projectMcpServerEdit: { from: "notes", name: "diary", only: "none" },
        projectSettingsOverrides: {
          [own]: { mcpServers: { diary: off } },
          [reset]: { mcpServers: { diary: off } },
        },
      });
      // The second project went back to the environment's choice after the page was opened.
      yield* service.updateSettings({
        mcpServers: { notes: server("same") },
        projectSettingsOverrides: { [own]: { mcpServers: { notes: off } } },
      });
      for (const attempt of [rename, rename]) {
        const saved = yield* service.updateSettings(attempt);
        assert.deepEqual(saved.mcpServers, { diary: server("same") });
        assert.deepEqual(saved.projectSettingsOverrides[own]?.mcpServers, { diary: off });
        assert.deepEqual(saved.projectSettingsOverrides[reset]?.mcpServers ?? {}, {});
      }

      const project = yield* decodeSettingsPatch({
        projectSettingsOverrideKeys: ["mcpServers"],
        projectMcpServerEdit: { from: "mine", name: "ours", only: "none" },
        projectSettingsOverrides: { [own]: { mcpServers: { ours: server("own") } } },
      });
      // Its own server is gone, so there is nothing to rename.
      assert.equal((yield* service.updateSettings(project).pipe(Effect.result))._tag, "Failure");
      yield* service.updateSettings({
        projectSettingsOverrides: { [own]: { mcpServers: { mine: server("own") } } },
      });
      for (const attempt of [project, project]) {
        const saved = yield* service.updateSettings(attempt);
        assert.deepEqual(saved.projectSettingsOverrides[own]?.mcpServers, { ours: server("own") });
      }
    }).pipe(Effect.provide(layerServerSettings())),
  );

  it.effect("a delayed MCP switch changes only the switch on a still installed server", () =>
    Effect.gen(function* () {
      const service = yield* ServerSettingsModule.ServerSettingsService;
      const server = (command: string) => ({
        enabled: true,
        transport: { type: "stdio" as const, command, args: [], env: [] },
      });
      const change = yield* decodeSettingsPatch({
        mcpServers: { notes: { ...server("old"), enabled: false, only: "enabled" } },
      });
      yield* service.updateSettings({ mcpServers: { notes: server("new") } });
      const result = yield* service.updateSettings(change);
      assert.deepEqual(result.mcpServers.notes, { ...server("new"), enabled: false });
      yield* service.updateSettings({ mcpServers: { notes: null } });
      assert.equal((yield* service.updateSettings(change).pipe(Effect.result))._tag, "Failure");
      assert.deepEqual((yield* service.getSettings).mcpServers, {});
    }).pipe(Effect.provide(layerServerSettings())),
  );

  it.effect("applies only edited provider fields and never revives a removed account", () =>
    Effect.gen(function* () {
      const service = yield* ServerSettingsModule.ServerSettingsService;
      const instanceId = ProviderInstanceId.make("codex_work");
      const driver = ProviderDriverKind.make("codex");
      const old = { driver, displayName: "Work", config: { binaryPath: "old" } };
      const latest = {
        ...old,
        enabled: false,
        config: { binaryPath: "old", customModels: ["rain"] },
      };
      yield* service.updateProviderInstance({ operation: "create", instanceId, instance: latest });
      const edit = decodeProviderMutation(
        providerInstanceEdit(instanceId, old, { driver, config: { binaryPath: "new" } }),
      );
      const expected = {
        driver,
        enabled: false,
        config: { binaryPath: "new", customModels: ["rain"] },
      };
      for (const attempt of [edit, edit]) {
        const result = yield* service.updateProviderInstance(attempt);
        assert.deepEqual(result.providerInstances[instanceId], expected);
      }
      yield* service.updateProviderInstance({ operation: "remove", instanceId });
      const result = yield* service.updateProviderInstance(edit).pipe(Effect.result);
      assert.equal(result._tag, "Failure");
      assert.isUndefined((yield* service.getSettings).providerInstances[instanceId]);
    }).pipe(Effect.provide(layerServerSettings())),
  );

  it.effect("keeps other custom models on a late add, edit, removal or retry", () =>
    Effect.gen(function* () {
      const service = yield* ServerSettingsModule.ServerSettingsService;
      const instanceId = ProviderInstanceId.make("codex_work");
      const instance = (...customModels: unknown[]) => ({
        driver: ProviderDriverKind.make("codex"),
        config: { customModels },
      });
      const old = instance("old", "gone", "keep");
      const renamed = { slug: "keep", name: "Kept" };
      const latest = instance("old", renamed, "other");
      yield* service.updateProviderInstance({ operation: "create", instanceId, instance: latest });
      const edit = decodeProviderMutation(
        providerInstanceEdit(instanceId, old, instance("gone", "keep", "new")),
      );
      for (const attempt of [edit, edit]) {
        const result = yield* service.updateProviderInstance(attempt);
        assert.deepEqual(result.providerInstances[instanceId], instance(renamed, "other", "new"));
      }
      const result = yield* service.updateProviderInstance(
        providerInstanceEdit(
          instanceId,
          old,
          instance("old", "gone", { slug: "keep", name: "Second" }),
        ),
      );
      assert.deepEqual(
        result.providerInstances[instanceId],
        instance({ slug: "keep", name: "Second" }, "other", "new"),
      );
    }).pipe(Effect.provide(layerServerSettings())),
  );

  it.effect("a model rename and its option edits can arrive in either order", () =>
    Effect.gen(function* () {
      const service = yield* ServerSettingsModule.ServerSettingsService;
      const instance = (model: unknown) => ({
        driver: ProviderDriverKind.make("codex"),
        config: { customModels: [model] },
      });
      const rename = { slug: "birch", name: "Amber" };
      const options = { slug: "birch", capabilities: { contextWindow: 64000 } };
      const original = instance("birch");
      for (const [id, first, last] of [
        ["first", rename, options],
        ["second", options, rename],
      ] as const) {
        const instanceId = ProviderInstanceId.make(id);
        yield* service.updateProviderInstance({
          operation: "create",
          instanceId,
          instance: instance(first),
        });
        const edit = decodeProviderMutation(
          providerInstanceEdit(instanceId, original, instance(last)),
        );
        yield* service.updateProviderInstance(edit);
        const result = yield* service.updateProviderInstance(edit);
        assert.deepEqual(result.providerInstances[instanceId], instance({ ...rename, ...options }));
      }
    }).pipe(Effect.provide(layerServerSettings())),
  );

  it.effect("keeps newer environment variables when adding and clearing other rows", () =>
    Effect.gen(function* () {
      const service = yield* ServerSettingsModule.ServerSettingsService;
      const instanceId = ProviderInstanceId.make("codex_work");
      const instance = (values: Record<string, string>) => ({
        driver: ProviderDriverKind.make("codex"),
        environment: Object.entries(values).map(([name, value]) => ({
          name,
          value,
          sensitive: false,
        })),
      });
      const old = instance({ A: "first", B: "second" });
      const latest = instance({ A: "first", B: "edited", C: "added" });
      yield* service.updateProviderInstance({ operation: "create", instanceId, instance: latest });
      const edit = decodeProviderMutation(
        providerInstanceEdit(instanceId, old, instance({ B: "second", D: "last" })),
      );
      for (const attempt of [edit, edit]) {
        const result = yield* service.updateProviderInstance(attempt);
        assert.deepEqual(
          result.providerInstances[instanceId]?.environment,
          instance({ B: "edited", C: "added", D: "last" }).environment,
        );
      }
      // A concurrent add took the name the other window is renaming B to.
      const rename = providerInstanceEdit(instanceId, old, instance({ A: "first", C: "second" }));
      const collision = yield* service.updateProviderInstance(rename).pipe(Effect.result);
      assert.equal(collision._tag, "Failure");
      assert.deepEqual(
        (yield* service.getSettings).providerInstances[instanceId]?.environment,
        instance({ B: "edited", C: "added", D: "last" }).environment,
      );
    }).pipe(Effect.provide(layerServerSettings())),
  );

  it.effect("takes the same new variable twice, as after a lost answer", () =>
    Effect.gen(function* () {
      const service = yield* ServerSettingsModule.ServerSettingsService;
      const instanceId = ProviderInstanceId.make("codex_work");
      const driver = ProviderDriverKind.make("codex");
      yield* service.updateProviderInstance({
        operation: "create",
        instanceId,
        instance: { driver },
      });
      // The page marks a value that was just typed.
      const typed = { valueRedacted: false };
      const environment = [
        { name: "TOKEN", value: "rain", sensitive: true, ...typed },
        { name: "REGION", value: "north", sensitive: false, ...typed },
      ];
      const edit = decodeProviderMutation(
        providerInstanceEdit(instanceId, { driver }, { driver, environment }),
      );
      for (const attempt of [edit, edit]) {
        const saved = yield* service.updateProviderInstance(attempt);
        assert.deepEqual(
          saved.providerInstances[instanceId]?.environment?.map(({ name, value }) => [name, value]),
          [
            ["TOKEN", "rain"],
            ["REGION", "north"],
          ],
        );
      }
    }).pipe(Effect.provide(layerServerSettings())),
  );

  it.effect("creates provider instances atomically without overwriting a concurrent add", () =>
    Effect.gen(function* () {
      const serverSettings = yield* ServerSettingsModule.ServerSettingsService;
      const instanceId = ProviderInstanceId.make("acpRegistry_shared");
      const results = yield* Effect.all(
        ["First", "Second"].map((displayName) =>
          serverSettings
            .updateProviderInstance({
              operation: "create",
              instanceId,
              instance: {
                driver: ProviderDriverKind.make("acpRegistry"),
                displayName,
                config: { agentId: "shared", distribution: "auto" },
              },
            })
            .pipe(Effect.result),
        ),
        { concurrency: "unbounded" },
      );

      assert.equal(results.filter((result) => result._tag === "Success").length, 1);
      assert.equal(results.filter((result) => result._tag === "Failure").length, 1);
      assert.isTrue(
        ["First", "Second"].includes(
          (yield* serverSettings.getSettings).providerInstances[instanceId]?.displayName ?? "",
        ),
      );
    }).pipe(Effect.provide(layerServerSettings())),
  );

  it.effect("pauses provider-instance mutations while a settings snapshot is in use", () =>
    Effect.gen(function* () {
      const serverSettings = yield* ServerSettingsModule.ServerSettingsService;
      const snapshotEntered = yield* Deferred.make<void>();
      const releaseSnapshot = yield* Deferred.make<void>();
      const mutationCompleted = yield* Deferred.make<void>();
      const instanceId = ProviderInstanceId.make("acpRegistry_kilo");

      const snapshotFiber = yield* serverSettings
        .withSettingsSnapshot(() =>
          Deferred.succeed(snapshotEntered, undefined).pipe(
            Effect.andThen(Deferred.await(releaseSnapshot)),
          ),
        )
        .pipe(Effect.forkChild({ startImmediately: true }));
      yield* Deferred.await(snapshotEntered);

      const mutationFiber = yield* serverSettings
        .updateProviderInstance({
          operation: "upsert",
          instanceId,
          instance: {
            driver: ProviderDriverKind.make("acpRegistry"),
            displayName: "Kilo",
            config: { agentId: "kilo", distribution: "auto" },
          },
        })
        .pipe(
          Effect.tap(() => Deferred.succeed(mutationCompleted, undefined)),
          Effect.forkChild({ startImmediately: true }),
        );
      yield* Effect.yieldNow;

      assert.isTrue(Option.isNone(yield* Deferred.poll(mutationCompleted)));
      yield* Deferred.succeed(releaseSnapshot, undefined);
      yield* Fiber.join(snapshotFiber);
      yield* Fiber.join(mutationFiber);
      assert.equal(
        (yield* serverSettings.getSettings).providerInstances[instanceId]?.displayName,
        "Kilo",
      );
    }).pipe(Effect.provide(layerServerSettings())),
  );

  it.effect("buffers changes after a subscription is acquired but before it is consumed", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const serverSettings = yield* ServerSettingsModule.ServerSettingsService;
        const changes = yield* serverSettings.subscribeChanges;

        yield* serverSettings.updateSettings({
          addProjectBaseDirectory: "~/next",
        });

        const firstChange = yield* changes.pipe(Stream.runHead, Effect.timeout("30 seconds"));
        assert.equal(Option.getOrUndefined(firstChange)?.addProjectBaseDirectory, "~/next");
      }),
    ).pipe(Effect.provide(layerServerSettings())),
  );

  it.effect("preserves saved usage settings during cleanup edits and removes custom prices", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const serverConfig = yield* ServerConfig.ServerConfig;
        const fileSystem = yield* FileSystem.FileSystem;
        const serverSettings = yield* ServerSettingsModule.ServerSettingsService;
        const prices = {
          inputCostPerMillionTokens: 2,
          outputCostPerMillionTokens: 8,
          cacheReadCostPerMillionTokens: 0,
        };
        const readPersisted = fileSystem
          .readFileString(serverConfig.settingsPath)
          .pipe(Effect.flatMap(Schema.decodeUnknownEffect(Schema.fromJsonString(ServerSettings))));

        yield* serverSettings.updateSettings({ usagePriceOverrides: { "example-model": prices } });
        const usageModelAliases = { "example-preview": "example-model" };
        const sourceId = UsageLimitSourceId.make("hub");
        const usageLimitSources = {
          [sourceId]: {
            kind: "cliproxy" as const,
            url: "https://hub.example.test",
            managementKey: "",
            enabled: true,
          },
        };
        const saved = yield* serverSettings.updateSettings({
          usageModelAliases,
          usageLimitSources,
        });
        const updated = yield* serverSettings.updateSettings({
          storageCleanup: { worktreeSettledAfterDays: 0, worktreeKeepWhen: "any-local-files" },
        });
        assert.deepStrictEqual(updated.usageLimitSources, saved.usageLimitSources);
        const persisted = yield* readPersisted;
        assert.deepStrictEqual(persisted.usagePriceOverrides, { "example-model": prices });
        assert.deepStrictEqual(persisted.usageModelAliases, usageModelAliases);
        assert.deepStrictEqual(persisted.usageLimitSources, usageLimitSources);
        assert.equal(persisted.storageCleanup.worktreeSettledAfterDays, 0);
        assert.equal(persisted.storageCleanup.worktreeKeepWhen, "any-local-files");

        yield* serverSettings.updateSettings({ usagePriceOverrides: { "example-model": null } });
        const restored = yield* readPersisted;
        assert.deepStrictEqual(restored.usagePriceOverrides, {});
      }),
    ).pipe(Effect.provide(layerServerSettings())),
  );

  it.effect("persists and broadcasts thread settlement settings", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const serverConfig = yield* ServerConfig.ServerConfig;
        const fileSystem = yield* FileSystem.FileSystem;
        const serverSettings = yield* ServerSettingsModule.ServerSettingsService;
        const changes = yield* serverSettings.subscribeChanges;

        const next = yield* serverSettings.updateSettings({
          sidebarAutoSettleAfterDays: null,
          sidebarAutoSettleOnMerge: false,
        });
        const change = Option.getOrUndefined(yield* Stream.runHead(changes));
        const raw = yield* fileSystem.readFileString(serverConfig.settingsPath);
        // Inspect raw persisted JSON before schema decoding can apply defaults.
        const persisted = JSON.parse(raw) as Record<string, unknown>;

        assert.strictEqual(next.sidebarAutoSettleAfterDays, null);
        assert.isFalse(next.sidebarAutoSettleOnMerge);
        assert.strictEqual(change?.sidebarAutoSettleAfterDays, null);
        assert.isFalse(change?.sidebarAutoSettleOnMerge);
        assert.strictEqual(persisted.sidebarAutoSettleAfterDays, null);
        assert.isFalse(persisted.sidebarAutoSettleOnMerge);
      }),
    ).pipe(Effect.provide(layerServerSettings())),
  );

  it.effect("preserves model when switching providers via textGenerationModelSelection", () =>
    Effect.gen(function* () {
      const serverSettings = yield* ServerSettingsModule.ServerSettingsService;

      // Start with Claude text generation selection
      yield* serverSettings.updateSettings({
        textGenerationModelSelection: {
          instanceId: ProviderInstanceId.make("claudeAgent"),
          model: "claude-sonnet-4-6",
          options: createModelSelection(
            ProviderInstanceId.make("claudeAgent"),
            "claude-sonnet-4-6",
            [{ id: "effort", value: "high" }],
          ).options!,
        },
      });

      // Switch to Codex — the stale Claude "effort" in options must not
      // cause the update to lose the selected model.
      const next = yield* serverSettings.updateSettings({
        textGenerationModelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5.4",
          options: createModelSelection(ProviderInstanceId.make("codex"), "gpt-5.4", [
            { id: "reasoningEffort", value: "high" },
          ]).options!,
        },
      });

      assert.deepEqual(
        next.textGenerationModelSelection,
        createModelSelection(ProviderInstanceId.make("codex"), "gpt-5.4", [
          { id: "reasoningEffort", value: "high" },
        ]),
      );
    }).pipe(Effect.provide(layerServerSettings())),
  );

  it.effect("preserves custom provider instance text generation selections", () =>
    Effect.gen(function* () {
      const serverSettings = yield* ServerSettingsModule.ServerSettingsService;

      const next = yield* serverSettings.updateSettings({
        providerInstances: {
          [ProviderInstanceId.make("claude_openrouter")]: {
            driver: ProviderDriverKind.make("claudeAgent"),
            enabled: true,
            config: { customModels: ["openai/gpt-5.5"] },
          },
        },
        textGenerationModelSelection: {
          instanceId: ProviderInstanceId.make("claude_openrouter"),
          model: "openai/gpt-5.5",
        },
      });

      assert.deepEqual(next.textGenerationModelSelection, {
        instanceId: ProviderInstanceId.make("claude_openrouter"),
        model: "openai/gpt-5.5",
      });
    }).pipe(Effect.provide(layerServerSettings())),
  );

  it.effect(
    "keeps a custom instance's selection when the driver's default instance is disabled",
    () =>
      Effect.gen(function* () {
        const serverSettings = yield* ServerSettingsModule.ServerSettingsService;
        const instanceId = ProviderInstanceId.make("claude_openrouter");

        const next = yield* serverSettings.updateSettings({
          providerInstances: {
            [ProviderInstanceId.make("claudeAgent")]: {
              driver: ProviderDriverKind.make("claudeAgent"),
              enabled: false,
            },
            [instanceId]: {
              driver: ProviderDriverKind.make("claudeAgent"),
              enabled: true,
              config: { customModels: ["openai/gpt-5.5"] },
            },
          },
          textGenerationModelSelection: {
            instanceId,
            model: "openai/gpt-5.5",
          },
        });

        assert.deepEqual(next.textGenerationModelSelection, {
          instanceId,
          model: "openai/gpt-5.5",
        });
      }).pipe(Effect.provide(layerServerSettings())),
  );

  // Only driver-keyed instances are fallback candidates; a custom instance id
  // is not one, so the selection stays put until the user changes it.
  it.effect.each(["codex"])(
    "falls back to enabled instance %s after disabling the selection",
    (fallbackId) =>
      Effect.scoped(
        Effect.gen(function* () {
          const serverSettings = yield* ServerSettingsModule.ServerSettingsService;
          const serverConfig = yield* ServerConfig.ServerConfig;
          const fileSystem = yield* FileSystem.FileSystem;
          const writerId = ProviderInstanceId.make("writer");
          const fallbackInstanceId = ProviderInstanceId.make(fallbackId);
          const selection = { instanceId: writerId, model: "claude-sonnet-4-6" };
          const providerInstances = {
            [ProviderInstanceId.make("claudeAgent")]: {
              driver: ProviderDriverKind.make("claudeAgent"),
              enabled: false,
            },
            [fallbackInstanceId]: {
              driver: ProviderDriverKind.make("codex"),
              enabled: true,
              config: {},
            },
            [writerId]: {
              driver: ProviderDriverKind.make("claudeAgent"),
              enabled: true,
              config: {},
            },
          };

          yield* serverSettings.updateSettings({
            providerInstances,
            textGenerationModelSelection: selection,
          });
          const changes = yield* serverSettings.subscribeChanges;

          const next = yield* serverSettings.updateSettings({
            providerInstances: {
              ...providerInstances,
              [writerId]: { ...providerInstances[writerId]!, enabled: false },
            },
          });
          const fallbackSelection = {
            instanceId: fallbackInstanceId,
            model: DEFAULT_SERVER_SETTINGS.textGenerationModelSelection.model,
          };
          assert.deepEqual(next.textGenerationModelSelection, fallbackSelection);
          assert.deepEqual(
            (yield* serverSettings.getSettings).textGenerationModelSelection,
            fallbackSelection,
          );
          const change = Option.getOrUndefined(yield* Stream.runHead(changes));
          assert.deepEqual(change?.textGenerationModelSelection, fallbackSelection);

          const persisted = yield* fileSystem
            .readFileString(serverConfig.settingsPath)
            .pipe(
              Effect.flatMap(Schema.decodeUnknownEffect(Schema.fromJsonString(ServerSettings))),
            );
          assert.deepEqual(persisted.textGenerationModelSelection, selection);

          const restored = yield* serverSettings.updateSettings({ providerInstances });
          assert.deepEqual(restored.textGenerationModelSelection, selection);
        }),
      ).pipe(Effect.provide(layerServerSettings())),
  );

  it.effect("skips explicitly disabled default instances when choosing a fallback", () =>
    Effect.gen(function* () {
      const serverSettings = yield* ServerSettingsModule.ServerSettingsService;
      const next = yield* serverSettings.updateSettings({
        providerInstances: {
          [ProviderInstanceId.make("codex")]: {
            driver: ProviderDriverKind.make("codex"),
            enabled: false,
            config: {},
          },
        },
      });

      assert.equal(next.textGenerationModelSelection.instanceId, "claudeAgent");
      assert.equal(next.textGenerationModelSelection.model, "claude-haiku-5-5");
    }).pipe(Effect.provide(layerServerSettings())),
  );

  // A backend behind a custom model may refuse the built-in default (#12651).
  it.effect("falls back to the thread default when it is a custom model on that instance", () =>
    Effect.gen(function* () {
      const serverSettings = yield* ServerSettingsModule.ServerSettingsService;
      const claude = ProviderInstanceId.make("claudeAgent");
      const providerInstances = {
        [ProviderInstanceId.make("codex")]: {
          driver: ProviderDriverKind.make("codex"),
          enabled: false,
          config: {},
        },
        [claude]: {
          driver: ProviderDriverKind.make("claudeAgent"),
          config: { customModels: ["z-ai/glm-5.3-flash"] },
        },
      };

      const custom = yield* serverSettings.updateSettings({
        providerInstances,
        defaultModelSelection: {
          instanceId: claude,
          model: "z-ai/glm-5.3-flash",
          options: [{ id: "thinking", value: false }],
        },
      });
      assert.deepEqual(custom.textGenerationModelSelection, {
        instanceId: claude,
        model: "z-ai/glm-5.3-flash",
        options: [{ id: "thinking", value: false }],
      });

      const builtIn = yield* serverSettings.updateSettings({
        defaultModelSelection: { instanceId: claude, model: "claude-fable-5-1" },
      });
      assert.equal(builtIn.textGenerationModelSelection.model, "claude-haiku-5-5");
    }).pipe(Effect.provide(layerServerSettings())),
  );

  it.effect("preserves enabled text generation selections for non-built-in drivers", () =>
    Effect.gen(function* () {
      const serverSettings = yield* ServerSettingsModule.ServerSettingsService;
      const instanceId = ProviderInstanceId.make("openrouter_text");

      const next = yield* serverSettings.updateSettings({
        providerInstances: {
          [instanceId]: {
            driver: ProviderDriverKind.make("openrouter"),
            enabled: true,
            config: { customModels: ["openai/gpt-5.5"] },
          },
        },
        textGenerationModelSelection: {
          instanceId,
          model: "openai/gpt-5.5",
        },
      });

      assert.deepEqual(next.textGenerationModelSelection, {
        instanceId,
        model: "openai/gpt-5.5",
      });
    }).pipe(Effect.provide(layerServerSettings())),
  );

  it.effect(
    "preserves the source control writer selection when its provider instance is disabled",
    () =>
      Effect.gen(function* () {
        const serverSettings = yield* ServerSettingsModule.ServerSettingsService;
        const serverConfig = yield* ServerConfig.ServerConfig;
        const fileSystem = yield* FileSystem.FileSystem;
        const instanceId = ProviderInstanceId.make("codex_writer");
        const sourceControlWriterModelSelection = {
          instanceId,
          model: "gpt-5.4-mini",
        };

        yield* serverSettings.updateSettings({
          providerInstances: {
            [instanceId]: {
              driver: ProviderDriverKind.make("codex"),
              enabled: true,
              config: {},
            },
          },
          sourceControlWriterModelSelection,
        });

        const next = yield* serverSettings.updateSettings({
          providerInstances: {
            [instanceId]: {
              driver: ProviderDriverKind.make("codex"),
              enabled: false,
              config: {},
            },
          },
        });

        assert.deepEqual(next.sourceControlWriterModelSelection, sourceControlWriterModelSelection);
        assert.deepEqual(
          ServerSettingsModule.resolveSourceControlWriterModelSelection(next, undefined, null),
          next.textGenerationModelSelection,
        );
        assert.deepEqual(
          (yield* serverSettings.getSettings).sourceControlWriterModelSelection,
          sourceControlWriterModelSelection,
        );

        const raw = yield* fileSystem.readFileString(serverConfig.settingsPath);
        assert.deepEqual(
          JSON.parse(raw).sourceControlWriterModelSelection,
          sourceControlWriterModelSelection,
        );

        const restored = yield* serverSettings.updateSettings({
          providerInstances: {
            [instanceId]: {
              driver: ProviderDriverKind.make("codex"),
              enabled: true,
              config: {},
            },
          },
        });
        assert.deepEqual(
          ServerSettingsModule.resolveSourceControlWriterModelSelection(restored, undefined, null),
          sourceControlWriterModelSelection,
        );
      }).pipe(Effect.provide(layerServerSettings())),
  );

  it.effect("drops stale text generation options when resetting model selection", () =>
    Effect.gen(function* () {
      const serverSettings = yield* ServerSettingsModule.ServerSettingsService;

      yield* serverSettings.updateSettings({
        textGenerationModelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: DEFAULT_SERVER_SETTINGS.textGenerationModelSelection.model,
          options: createModelSelection(
            ProviderInstanceId.make("codex"),
            DEFAULT_SERVER_SETTINGS.textGenerationModelSelection.model,
            [
              { id: "reasoningEffort", value: "high" },
              { id: "fastMode", value: true },
            ],
          ).options!,
        },
      });

      const next = yield* serverSettings.updateSettings({
        textGenerationModelSelection: {
          instanceId: DEFAULT_SERVER_SETTINGS.textGenerationModelSelection.instanceId,
          model: DEFAULT_SERVER_SETTINGS.textGenerationModelSelection.model,
        },
      });

      assert.deepEqual(next.textGenerationModelSelection, {
        instanceId: DEFAULT_SERVER_SETTINGS.textGenerationModelSelection.instanceId,
        model: DEFAULT_SERVER_SETTINGS.textGenerationModelSelection.model,
      });
    }).pipe(Effect.provide(layerServerSettings())),
  );

  it.effect("replaces provider instance maps when clearing optional fields", () =>
    Effect.gen(function* () {
      const serverSettings = yield* ServerSettingsModule.ServerSettingsService;
      const codexId = ProviderInstanceId.make("codex");

      yield* serverSettings.updateSettings({
        providerInstances: {
          [codexId]: {
            driver: ProviderDriverKind.make("codex"),
            displayName: "Codex Work",
            accentColor: "#7c3aed",
            enabled: true,
            config: { homePath: "~/.codex" },
          },
        },
      });

      const next = yield* serverSettings.updateSettings({
        providerInstances: {
          [codexId]: {
            driver: ProviderDriverKind.make("codex"),
            displayName: "Codex Work",
            enabled: true,
            config: { homePath: "~/.codex" },
          },
        },
      });

      assert.deepEqual(next.providerInstances[codexId], {
        driver: ProviderDriverKind.make("codex"),
        displayName: "Codex Work",
        enabled: true,
        config: { homePath: "~/.codex" },
      });
    }).pipe(Effect.provide(layerServerSettings())),
  );

  it.effect("moves customized legacy provider settings into default instances on load", () =>
    Effect.gen(function* () {
      const serverConfig = yield* ServerConfig.ServerConfig;
      const fileSystem = yield* FileSystem.FileSystem;
      const serverSettings = yield* ServerSettingsModule.ServerSettingsService;
      yield* fileSystem.writeFileString(
        serverConfig.settingsPath,
        JSON.stringify({
          addProjectBaseDirectory: "~/Development",
          providers: {
            codex: { binaryPath: "/opt/guard/bin/codex" },
            claudeAgent: { enabled: false },
            cursor: { enabled: false },
            grok: { enabled: false },
            opencode: { enabled: false },
          },
        }),
      );

      const settings = yield* serverSettings.getSettings;

      assert.deepEqual(settings.providerInstances, {
        [ProviderInstanceId.make("codex")]: {
          driver: ProviderDriverKind.make("codex"),
          config: { binaryPath: "/opt/guard/bin/codex" },
        },
        [ProviderInstanceId.make("claudeAgent")]: {
          driver: ProviderDriverKind.make("claudeAgent"),
          enabled: false,
          config: {},
        },
      });
      // The file is rewritten once: instances persist and the retired map is gone.
      const persisted = JSON.parse(yield* fileSystem.readFileString(serverConfig.settingsPath));
      assert.isUndefined(persisted.providers);
      assert.equal(persisted.addProjectBaseDirectory, "~/Development");
      assert.deepEqual(persisted.providerInstances.codex, {
        driver: "codex",
        config: { binaryPath: "/opt/guard/bin/codex" },
      });
    }).pipe(Effect.provide(layerServerSettings())),
  );

  it.effect("keeps an explicit default instance over the legacy blob for its driver", () =>
    Effect.gen(function* () {
      const serverConfig = yield* ServerConfig.ServerConfig;
      const fileSystem = yield* FileSystem.FileSystem;
      const serverSettings = yield* ServerSettingsModule.ServerSettingsService;
      yield* fileSystem.writeFileString(
        serverConfig.settingsPath,
        JSON.stringify({
          providers: { codex: { binaryPath: "/legacy/codex" } },
          providerInstances: {
            codex: { driver: "codex", enabled: true, config: { binaryPath: "/explicit/codex" } },
          },
        }),
      );

      const settings = yield* serverSettings.getSettings;

      assert.deepEqual(settings.providerInstances[ProviderInstanceId.make("codex")], {
        driver: ProviderDriverKind.make("codex"),
        enabled: true,
        config: { binaryPath: "/explicit/codex" },
      });
    }).pipe(Effect.provide(layerServerSettings())),
  );

  it.effect("enables previously used optional providers while migrating legacy settings", () =>
    Effect.gen(function* () {
      const serverConfig = yield* ServerConfig.ServerConfig;
      const fileSystem = yield* FileSystem.FileSystem;
      const serverSettings = yield* ServerSettingsModule.ServerSettingsService;
      yield* fileSystem.writeFileString(
        serverConfig.settingsPath,
        JSON.stringify({
          providers: { opencode: { serverUrl: "http://127.0.0.1:4096" }, cursor: {} },
          providerInstances: {
            cursor_work: { driver: "cursor", config: {} },
            opencode_unused: { driver: "opencode", config: {} },
          },
        }),
      );
      yield* recordProviderUsage("opencode");
      yield* recordProviderUsage("grok", null);
      yield* recordProviderUsage("cursor", "cursor_work");

      const settings = yield* serverSettings.getSettings;

      assert.deepEqual(settings.providerInstances[ProviderInstanceId.make("opencode")], {
        driver: ProviderDriverKind.make("opencode"),
        enabled: true,
        config: { serverUrl: "http://127.0.0.1:4096" },
      });
      // Used without any legacy blob or instance: the slot is created enabled.
      assert.isTrue(settings.providerInstances[ProviderInstanceId.make("grok")]?.enabled);
      assert.isTrue(settings.providerInstances[ProviderInstanceId.make("cursor_work")]?.enabled);
      // Using any cursor instance counts as opting into the driver.
      assert.isTrue(settings.providerInstances[ProviderInstanceId.make("cursor")]?.enabled);
      const unused = settings.providerInstances[ProviderInstanceId.make("opencode_unused")];
      assert.isDefined(unused);
      assert.isFalse(resolveProviderInstanceEnabled(unused));
    }).pipe(Effect.provide(layerServerSettings())),
  );

  it.effect("keeps explicit legacy disables even when provider history shows use", () =>
    Effect.gen(function* () {
      const serverConfig = yield* ServerConfig.ServerConfig;
      const fileSystem = yield* FileSystem.FileSystem;
      const serverSettings = yield* ServerSettingsModule.ServerSettingsService;
      yield* fileSystem.writeFileString(
        serverConfig.settingsPath,
        JSON.stringify({ providers: { grok: { enabled: false, binaryPath: "/opt/grok" } } }),
      );
      yield* recordProviderUsage("grok");

      const settings = yield* serverSettings.getSettings;

      assert.deepEqual(settings.providerInstances[ProviderInstanceId.make("grok")], {
        driver: ProviderDriverKind.make("grok"),
        enabled: false,
        config: { binaryPath: "/opt/grok" },
      });
    }).pipe(Effect.provide(layerServerSettings())),
  );

  it.effect("runs provider history only for files that still carry the legacy map", () =>
    Effect.gen(function* () {
      const serverConfig = yield* ServerConfig.ServerConfig;
      const fileSystem = yield* FileSystem.FileSystem;
      const serverSettings = yield* ServerSettingsModule.ServerSettingsService;
      yield* fileSystem.writeFileString(serverConfig.settingsPath, "{}");
      yield* recordProviderUsage("grok");

      const settings = yield* serverSettings.getSettings;

      assert.deepEqual(settings.providerInstances, {});
    }).pipe(Effect.provide(layerServerSettings())),
  );

  it.effect("migrates legacy providers from an invalid file without rewriting it", () =>
    Effect.gen(function* () {
      const serverConfig = yield* ServerConfig.ServerConfig;
      const fileSystem = yield* FileSystem.FileSystem;
      const serverSettings = yield* ServerSettingsModule.ServerSettingsService;
      const raw =
        '{"addProjectBaseDirectory":42,"continueThreadsAfterServerUpdate":"false","providers":{"codex":{"binaryPath":"/x"}}}';
      yield* fileSystem.writeFileString(serverConfig.settingsPath, raw);

      const settings = yield* serverSettings.getSettings;

      // The readable provider settings still apply, but the file stays for the user to repair.
      assert.deepEqual(settings.providerInstances[ProviderInstanceId.make("codex")], {
        driver: ProviderDriverKind.make("codex"),
        config: { binaryPath: "/x" },
      });
      // An unreadable file may hold an opt-out, so threads are not resumed on a guess.
      assert.isFalse(settings.continueThreadsAfterServerUpdate);
      assert.equal(yield* fileSystem.readFileString(serverConfig.settingsPath), raw);
    }).pipe(Effect.provide(layerServerSettings())),
  );

  it.effect("skips a disabled provider instance when picking the text generation fallback", () =>
    Effect.gen(function* () {
      const serverConfig = yield* ServerConfig.ServerConfig;
      const fileSystem = yield* FileSystem.FileSystem;
      const serverSettings = yield* ServerSettingsModule.ServerSettingsService;
      yield* fileSystem.writeFileString(
        serverConfig.settingsPath,
        '{"providerInstances":{"codex":{"driver":"codex","enabled":false,"config":{}}}}',
      );

      const settings = yield* serverSettings.getSettings;

      assert.equal(settings.textGenerationModelSelection.instanceId, "claudeAgent");
    }).pipe(Effect.provide(layerServerSettings())),
  );

  it.effect("keeps a default-off provider's new instance disabled and sparse on disk", () =>
    Effect.gen(function* () {
      const serverConfig = yield* ServerConfig.ServerConfig;
      const fileSystem = yield* FileSystem.FileSystem;
      const serverSettings = yield* ServerSettingsModule.ServerSettingsService;

      const next = yield* serverSettings.updateSettings({
        providerInstances: {
          [ProviderInstanceId.make("grok")]: {
            driver: ProviderDriverKind.make("grok"),
            config: {},
          },
        },
      });

      const grok = next.providerInstances[ProviderInstanceId.make("grok")];
      assert.isDefined(grok);
      assert.isFalse(resolveProviderInstanceEnabled(grok));
      const persisted = JSON.parse(yield* fileSystem.readFileString(serverConfig.settingsPath));
      assert.isUndefined(persisted.providers);
      assert.isUndefined(persisted.providerInstances.grok.enabled);
    }).pipe(Effect.provide(layerServerSettings())),
  );

  it.effect("folds a legacy in-config enabled flag into the envelope on load", () =>
    Effect.gen(function* () {
      const serverConfig = yield* ServerConfig.ServerConfig;
      const fileSystem = yield* FileSystem.FileSystem;
      const serverSettings = yield* ServerSettingsModule.ServerSettingsService;
      // Old settings files can carry both flags with conflicting values.
      // The explicit false must win so a user's disable sticks.
      yield* fileSystem.writeFileString(
        serverConfig.settingsPath,
        '{"providerInstances":{"grok":{"driver":"grok","enabled":true,"config":{"enabled":false}},"codex_work":{"driver":"codex","config":{"enabled":true,"homePath":"~/.codex"}},"cursor":{"driver":"cursor","config":{"enabled":"nope"}}}}',
      );

      const settings = yield* serverSettings.getSettings;

      const grokId = ProviderInstanceId.make("grok");
      const codexWorkId = ProviderInstanceId.make("codex_work");
      assert.deepEqual(settings.providerInstances[grokId], {
        driver: ProviderDriverKind.make("grok"),
        enabled: false,
        config: {},
      });
      // A lone in-config flag is lifted to the envelope and stripped.
      assert.deepEqual(settings.providerInstances[codexWorkId], {
        driver: ProviderDriverKind.make("codex"),
        enabled: true,
        config: { homePath: "~/.codex" },
      });
      // A malformed flag is left alone so driver schema validation can
      // surface it instead of the fold silently repairing the config.
      assert.deepEqual(settings.providerInstances[ProviderInstanceId.make("cursor")], {
        driver: ProviderDriverKind.make("cursor"),
        config: { enabled: "nope" },
      });
    }).pipe(Effect.provide(layerServerSettings())),
  );

  it.effect("folds in-config enabled flags arriving through updates", () =>
    Effect.gen(function* () {
      const serverSettings = yield* ServerSettingsModule.ServerSettingsService;
      const grokId = ProviderInstanceId.make("grok");

      const next = yield* serverSettings.updateSettings({
        providerInstances: {
          [grokId]: {
            driver: ProviderDriverKind.make("grok"),
            enabled: true,
            config: { enabled: false, binaryPath: "/opt/grok" },
          },
        },
      });

      assert.deepEqual(next.providerInstances[grokId], {
        driver: ProviderDriverKind.make("grok"),
        enabled: false,
        config: { binaryPath: "/opt/grok" },
      });
    }).pipe(Effect.provide(layerServerSettings())),
  );

  it.effect("trims observability settings when updates are applied", () =>
    Effect.gen(function* () {
      const serverSettings = yield* ServerSettingsModule.ServerSettingsService;

      const next = yield* serverSettings.updateSettings({
        addProjectBaseDirectory: "  ~/Development  ",
        observability: {
          otlpTracesUrl: "  http://localhost:4318/v1/traces  ",
          otlpMetricsUrl: "  http://localhost:4318/v1/metrics  ",
          otlpLogsUrl: "  http://localhost:4318/v1/logs  ",
        },
      });

      assert.equal(next.addProjectBaseDirectory, "~/Development");
      assert.deepEqual(next.observability, {
        otlpTracesUrl: "http://localhost:4318/v1/traces",
        otlpMetricsUrl: "http://localhost:4318/v1/metrics",
        otlpLogsUrl: "http://localhost:4318/v1/logs",
      });
    }).pipe(Effect.provide(layerServerSettings())),
  );

  it.effect("writes changed settings and keeps the initialized permissions explicit", () =>
    Effect.gen(function* () {
      const serverSettings = yield* ServerSettingsModule.ServerSettingsService;
      const serverConfig = yield* ServerConfig.ServerConfig;
      const fileSystem = yield* FileSystem.FileSystem;
      yield* serverSettings.updateSettings({
        addProjectBaseDirectory: "~/Development",
        observability: {
          otlpTracesUrl: "http://localhost:4318/v1/traces",
          otlpMetricsUrl: "http://localhost:4318/v1/metrics",
        },
        automaticGitFetchInterval: Duration.seconds(10),
      });

      const raw = yield* fileSystem.readFileString(serverConfig.settingsPath);
      assert.deepEqual(JSON.parse(raw), {
        ...(DEFAULT_RUNTIME_MODE === "full-access"
          ? {}
          : { defaultRuntimeMode: DEFAULT_RUNTIME_MODE }),
        addProjectBaseDirectory: "~/Development",
        observability: {
          otlpTracesUrl: "http://localhost:4318/v1/traces",
          otlpMetricsUrl: "http://localhost:4318/v1/metrics",
        },
        backgroundActivity: {
          schemaVersion: 1,
          profile: "custom",
          baseProfile: "balanced",
          overrides: {
            automaticGitFetchInterval: 10_000,
          },
        },
        automaticGitFetchInterval: 10_000,
      });
    }).pipe(Effect.provide(layerServerSettings())),
  );

  it.effect("keeps the inline value on disk when secret migration fails", () => {
    const cause = new ServerSecretStore.SecretStorePersistError({
      resource: "provider environment secret",
      cause: new Error("Secret storage unavailable"),
    });
    const layerSecret = Layer.effect(
      ServerSecretStore.ServerSecretStore,
      Effect.map(ServerSecretStore.ServerSecretStore, (store) => ({
        ...store,
        set: () => Effect.fail(cause),
      })),
    ).pipe(Layer.provide(ServerSecretStore.layer));
    const layerSettings = ServerSettingsModule.layer.pipe(
      Layer.provide(layerSecret),
      Layer.provideMerge(Layer.fresh(SqlitePersistence.layerMemory)),
      Layer.provideMerge(
        Layer.fresh(
          ServerConfig.layerTest(process.cwd(), {
            prefix: "t3code-inline-secret-failure-test-",
          }),
        ),
      ),
    );
    return Effect.gen(function* () {
      const instanceId = ProviderInstanceId.make("codex_personal");
      const service = yield* ServerSettingsModule.ServerSettingsService;
      const config = yield* ServerConfig.ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      const original =
        '{"providerInstances":{"codex_personal":{"driver":"codex","environment":[{"name":"API_TOKEN","value":"inline-test-token","sensitive":true}],"config":{}}}}';
      yield* fs.writeFileString(config.settingsPath, original);
      const error = yield* Effect.flip(
        service.updateSettings({
          providerInstances: {
            [instanceId]: {
              driver: ProviderDriverKind.make("codex"),
              environment: [{ name: "API_TOKEN", value: "", sensitive: true, valueRedacted: true }],
              config: {},
            },
          },
        }),
      );
      assert(error._tag === "ServerSettingsError");
      assert.equal(error.operation, "write-secret");
      assert.strictEqual(error.cause, cause);
      const saved = yield* fs.readFileString(config.settingsPath);
      if (DEFAULT_RUNTIME_MODE === "full-access") {
        assert.equal(saved, original);
      } else {
        assert.deepEqual(JSON.parse(saved), {
          ...JSON.parse(original),
          defaultRuntimeMode: "full-access",
        });
      }
      const settings = yield* service.getSettings;
      assert.equal(
        settings.providerInstances[instanceId]?.environment?.[0]?.value,
        "inline-test-token",
      );
    }).pipe(Effect.provide(layerSettings));
  });

  it.effect.each(
    [
      {
        label: "preserves an inline secret on a redacted settings save",
        variable: { name: "API_TOKEN", value: "", sensitive: true, valueRedacted: true },
        expected: "inline-test-token",
      },
      {
        label: "preserves the effective last inline secret when names are duplicated",
        variable: { name: "API_TOKEN", value: "", sensitive: true, valueRedacted: true },
        expected: "last-inline-test-token",
        duplicate: true,
      },
      {
        label: "replaces an inline secret with an explicit value",
        variable: { name: "API_TOKEN", value: "replacement-test-token", sensitive: true },
        expected: "replacement-test-token",
      },
      {
        label: "clears an inline secret with an explicit empty value",
        variable: { name: "API_TOKEN", value: "", sensitive: true },
        expected: "",
      },
    ].map((testCase) => [testCase.label, testCase] as const),
  )("%s", ([, { variable, expected, duplicate }]) =>
    Effect.gen(function* () {
      const instanceId = ProviderInstanceId.make("codex_personal");
      const serverSettings = yield* ServerSettingsModule.ServerSettingsService;
      const serverConfig = yield* ServerConfig.ServerConfig;
      const fileSystem = yield* FileSystem.FileSystem;
      yield* fileSystem.writeFileString(
        serverConfig.settingsPath,
        duplicate
          ? '{"providerInstances":{"codex_personal":{"driver":"codex","environment":[{"name":"API_TOKEN","value":"inline-test-token","sensitive":true},{"name":"API_TOKEN","value":"last-inline-test-token","sensitive":true}],"config":{}}}}'
          : '{"providerInstances":{"codex_personal":{"driver":"codex","environment":[{"name":"API_TOKEN","value":"inline-test-token","sensitive":true}],"config":{}}}}',
      );
      const initial = yield* serverSettings.getSettings;
      assert.equal(
        initial.providerInstances[instanceId]?.environment?.[0]?.value,
        "inline-test-token",
      );

      const next = yield* serverSettings.updateSettings({
        providerInstances: {
          [instanceId]: {
            driver: ProviderDriverKind.make("codex"),
            displayName: "Renamed provider",
            environment: duplicate ? [variable, variable] : [variable],
            config: {},
          },
        },
      });
      assert.equal(next.providerInstances[instanceId]?.environment?.[0]?.value, expected);
      const raw = yield* fileSystem.readFileString(serverConfig.settingsPath);
      assert.notInclude(raw, "inline-test-token");
      assert.notInclude(raw, "replacement-test-token");

      const reloaded = yield* Effect.gen(function* () {
        const fresh = yield* ServerSettingsModule.ServerSettingsService;
        return yield* fresh.getSettings;
      }).pipe(
        Effect.provide(
          Layer.fresh(ServerSettingsModule.layer).pipe(Layer.provide(ServerSecretStore.layer)),
        ),
      );
      assert.equal(reloaded.providerInstances[instanceId]?.environment?.[0]?.value, expected);
    }).pipe(Effect.provide(layerServerSettings())),
  );

  it.effect.each([true, false])(
    "preserves duplicate secret operation order (sensitive last: %s)",
    (sensitiveLast) =>
      Effect.gen(function* () {
        const service = yield* ServerSettingsModule.ServerSettingsService;
        const instanceId = ProviderInstanceId.make("codex_duplicate");
        const secret = { name: "API_TOKEN", value: "secret-last", sensitive: true };
        const plain = { name: "API_TOKEN", value: "plain-last", sensitive: false };
        const next = yield* service.updateSettings({
          providerInstances: {
            [instanceId]: {
              driver: ProviderDriverKind.make("codex"),
              environment: sensitiveLast ? [plain, secret] : [secret, plain],
              config: {},
            },
          },
        });
        assert.equal(
          next.providerInstances[instanceId]?.environment?.at(-1)?.value,
          sensitiveLast ? "secret-last" : "plain-last",
        );
        assert.equal(
          next.providerInstances[instanceId]?.environment?.find((v) => v.sensitive)?.value,
          sensitiveLast ? "secret-last" : "",
        );
      }).pipe(Effect.provide(layerServerSettings())),
  );

  it.effect("keeps a saved credential only for the address it was entered for", () =>
    Effect.gen(function* () {
      const service = yield* ServerSettingsModule.ServerSettingsService;
      const id = ProviderInstanceId.make("opencode_test");
      const hub = UsageLimitSourceId.make("test-hub");
      const save = (url: string, secret: string) =>
        service
          .updateSettings({
            providerInstances: {
              [id]: {
                driver: ProviderDriverKind.make("opencode"),
                config: { serverUrl: url, serverPassword: secret },
              },
            },
            usageLimitSources: {
              [hub]: { kind: "cliproxy", url, managementKey: secret, enabled: true },
            },
          })
          .pipe(
            Effect.map((settings) => [
              (settings.providerInstances[id]?.config as { serverPassword?: string })
                ?.serverPassword,
              settings.usageLimitSources[hub]?.managementKey,
            ]),
          );
      const marker = "••••••";
      yield* save("https://host.test/v1", "saved-fixture");
      assert.deepEqual(yield* save("https://HOST.TEST:443/v1/", marker), [
        "saved-fixture",
        "saved-fixture",
      ]);
      assert.deepEqual(yield* save("https://host.test/v2", marker), ["", ""]);
      assert.deepEqual(yield* save("https://other.test", "new-fixture"), [
        "new-fixture",
        "new-fixture",
      ]);
      assert.deepEqual(yield* save("https://elsewhere.test", marker), ["", ""]);
    }).pipe(Effect.provide(layerServerSettings())),
  );

  it.effect(
    "uses the same secret lifecycle for provider config, environment, host tokens, and quota keys",
    () =>
      Effect.gen(function* () {
        const service = yield* ServerSettingsModule.ServerSettingsService;
        const config = yield* ServerConfig.ServerConfig;
        const fs = yield* FileSystem.FileSystem;
        const store = yield* ServerSecretStore.ServerSecretStore;
        const instanceId = ProviderInstanceId.make("antigravity_secrets");
        const saved = yield* service.updateSettings({
          providerInstances: {
            [instanceId]: {
              driver: ProviderDriverKind.make("antigravity"),
              config: { apiKey: "config-secret" },
              environment: [
                { name: "API_TOKEN", value: "env-secret", sensitive: true },
                { name: "BASE_URL", value: "https://example.test", sensitive: false },
              ],
            },
          },
          sourceControlHosts: {
            github: { tokens: { "github.com": "github-secret" } },
            bitbucket: { email: "me@example.test", accessToken: "bitbucket-secret" },
            gitcafe: { token: "gitcafe-secret" },
          },
          usageLimitSources: {
            [UsageLimitSourceId.make("hub")]: {
              kind: "cliproxy",
              url: "https://hub.example.test",
              managementKey: "quota-secret",
              enabled: true,
            },
          },
        });
        const values = [
          "config-secret",
          "env-secret",
          "github-secret",
          "bitbucket-secret",
          "gitcafe-secret",
          "quota-secret",
        ];
        const client = ServerSettingsModule.redactServerSettingsForClient(saved);
        const disk = yield* fs.readFileString(config.settingsPath);
        for (const value of values) {
          assert.include(JSON.stringify(saved), value);
          assert.notInclude(JSON.stringify(client), value);
          assert.notInclude(disk, value);
        }
        assert.include(JSON.stringify(client), "https://example.test");
        assert.include(JSON.stringify(client), "me@example.test");
        const echoed = yield* service.updateSettings({
          providerInstances: client.providerInstances,
          sourceControlHosts: client.sourceControlHosts,
          usageLimitSources: client.usageLimitSources,
        });
        for (const value of values) assert.include(JSON.stringify(echoed), value);
        const renamed = yield* service.updateProviderInstance({
          operation: "upsert",
          instanceId,
          instance: { ...client.providerInstances[instanceId]!, displayName: "Renamed" },
        });
        assert.propertyVal(
          renamed.providerInstances[instanceId]?.config,
          "apiKey",
          "config-secret",
        );

        for (const apiKey of ["replacement-secret", ""]) {
          const changed = yield* service.updateProviderInstance({
            operation: "upsert",
            instanceId,
            instance: { ...client.providerInstances[instanceId]!, config: { apiKey } },
          });
          assert.propertyVal(changed.providerInstances[instanceId]?.config, "apiKey", apiKey);
          const redacted = ServerSettingsModule.redactServerSettingsForClient(changed);
          assert.propertyVal(
            redacted.providerInstances[instanceId]?.config,
            "apiKey",
            apiKey ? "••••••" : "",
          );
        }
        // Restore the value so removing the instance below exercises deletion of both secrets.
        yield* service.updateProviderInstance({
          operation: "upsert",
          instanceId,
          instance: saved.providerInstances[instanceId]!,
        });

        const secretNames = [
          "provider-config-YW50aWdyYXZpdHlfc2VjcmV0cw-YW50aWdyYXZpdHk-YXBpS2V5",
          "provider-env-YW50aWdyYXZpdHlfc2VjcmV0cw-QVBJX1RPS0VO",
          sourceControlHostSecretName({
            kind: "github",
            field: "tokens",
            serverHost: "github.com",
          }),
          sourceControlHostSecretName({
            kind: "bitbucket",
            field: "accessToken",
            serverHost: null,
          }),
          sourceControlHostSecretName({ kind: "gitcafe", field: "token", serverHost: null }),
          "usage-limit-source-aHVi",
        ];
        for (const name of secretNames) {
          assert.isTrue(Option.isSome(yield* store.get(name)), name);
        }
        yield* service.updateSettings({
          providerInstances: {},
          sourceControlHosts: {
            github: { tokens: {} },
            bitbucket: { accessToken: "" },
            gitcafe: { token: "" },
          },
          usageLimitSources: { [UsageLimitSourceId.make("hub")]: null },
        });
        for (const name of secretNames) {
          assert.isTrue(Option.isNone(yield* store.get(name)));
        }
      }).pipe(Effect.provide(layerServerSettingsWithSecrets())),
  );

  it.effect("moves a saved Antigravity key to the secret store when settings load", () =>
    Effect.gen(function* () {
      const service = yield* ServerSettingsModule.ServerSettingsService;
      const config = yield* ServerConfig.ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      yield* fs.writeFileString(
        config.settingsPath,
        JSON.stringify({
          providerInstances: {
            antigravity: { driver: "antigravity", config: { apiKey: "legacy-api-key" } },
          },
        }),
      );
      const saved = yield* service.getSettings;
      assert.propertyVal(
        saved.providerInstances[ProviderInstanceId.make("antigravity")]?.config,
        "apiKey",
        "legacy-api-key",
      );
      assert.notInclude(yield* fs.readFileString(config.settingsPath), "legacy-api-key");
      assert.notInclude(
        JSON.stringify(ServerSettingsModule.redactServerSettingsForClient(saved)),
        "legacy-api-key",
      );
    }).pipe(Effect.provide(layerServerSettings())),
  );

  it.effect("stores sensitive provider instance environment values outside settings.json", () =>
    Effect.gen(function* () {
      const serverSettings = yield* ServerSettingsModule.ServerSettingsService;
      const serverConfig = yield* ServerConfig.ServerConfig;
      const fileSystem = yield* FileSystem.FileSystem;
      const instanceId = ProviderInstanceId.make("codex_personal");

      const next = yield* serverSettings.updateSettings({
        providerInstances: {
          [instanceId]: {
            driver: ProviderDriverKind.make("codex"),
            environment: [
              { name: "OPENROUTER_API_KEY", value: "sk-or-secret", sensitive: true },
              { name: "ANTHROPIC_BASE_URL", value: "https://openrouter.ai/api", sensitive: false },
            ],
            config: {},
          },
        },
      });

      assert.deepEqual(next.providerInstances[instanceId]?.environment, [
        {
          name: "OPENROUTER_API_KEY",
          value: "sk-or-secret",
          sensitive: true,
          valueRedacted: true,
        },
        { name: "ANTHROPIC_BASE_URL", value: "https://openrouter.ai/api", sensitive: false },
      ]);

      const raw = yield* fileSystem.readFileString(serverConfig.settingsPath);
      assert.notInclude(raw, "sk-or-secret");
      assert.deepEqual(JSON.parse(raw).providerInstances.codex_personal.environment, [
        {
          name: "OPENROUTER_API_KEY",
          value: "",
          sensitive: true,
          valueRedacted: true,
        },
        { name: "ANTHROPIC_BASE_URL", value: "https://openrouter.ai/api", sensitive: false },
      ]);

      const roundTripped = yield* serverSettings.updateSettings({
        providerInstances: {
          [instanceId]: {
            driver: ProviderDriverKind.make("codex"),
            displayName: "Codex Personal",
            environment: [
              { name: "OPENROUTER_API_KEY", value: "", sensitive: true, valueRedacted: true },
              { name: "ANTHROPIC_BASE_URL", value: "https://openrouter.ai/api", sensitive: false },
            ],
            config: {},
          },
        },
      });

      assert.equal(
        roundTripped.providerInstances[instanceId]?.environment?.[0]?.value,
        "sk-or-secret",
      );
    }).pipe(Effect.provide(layerServerSettings())),
  );

  it.effect(
    "derives a credential patch from materialized secrets and persists only secret references",
    () =>
      Effect.gen(function* () {
        const settings = yield* ServerSettingsModule.ServerSettingsService;
        const config = yield* ServerConfig.ServerConfig;
        const fs = yield* FileSystem.FileSystem;
        const id = ProviderInstanceId.make("key-recovery");
        yield* settings.updateSettings({
          providerInstances: {
            [id]: {
              driver: ProviderDriverKind.make("opencode"),
              environment: [
                { name: "OPENCODE_API_KEY", value: "synthetic-old-recovery-key", sensitive: true },
              ],
            },
          },
        });
        const saved = yield* settings.modifySettings((current) => {
          assert.equal(
            current.providerInstances[id]?.environment?.[0]?.value,
            "synthetic-old-recovery-key",
          );
          return Effect.succeed({
            sharedKeys: {
              recovery: { label: "Recovery key", value: "synthetic-new-recovery-key" },
            },
            providerInstances: {
              [id]: {
                ...current.providerInstances[id]!,
                environment: [
                  {
                    name: "OPENCODE_API_KEY",
                    value: "",
                    sensitive: true,
                    sharedKey: "recovery",
                  },
                ],
              },
            },
          });
        });
        assert.equal(
          saved.providerInstances[id]?.environment?.[0]?.value,
          "synthetic-new-recovery-key",
        );
        assert.equal(
          (yield* settings.getSettings).sharedKeys.recovery?.value,
          "synthetic-new-recovery-key",
        );
        const disk = yield* fs.readFileString(config.settingsPath);
        const client = JSON.stringify(ServerSettingsModule.redactServerSettingsForClient(saved));
        for (const value of ["synthetic-old-recovery-key", "synthetic-new-recovery-key"]) {
          assert.notInclude(disk, value);
          assert.notInclude(client, value);
        }
      }).pipe(
        Effect.provide(layerServerSettings()),
        Effect.provideService(HostProcess.HomeDirectory, "/tmp/key-recovery-test-home"),
        Effect.provideService(HostProcess.Environment, {}),
      ),
  );

  it.effect("fills linked variables from one shared key stored once outside settings.json", () =>
    Effect.gen(function* () {
      const serverSettings = yield* ServerSettingsModule.ServerSettingsService;
      const serverConfig = yield* ServerConfig.ServerConfig;
      const fileSystem = yield* FileSystem.FileSystem;
      const pi = ProviderInstanceId.make("pi_open");
      const hermes = ProviderInstanceId.make("hermes_open");
      const linked = (name: string) => ({
        name,
        value: "",
        sensitive: true,
        sharedKey: SharedKeyId.make("openrouter"),
      });

      const saved = yield* serverSettings.updateSettings({
        sharedKeys: { openrouter: { label: "OpenRouter", value: "sk-or-shared" } },
        providerInstances: {
          [pi]: {
            driver: ProviderDriverKind.make("pi"),
            environment: [linked("OPENROUTER_API_KEY")],
            config: {},
          },
          [hermes]: {
            driver: ProviderDriverKind.make("acpRegistry"),
            // A stale per-instance value is dropped once the variable is linked.
            environment: [{ ...linked("SSHCODE_OPENROUTER_KEY"), value: "sk-old-copy" }],
            config: {},
          },
        },
      });

      for (const [id, name] of [
        [pi, "OPENROUTER_API_KEY"],
        [hermes, "SSHCODE_OPENROUTER_KEY"],
      ] as const) {
        assert.deepEqual(saved.providerInstances[id]?.environment, [
          { ...linked(name), value: "sk-or-shared", valueRedacted: true },
        ]);
      }

      const raw = yield* fileSystem.readFileString(serverConfig.settingsPath);
      assert.notInclude(raw, "sk-or-shared");
      assert.notInclude(raw, "sk-old-copy");
      assert.deepEqual(JSON.parse(raw).sharedKeys, {
        openrouter: { label: "OpenRouter", value: "", valueRedacted: true },
      });
      assert.deepEqual(JSON.parse(raw).providerInstances.pi_open.environment, [
        linked("OPENROUTER_API_KEY"),
      ]);

      const forClient = ServerSettingsModule.redactServerSettingsForClient(saved);
      assert.notInclude(JSON.stringify(forClient), "sk-or-shared");
      assert.deepEqual(forClient.sharedKeys.openrouter, {
        label: "OpenRouter",
        value: "",
        valueRedacted: true,
      });

      // Renaming the key round-trips its redacted value; a new value reaches every link.
      yield* serverSettings.updateSettings({
        sharedKeys: {
          openrouter: { label: "OpenRouter (personal)", value: "", valueRedacted: true },
        },
      });
      const rotated = yield* serverSettings.updateSettings({
        sharedKeys: { openrouter: { label: "OpenRouter (personal)", value: "sk-or-rotated" } },
      });
      assert.equal(rotated.providerInstances[hermes]?.environment?.[0]?.value, "sk-or-rotated");

      // Removing the key leaves linked variables empty rather than stale.
      const removed = yield* serverSettings.updateSettings({ sharedKeys: { openrouter: null } });
      assert.deepEqual(removed.providerInstances[pi]?.environment, [linked("OPENROUTER_API_KEY")]);
    }).pipe(Effect.provide(layerServerSettings())),
  );

  it.effect(
    "keeps source control host secrets in the secret store and tells clients only that one is set",
    () =>
      Effect.gen(function* () {
        const serverSettings = yield* ServerSettingsModule.ServerSettingsService;
        const secrets = yield* ServerSecretStore.ServerSecretStore;
        const serverConfig = yield* ServerConfig.ServerConfig;
        const fileSystem = yield* FileSystem.FileSystem;

        const saved = yield* serverSettings.updateSettings({
          sourceControlHosts: {
            bitbucket: { email: "me@example.com", accessToken: "bb-access" },
            github: { tokens: { "github.com": "ghp_dotcom", "ghe.acme.test": "ghp_ghe" } },
          },
        });
        assert.deepEqual(saved.sourceControlHosts.bitbucket, {
          email: "me@example.com",
          accessToken: "bb-access",
        });
        const raw = yield* fileSystem.readFileString(serverConfig.settingsPath);
        for (const secret of ["bb-access", "ghp_dotcom", "ghp_ghe"]) assert.notInclude(raw, secret);
        assert.include(raw, "me@example.com");

        const forClient =
          ServerSettingsModule.redactServerSettingsForClient(saved).sourceControlHosts;
        assert.equal(forClient.bitbucket?.email, "me@example.com");
        assert.notInclude(String(forClient.bitbucket?.accessToken), "bb-access");
        assert.isAbove(String(forClient.bitbucket?.accessToken).length, 0);

        // Echoing the redacted values back keeps them; other fields change on their own.
        yield* serverSettings.updateSettings({ sourceControlHosts: forClient });
        yield* serverSettings.updateSettings({
          sourceControlHosts: { bitbucket: { email: "other@example.com" } },
        });
        const kept = (yield* serverSettings.getSettings).sourceControlHosts;
        assert.deepEqual(kept.bitbucket, { email: "other@example.com", accessToken: "bb-access" });
        assert.deepEqual(kept.github?.tokens, {
          "github.com": "ghp_dotcom",
          "ghe.acme.test": "ghp_ghe",
        });

        // An empty value removes that secret, and one per server host leaves the others.
        const cleared = yield* serverSettings.updateSettings({
          sourceControlHosts: {
            bitbucket: { accessToken: "" },
            github: {
              tokens: {
                "github.com": "",
                "ghe.acme.test": (forClient.github!.tokens as Record<string, string>)[
                  "ghe.acme.test"
                ],
              },
            },
          },
        });
        assert.equal(cleared.sourceControlHosts.bitbucket?.accessToken, "");
        const stored = (kind: string, field: string, serverHost: string | null) =>
          secrets.get(sourceControlHostSecretName({ kind, field, serverHost }));
        assert.isTrue(Option.isNone(yield* stored("bitbucket", "accessToken", null)));
        assert.isTrue(Option.isNone(yield* stored("github", "tokens", "github.com")));
        assert.isTrue(Option.isSome(yield* stored("github", "tokens", "ghe.acme.test")));
      }).pipe(Effect.provide(layerServerSettingsWithSecrets())),
  );

  it.effect("keeps the retired keys for another load when a token cannot be copied", () => {
    const cause = new ServerSecretStore.SecretStoreReadError({
      resource: "bitbucket-access-token",
      cause: PlatformError.systemError({
        _tag: "PermissionDenied",
        module: "FileSystem",
        method: "readFile",
        pathOrDescriptor: "bitbucket-access-token",
        description: "Secret backend unavailable.",
      }),
    });
    const layerSettings = ServerSettingsModule.layer.pipe(
      Layer.provide(layerFailingSecretStore(cause)),
      Layer.provideMerge(Layer.fresh(SqlitePersistence.layerMemory)),
      Layer.provideMerge(
        Layer.fresh(
          ServerConfig.layerTest(process.cwd(), {
            prefix: "t3code-server-settings-legacy-failure-test-",
          }),
        ),
      ),
    );
    return Effect.gen(function* () {
      const serverConfig = yield* ServerConfig.ServerConfig;
      const fileSystem = yield* FileSystem.FileSystem;
      const serverSettings = yield* ServerSettingsModule.ServerSettingsService;
      const legacy = JSON.stringify({
        bitbucket: { email: "me@example.com", accessToken: "\u2022\u2022\u2022\u2022\u2022\u2022" },
      });
      yield* fileSystem.writeFileString(serverConfig.settingsPath, legacy);

      yield* Effect.exit(serverSettings.getSettings);

      assert.equal(yield* fileSystem.readFileString(serverConfig.settingsPath), legacy);
    }).pipe(Effect.provide(layerSettings));
  });

  it.effect("moves the retired bitbucket and github keys and their secrets on load", () =>
    Effect.gen(function* () {
      const serverConfig = yield* ServerConfig.ServerConfig;
      const fileSystem = yield* FileSystem.FileSystem;
      const secrets = yield* ServerSecretStore.ServerSecretStore;
      const serverSettings = yield* ServerSettingsModule.ServerSettingsService;
      const marker = "\u2022\u2022\u2022\u2022\u2022\u2022";
      yield* secrets.set("bitbucket-access-token", new TextEncoder().encode("bb-saved"));
      yield* secrets.set(
        `github-token-${Buffer.from("github.com", "utf8").toString("base64url")}`,
        new TextEncoder().encode("ghp_saved"),
      );
      yield* fileSystem.writeFileString(
        serverConfig.settingsPath,
        JSON.stringify({
          bitbucket: { email: "me@example.com", accessToken: marker },
          github: {
            hosts: { "github.com": { account: "work" } },
            tokens: { "github.com": marker },
          },
        }),
      );

      const loaded = (yield* serverSettings.getSettings).sourceControlHosts;

      assert.deepEqual(loaded.bitbucket, { email: "me@example.com", accessToken: "bb-saved" });
      assert.deepEqual(loaded.github?.tokens, { "github.com": "ghp_saved" });
      assert.deepEqual(loaded.github?.hosts, { "github.com": { account: "work" } });
      const raw = yield* fileSystem.readFileString(serverConfig.settingsPath);
      assert.notInclude(raw, '"bitbucket":{"email"');
      assert.include(raw, "sourceControlHosts");
      assert.isTrue(Option.isNone(yield* secrets.get("bitbucket-access-token")));
    }).pipe(Effect.provide(layerServerSettingsWithSecrets())),
  );

  it.effect(
    "moves a hand-edited source control token into the secret store when settings load",
    () =>
      Effect.gen(function* () {
        const serverConfig = yield* ServerConfig.ServerConfig;
        const fileSystem = yield* FileSystem.FileSystem;
        const serverSettings = yield* ServerSettingsModule.ServerSettingsService;
        yield* fileSystem.writeFileString(
          serverConfig.settingsPath,
          '{"sourceControlHosts":{"bitbucket":{"accessToken":"hand-edited-token"}}}',
        );

        // Loading alone moves it: no settings update is needed.
        const loaded = yield* serverSettings.getSettings;

        assert.equal(loaded.sourceControlHosts.bitbucket?.accessToken, "hand-edited-token");
        assert.notInclude(
          yield* fileSystem.readFileString(serverConfig.settingsPath),
          "hand-edited-token",
        );
      }).pipe(Effect.provide(layerServerSettingsWithSecrets())),
  );

  it.effect("materializes provider secrets for terminal environment resolution", () =>
    Effect.gen(function* () {
      const serverSettings = yield* ServerSettingsModule.ServerSettingsService;
      const serverConfig = yield* ServerConfig.ServerConfig;
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const instanceId = ProviderInstanceId.make("codex_terminal");

      yield* serverSettings.updateSettings({
        providerInstances: {
          [instanceId]: {
            driver: ProviderDriverKind.make("codex"),
            environment: [
              { name: "OPENROUTER_API_KEY", value: "sk-terminal-secret", sensitive: true },
            ],
            config: { homePath: "~/.codex-terminal" },
          },
        },
      });

      const environment = yield* resolveProviderInstanceTerminalEnvironment({
        serverSettings,
        path,
        rawProviderInstanceId: instanceId,
        env: undefined,
      });
      const persisted = yield* fileSystem.readFileString(serverConfig.settingsPath);

      assert.equal(environment.OPENROUTER_API_KEY, "sk-terminal-secret");
      assert.match(environment.CODEX_HOME ?? "", /[\\/][.]codex-terminal$/);
      assert.notInclude(persisted, "sk-terminal-secret");
      assert.include(persisted, '"valueRedacted": true');
    }).pipe(Effect.provide(layerServerSettings())),
  );
  it.effect("a full disk at the start leaves old settings in use and in place", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      let full = true;
      const layerSettings = layerServerSettingsWithSecrets().pipe(
        Layer.provideMerge(
          Layer.succeed(FileSystem.FileSystem, {
            ...fileSystem,
            writeFileString: (path, contents, options) =>
              full && path.endsWith("contents.tmp")
                ? Effect.fail(
                    PlatformError.systemError({
                      _tag: "Unknown",
                      module: "FileSystem",
                      method: "writeFile",
                      description: "ENOSPC: no space left on device",
                    }),
                  )
                : fileSystem.writeFileString(path, contents, options),
          } satisfies FileSystem.FileSystem),
        ),
      );
      yield* Effect.gen(function* () {
        const { settingsPath } = yield* ServerConfig.ServerConfig;
        const secrets = yield* ServerSecretStore.ServerSecretStore;
        const old = JSON.stringify({
          defaultRuntimeMode: "full-access",
          responseStreamingMode: "turn",
          providers: { claudeAgent: { binaryPath: "/opt/claude" } },
          bitbucket: { accessToken: "__SECRET__" },
        }).replace("__SECRET__", SECRET_REDACTED);
        yield* secrets.set("bitbucket-access-token", new TextEncoder().encode("bb-token"));
        yield* fileSystem.writeFileString(settingsPath, old);
        const service = yield* ServerSettingsModule.ServerSettingsService;
        yield* service.start;
        const claude = ProviderInstanceId.make("claudeAgent");
        const loaded = yield* service.getSettings;
        assert.equal(loaded.responseStreamingMode, "turn");
        assert.deepEqual(loaded.providerInstances[claude]?.config, { binaryPath: "/opt/claude" });
        assert.equal(yield* fileSystem.readFileString(settingsPath), old);
        assert.isTrue(Option.isSome(yield* secrets.get("bitbucket-access-token")));
        assert.equal(
          (yield* Effect.exit(service.updateSettings({ responseStreamingMode: "paragraph" })))._tag,
          "Failure",
        );

        full = false;
        yield* service.updateSettings({ responseStreamingMode: "paragraph" });
        const saved = JSON.parse(yield* fileSystem.readFileString(settingsPath));
        assert.isUndefined(saved.providers);
        assert.equal(saved.providerInstances.claudeAgent.config.binaryPath, "/opt/claude");
        assert.isTrue(Option.isNone(yield* secrets.get("bitbucket-access-token")));
      }).pipe(Effect.provide(layerSettings), Effect.scoped);
    }),
  );

  it.effect("rolls back provider secret changes when the settings file commit fails", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      let failRename = false;
      let settingsPathToFail: string | undefined;
      const writeFailure = PlatformError.systemError({
        _tag: "PermissionDenied",
        module: "FileSystem",
        method: "rename",
        description: "Forced settings write failure.",
      });
      const failingFileSystem = FileSystem.FileSystem.of({
        ...fileSystem,
        rename: (fromPath, toPath) =>
          failRename && toPath === settingsPathToFail
            ? Effect.fail(writeFailure)
            : fileSystem.rename(fromPath, toPath),
      });
      const instanceId = ProviderInstanceId.make("antigravity_write_failure");
      const layerSettings = layerServerSettings().pipe(
        Layer.provideMerge(Layer.succeed(FileSystem.FileSystem, failingFileSystem)),
      );

      yield* Effect.gen(function* () {
        const serverSettings = yield* ServerSettingsModule.ServerSettingsService;
        settingsPathToFail = (yield* ServerConfig.ServerConfig).settingsPath;
        yield* serverSettings.updateProviderInstance({
          operation: "upsert",
          instanceId,
          instance: {
            driver: ProviderDriverKind.make("antigravity"),
            environment: [{ name: "OPENROUTER_API_KEY", value: "sk-kept", sensitive: true }],
            config: { apiKey: "config-kept" },
          },
        });

        failRename = true;
        const failedUpdate = yield* serverSettings
          .updateProviderInstance({
            operation: "upsert",
            instanceId,
            instance: {
              driver: ProviderDriverKind.make("antigravity"),
              environment: [{ name: "OPENROUTER_API_KEY", value: "sk-new", sensitive: true }],
              config: { apiKey: "config-new" },
            },
          })
          .pipe(Effect.result);
        assert.equal(failedUpdate._tag, "Failure");
        assert.equal(
          (yield* serverSettings.getSettings).providerInstances[instanceId]?.environment?.[0]
            ?.value,
          "sk-kept",
        );
        assert.propertyVal(
          (yield* serverSettings.getSettings).providerInstances[instanceId]?.config,
          "apiKey",
          "config-kept",
        );

        const failed = yield* serverSettings
          .updateProviderInstance({ operation: "remove", instanceId })
          .pipe(Effect.result);
        assert.equal(failed._tag, "Failure");
        assert.equal(
          (yield* serverSettings.getSettings).providerInstances[instanceId]?.environment?.[0]
            ?.value,
          "sk-kept",
        );
        assert.propertyVal(
          (yield* serverSettings.getSettings).providerInstances[instanceId]?.config,
          "apiKey",
          "config-kept",
        );
      }).pipe(Effect.provide(layerSettings));
    }),
  );

  it.effect.each(["response materialization", "partially committed write"] as const)(
    "rolls back provider secret changes after %s fails",
    (failure) => {
      const textDecoder = new TextDecoder();
      const secrets = new Map<string, Uint8Array>();
      let rejectNewSecret = false;
      const layerSecretStore = Layer.succeed(
        ServerSecretStore.ServerSecretStore,
        ServerSecretStore.ServerSecretStore.of({
          get: (name) =>
            Effect.suspend(() => {
              const value = secrets.get(name);
              if (
                failure === "response materialization" &&
                rejectNewSecret &&
                value !== undefined &&
                textDecoder.decode(value) === "sk-new"
              ) {
                return Effect.fail(
                  new ServerSecretStore.SecretStoreReadError({
                    resource: `secret ${name}`,
                    cause: "Forced response materialization failure.",
                  }),
                );
              }
              return Effect.succeed(
                value === undefined ? Option.none() : Option.some(Uint8Array.from(value)),
              );
            }),
          set: (name, value) =>
            Effect.suspend(() => {
              secrets.set(name, Uint8Array.from(value));
              return failure === "partially committed write" &&
                rejectNewSecret &&
                textDecoder.decode(value) === "sk-new"
                ? Effect.fail(
                    new ServerSecretStore.SecretStorePersistError({
                      resource: `secret ${name}`,
                      cause: "chmod failed after rename",
                    }),
                  )
                : Effect.void;
            }),
          create: (name, value) =>
            Effect.sync(() => {
              secrets.set(name, Uint8Array.from(value));
            }),
          getOrCreateRandom: (name, bytes) =>
            Effect.sync(() => {
              const value = secrets.get(name) ?? new Uint8Array(bytes);
              secrets.set(name, value);
              return Uint8Array.from(value);
            }),
          remove: (name) =>
            Effect.sync(() => {
              secrets.delete(name);
            }),
        }),
      );
      const layerSettings = ServerSettingsModule.layer.pipe(
        Layer.provideMerge(Layer.fresh(SqlitePersistence.layerMemory)),
        Layer.provide(layerSecretStore),
        Layer.provideMerge(
          Layer.fresh(
            ServerConfig.layerTest(process.cwd(), {
              prefix: "t3code-server-settings-materialization-failure-test-",
            }),
          ),
        ),
      );
      const instanceId = ProviderInstanceId.make("codex_materialization_failure");

      return Effect.gen(function* () {
        const serverSettings = yield* ServerSettingsModule.ServerSettingsService;
        yield* serverSettings.updateSettings({
          providerInstances: {
            [instanceId]: {
              driver: ProviderDriverKind.make("antigravity"),
              environment: [{ name: "OPENROUTER_API_KEY", value: "sk-kept", sensitive: true }],
              config: { apiKey: "config-kept" },
            },
          },
        });

        rejectNewSecret = true;
        const failedUpdate = yield* serverSettings
          .updateSettings({
            providerInstances: {
              [instanceId]: {
                driver: ProviderDriverKind.make("antigravity"),
                environment: [{ name: "OPENROUTER_API_KEY", value: "sk-new", sensitive: true }],
                config: { apiKey: "config-new" },
              },
            },
          })
          .pipe(Effect.result);

        assert.equal(failedUpdate._tag, "Failure");
        rejectNewSecret = false;
        assert.equal(
          (yield* serverSettings.getSettings).providerInstances[instanceId]?.environment?.[0]
            ?.value,
          "sk-kept",
        );
        assert.propertyVal(
          (yield* serverSettings.getSettings).providerInstances[instanceId]?.config,
          "apiKey",
          "config-kept",
        );
      }).pipe(Effect.provide(layerSettings));
    },
  );

  it.effect("folds legacy project overrides into projectSettingsOverrides once", () =>
    Effect.gen(function* () {
      const serverConfig = yield* ServerConfig.ServerConfig;
      const fileSystem = yield* FileSystem.FileSystem;
      const sql = yield* SqlClient.SqlClient;
      const serverSettings = yield* ServerSettingsModule.ServerSettingsService;
      const legacyProject = ProjectId.make("project-legacy");
      const scriptedProject = ProjectId.make("project-scripted");
      const script: ProjectScript = {
        id: "check",
        name: "Check",
        command: "npm test",
        icon: "play",
        runOnWorktreeCreate: false,
      };
      const model = createModelSelection(ProviderInstanceId.make("codex"), "gpt-5.5");
      const modelJson = yield* encodeModelSelectionJson(model);
      const scriptsJson = yield* encodeProjectScriptsJson([script]);
      for (const [projectId, modelColumn, envMode, autoPull, scripts] of [
        // The legacy project also carries aggregate scripts, but its stored
        // null override reset them; the fold must not bring them back.
        [legacyProject, modelJson, "worktree", 1, scriptsJson],
        [scriptedProject, null, null, 0, scriptsJson],
      ] as const) {
        yield* sql`
          INSERT INTO projection_projects (
            project_id, title, workspace_root, default_model_selection_json,
            default_thread_env_mode, auto_pull, scripts_json, created_at, updated_at
          )
          VALUES (
            ${projectId}, ${"Project"}, ${`/tmp/${projectId}`}, ${modelColumn},
            ${envMode}, ${autoPull}, ${scripts},
            ${"2026-08-25T00:00:00.000Z"}, ${"2026-08-25T00:00:00.000Z"}
          )
        `;
      }
      yield* fileSystem.writeFileString(
        serverConfig.settingsPath,
        `{"projectAgentBrowserAccessOverrides":{"${legacyProject}":false},"projectAutoPullOverrides":{"${scriptedProject}":true},"projectScriptOverrides":{"${legacyProject}":null}}`,
      );

      const settings = yield* serverSettings.getSettings;
      assert.isTrue(settings.projectSettingsFolded);
      assert.deepEqual<ServerSettings["projectSettingsOverrides"]>(
        settings.projectSettingsOverrides,
        {
          [legacyProject]: {
            enableAgentBrowserAccess: false,
            defaultModelSelection: model,
            defaultThreadEnvMode: "worktree",
            defaultAutoPull: true,
          },
          [scriptedProject]: { defaultAutoPull: true, defaultProjectScripts: [script] },
        },
      );
      // Derived legacy views keep older clients reading the same values.
      assert.deepEqual<ServerSettings["projectAutoPullOverrides"]>(
        settings.projectAutoPullOverrides,
        {
          [legacyProject]: true,
          [scriptedProject]: true,
        },
      );
      assert.deepEqual<ServerSettings["projectScriptOverrides"]>(settings.projectScriptOverrides, {
        [scriptedProject]: [script],
      });

      // A reset survives the next load: the fold does not run again.
      yield* serverSettings.updateSettings({
        projectSettingsOverrides: { [legacyProject]: null },
      });
      const raw = yield* fileSystem.readFileString(serverConfig.settingsPath);
      const persisted = yield* decodeServerSettings(JSON.parse(raw));
      assert.isTrue(persisted.projectSettingsFolded);
      assert.isUndefined(persisted.projectSettingsOverrides[legacyProject]);
    }).pipe(Effect.provide(layerServerSettings())),
  );

  it.effect("leaves an unreadable settings.json untouched instead of folding over it", () =>
    Effect.gen(function* () {
      const serverConfig = yield* ServerConfig.ServerConfig;
      const fileSystem = yield* FileSystem.FileSystem;
      const sql = yield* SqlClient.SqlClient;
      const serverSettings = yield* ServerSettingsModule.ServerSettingsService;
      yield* sql`
        INSERT INTO projection_projects (
          project_id, title, workspace_root, auto_pull, scripts_json, created_at, updated_at
        )
        VALUES (
          ${"project-broken"}, ${"Project"}, ${"/tmp/project-broken"}, ${1}, ${"[]"},
          ${"2026-08-25T00:00:00.000Z"}, ${"2026-08-25T00:00:00.000Z"}
        )
      `;
      const broken = '{"defaultAutoPull": tru';
      yield* fileSystem.writeFileString(serverConfig.settingsPath, broken);

      const settings = yield* serverSettings.getSettings;
      assert.isFalse(settings.projectSettingsFolded);
      assert.isFalse(settings.continueThreadsAfterServerUpdate);
      assert.deepEqual(settings.projectSettingsOverrides, {});
      // The user's file is still there to repair; nothing was written over it.
      assert.equal(yield* fileSystem.readFileString(serverConfig.settingsPath), broken);
    }).pipe(Effect.provide(layerServerSettings())),
  );
});

// The five-second pause starts after the previous poll's file reads finish. A clock
// jump during a real stat can skip every check and leave the subscriber waiting forever.
const startOverlayPolling = Effect.gen(function* () {
  const service = yield* ServerSettingsModule.ServerSettingsService;
  const clock = yield* Clock.Clock;
  const checked = yield* Queue.unbounded<void>();
  yield* service.start.pipe(
    Effect.provideService(Clock.Clock, {
      ...clock,
      sleep: (duration) =>
        Duration.toMillis(duration) === 5_000
          ? Effect.gen(function* () {
              const timer = yield* Effect.forkChild(clock.sleep(duration), {
                startImmediately: true,
              });
              yield* Queue.offer(checked, undefined);
              yield* Fiber.join(timer);
            })
          : clock.sleep(duration),
    }),
  );
  yield* Queue.take(checked);
  const tick = TestClock.adjust("5 seconds").pipe(Effect.andThen(Queue.take(checked)));
  return { tick };
});

it.effect("reloads the cloud provider overlay and emits additions, changes and removals", () =>
  Effect.gen(function* () {
    const service = yield* ServerSettingsModule.ServerSettingsService;
    const fs = yield* FileSystem.FileSystem;
    const config = yield* ServerConfig.ServerConfig;
    const filePath = `${config.stateDir}/cloud-provider-instances.json`;
    const { tick } = yield* startOverlayPolling;
    const changes = yield* service.subscribeChanges;
    for (const providers of [
      { codex: { driver: "codex", config: { binaryPath: "/nova/codex" } } },
      {
        codex: { driver: "codex", displayName: "Work", config: { binaryPath: "/nova/codex" } },
        codex_work: { driver: "codex", backupFor: "codex" },
        pi: { driver: "pi" },
      },
      {},
    ]) {
      const observed = yield* changes.pipe(
        Stream.filter((settings) => Equal.equals(settings.providerInstances, providers)),
        Stream.runHead,
        Effect.forkChild,
      );
      yield* writeFileStringAtomically({ filePath, contents: JSON.stringify(providers) });
      yield* tick;
      const next = Option.getOrThrow(yield* Fiber.join(observed));
      assert.deepEqual(next.providerInstances, providers);
      assert.deepEqual((yield* service.getSettings).providerInstances, providers);
      assert.deepEqual((yield* service.getProviderPolicy).providerInstances, providers);
    }
    yield* fs.writeFileString(filePath, "{broken");
    yield* tick;
    assert.deepEqual((yield* service.getSettings).providerInstances, {});
  }).pipe(
    Effect.provide(layerServerSettings().pipe(Layer.provideMerge(NodeServices.layer))),
    Effect.provideService(HostProcess.Environment, { T3CODE_CLOUD_MACHINE_ID: "m-1" }),
    Effect.scoped,
  ),
);

it.effect("reads MCP servers as other programs write them: httpUrl and disabled", () =>
  Effect.gen(function* () {
    const service = yield* ServerSettingsModule.ServerSettingsService;
    const fs = yield* FileSystem.FileSystem;
    const { settingsPath, stateDir } = yield* ServerConfig.ServerConfig;
    yield* fs.makeDirectory(stateDir, { recursive: true });
    yield* fs.writeFileString(
      settingsPath,
      JSON.stringify({
        mcpServers: {
          docs: { httpUrl: "https://fixture.invalid/mcp" },
          // Claude, Cursor and others switch a server off with this word.
          off: { command: "fixture-server", disabled: true },
        },
      }),
    );
    yield* service.start;
    const settings = yield* service.getSettings;
    assert.equal(settings.mcpServerIssues, undefined);
    assert.equal(settings.mcpServers.docs?.enabled, true);
    assert.equal(settings.mcpServers.off?.enabled, false);
    assert.deepInclude(settings.mcpServers.docs?.transport, {
      type: "http",
      url: "https://fixture.invalid/mcp",
    });
  }).pipe(
    Effect.provide(layerServerSettings().pipe(Layer.provideMerge(NodeServices.layer))),
    Effect.scoped,
  ),
);

it.effect("loads MCP snippets and persists reference names through a settings patch", () => {
  const warnings: string[] = [];
  const logger = Logger.make(({ message }) => warnings.push(JSON.stringify(message)));
  return Effect.gen(function* () {
    const service = yield* ServerSettingsModule.ServerSettingsService;
    const fs = yield* FileSystem.FileSystem;
    const { settingsPath, stateDir } = yield* ServerConfig.ServerConfig;
    yield* fs.makeDirectory(stateDir, { recursive: true });
    yield* fs.writeFileString(
      settingsPath,
      JSON.stringify({
        mcpServerIssues: [{ name: "spoofed", reason: "fixture-only" }],
        projectSettingsOverrides: {
          fixture: {
            enableAgentBrowserAccess: false,
            mcpServers: { docs: { enabled: false }, broken: { transport: { type: "future" } } },
          },
        },
        mcpServers: {
          invalid: { url: "https://fixture.invalid", headers: { Authorization: "fake-literal" } },
          "t3-code-probe": { command: "fixture" },
          docs: {
            url: "https://fixture.invalid/mcp",
            headers: { Authorization: "Bearer ${DOCS_TOKEN}" },
            oauth: { clientId: "fixture", clientSecret: "{{OAUTH_KEY}}" },
          },
        },
      }),
    );
    yield* service.start;
    const saved = yield* service.updateSettings({
      mcpServers: {
        local: {
          enabled: true,
          transport: { type: "stdio", command: "fixture-mcp", args: [], env: [] },
        },
      },
    });
    assert.deepEqual(Object.keys(saved.mcpServers).sort(), ["docs", "local"]);
    assert.deepEqual(saved.projectSettingsOverrides[ProjectId.make("fixture")]?.mcpServers, {
      docs: { enabled: false },
    });
    assert.equal(
      saved.projectSettingsOverrides[ProjectId.make("fixture")]?.enableAgentBrowserAccess,
      false,
    );
    const logged = warnings.join("\n");
    for (const name of ["broken", "t3-code-probe", "invalid"]) assert.include(logged, name);
    assert.include(logged, "missing or wrong (transport.headers.0.value)");
    assert.notInclude(logged, "fake-literal");
    const issues = saved.mcpServerIssues ?? [];
    assert.deepEqual(issues.map(({ name, projectId }) => [name, projectId ?? null]).sort(), [
      ["broken", "fixture"],
      ["invalid", null],
      ["t3-code-probe", null],
    ]);
    const reasons = new Map(issues.map((issue) => [issue.name, issue.reason]));
    assert.equal(
      reasons.get("t3-code-probe"),
      "This name is not allowed, or SSHCode uses it itself.",
    );
    assert.equal(reasons.get("broken"), "Some of its fields are missing or wrong (transport).");
    assert.equal(
      reasons.get("invalid"),
      "Some of its fields are missing or wrong (transport.headers.0.value).",
    );
    const client = ServerSettingsModule.redactServerSettingsForClient(yield* service.getSettings);
    assert.deepEqual(client.mcpServerIssues, issues);
    assert.isFalse(JSON.stringify(client).includes("fake-literal"));
    const persisted = JSON.parse(yield* fs.readFileString(settingsPath));
    assert.isUndefined(persisted.mcpServerIssues);
    assert.equal(persisted.mcpServers.invalid.headers.Authorization === "fake-literal", true);
    assert.deepEqual(persisted.projectSettingsOverrides.fixture.mcpServers.broken, {
      transport: { type: "future" },
    });
    assert.deepEqual(persisted.mcpServers["t3-code-probe"], { command: "fixture" });
    assert.equal(persisted.mcpServers.docs.transport.headers[0].value, "Bearer ${DOCS_TOKEN}");
    assert.equal(persisted.mcpServers.docs.transport.oauth.clientSecret.value, "{{OAUTH_KEY}}");
    const removed = yield* service.updateSettings({ mcpServers: { docs: null } });
    assert.deepEqual(Object.keys(removed.mcpServers), ["local"]);
    const repaired = yield* service.updateSettings({
      mcpServers: { invalid: saved.mcpServers.local! },
      projectSettingsOverrides: { [ProjectId.make("fixture")]: null },
    });
    assert.deepEqual(
      repaired.mcpServerIssues?.map((i) => i.name),
      ["t3-code-probe"],
    );
    const file = JSON.parse(yield* fs.readFileString(settingsPath));
    assert.isUndefined(file.projectSettingsOverrides?.fixture);
    assert.equal(file.mcpServers.invalid.transport.type, "stdio");
    assert.isFalse(JSON.stringify(file).includes("fake-literal"));
  }).pipe(
    Effect.provide(
      layerServerSettings().pipe(
        Layer.provideMerge(NodeServices.layer),
        Layer.provideMerge(Logger.layer([logger])),
      ),
    ),
    Effect.scoped,
  );
});

it.effect(
  "caches materialized settings secrets across getSettings calls and invalidates on updates or secret mutations",
  () =>
    Effect.gen(function* () {
      const baseSecrets = yield* ServerSecretStore.ServerSecretStore;
      let secretGets = 0;
      let secretName = "";
      const countingSecrets = ServerSecretStore.ServerSecretStore.of({
        ...baseSecrets,
        get: (name, options) => {
          secretGets += 1;
          secretName = name;
          return baseSecrets.get(name, options);
        },
      });
      yield* Effect.gen(function* () {
        const service = yield* ServerSettingsModule.ServerSettingsService;
        yield* service.start;
        yield* service.updateSettings({
          sharedKeys: {
            openai: { label: "OpenAI", value: "sk-initial-value" },
          },
        });
        const readsAfterUpdate = secretGets;
        assert.isAbove(readsAfterUpdate, 0);

        // Repeated getSettings calls hit the materialized cache with zero secret reads.
        const first = yield* service.getSettings;
        const second = yield* service.getSettings;
        assert.equal(first.sharedKeys.openai?.value, "sk-initial-value");
        assert.equal(second.sharedKeys.openai?.value, "sk-initial-value");
        assert.equal(secretGets, readsAfterUpdate);

        // Direct secret store writes invalidate via store version / directory stamp.
        yield* baseSecrets.set(secretName, new TextEncoder().encode("sk-rotated-value"));
        const rotated = yield* service.getSettings;
        assert.equal(rotated.sharedKeys.openai?.value, "sk-rotated-value");
        assert.equal(secretGets, readsAfterUpdate + 1);

        // Removing the secret also invalidates immediately.
        yield* baseSecrets.remove(secretName);
        const cleared = yield* service.getSettings;
        assert.equal(cleared.sharedKeys.openai?.value, "");
        assert.equal(secretGets, readsAfterUpdate + 2);
      }).pipe(
        Effect.provide(
          Layer.fresh(ServerSettingsModule.layer).pipe(
            Layer.provide(Layer.succeed(ServerSecretStore.ServerSecretStore, countingSecrets)),
          ),
        ),
      );
    }).pipe(
      Effect.provide(layerServerSettingsWithSecrets().pipe(Layer.provideMerge(NodeServices.layer))),
      Effect.scoped,
    ),
);

it("keeps chat invitations out of client settings even with a saved opt-in", () => {
  for (const remoteLinks of [true, false, undefined]) {
    const settings = ServerSettingsModule.redactServerSettingsForClient({
      ...DEFAULT_SERVER_SETTINGS,
      ...(remoteLinks === undefined ? {} : { remoteLinks }),
    });
    assert.notProperty(settings, "remoteLinks");
  }
});
