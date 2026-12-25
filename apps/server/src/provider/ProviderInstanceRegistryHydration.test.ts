import {
  DEFAULT_SERVER_SETTINGS,
  MODELSCOPE_API_KEY_ENV,
  MODELSCOPE_QWEN_DISPLAY_NAME,
  MODELSCOPE_QWEN_INSTANCE_ID,
  MODELSCOPE_SHARED_KEY_ID,
  SharedKeyId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ProviderInstanceConfigMap,
  type ServerSettings,
  ServerSettingsError,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";
import { it as effectIt } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as PubSub from "effect/PubSub";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as Settings from "../serverSettings.ts";
import * as ProviderInstanceRegistryMutator from "./ProviderInstanceRegistryMutator.ts";

import {
  deriveProviderInstanceConfigMap,
  layerSettingsWatcher,
  modelScopeBuiltInInstances,
} from "./ProviderInstanceRegistryHydration.ts";

const projectId = ProjectId.make("project-a");
const instanceId = ProviderInstanceId.make("codex_work");

function settingsWith(overrides: Partial<ServerSettings>): ServerSettings {
  return { ...DEFAULT_SERVER_SETTINGS, ...overrides };
}

describe("deriveProviderInstanceConfigMap", () => {
  it("turns a machine-disabled instance on when a project enables it", () => {
    const settings = settingsWith({
      providerInstances: {
        [instanceId]: { driver: ProviderDriverKind.make("codex"), enabled: false },
      },
      projectSettingsOverrides: {
        [projectId]: { providerInstances: { [instanceId]: { enabled: true } } },
      },
    });

    const merged = deriveProviderInstanceConfigMap(settings);

    expect(merged[instanceId]).toEqual({ driver: ProviderDriverKind.make("codex"), enabled: true });
  });

  it("clears a nested config.enabled:false flag when a project enables the instance", () => {
    const settings = settingsWith({
      providerInstances: {
        [instanceId]: {
          driver: ProviderDriverKind.make("codex"),
          config: { enabled: false },
        },
      },
      projectSettingsOverrides: {
        [projectId]: { providerInstances: { [instanceId]: { enabled: true } } },
      },
    });

    const merged = deriveProviderInstanceConfigMap(settings);

    expect(merged[instanceId]).toEqual({
      driver: ProviderDriverKind.make("codex"),
      enabled: true,
      config: { enabled: true },
    });
  });

  it("leaves an already machine-enabled instance untouched", () => {
    const settings = settingsWith({
      providerInstances: {
        [instanceId]: { driver: ProviderDriverKind.make("codex"), enabled: true },
      },
      projectSettingsOverrides: {
        [projectId]: { providerInstances: { [instanceId]: { enabled: true } } },
      },
    });

    const merged = deriveProviderInstanceConfigMap(settings);

    expect(merged[instanceId]).toBe(settings.providerInstances[instanceId]);
  });

  it("does not revive an instance a project override references but settings no longer configure", () => {
    const settings = settingsWith({
      providerInstances: {},
      projectSettingsOverrides: {
        [projectId]: { providerInstances: { [instanceId]: { enabled: true } } },
      },
    });

    const merged = deriveProviderInstanceConfigMap(settings);

    expect(merged[instanceId]).toBeUndefined();
  });

  it("ignores a project override that disables an instance, leaving the machine's config in charge", () => {
    const settings = settingsWith({
      providerInstances: {
        [instanceId]: { driver: ProviderDriverKind.make("codex"), enabled: true },
      },
      projectSettingsOverrides: {
        [projectId]: { providerInstances: { [instanceId]: { enabled: false } } },
      },
    });

    const merged = deriveProviderInstanceConfigMap(settings);

    expect(merged[instanceId]).toBe(settings.providerInstances[instanceId]);
  });

  it("folds overrides from multiple projects", () => {
    const otherInstanceId = ProviderInstanceId.make("claudeAgent_personal");
    const otherProjectId = ProjectId.make("project-b");
    const settings = settingsWith({
      providerInstances: {
        [instanceId]: { driver: ProviderDriverKind.make("codex"), enabled: false },
        [otherInstanceId]: { driver: ProviderDriverKind.make("claudeAgent"), enabled: false },
      },
      projectSettingsOverrides: {
        [projectId]: { providerInstances: { [instanceId]: { enabled: true } } },
        [otherProjectId]: { providerInstances: { [otherInstanceId]: { enabled: true } } },
      },
    });

    const merged = deriveProviderInstanceConfigMap(settings);

    expect(merged[instanceId]).toEqual({ driver: ProviderDriverKind.make("codex"), enabled: true });
    expect(merged[otherInstanceId]).toEqual({
      driver: ProviderDriverKind.make("claudeAgent"),
      enabled: true,
    });
  });
});

const settingsWatcher = Effect.fnUntraced(function* (settingsWereRead: boolean) {
  const changes = yield* PubSub.unbounded<ServerSettings>();
  const world = {
    settings: DEFAULT_SERVER_SETTINGS as ServerSettings,
    unreadable: 0,
    reads: 0,
    applied: [] as ReadonlyArray<string>[],
    logs: [] as string[],
  };
  const logger = Logger.make(({ message }) => {
    world.logs.push(JSON.stringify(message));
  });
  yield* Layer.build(
    layerSettingsWatcher({}, settingsWereRead).pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.succeed(ProviderInstanceRegistryMutator.ProviderInstanceRegistryMutator, {
            reconcile: (map: ProviderInstanceConfigMap) =>
              Effect.sync(() => void world.applied.push(Object.keys(map))),
            patch: () => Effect.void,
          }),
          Layer.mock(Settings.ServerSettingsService)({
            subscribeChanges: PubSub.subscribe(changes).pipe(Effect.map(Stream.fromSubscription)),
            withSettingsSnapshot: (use) =>
              Effect.gen(function* () {
                world.reads++;
                if (world.unreadable === 0) return yield* use(world.settings);
                world.unreadable--;
                return yield* new ServerSettingsError({
                  settingsPath: "/state/settings.json",
                  operation: "read-secret",
                  environmentVariable: "SOME_API_KEY",
                  cause: new Error("sk-secret-text"),
                });
              }),
          }),
          Logger.layer([logger]),
        ),
      ),
    ),
  );
  const save = (settings: ServerSettings) =>
    Effect.suspend(() => {
      world.settings = settings;
      return PubSub.publish(changes, settings);
    });
  return { world, save };
});

