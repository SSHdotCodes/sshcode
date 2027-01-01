// @vitest-environment jsdom
import type { EnvironmentConnectionPresentation } from "@t3tools/client-runtime/connection";
import { EnvironmentId } from "@t3tools/contracts";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { EnvironmentRecoveryScreen, environmentRecoveryBannerItem } from "./EnvironmentRecovery";

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

const connection = (
  phase: EnvironmentConnectionPresentation["phase"],
  error: string | null = null,
): EnvironmentConnectionPresentation => ({ phase, error, traceId: null });

function banner(value: EnvironmentConnectionPresentation, extraActions?: ReactNode) {
  return environmentRecoveryBannerItem({
    environmentId: EnvironmentId.make("mac-mini"),
    label: "Mac mini",
    connection: value,
    onRetry: () => {},
    extraActions,
  });
}

async function show(node: ReactNode) {
  await act(async () => root.render(<>{node}</>));
  return container.textContent ?? "";
}

describe("chat composer connection notice", () => {
  const since = Date.parse("2026-12-24T21:10:00Z");
  const failed = (kind: "relay" | "unreachable" | "expired") => ({
    environmentId: EnvironmentId.make("desk"),
    label: "Desk",
    connection: connection(kind === "expired" ? "error" : "reconnecting", "HTTP 503"),
    issue: { kind, since },
    onRetry: vi.fn(),
    onOpenConnections: vi.fn(),
  });

  it("keeps the start of an outage clear on an open chat after midnight", async () => {
    vi.useFakeTimers({ now: new Date(2026, 11, 31, 23, 59, 50) });
    try {
      const input = failed("unreachable");
      input.issue.since = new Date(2026, 11, 31, 23, 42).getTime();
      expect(await show(<EnvironmentRecoveryScreen {...input} />)).toContain("Since 11:42 PM");
      await act(() => {
        vi.advanceTimersByTime(20_000);
      });
      expect(container.textContent).toContain("Since Dec 31, 2026, 11:42 PM");
    } finally {
      vi.useRealTimers();
    }
  });

  it("names T3 Connect only for a known service failure and explains the saved copy", async () => {
    const input = failed("relay");
    const item = environmentRecoveryBannerItem(input)!;
    expect(item.title).toContain("T3 Connect");
    // On the viewer's own clock, whatever zone the tests run in.
    expect(item.description).toContain(
      new Date(since).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" }),
    );
    expect(item.description).toContain("draft");
    expect(item.description).not.toContain("503");
    expect(await show(item.actions)).toBe("Try again");
    await act(async () => container.querySelector("button")!.click());
    expect(input.onRetry).toHaveBeenCalledOnce();
    const unknown = environmentRecoveryBannerItem(failed("unreachable"))!;
    expect(unknown.title).toContain("Can't reach Desk");
    expect(unknown.title).not.toContain("T3 Connect");
    const sending = environmentRecoveryBannerItem({ ...input, waitingToSend: true })!;
    expect(sending.description).toContain("Waiting to send");
    expect(sending.description).not.toContain("write a draft");
  });

  it("promises no saved messages to a chat that has none here yet", () => {
    const unloaded = { ...failed("unreachable"), messagesMissing: true };
    expect(environmentRecoveryBannerItem(unloaded)?.description).toMatch(
      /Messages load once connected\. You can write a draft\.$/,
    );
    expect(
      environmentRecoveryBannerItem({ ...unloaded, waitingToSend: true })?.description,
    ).toMatch(/Waiting to send · Your draft stays here$/);
    const offline = environmentRecoveryBannerItem({
      ...unloaded,
      connection: connection("offline"),
      issue: null,
    });
    expect(offline?.description).toBe("Messages load once connected");
  });

  it.each(["offline", "available"] as const)(
    "shows the unsent draft instead of promising chat history while %s",
    (phase) => {
      const input = {
        ...failed("unreachable"),
        connection: connection(phase),
        issue: null,
        draftOnly: true,
      };
      expect(environmentRecoveryBannerItem(input)?.description).toBe("Your draft stays here");
      expect(
        environmentRecoveryBannerItem({ ...input, connection: connection("connected") }),
      ).toBeNull();
    },
  );

  it("explains a pending send before the first connection has reported an issue", () => {
    const input = {
      ...failed("unreachable"),
      connection: connection("connecting"),
      issue: null,
      waitingToSend: true,
    };
    expect(environmentRecoveryBannerItem(input)?.description).toBe(
      "Waiting to send · Your draft stays here",
    );
  });

  it("points a chat with an expired pairing to Connections instead of retrying it", async () => {
    const input = failed("expired");
    const item = environmentRecoveryBannerItem(input)!;
    expect(item.variant).toBe("warning");
    expect(item.title).toContain("expired");
    expect(item.description).toContain("draft");
    expect(await show(item.actions)).toBe("Open Connections");
    await act(async () => container.querySelector("button")!.click());
    expect(input.onOpenConnections).toHaveBeenCalledOnce();
    expect(input.onRetry).not.toHaveBeenCalled();
    const screen = await show(<EnvironmentRecoveryScreen {...input} />);
    expect(screen).toContain("pairing link");
    expect(screen).not.toContain("503");
    expect(screen).not.toContain("saved messages");
  });

  it("points to the route that needs checking even when computer names are hidden", async () => {
    const input = {
      ...failed("expired"),
      label: "Computer A",
      hideDetails: true,
      connection: connection("error", "Desk answered with a different identity."),
      issue: { kind: "identity" as const, since },
    };
    const item = environmentRecoveryBannerItem(input)!;
    expect(item.title).toContain("different identity");
    expect(item.description).toContain("draft");
    const screen = await show(<EnvironmentRecoveryScreen {...input} />);
    expect(screen).toContain("Computer A");
    expect(screen).not.toMatch(/Desk|once .* is back|saved messages/);
    await act(async () => container.querySelector("button")!.click());
    expect(input.onOpenConnections).toHaveBeenCalledOnce();
    expect(input.onRetry).not.toHaveBeenCalled();
  });

  it("does not tell someone to wait for a computer that refused the sign-in", async () => {
    const input = {
      ...failed("expired"),
      connection: connection("error", "The sign-in to this computer is no longer valid."),
      issue: { kind: "blocked" as const, since },
    };
    const screen = await show(<EnvironmentRecoveryScreen {...input} />);
    expect(screen).toContain("no longer valid");
    expect(screen).not.toContain("once Desk is back");
  });

  it("shows a quiet reconnect as working, with nothing to press", async () => {
    const item = banner(connection("reconnecting"));
    expect(item).toMatchObject({ variant: "default", title: "Reconnecting to Mac mini…" });
    expect(item?.description).toBeUndefined();
    expect(item?.actions).toBeUndefined();
    await show(item?.icon);
    // A transform on the SVG itself wakes Chromium's main thread at each refresh.
    const moving = container
      .querySelector("svg")
      ?.closest<HTMLElement>('[class~="motion-safe:visible-animate-spin"]');
    expect(moving).toBeInstanceOf(HTMLElement);
    expect(moving?.style.getPropertyValue("--visible-animation-state")).toBe("paused");
  });

  it("keeps a failing reconnect neutral and puts its raw cause in the details", async () => {
    const item = banner(connection("reconnecting", "ECONNREFUSED 100.64.0.2:3773"));
    expect(item).toMatchObject({
      variant: "default",
      title: "Can't reach Mac mini. Retrying…",
      description: "ECONNREFUSED 100.64.0.2:3773",
    });
    expect(await show(item?.actions)).toBe("Try again");
  });

  it("tells an offline chat its messages are the saved copy", async () => {
    const offline = banner(connection("offline"));
    expect(offline).toMatchObject({
      variant: "default",
      title: "You're offline",
      description: "Showing saved messages",
    });
    const disconnected = banner(connection("available"));
    expect(disconnected).toMatchObject({ title: "Mac mini is disconnected" });
    expect(await show(disconnected?.actions)).toBe("Reconnect");
  });

  it("opens Connections from a draft or an unloaded chat when it can update the computer", async () => {
    const input = {
      ...failed("unreachable"),
      label: "Computer A",
      hideDetails: true,
      connection: connection("unsupported", "Update SSHCode on Desk."),
      issue: null,
      serverUpdateRequired: true,
      draftOnly: true,
    };
    const item = environmentRecoveryBannerItem(input)!;
    expect(item.title).toBe("Update SSHCode on Computer A");
    expect(item.description).toBe("Your draft stays here");
    expect(await show(item.actions)).toBe("Open Connections");
    await act(async () => container.querySelector("button")!.click());
    const screen = await show(<EnvironmentRecoveryScreen {...input} />);
    expect(screen).not.toMatch(/Desk|draft|once .* is back/);
    expect(screen).toContain("Messages load once connected");
    expect(screen).toContain("Open Connections");
    await act(async () => container.querySelector("button")!.click());
    expect(input.onOpenConnections).toHaveBeenCalledTimes(2);
    expect(input.onRetry).not.toHaveBeenCalled();
    expect(
      environmentRecoveryBannerItem({ ...input, connection: connection("connected") }),
    ).toBeNull();
  });

  it("keeps the instruction to update this device when the remote computer is newer", async () => {
    const input = {
      ...failed("unreachable"),
      connection: connection("unsupported", "Update SSHCode on this device."),
      serverUpdateRequired: false,
    };
    const screen = await show(<EnvironmentRecoveryScreen {...input} />);
    expect(screen).toContain("Update SSHCode on this device.");
    expect(container.querySelector("button")).toBeNull();
  });

  it("uses amber only when the connection has stopped for the owner to fix", async () => {
    expect(banner(connection("error", "Pairing expired"))).toMatchObject({
      variant: "warning",
      title: "Can't connect to Mac mini",
      description: "Pairing expired",
    });
    const unsupported = banner(
      connection("unsupported", "Update SSHCode on Mac mini to connect."),
      <span>Disconnect server</span>,
    );
    expect(unsupported).toMatchObject({
      variant: "warning",
      title: "Update needed to connect to Mac mini",
    });
    // A retry cannot fix a version mismatch; the way out stays.
    expect(await show(unsupported?.actions)).toBe("Disconnect server");
  });
});

