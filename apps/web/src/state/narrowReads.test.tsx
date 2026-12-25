// @vitest-environment jsdom
import { RegistryContext, useAtomValue } from "@effect/atom-react";
import {
  AVAILABLE_CONNECTION_STATE,
  PrimaryConnectionTarget,
} from "@t3tools/client-runtime/connection";
import { EnvironmentId, type ServerConfig } from "@t3tools/contracts";
import * as Option from "effect/Option";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

const MAC = EnvironmentId.make("mac");

vi.mock("../connection/catalog", () => {
  const catalog = Atom.make({
    isReady: true,
    entries: new Map([
      [
        "mac",
        {
          target: new PrimaryConnectionTarget({
            environmentId: "mac" as EnvironmentId,
            label: "Mac",
            httpBaseUrl: "https://mac.test",
            wsBaseUrl: "wss://mac.test",
          }),
          enabled: true,
          profile: Option.none(),
        },
      ],
    ]),
  });
  return {
    environmentCatalog: {
      catalogAtom: Atom.make((get) => AsyncResult.success(get(catalog))),
      catalogValueAtom: catalog,
      networkStatusValueAtom: Atom.make("online"),
      stateAtom: () => Atom.make(AsyncResult.success(AVAILABLE_CONNECTION_STATE)),
    },
  };
});
vi.mock("./server", () => {
  const config = Atom.make<ServerConfig | null>(null);
  return {
    serverEnvironment: { configValueAtom: () => config },
    environmentServerConfigsAtom: Atom.make((get) => new Map([["mac", get(config)]])),
  };
});
vi.mock("./session", () => ({
  environmentSession: { sessionStateAtom: () => Atom.make(AsyncResult.initial()) },
  usePreparedConnection: () => Option.none(),
}));
vi.mock("@tanstack/react-router", async (original) => ({
  ...(await original<object>()),
  useLocation: () => "/",
}));

const { serverEnvironment } = await import("./server");
const { environmentPresentations } = await import("./presentation");
const { useFilesystemReadAccess } = await import("./filesystem");
const { useWorkflowsBeta } = await import("../components/workflows/workflowsBeta");
const { useRemoteOpenResolution } = await import("../remoteOpen");
const { useSupportsMultiplePullRequests } =
  await import("../hooks/useSupportsMultiplePullRequests");
const { useHostedPromptLinkLanding } =
  await import("../components/promptLinks/HostedPromptLinkLanding");

// Hooks that every chat row, every answer or the root of the app calls. A computer sends new limits
// and health all day, and each of these used to draw its caller again for that.
const HOOKS = {
  useSupportsMultiplePullRequests: () => useSupportsMultiplePullRequests(MAC),
  useFilesystemReadAccess: () => useFilesystemReadAccess(MAC).canReadFiles,
  useRemoteOpenResolution: () => useRemoteOpenResolution(MAC).isResolved,
  useWorkflowsBeta: () => useWorkflowsBeta(),
  useHostedPromptLinkLanding: () => useHostedPromptLinkLanding(true) !== null,
};

const config = (checkedAt: string, workflowsBeta = false) =>
  ({
    providers: [{ instanceId: "codex", checkedAt }],
    settings: { workflowsBeta },
    environment: { capabilities: { threadPullRequests: workflowsBeta } },
  }) as unknown as ServerConfig;

it("does not redraw for a computer's new limits, only for the answer each hook gives", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const registry = AtomRegistry.make();
  const atom = serverEnvironment.configValueAtom(MAC) as Atom.Writable<ServerConfig | null>;
  registry.set(atom, config("9:00"));
  const draws: Record<string, number> = {};
  const Probe = ({ name }: { readonly name: keyof typeof HOOKS }) => {
    draws[name] = (draws[name] ?? 0) + 1;
    const useHook = HOOKS[name];
    return String(useHook());
  };
  const Whole = () => {
    draws.whole = (draws.whole ?? 0) + 1;
    return useAtomValue(environmentPresentations.presentationsAtom).size;
  };
  const root = createRoot(document.createElement("div"));
  try {
    await act(async () =>
      root.render(
        <RegistryContext value={registry}>
          <Whole />
          {(Object.keys(HOOKS) as Array<keyof typeof HOOKS>).map((name) => (
            <Probe key={name} name={name} />
          ))}
        </RegistryContext>,
      ),
    );
    for (const name of Object.keys(draws)) draws[name] = 0;
    await act(async () => registry.set(atom, config("9:05")));
    expect(draws).toEqual({
      whole: 1,
      ...Object.fromEntries(Object.keys(HOOKS).map((name) => [name, 0])),
    });
    await act(async () => registry.set(atom, config("9:05", true)));
    expect(draws).toMatchObject({ useSupportsMultiplePullRequests: 1, useWorkflowsBeta: 1 });
  } finally {
    await act(async () => root.unmount());
    registry.dispose();
    vi.unstubAllGlobals();
  }
});
