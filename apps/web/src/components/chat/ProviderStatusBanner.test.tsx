import { ProviderDriverKind, ProviderInstanceId, type ServerProvider } from "@t3tools/contracts";
// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  getProviderStatusBannerKey,
  ProviderStatusBanner,
  shouldShowProviderStatusBanner,
} from "./ProviderStatusBanner";

function warningProvider(): ServerProvider {
  return {
    instanceId: ProviderInstanceId.make("codex"),
    driver: ProviderDriverKind.make("codex"),
    displayName: "Codex",
    enabled: true,
    installed: true,
    version: "1.0.0",
    status: "warning",
    auth: { status: "authenticated" },
    checkedAt: "2026-07-23T12:00:00.000Z",
    message: "Provider is temporarily degraded.",
    models: [],
    slashCommands: [],
    skills: [],
  };
}

describe("ProviderStatusBanner", () => {
  it("waits for the first check before saying an agent is missing", () => {
    const checking: ServerProvider = {
      ...warningProvider(),
      installed: false,
      version: null,
      refreshing: true,
      auth: { status: "unknown" },
      message: "Checking this agent…",
    };
    expect(shouldShowProviderStatusBanner(checking, null)).toBe(false);
    expect(
      shouldShowProviderStatusBanner(
        { ...checking, refreshing: false, message: "Could not find the program." },
        null,
      ),
    ).toBe(true);
    expect(
      shouldShowProviderStatusBanner(
        { ...checking, status: "error", message: "The program did not answer in time." },
        null,
      ),
    ).toBe(true);
  });

  it("waits for an Antigravity auth result before showing a sign-in warning", () => {
    const status: ServerProvider = {
      ...warningProvider(),
      instanceId: ProviderInstanceId.make("google_work"),
      driver: ProviderDriverKind.make("antigravity"),
      auth: { status: "unknown" },
      message: "Antigravity is installed. Google account access is not checked yet.",
    };

    expect(shouldShowProviderStatusBanner(status, null)).toBe(false);
    expect(
      shouldShowProviderStatusBanner(
        {
          ...status,
          auth: { status: "unauthenticated" },
          message: "Sign in with Google to use Antigravity.",
        },
        null,
      ),
    ).toBe(true);
  });

  it.each([
    ["gemini-api-key", "Gemini API key"],
    ["agent-platform", "Agent Platform"],
  ])("keeps the %s setup step until Antigravity connects", async (type, label) => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const status: ServerProvider = {
      ...warningProvider(),
      instanceId: ProviderInstanceId.make("account"),
      driver: ProviderDriverKind.make("antigravity"),
      displayName: "Antigravity",
      auth: { status: "unknown", type },
      message: `Antigravity is installed. Connect with ${label} to load models.`,
    };
    const host = document.createElement("div");
    const root = createRoot(host);
    const open = vi.fn();
    const show = (provider: ServerProvider) =>
      act(async () =>
        root.render(
          <ProviderStatusBanner status={provider} onDismiss={vi.fn()} onOpenProviderSetup={open} />,
        ),
      );
    try {
      await show(status);
      expect(host.textContent).toContain(`Connect with ${label}`);
      expect(host.textContent).not.toContain("signed out");
      await act(async () => host.querySelector("button")!.click());
      expect(open).toHaveBeenCalledWith(status.instanceId);
      await show({ ...status, status: "ready", auth: { status: "authenticated", type } });
      expect(host.textContent).toBe("");
    } finally {
      await act(async () => root.unmount());
      vi.unstubAllGlobals();
    }
  });

  it("shows Antigravity installation and startup failures before auth is checked", () => {
    const status: ServerProvider = {
      ...warningProvider(),
      driver: ProviderDriverKind.make("antigravity"),
      auth: { status: "unknown" },
    };

    expect(shouldShowProviderStatusBanner({ ...status, installed: false }, null)).toBe(true);
    expect(shouldShowProviderStatusBanner({ ...status, status: "error" }, null)).toBe(true);
    expect(
      shouldShowProviderStatusBanner({ ...status, driver: ProviderDriverKind.make("codex") }, null),
    ).toBe(true);
  });

  it("shows a sign-out a run found, once per sign-out", () => {
    const occurredAt = "2026-07-23T12:00:00.000Z";
    const recentFailure = {
      kind: "authentication_error" as const,
      message: "Signed out. Sign in again.",
      occurredAt,
    };
    const signedOut: ServerProvider = { ...warningProvider(), status: "ready", recentFailure };
    const elsewhere = { showRecentFailure: true };
    expect(shouldShowProviderStatusBanner(signedOut, null, elsewhere)).toBe(true);
    const dismissed = getProviderStatusBannerKey(signedOut, elsewhere);
    expect(shouldShowProviderStatusBanner(signedOut, dismissed, elsewhere)).toBe(false);
    // The chat that failed says it itself, so it needs this only for the way to sign in.
    expect(shouldShowProviderStatusBanner(signedOut, null)).toBe(false);
    const signsInHere = { ...signedOut, setup: { canAuthenticate: true, canInstall: false } };
    expect(shouldShowProviderStatusBanner(signsInHere, null)).toBe(true);
    // Another key helps a refused one; its chat has a button for that.
    const refused = { ...signedOut, recentFailure: { ...recentFailure, keyRefused: true } };
    expect(shouldShowProviderStatusBanner(refused, null, elsewhere)).toBe(false);
  });

  it("stays hidden after its current warning is dismissed", () => {
    const status = warningProvider();

    expect(shouldShowProviderStatusBanner(status, null)).toBe(true);
    expect(shouldShowProviderStatusBanner(status, getProviderStatusBannerKey(status))).toBe(false);
  });

  it("links a signed-out or missing agent to the steps that fix it", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const signedOut: ServerProvider = {
      ...warningProvider(),
      instanceId: ProviderInstanceId.make("claudeAgent"),
      driver: ProviderDriverKind.make("claudeAgent"),
      displayName: "Claude",
      status: "error",
      auth: { status: "unauthenticated" },
    };
    const host = document.createElement("div");
    const root = createRoot(host);
    const open = vi.fn();
    const show = (status: ServerProvider, setUpInWelcome: boolean) =>
      act(async () =>
        root.render(
          <ProviderStatusBanner
            status={status}
            setUpInWelcome={setUpInWelcome}
            onOpenProviderSetup={open}
            onDismiss={() => {}}
          />,
        ),
      );
    const link = (name: string) =>
      [...host.querySelectorAll("button")].find((button) => button.textContent === name);

    await show(signedOut, true);
    expect(host.textContent).toContain("Claude is signed out");
    await act(async () => link("Sign in")?.click());
    expect(open).toHaveBeenCalledWith("claudeAgent");

    await show({ ...signedOut, installed: false, auth: { status: "unknown" } }, true);
    expect(host.textContent).toContain("Claude is not set up yet");
    expect(link("Install")).toBeDefined();

    // Without the welcome steps or a settings page that can do it, there is no link to press.
    await show(signedOut, false);
    expect(link("Sign in") ?? link("Open provider setup")).toBeUndefined();
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  });
});