describe("unloaded chat recovery screen", () => {
  const screen = (value: EnvironmentConnectionPresentation, onRetry = () => {}) => (
    <EnvironmentRecoveryScreen label="Mac mini" connection={value} onRetry={onRetry} />
  );

  it("says nothing about the computer during an ordinary first connect", async () => {
    expect(await show(screen(connection("connecting")))).toBe("Looking for this chat…");
  });

  it("names the cause and offers the one action that helps", async () => {
    const onRetry = vi.fn();
    const text = await show(screen(connection("reconnecting", "timeout"), onRetry));
    expect(text).toContain("Can't reach Mac mini. Retrying…");
    expect(text).toContain("This chat opens once Mac mini is back.");
    expect(text).not.toContain("timeout");
    await act(async () => container.querySelector("button")?.click());
    expect(onRetry).toHaveBeenCalledOnce();

    expect(await show(screen(connection("offline")))).toContain(
      "This chat opens when your network returns.",
    );
  });

  it("shows update guidance without a retry that cannot help", async () => {
    const text = await show(
      screen(connection("unsupported", "Update SSHCode on Mac mini to connect.")),
    );
    expect(text).toContain("Update SSHCode on Mac mini to connect.");
    expect(container.querySelector("button")).toBeNull();
    expect(
      container.querySelector("[data-slot=environment-recovery]")?.getAttribute("data-recovery"),
    ).toBe("failed");
  });
});
