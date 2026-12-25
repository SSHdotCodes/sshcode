import {
  BearerConnectionTarget,
  RelayConnectionTarget,
  SshConnectionTarget,
} from "@t3tools/client-runtime/connection";
import { EnvironmentId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { isOnboardingRelayEnvironment, resolveOnboardingSetup } from "./targetEnvironment.logic";

const olderRelay = {
  environmentId: EnvironmentId.make("older-remote"),
  connection: { phase: "connected" },
  entry: {
    target: new RelayConnectionTarget({
      environmentId: EnvironmentId.make("older-remote"),
      label: "Older computer",
    }),
  },
  label: "Older computer",
} as const;

const pairedRemote = {
  environmentId: EnvironmentId.make("paired-remote"),
  connection: { phase: "connected" },
  entry: {
    target: new BearerConnectionTarget({
      environmentId: EnvironmentId.make("paired-remote"),
      label: "Direct computer",
      connectionId: "paired-remote",
    }),
  },
  label: "Direct computer",
} as const;

const sshEnvironment = {
  environmentId: EnvironmentId.make("ssh-remote"),
  connection: { phase: "connected" },
  entry: {
    target: new SshConnectionTarget({
      environmentId: EnvironmentId.make("ssh-remote"),
      label: "SSH computer",
      connectionId: "ssh-remote",
    }),
  },
  label: "SSH computer",
} as const;

const desktopLocalEnvironment = {
  environmentId: EnvironmentId.make("desktop-local-wsl"),
  connection: { phase: "connected" },
  entry: {
    target: new BearerConnectionTarget({
      environmentId: EnvironmentId.make("desktop-local-wsl"),
      label: "WSL",
      connectionId: "local:wsl:Ubuntu",
    }),
  },
  label: "WSL",
} as const;

describe("isOnboardingRelayEnvironment", () => {
  it("includes only T3 Connect relay targets", () => {
    expect(
      [olderRelay, pairedRemote, sshEnvironment, desktopLocalEnvironment].filter(
        isOnboardingRelayEnvironment,
      ),
    ).toEqual([olderRelay]);
  });
});

describe("resolveOnboardingSetup", () => {
  const computer = (id: string, phase: string) => ({
    environmentId: EnvironmentId.make(id),
    connection: { phase },
  });
  const local = computer("local", "connected");

  it("skips selected computers that will not connect on their own", () => {
    const environments = [
      local,
      computer("switched-off", "available"),
      computer("offline", "offline"),
      computer("failing", "reconnecting"),
      computer("old-client", "unsupported"),
    ];
    expect(
      resolveOnboardingSetup(
        environments,
        new Set(environments.map((environment) => environment.environmentId)),
      ),
    ).toEqual({
      ready: true,
      environmentIds: [local.environmentId],
      skippedIds: environments.slice(1).map((environment) => environment.environmentId),
    });
  });

  it("waits for a first connection attempt to settle", () => {
    const connecting = computer("new", "connecting");
    expect(
      resolveOnboardingSetup(
        [local, connecting],
        new Set([local.environmentId, connecting.environmentId]),
      ).ready,
    ).toBe(false);
  });

  it("is not ready without a connected selection", () => {
    expect(resolveOnboardingSetup([local], new Set()).ready).toBe(false);
    expect(
      resolveOnboardingSetup([computer("off", "available")], new Set([EnvironmentId.make("off")]))
        .ready,
    ).toBe(false);
  });
});
