import {
  AuthRelayReadScope,
  AuthRelayWriteScope,
  EnvironmentId,
  type EnvironmentCloudLinkStateResult,
} from "@t3tools/contracts";
import type { RelayManagedEndpointProviderKind } from "@t3tools/contracts/relay";
import { AsyncResult } from "effect/reactivity";
import { act, useLayoutEffect } from "react";
import { create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

const testState = vi.hoisted(() => ({
  scopes: new Set<string>(),
  isSignedIn: true,
  userId: "account-a" as string | null,
  snapshot: null as EnvironmentCloudLinkStateResult | null,
  renderedSnapshot: null as EnvironmentCloudLinkStateResult | null,
  relayProviderKind: null as RelayManagedEndpointProviderKind | null,
  getToken: vi.fn<() => Promise<string | null>>(),
  link: vi.fn(),
  unlink: vi.fn(),
  preferences: vi.fn(),
  refreshDiscovery: vi.fn(),
  refreshLink: vi.fn(),
  toast: vi.fn(),
}));

vi.mock("@effect/atom-react", () => ({
  useAtomValue: () => ({
    environments: new Map(
      testState.relayProviderKind === null
        ? []
        : [
            [
              "primary",
              { environment: { endpoint: { providerKind: testState.relayProviderKind } } },
            ],
          ],
    ),
  }),
}));
vi.mock("@clerk/react", () => ({
  useAuth: () => ({
    getToken: testState.getToken,
    isSignedIn: testState.isSignedIn,
    userId: testState.userId,
  }),
}));
vi.mock("../components/ui/toast", () => ({ toastManager: { add: testState.toast } }));
vi.mock("../state/relay", () => ({
  relayEnvironmentDiscovery: { refresh: testState.refreshDiscovery, stateValueAtom: {} },
}));
vi.mock("../state/session", () => ({
  readEnvironmentScope: (_environmentId: string, scope: string) => testState.scopes.has(scope),
}));
vi.mock("../state/use-atom-command", () => ({ useAtomCommand: (command: unknown) => command }));
vi.mock("./linkEnvironmentAtoms", () => ({
  linkPrimaryEnvironment: testState.link,
  unlinkPrimaryEnvironment: testState.unlink,
  updatePrimaryEnvironmentPreferences: testState.preferences,
}));
vi.mock("./primaryCloudLinkState", () => ({
  readCachedPrimaryCloudLinkState: () => testState.snapshot,
  usePrimaryCloudLinkState: () => ({
    target,
    data: testState.renderedSnapshot,
    error: null,
    isPending: false,
    refresh: testState.refreshLink,
  }),
}));
vi.mock("./publicConfig", () => ({ resolveRelayClerkTokenOptions: () => ({}) }));

import { useCloudLinkController, type CloudLinkDesiredState } from "./useCloudLinkController";

const target = {
  environmentId: EnvironmentId.make("primary"),
  label: "Primary",
  httpBaseUrl: "http://localhost:3773",
  wsBaseUrl: "ws://localhost:3773/ws",
};
const linkedState: EnvironmentCloudLinkStateResult = {
  linked: true,
  cloudUserId: "account-1",
  relayUrl: "https://relay.example.com",
  relayIssuer: "https://relay.example.com",
  managedTunnelActive: true,
  publishAgentActivity: false,
};

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((complete) => {
    resolve = complete;
  });
  return { promise, resolve };
}

let renderer: ReactTestRenderer | null = null;
let controller: ReturnType<typeof useCloudLinkController> | null = null;

function ControllerProbe() {
  const value = useCloudLinkController();
  useLayoutEffect(() => {
    controller = value;
  });
  return null;
}

async function mountController() {
  await act(() => {
    renderer = create(<ControllerProbe />);
  });
}

async function reconcile(desired: CloudLinkDesiredState) {
  let succeeded = false;
  await act(async () => {
    if (controller === null) throw new Error("Controller is not mounted.");
    succeeded = await controller.reconcileCloudState(desired);
  });
  return succeeded;
}

