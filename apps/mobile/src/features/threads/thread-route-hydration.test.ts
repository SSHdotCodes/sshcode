import { describe, expect, it } from "vite-plus/test";

import {
  threadRouteIsHydrating,
  threadUnavailablePresentation,
} from "./thread-route-hydration";

const settled = {
  isLoadingConnections: false,
  connectionState: "connected" as const,
  shellStatus: "live" as const,
  shellHasError: false,
  detailStatus: "live" as const,
  detailHasError: false,
};

describe("threadRouteIsHydrating", () => {
  it("waits for shell and thread detail hydration", () => {
    expect(threadRouteIsHydrating({ ...settled, shellStatus: "synchronizing" })).toBe(true);
    expect(threadRouteIsHydrating({ ...settled, shellStatus: "empty" })).toBe(true);
    expect(threadRouteIsHydrating({ ...settled, detailStatus: "synchronizing" })).toBe(true);
    expect(threadRouteIsHydrating({ ...settled, detailStatus: "empty" })).toBe(true);
  });

  it("stops waiting once an empty detail has an actionable outcome", () => {
    expect(
      threadRouteIsHydrating({
        ...settled,
        shellStatus: "empty",
        shellHasError: true,
        detailStatus: "deleted",
      }),
    ).toBe(false);
    expect(
      threadRouteIsHydrating({
        ...settled,
        detailStatus: "empty",
        detailHasError: true,
      }),
    ).toBe(false);
    expect(
      threadRouteIsHydrating({
        ...settled,
        connectionState: "available",
        detailStatus: "empty",
      }),
    ).toBe(false);
    expect(threadRouteIsHydrating({ ...settled, detailStatus: "deleted" })).toBe(false);
  });

  it("prioritizes terminal outcomes over unrelated hydration", () => {
    expect(
      threadRouteIsHydrating({
        ...settled,
        connectionState: "reconnecting",
        shellStatus: "synchronizing",
        detailStatus: "deleted",
      }),
    ).toBe(false);
    expect(
      threadRouteIsHydrating({
        ...settled,
        connectionState: "reconnecting",
        shellStatus: "synchronizing",
        detailHasError: true,
      }),
    ).toBe(false);
    expect(
      threadRouteIsHydrating({
        ...settled,
        connectionState: "offline",
        shellStatus: "synchronizing",
        detailStatus: "synchronizing",
      }),
    ).toBe(false);
  });
});

describe("threadUnavailablePresentation", () => {
  const runtime = (
    connectionState: Parameters<typeof threadRouteIsHydrating>[0]["connectionState"],
    connectionError: string | null = null,
  ) => ({ connectionState, connectionError });

  it("names an unreachable environment as the cause, in the chat pill's words", () => {
    expect(
      threadUnavailablePresentation({
        environmentLabel: "Mac mini",
        runtime: runtime("reconnecting", "timeout"),
      }),
    ).toEqual({
      title: "Can't reach Mac mini. Retrying…",
      detail: "This chat opens once Mac mini is back.",
      actionLabel: "Retry now",
    });
    expect(
      threadUnavailablePresentation({ environmentLabel: "Mac mini", runtime: runtime("offline") }),
    ).toMatchObject({
      title: "You're offline",
      detail: "This chat opens when your network returns.",
    });
    expect(
      threadUnavailablePresentation({ environmentLabel: "Mac mini", runtime: runtime("error") }),
    ).toMatchObject({ title: "Can't connect to Mac mini", actionLabel: "Reconnect" });
  });

  it("shows update guidance without a retry that cannot help", () => {
    expect(
      threadUnavailablePresentation({
        environmentLabel: "Mac mini",
        runtime: runtime("unsupported", "Update SSHCode on Mac mini to connect."),
      }),
    ).toEqual({
      title: "Update needed to connect to Mac mini",
      detail: "Update SSHCode on Mac mini to connect.",
      actionLabel: null,
    });
  });

  it("keeps the missing-chat copy when the environment is live or unknown", () => {
    expect(
      threadUnavailablePresentation({
        environmentLabel: "Mac mini",
        runtime: runtime("connected"),
      }),
    ).toMatchObject({ title: "Chat unavailable", actionLabel: "Reconnect environment" });
    expect(threadUnavailablePresentation({ environmentLabel: null, runtime: null })).toMatchObject({
      title: "Chat unavailable",
      actionLabel: "Manage environments",
    });
  });
});
