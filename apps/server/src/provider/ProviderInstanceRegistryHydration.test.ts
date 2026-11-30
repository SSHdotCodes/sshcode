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
  type ServerSettings,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  deriveProviderInstanceConfigMap,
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
