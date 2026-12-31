import { privacyLabel } from "@t3tools/client-runtime/privacy";
import { EnvironmentId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  awayScopeEnvironments,
  environmentAxisValue,
  formatScopeMachineList,
  projectAxisValue,
  selectEnvironmentAxis,
  selectProjectAxis,
  settingsProjectLabels,
  settingsScopeEnvironmentLabel,
} from "./settingsScopeAxis";

const first = {
  environmentId: EnvironmentId.make("first"),
  label: "Development",
  displayUrl: "https://first.example.com",
};
const second = {
  environmentId: EnvironmentId.make("second"),
  label: "Development",
  displayUrl: "https://second.example.com",
};

it("distinguishes projects by folder and computer without exposing them in privacy mode", () => {
  const app = {
    id: "one",
    environmentId: first.environmentId,
    title: "App",
    workspaceRoot: "/work/old/app",
  };
  const projects = [
    app,
    { ...app, id: "two", workspaceRoot: "/work/new/app" },
    { ...app, id: "three", environmentId: second.environmentId },
    { ...app, id: "four", displayName: "Service", projectKey: "group" },
  ];
  const labels = (hidden: boolean) =>
    Array.from(
      settingsProjectLabels(projects, [first, second], (kind, id, label) =>
        privacyLabel(hidden, kind, id, label),
      ).values(),
    );
  expect(labels(false)).toEqual([
    "App · work/old/app · Development · https://first.example.com",
    "App · work/new/app",
    "App · work/old/app · Development · https://second.example.com",
    "Service",
  ]);
  expect(labels(true)).toEqual(
    ["one", "two", "three", "group"].map((id) => privacyLabel(true, "Project", id, "")),
  );
});

it("names a computer that is away, not one switched off or still opening", () => {
  const computer = (
    label: string,
    phase: "connected" | "connecting" | "reconnecting" | "error",
  ) => ({
    label,
    entry: { enabled: true },
    connection: { phase },
  });
  expect(
    awayScopeEnvironments([
      computer("Mac", "connected"),
      computer("New", "connecting"),
      computer("Cellar", "reconnecting"),
      computer("Signed out", "error"),
      { ...computer("Off", "error"), entry: { enabled: false } },
    ]).map(({ label }) => label),
  ).toEqual(["Cellar", "Signed out"]);
});

describe("settings scope environment labels", () => {
  it("distinguishes same-name environments by address", () => {
    const environments = [first, second];
    expect(
      environments.map((environment) => settingsScopeEnvironmentLabel(environment, environments)),
    ).toEqual([
      "Development · https://first.example.com",
      "Development · https://second.example.com",
    ]);
  });

  it("falls back to environment IDs when duplicate names have no display URL", () => {
    const environments = [first, second].map((environment) => ({
      ...environment,
      displayUrl: null,
    }));
    expect(
      environments.map((environment) => settingsScopeEnvironmentLabel(environment, environments)),
    ).toEqual(["Development · first", "Development · second"]);
  });

  it("keeps unique names compact and removes disambiguation after a rename", () => {
    expect(settingsScopeEnvironmentLabel(first, [first])).toBe("Development");
    expect(settingsScopeEnvironmentLabel(first, [first, { ...second, label: "Production" }])).toBe(
      "Development",
    );
  });
});

describe("settings scope axes", () => {
  it("maps each axis to its search key and back", () => {
    expect(projectAxisValue({})).toBe("all");
    expect(projectAxisValue({ project: "app" })).toBe("app");
    expect(selectProjectAxis({ machine: "second" }, "app")).toEqual({
      project: "app",
      machine: "second",
    });
    expect(selectProjectAxis({ machine: "second", project: "app" }, "all")).toEqual({
      machine: "second",
    });
    expect(selectEnvironmentAxis({ project: "app" }, "first")).toEqual({
      project: "app",
      machine: "first",
    });
    expect(selectEnvironmentAxis({ project: "app", machine: "first" }, "all")).toEqual({
      project: "app",
    });
  });

  it("drops a checkout narrowing from older links when either axis changes", () => {
    const checkout = { project: "app", checkout: "app@first", machine: "first" };
    expect(selectEnvironmentAxis(checkout, "second")).toEqual({
      project: "app",
      machine: "second",
    });
    expect(selectProjectAxis(checkout, "app")).toEqual({ project: "app", machine: "first" });
  });
});

describe("environmentAxisValue", () => {
  it("shows the checkout's environment for a legacy checkout link", () => {
    expect(environmentAxisValue({ project: "p", checkout: "c" }, "laptop")).toBe("laptop");
    expect(environmentAxisValue({ project: "p" }, null)).toBe("all");
    expect(environmentAxisValue({ machine: "desk" }, "laptop")).toBe("desk");
  });
});

describe("formatScopeMachineList", () => {
  it("names the machines an all-environments change reaches", () => {
    expect(formatScopeMachineList([])).toBe("none connected");
    expect(formatScopeMachineList(["Mac"])).toBe("Mac");
    expect(formatScopeMachineList(["Mac", "Workstation"])).toBe("Mac and Workstation");
    expect(formatScopeMachineList(["Mac", "Workstation", "Pi"])).toBe("Mac, Workstation and Pi");
    expect(formatScopeMachineList(["Mac", "Workstation", "Pi", "Laptop"])).toBe(
      "Mac, Workstation and 2 more",
    );
  });
});
