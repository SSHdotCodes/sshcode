// @vitest-environment jsdom
import { AsyncResult } from "effect/reactivity";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

const mocks = vi.hoisted(() => {
  const primaryServerConfigAtom = { _tag: "PrimaryServerConfigAtom" };
  const primaryEnvironmentIdAtom = { _tag: "PrimaryEnvironmentIdAtom" };
  const stateAtom = { _tag: "StateAtom" };
  return {
    environmentId: "primary",
    primaryServerConfigAtom,
    primaryEnvironmentIdAtom,
    stateAtom,
    primaryConfigReads: 0,
    primarySignInEnded: vi.fn<() => Promise<boolean>>(),
    historyReplace: vi.fn(),
    historyFlush: vi.fn(),
    invalidate: vi.fn(),
    reload: vi.fn(),
  };
});

vi.mock("@effect/atom-react", async (original) => {
  const actual = await original<typeof import("@effect/atom-react")>();
  return {
    ...actual,
    useAtomValue: (atom: unknown, map?: (value: unknown) => unknown) => {
      if (atom === mocks.primaryServerConfigAtom) {
        mocks.primaryConfigReads++;
        const value = { environment: { serverVersion: "0.0.46" } };
        return map ? map(value) : value;
      }
      if (atom === mocks.stateAtom) {
        const value = AsyncResult.success({
          lastFailure: { reason: "endpoint-unavailable" as const },
        });
        return map ? map(value) : value;
      }
      if (atom === mocks.primaryEnvironmentIdAtom) {
        return mocks.environmentId;
      }
      return null;
    },
  };
});

vi.mock("@tanstack/react-router", async (original) => {
  const actual = await original<typeof import("@tanstack/react-router")>();
  return {
    ...actual,
    useRouter: () => ({
      invalidate: mocks.invalidate,
      history: {
        replace: mocks.historyReplace,
        flush: mocks.historyFlush,
      },
    }),
  };
});

vi.mock("../connection/catalog", () => ({
  environmentCatalog: {
    stateAtom: () => mocks.stateAtom,
  },
}));

vi.mock("../state/primaryEnvironment", () => ({
  primaryEnvironmentIdAtom: mocks.primaryEnvironmentIdAtom,
  startHostEnvironmentLookup: vi.fn(),
}));

vi.mock("../state/server", () => ({
  primaryServerConfigAtom: mocks.primaryServerConfigAtom,
  primaryServerConfigEventAtom: null,
  primaryServerWelcomeAtom: null,
}));

vi.mock("../environments/primary", () => ({
  primarySignInEnded: () => mocks.primarySignInEnded(),
  resolveInitialServerAuthGateState: vi.fn(),
}));

import { DocumentTitleSync } from "./DocumentTitleSync";
import { EndedSignInCoordinator } from "./EndedSignInCoordinator";

describe("unauthenticated /pair and ended sign-in", () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    mocks.primaryConfigReads = 0;
    mocks.primarySignInEnded.mockReset();
    mocks.historyReplace.mockReset();
    mocks.historyFlush.mockReset();
    mocks.invalidate.mockReset();
    mocks.reload.mockReset();
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    host.remove();
  });

  it("does not read primaryServerConfigAtom while unauthenticated", async () => {
    await act(async () => {
      root.render(<DocumentTitleSync readPrimaryServerConfig={false} />);
    });
    expect(mocks.primaryConfigReads).toBe(0);
    expect(document.title.length).toBeGreaterThan(0);

    await act(async () => {
      root.render(<DocumentTitleSync readPrimaryServerConfig />);
    });
    expect(mocks.primaryConfigReads).toBeGreaterThan(0);
  });

  it("reloads onto /pair when sign-in ends so the connection runtime stops dialing /ws", async () => {
    mocks.primarySignInEnded.mockResolvedValue(true);
    await act(async () => {
      root.render(<EndedSignInCoordinator reload={mocks.reload} />);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(mocks.historyReplace).toHaveBeenCalledWith("/pair");
    expect(mocks.historyFlush).toHaveBeenCalledTimes(1);
    expect(mocks.reload).toHaveBeenCalledTimes(1);
    expect(mocks.invalidate).not.toHaveBeenCalled();
  });
});