async function switchAccount(account: string | null) {
  testState.isSignedIn = account !== null;
  testState.userId = account;
  await act(() => renderer?.update(<ControllerProbe />));
}

function expectNoMutations() {
  expect(testState.link).not.toHaveBeenCalled();
  expect(testState.unlink).not.toHaveBeenCalled();
  expect(testState.preferences).not.toHaveBeenCalled();
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  testState.scopes = new Set([AuthRelayReadScope, AuthRelayWriteScope]);
  testState.isSignedIn = true;
  testState.userId = "account-a";
  testState.snapshot = linkedState;
  testState.renderedSnapshot = linkedState;
  testState.relayProviderKind = null;
  testState.getToken.mockReset().mockResolvedValue("clerk-token");
  for (const command of [
    testState.link,
    testState.unlink,
    testState.preferences,
    testState.refreshDiscovery,
  ]) {
    command.mockReset().mockResolvedValue(AsyncResult.success({}));
  }
  testState.refreshLink.mockReset();
  testState.toast.mockReset();
});

afterEach(async () => {
  await act(() => renderer?.unmount());
  renderer = null;
  controller = null;
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("useCloudLinkController", () => {
  it.each([AuthRelayReadScope, AuthRelayWriteScope])(
    "does not mutate without %s, even with a cached link snapshot",
    async (scope) => {
      await mountController();
      testState.scopes.delete(scope);

      expect(await reconcile({ managedTunnel: true, publish: true })).toBe(false);
      expect(testState.getToken).not.toHaveBeenCalled();
      expectNoMutations();
    },
  );

  it("does not interpret unavailable link state as an unlinked environment", async () => {
    testState.snapshot = null;
    await mountController();

    expect(await reconcile({ managedTunnel: false, publish: true })).toBe(false);
    expect(testState.getToken).not.toHaveBeenCalled();
    expectNoMutations();
  });

  it.each([AuthRelayReadScope, AuthRelayWriteScope])(
    "rechecks %s after requesting the cloud token",
    async (scope) => {
      await mountController();
      testState.getToken.mockImplementationOnce(async () => {
        testState.scopes.delete(scope);
        return "clerk-token";
      });

      expect(await reconcile({ managedTunnel: false, publish: false })).toBe(false);
      expectNoMutations();
    },
  );

  it("stops if the link-state read fails while requesting the cloud token", async () => {
    await mountController();
    testState.getToken.mockImplementationOnce(async () => {
      testState.snapshot = null;
      return "clerk-token";
    });

    expect(await reconcile({ managedTunnel: true, publish: true })).toBe(false);
    expectNoMutations();
  });

  it("uses the latest linked mode to change publishing without replacing the tunnel", async () => {
    testState.snapshot = { ...linkedState, linked: false, managedTunnelActive: false };
    testState.renderedSnapshot = testState.snapshot;
    await mountController();
    testState.getToken.mockImplementationOnce(async () => {
      testState.snapshot = linkedState;
      return "clerk-token";
    });

    expect(await reconcile({ managedTunnel: true, publish: true })).toBe(true);
    expect(testState.link).not.toHaveBeenCalled();
    expect(testState.unlink).not.toHaveBeenCalled();
    expect(testState.preferences).toHaveBeenCalledExactlyOnceWith({
      target,
      publishAgentActivity: true,
    });
  });

  it("cancels a hung account operation through account switches and sign-out", async () => {
    vi.useFakeTimers();
    await mountController();
    const firstToken = deferred<string | null>();
    testState.getToken.mockImplementationOnce(() => firstToken.promise);
    let first!: Promise<boolean>;
    await act(() => {
      first = controller!.reconcileCloudState({ managedTunnel: true, publish: true });
    });

    await switchAccount("account-b");
    const second = controller!.reconcileCloudState({ managedTunnel: true, publish: false });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(testState.preferences).toHaveBeenCalledWith(
      expect.objectContaining({ publishAgentActivity: false }),
    );

    await switchAccount(null);
    await switchAccount("account-c");
    const third = controller!.reconcileCloudState({ managedTunnel: true, publish: true });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(testState.preferences.mock.calls.at(-1)?.[0]).toMatchObject({
      publishAgentActivity: true,
    });
    expect(testState.preferences).toHaveBeenCalledTimes(2);
    await Promise.all([first, second, third]);
  });

  it("settles a hung token request after a bounded timeout and allows retry", async () => {
    vi.useFakeTimers();
    await mountController();
    testState.getToken.mockImplementationOnce(() => deferred<string | null>().promise);
    let settled = false;
    const first = controller!.reconcileCloudState({ managedTunnel: true, publish: true });
    void first.then(() => {
      settled = true;
    });

    await act(async () => {
      await vi.advanceTimersByTimeAsync(15_000);
    });
    expect(settled).toBe(true);
    expect(await first).toBe(false);
    expect(controller?.operationError).toContain("timed out");
    expect(testState.preferences).not.toHaveBeenCalled();

    expect(await reconcile({ managedTunnel: true, publish: false })).toBe(true);
    expect(testState.preferences.mock.calls.at(-1)?.[0]).toMatchObject({
      publishAgentActivity: false,
    });
  });

  it("does not count the time the relay client takes to be allowed and downloaded", async () => {
    vi.useFakeTimers();
    testState.snapshot = { ...linkedState, linked: false, managedTunnelActive: false };
    testState.renderedSnapshot = testState.snapshot;
    await mountController();
    const installed = deferred<void>();
    const linked = deferred<void>();
    testState.link.mockImplementationOnce(
      async (input: { readonly onInstalling?: (installing: boolean) => void }) => {
        input.onInstalling?.(true);
        await installed.promise;
        input.onInstalling?.(false);
        await linked.promise;
        return AsyncResult.success({});
      },
    );
    const turnedOn = controller!.reconcileCloudState({ managedTunnel: true, publish: false });

    await act(async () => {
      await vi.advanceTimersByTimeAsync(120_000);
    });
    expect(testState.toast).not.toHaveBeenCalled();
    installed.resolve();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });
    linked.resolve();
    expect(await turnedOn).toBe(true);
    expect(testState.preferences).toHaveBeenCalledOnce();
  });

  it("still gives up when the link hangs after the relay client was installed", async () => {
    vi.useFakeTimers();
    testState.snapshot = { ...linkedState, linked: false, managedTunnelActive: false };
    testState.renderedSnapshot = testState.snapshot;
    await mountController();
    testState.link.mockImplementationOnce(
      (input: { readonly onInstalling?: (installing: boolean) => void }) => {
        input.onInstalling?.(true);
        input.onInstalling?.(false);
        return deferred<never>().promise;
      },
    );
    const turnedOn = controller!.reconcileCloudState({ managedTunnel: true, publish: false });

    await act(async () => {
      await vi.advanceTimersByTimeAsync(15_000);
    });
    expect(await turnedOn).toBe(false);
    expect(controller?.operationError).toContain("timed out");
  });

  it("is done when the change is made, not when every computer in the list has answered", async () => {
    vi.useFakeTimers();
    await mountController();
    testState.refreshDiscovery.mockImplementationOnce(() => deferred<never>().promise);
    const changed = controller!.reconcileCloudState({ managedTunnel: true, publish: true });

    await act(async () => {
      await vi.advanceTimersByTimeAsync(15_000);
    });
    expect(await changed).toBe(true);
    expect(testState.preferences).toHaveBeenCalledOnce();
    expect(testState.refreshDiscovery).toHaveBeenCalledOnce();
    expect(testState.toast).not.toHaveBeenCalled();
  });

  it("serializes reconciliation so the latest account choice writes last", async () => {
    await mountController();
    const firstToken = deferred<string | null>();
    testState.getToken.mockImplementationOnce(() => firstToken.promise);

    await act(async () => {
      const first = controller!.reconcileCloudState({ managedTunnel: true, publish: true });
      const second = controller!.reconcileCloudState({ managedTunnel: true, publish: false });
      firstToken.resolve("clerk-token");
      await Promise.all([first, second]);
    });

    expect(testState.preferences).toHaveBeenCalledExactlyOnceWith({
      target,
      publishAgentActivity: false,
    });
  });

  it("shows a link the relay holds as publish-only as off and relinks it as managed", async () => {
    testState.relayProviderKind = "manual";
    await mountController();

    expect(controller?.managedTunnelActive).toBe(false);
    expect(controller?.managedTunnelOutOfSync).toBe(true);
    expect(await reconcile({ managedTunnel: true, publish: false })).toBe(true);
    expect(testState.link).toHaveBeenCalledExactlyOnceWith({
      target,
      clerkToken: "clerk-token",
      mode: "managed",
      onInstalling: expect.any(Function),
      isCurrent: expect.any(Function),
    });
  });

  it("shows a revoked link as off and links it again when turned on", async () => {
    testState.snapshot = { ...linkedState, linkRevoked: true };
    testState.renderedSnapshot = testState.snapshot;
    await mountController();
    expect(controller).toMatchObject({
      linked: false,
      linkRevoked: true,
      managedTunnelActive: false,
      managedTunnelOutOfSync: false,
    });

    expect(await reconcile({ managedTunnel: true, publish: false })).toBe(true);
    expect(testState.link).toHaveBeenCalledExactlyOnceWith({
      target,
      clerkToken: "clerk-token",
      mode: "managed",
      onInstalling: expect.any(Function),
      isCurrent: expect.any(Function),
    });
  });

  it("keeps a managed link that the relay also holds as managed", async () => {
    testState.relayProviderKind = "cloudflare_tunnel";
    await mountController();

    expect(controller?.managedTunnelActive).toBe(true);
    expect(controller?.managedTunnelOutOfSync).toBe(false);
    expect(await reconcile({ managedTunnel: true, publish: false })).toBe(true);
    expect(testState.link).not.toHaveBeenCalled();
  });

  it("stops the preference write if management permission is lost after linking", async () => {
    await mountController();
    testState.link.mockImplementationOnce(async () => {
      testState.scopes.delete(AuthRelayWriteScope);
      return AsyncResult.success({});
    });

    expect(await reconcile({ managedTunnel: false, publish: true })).toBe(false);
    expect(testState.link).toHaveBeenCalledOnce();
    expect(testState.preferences).not.toHaveBeenCalled();
    expect(testState.refreshLink).toHaveBeenCalledOnce();
  });

  it("still lets an authorized user unlink when the cloud token is unavailable", async () => {
    await mountController();
    testState.getToken.mockRejectedValueOnce(new Error("Cloud sign-in unavailable"));

    expect(await reconcile({ managedTunnel: false, publish: false })).toBe(true);
    expect(testState.unlink).toHaveBeenCalledExactlyOnceWith({ target, clerkToken: null });
    expect(testState.link).not.toHaveBeenCalled();
    expect(testState.preferences).not.toHaveBeenCalled();
  });

  it("unlinks if the link-state read fails while requesting the cloud token", async () => {
    await mountController();
    testState.getToken.mockImplementationOnce(async () => {
      testState.snapshot = null;
      throw new Error("Cloud sign-in unavailable");
    });

    expect(await reconcile({ managedTunnel: false, publish: false })).toBe(true);
    expect(testState.unlink).toHaveBeenCalledExactlyOnceWith({ target, clerkToken: null });
    expect(testState.link).not.toHaveBeenCalled();
    expect(testState.preferences).not.toHaveBeenCalled();
    expect(testState.refreshLink).toHaveBeenCalledOnce();
  });
  it("passes the owner's installation consent only for that Turn on request", async () => {
    testState.snapshot = { ...linkedState, linked: false, managedTunnelActive: false };
    testState.renderedSnapshot = testState.snapshot;
    await mountController();
    expect(await reconcile({ managedTunnel: true, publish: false, installRelayClient: true })).toBe(
      true,
    );
    expect(testState.link).toHaveBeenCalledExactlyOnceWith({
      target,
      clerkToken: "clerk-token",
      mode: "managed",
      installRelayClient: true,
      onInstalling: expect.any(Function),
      isCurrent: expect.any(Function),
    });
  });

  it("does not time out while the relay client is asked about and downloaded", async () => {
    vi.useFakeTimers();
    testState.snapshot = { ...linkedState, linked: false, managedTunnelActive: false };
    testState.renderedSnapshot = testState.snapshot;
    await mountController();
    const installed = deferred<void>();
    const linked = deferred<unknown>();
    testState.link.mockImplementation(
      async ({ onInstalling }: { onInstalling?: (installing: boolean) => void }) => {
        onInstalling?.(true);
        await installed.promise;
        onInstalling?.(false);
        return linked.promise;
      },
    );
    const turnedOn = controller!.reconcileCloudState({ managedTunnel: true, publish: false });
    await act(() => vi.advanceTimersByTimeAsync(4 * 60_000));
    expect(controller?.operationError).toBeNull();

    // Linking itself still has to be quick.
    installed.resolve();
    await act(() => vi.advanceTimersByTimeAsync(14_000));
    expect(controller?.operationError).toBeNull();
    await act(() => vi.advanceTimersByTimeAsync(1_000));
    expect(controller?.operationError).toContain("timed out");
    expect(await turnedOn).toBe(false);
  });

  it("unlinks if a timed-out turn-on finishes opening the link afterward", async () => {
    vi.useFakeTimers();
    testState.snapshot = { ...linkedState, linked: false, managedTunnelActive: false };
    testState.renderedSnapshot = testState.snapshot;
    await mountController();
    const lateLink = deferred<ReturnType<typeof AsyncResult.success<Record<string, never>>>>();
    testState.link.mockImplementationOnce(() => lateLink.promise);
    const turnedOn = controller!.reconcileCloudState({ managedTunnel: true, publish: false });

    await act(() => vi.advanceTimersByTimeAsync(15_000));
    expect(await turnedOn).toBe(false);
    expect(controller?.operationError).toContain("timed out");

    // The in-flight relay-config finishes after the timeout.
    await act(async () => {
      lateLink.resolve(AsyncResult.success({}));
      await Promise.resolve();
    });
    expect(testState.unlink).toHaveBeenCalledExactlyOnceWith({ target, clerkToken: null });
    expect(testState.refreshLink).toHaveBeenCalled();
  });

  it("unlinks again if a cancelled turn-on finishes after the user already turned T3 Connect off", async () => {
    testState.snapshot = { ...linkedState, linked: false, managedTunnelActive: false };
    testState.renderedSnapshot = testState.snapshot;
    await mountController();
    const lateLink = deferred<ReturnType<typeof AsyncResult.success<Record<string, never>>>>();
    testState.link.mockImplementationOnce(() => lateLink.promise);

    let turnOn!: Promise<boolean>;
    await act(async () => {
      turnOn = controller!.reconcileCloudState({ managedTunnel: true, publish: false });
      await Promise.resolve();
    });
    expect(testState.link).toHaveBeenCalledOnce();

    // User turns T3 Connect off while the old link request is still in flight.
    expect(await reconcile({ managedTunnel: false, publish: false })).toBe(true);
    expect(await turnOn).toBe(false);
    expect(testState.unlink).toHaveBeenCalledTimes(1);

    // The stale turn-on now completes on the server after the first unlink.
    await act(async () => {
      lateLink.resolve(AsyncResult.success({}));
      await Promise.resolve();
    });
    expect(testState.unlink).toHaveBeenCalledTimes(2);
    expect(testState.unlink).toHaveBeenLastCalledWith({ target, clerkToken: null });
  });
});
