import { DEFAULT_SERVER_SETTINGS, EnvironmentId, ProjectId } from "@t3tools/contracts";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { describe, expect, it } from "vite-plus/test";

import { settingInheritanceLayers } from "./SettingInheritance";

const environmentId = EnvironmentId.make("laptop");
const projectId = ProjectId.make("project");

describe("settingInheritanceLayers", () => {
  it("shows the template choice separately from the project's writing style", () => {
    const style = {
      ...DEFAULT_SERVER_SETTINGS.sourceControlWritingStyle,
      mode: "custom" as const,
      followChangeRequestTemplates: true,
    };
    const settings = {
      ...DEFAULT_SERVER_SETTINGS,
      sourceControlWritingStyle: style,
      projectSettingsOverrides: {
        [projectId]: {
          sourceControlWritingStyle: { ...style, followChangeRequestTemplates: false },
        },
      },
    };
    const target = {
      environmentId,
      label: "Laptop",
      projectId,
      ...resolveProjectSettings(settings, projectId),
    };
    const templates = settingInheritanceLayers(
      target,
      settings,
      "sourceControlWritingStyle",
      "follow-change-request-templates",
    );
    expect(templates.slice(0, 2).map((layer) => [layer.value, layer.effective])).toEqual([
      ["Off", true],
      ["On", false],
    ]);
    const writing = settingInheritanceLayers(
      target,
      settings,
      "sourceControlWritingStyle",
      "source-control-writing-style",
    );
    expect(writing[0]?.value).toBe("Custom instructions");
  });

  it("marks the built-in default effective when nothing is set", () => {
    const resolved = resolveProjectSettings(DEFAULT_SERVER_SETTINGS, null);
    const layers = settingInheritanceLayers(
      { environmentId, label: "Laptop", projectId: null, ...resolved },
      DEFAULT_SERVER_SETTINGS,
      "defaultAutoPull",
    );
    expect(layers.map((layer) => [layer.label, layer.value, layer.effective])).toEqual([
      ["Laptop", "Inherits", false],
      ["Default", "Off", true],
    ]);
  });

  it("walks project override, environment value, then built-in default", () => {
    const settings = {
      ...DEFAULT_SERVER_SETTINGS,
      defaultAutoPull: true,
      projectSettingsOverrides: { [projectId]: { defaultAutoPull: false } },
    };
    const resolved = resolveProjectSettings(settings, projectId);
    const layers = settingInheritanceLayers(
      { environmentId, label: "Laptop", projectId, ...resolved },
      settings,
      "defaultAutoPull",
    );
    expect(layers.map((layer) => [layer.label, layer.value, layer.effective])).toEqual([
      ["Project", "Off", true],
      ["Laptop", "On", false],
      ["Default", "Off", false],
    ]);
    const inherited = settingInheritanceLayers(
      {
        environmentId,
        label: "Laptop",
        projectId,
        ...resolveProjectSettings(settings, ProjectId.make("other")),
      },
      settings,
      "defaultAutoPull",
    );
    expect(inherited.map((layer) => [layer.value, layer.effective])).toEqual([
      ["Inherits", false],
      ["On", true],
      ["Off", false],
    ]);
  });

  it("shows the checkout's t3.json as a layer for file-backed keys", () => {
    const file = { defaultThreadEnvMode: "worktree" as const };
    const fromFile = settingInheritanceLayers(
      {
        environmentId,
        label: "Laptop",
        projectId,
        ...resolveProjectSettings(DEFAULT_SERVER_SETTINGS, projectId, null, file),
      },
      DEFAULT_SERVER_SETTINGS,
      "defaultThreadEnvMode",
    );
    expect(fromFile.map((layer) => [layer.label, layer.value, layer.effective])).toEqual([
      ["Project", "Inherits", false],
      ["Laptop", "Inherits", false],
      ["t3.json", "New worktree", true],
      ["Default", "Current checkout", false],
    ]);
    const settings = { ...DEFAULT_SERVER_SETTINGS, defaultThreadEnvMode: "local" as const };
    const fromEnvironment = settingInheritanceLayers(
      {
        environmentId,
        label: "Laptop",
        projectId,
        ...resolveProjectSettings(settings, projectId, null, file),
      },
      settings,
      "defaultThreadEnvMode",
    );
    expect(fromEnvironment.map((layer) => [layer.value, layer.effective])).toEqual([
      ["Inherits", false],
      ["Current checkout", true],
      ["Inherits", false],
      ["Current checkout", false],
    ]);
  });

  it("shows a stored value in the words of its menu", () => {
    const target = {
      environmentId,
      label: "Laptop",
      projectId: null,
      ...resolveProjectSettings(DEFAULT_SERVER_SETTINGS, null),
    };
    const builtIn = (key: keyof typeof DEFAULT_SERVER_SETTINGS) =>
      settingInheritanceLayers(target, DEFAULT_SERVER_SETTINGS, key).at(-1)?.value;
    expect(builtIn("responseStreamingMode")).toBe("Show finished paragraphs");
    expect(builtIn("branchNamingMode")).toBe("Static prefix");
    expect(builtIn("defaultRuntimeMode")).toBe("Auto");
    expect(builtIn("backgroundActivity")).toBe("Balanced");
    expect(builtIn("addProjectBaseDirectory")).toBe("~/");
    expect(builtIn("worktreesDirectory")).toBe("Default");
    expect(builtIn("branchNameInstructions")).toBe("None");
  });
});
