import { describe, expect, it } from "vite-plus/test";
import { EnvironmentId } from "@t3tools/contracts";
import type { RemoteOpenMode } from "../../remoteOpen";
import { shouldShowOpenInPicker } from "./OpenInPicker.logic";

const ENV_PRIMARY = EnvironmentId.make("env-primary");
const ENV_OTHER = EnvironmentId.make("env-other");

describe("shouldShowOpenInPicker", () => {
  it("returns false when activeProjectName is undefined", () => {
    expect(
      shouldShowOpenInPicker({
        activeProjectName: undefined,
        activeThreadEnvironmentId: ENV_PRIMARY,
        primaryEnvironmentId: ENV_PRIMARY,
        remoteOpenMode: "local-exec",
      }),
    ).toBe(false);
  });

  it("returns false when activeProjectName is empty string", () => {
    expect(
      shouldShowOpenInPicker({
        activeProjectName: "",
        activeThreadEnvironmentId: ENV_PRIMARY,
        primaryEnvironmentId: ENV_PRIMARY,
        remoteOpenMode: "local-exec",
      }),
    ).toBe(false);
  });

  it("returns true when thread is on primary environment", () => {
    expect(
      shouldShowOpenInPicker({
        activeProjectName: "my-project",
        activeThreadEnvironmentId: ENV_PRIMARY,
        primaryEnvironmentId: ENV_PRIMARY,
        remoteOpenMode: "local-exec",
      }),
    ).toBe(true);
  });

  it("returns true when thread is on primary environment with remote mode", () => {
    expect(
      shouldShowOpenInPicker({
        activeProjectName: "my-project",
        activeThreadEnvironmentId: ENV_PRIMARY,
        primaryEnvironmentId: ENV_PRIMARY,
        remoteOpenMode: "remote-links",
      }),
    ).toBe(true);
  });

  it("returns false when primaryEnvironmentId is null and mode is local-exec", () => {
    expect(
      shouldShowOpenInPicker({
        activeProjectName: "my-project",
        activeThreadEnvironmentId: ENV_OTHER,
        primaryEnvironmentId: null,
        remoteOpenMode: "local-exec",
      }),
    ).toBe(false);
  });

  it("returns true when primaryEnvironmentId is null and mode is remote-links", () => {
    expect(
      shouldShowOpenInPicker({
        activeProjectName: "my-project",
        activeThreadEnvironmentId: ENV_OTHER,
        primaryEnvironmentId: null,
        remoteOpenMode: "remote-links",
      }),
    ).toBe(true);
  });

  it("returns true when primaryEnvironmentId is null and mode is remote-unavailable", () => {
    expect(
      shouldShowOpenInPicker({
        activeProjectName: "my-project",
        activeThreadEnvironmentId: ENV_OTHER,
        primaryEnvironmentId: null,
        remoteOpenMode: "remote-unavailable",
      }),
    ).toBe(true);
  });

  it("returns false when thread is on non-primary environment and mode is local-exec", () => {
    expect(
      shouldShowOpenInPicker({
        activeProjectName: "my-project",
        activeThreadEnvironmentId: ENV_OTHER,
        primaryEnvironmentId: ENV_PRIMARY,
        remoteOpenMode: "local-exec",
      }),
    ).toBe(false);
  });

  it("returns true when thread is on non-primary environment and mode is remote-links", () => {
    expect(
      shouldShowOpenInPicker({
        activeProjectName: "my-project",
        activeThreadEnvironmentId: ENV_OTHER,
        primaryEnvironmentId: ENV_PRIMARY,
        remoteOpenMode: "remote-links",
      }),
    ).toBe(true);
  });

  it("returns true when thread is on non-primary environment and mode is remote-unavailable", () => {
    expect(
      shouldShowOpenInPicker({
        activeProjectName: "my-project",
        activeThreadEnvironmentId: ENV_OTHER,
        primaryEnvironmentId: ENV_PRIMARY,
        remoteOpenMode: "remote-unavailable",
      }),
    ).toBe(true);
  });
});