describe("provider settings that can't be read for a moment", () => {
  const work = settingsWith({
    providerInstances: { [instanceId]: { driver: ProviderDriverKind.make("codex") } },
  });
  const instances = Object.keys(deriveProviderInstanceConfigMap(work));

  effectIt.effect("applies the change once its saved key can be read again", () =>
    Effect.gen(function* () {
      const { world, save } = yield* settingsWatcher(true);
      world.unreadable = 3;
      yield* save(work);
      yield* TestClock.adjust("1 second");
      expect(world.applied).toEqual([]);
      yield* TestClock.adjust("10 seconds");
      expect(world.applied).toEqual([instances]);
      // Read once more, it is not read again.
      yield* TestClock.adjust("10 minutes");
      expect(world.reads).toBe(4);
      expect(world.logs.join("\n")).toContain("read-secret");
      expect(world.logs.join("\n")).not.toContain("sk-secret");
    }),
  );

  effectIt.effect(
    "fills a registry that started empty because the settings could not be read",
    () =>
      Effect.gen(function* () {
        const { world } = yield* settingsWatcher(false);
        world.settings = work;
        yield* TestClock.adjust("2 seconds");
        expect(world.applied).toEqual([instances]);
      }),
  );
});

describe("modelScopeBuiltInInstances", () => {
  it("stays unregistered without the modelscope key and hydrates once the key exists", () => {
    const builtIns = modelScopeBuiltInInstances("/state/qwen-modelscope");
    const modelScopeId = ProviderInstanceId.make(MODELSCOPE_QWEN_INSTANCE_ID);

    const withoutKey = deriveProviderInstanceConfigMap(DEFAULT_SERVER_SETTINGS, builtIns);
    expect(withoutKey[modelScopeId]).toBeUndefined();
    // Byte-identical map to having no ModelScope built-in when the key is absent.
    expect(withoutKey).toEqual(deriveProviderInstanceConfigMap(DEFAULT_SERVER_SETTINGS, {}));

    const withBlankKey = deriveProviderInstanceConfigMap(
      settingsWith({
        sharedKeys: {
          [SharedKeyId.make(MODELSCOPE_SHARED_KEY_ID)]: {
            label: "ModelScope",
            value: "   ",
          },
        },
      }),
      builtIns,
    );
    expect(withBlankKey[modelScopeId]).toBeUndefined();

    const withKey = deriveProviderInstanceConfigMap(
      settingsWith({
        sharedKeys: {
          [SharedKeyId.make(MODELSCOPE_SHARED_KEY_ID)]: {
            label: "My Custom Label",
            value: "fixture-shared-credential",
          },
        },
      }),
      builtIns,
    );
    expect(withKey[modelScopeId]).toMatchObject({
      driver: "acpRegistry",
      displayName: MODELSCOPE_QWEN_DISPLAY_NAME,
      enabled: true,
      trainsOnContent: true,
      hideLimitRing: true,
      config: { source: "registry", agentId: "qwen-code" },
      environment: [
        { name: "QWEN_HOME", value: "/state/qwen-modelscope", sensitive: false },
        {
          name: MODELSCOPE_API_KEY_ENV,
          value: "fixture-shared-credential",
          sensitive: true,
          sharedKey: SharedKeyId.make(MODELSCOPE_SHARED_KEY_ID),
        },
      ],
    });
  });

  it("preserves explicit user settings for qwen_modelscope and leaves other qwen-code instances untouched", () => {
    const builtIns = modelScopeBuiltInInstances("/state/qwen-modelscope");
    const tokenPlanId = ProviderInstanceId.make("qwen_token_plan");
    const modelScopeId = ProviderInstanceId.make(MODELSCOPE_QWEN_INSTANCE_ID);
    const settings = settingsWith({
      providerInstances: {
        [tokenPlanId]: {
          driver: ProviderDriverKind.make("acpRegistry"),
          displayName: "Qwen Token Plan",
          config: { source: "registry", agentId: "qwen-code" },
          environment: [{ name: "QWEN_HOME", value: "/home/user/.qwen-token", sensitive: false }],
        },
        [modelScopeId]: {
          driver: ProviderDriverKind.make("acpRegistry"),
          displayName: "Custom ModelScope",
          enabled: false,
          config: { source: "registry", agentId: "qwen-code" },
        },
      },
    });
    const merged = deriveProviderInstanceConfigMap(settings, builtIns);
    expect(merged[modelScopeId]?.displayName).toBe("Custom ModelScope");
    expect(merged[modelScopeId]?.enabled).toBe(false);
    expect(merged[tokenPlanId]?.environment).toEqual([
      { name: "QWEN_HOME", value: "/home/user/.qwen-token", sensitive: false },
    ]);
  });
});
