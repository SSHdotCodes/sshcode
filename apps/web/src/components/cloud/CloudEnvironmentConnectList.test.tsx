import { RELAY_TUNNEL_RELEASED_MESSAGE, type Discovery } from "@t3tools/client-runtime/relay";
import type { AtomCommandResult } from "@t3tools/client-runtime/state/runtime";
import { EnvironmentId, ORCHESTRATION_PROTOCOL_VERSION } from "@t3tools/contracts";
import * as Option from "effect/Option";
import { AsyncResult } from "effect/reactivity";
import { act, useState, type ButtonHTMLAttributes, type ReactNode } from "react";
import { create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

type DiscoveredEnvironments = Discovery.RelayEnvironmentDiscoveryState["environments"];

const discovery = vi.hoisted(() => ({
  state: null as Discovery.RelayEnvironmentDiscoveryState | null,
  listeners: new Set<() => void>(),
  refreshCommand: Symbol("refresh"),
  registerCommand: Symbol("register"),
  refresh: vi.fn<() => Promise<AtomCommandResult<void, never>>>(),
  register: vi.fn(),
  listEnvironments: vi.fn<() => Promise<DiscoveredEnvironments>>(),
  needsConfirming: new Set<string>(),
}));

vi.mock("~/hooks/usePrivacyMode", () => import("~/test/namesShown"));
vi.mock("~/state/relay", () => ({
  relayEnvironmentDiscovery: { refresh: discovery.refreshCommand },
}));
vi.mock("~/connection/catalog", () => ({
  environmentCatalog: {
    register: discovery.registerCommand,
    relayAdditionNeedsConfirmingAtom: (id: string) => () => discovery.needsConfirming.has(id),
  },
}));
vi.mock("@effect/atom-react", () => ({ useAtomValue: (atom: () => unknown) => atom() }));
vi.mock("~/state/use-atom-command", () => ({
  useAtomCommand: (command: unknown) =>
    command === discovery.refreshCommand ? discovery.refresh : discovery.register,
}));
vi.mock("~/state/environments", async () => {
  const { useSyncExternalStore } = await import("react");
  const subscribe = (listener: () => void) => {
    discovery.listeners.add(listener);
    return () => discovery.listeners.delete(listener);
  };
  const read = () => {
    if (discovery.state === null) throw new Error("Discovery fixture is not initialized");
    return discovery.state;
  };
  return { useRelayEnvironmentDiscovery: () => useSyncExternalStore(subscribe, read, read) };
});
vi.mock("../ConnectionStatusDot", () => ({ ConnectionStatusDot: () => null }));
vi.mock("../ui/tooltip", () => ({
  Tooltip: ({ children }: { children: ReactNode }) => children,
  TooltipTrigger: ({ children }: { children: ReactNode }) => <span>{children}</span>,
  TooltipPopup: () => null,
}));
vi.mock("../ui/checkbox", () => ({
  Checkbox: (props: {
    checked: boolean;
    disabled: boolean;
    onCheckedChange: (checked: boolean) => void;
  }) => (
    <input
      type="checkbox"
      checked={props.checked}
      disabled={props.disabled}
      onChange={(event) => props.onCheckedChange(event.target.checked)}
    />
  ),
}));
vi.mock("../ui/button", () => ({
  Button: ({ children, ...props }: ButtonHTMLAttributes<HTMLButtonElement>) => (
    <button {...props}>{children}</button>
  ),
}));
vi.mock("../ui/toast", () => ({ toastManager: { add: vi.fn() } }));

import {
  ConnectionTransientError,
  RELAY_NEEDS_CONFIRMING,
  RelayAdditionRefusedError,
} from "@t3tools/client-runtime/connection";
import * as Cause from "effect/Cause";
import { toastManager } from "../ui/toast";
import { CloudEnvironmentConnectRows } from "./CloudEnvironmentConnectList";

const newMachineId = EnvironmentId.make("new-computer");
const linkedMachines: DiscoveredEnvironments = new Map([
  [
    newMachineId,
    {
      environment: {
        environmentId: newMachineId,
        label: "Work laptop",
        endpoint: {
          httpBaseUrl: "https://relay.example.test",
          wsBaseUrl: "wss://relay.example.test/ws",
          providerKind: "manual",
        },
        linkedAt: "2026-09-05T12:00:00.000Z",
      },
      availability: "online",
      status: Option.none(),
      error: Option.none(),
    },
  ],
]);

let renderer: ReactTestRenderer | null;
let page: EventTarget & { visibilityState: DocumentVisibilityState };
let browserWindow: EventTarget;

function publish(state: Discovery.RelayEnvironmentDiscoveryState) {
  discovery.state = state;
  for (const listener of discovery.listeners) listener();
}

async function mount(refreshWhileEmpty = true) {
  await act(async () => {
    renderer = create(
      <CloudEnvironmentConnectRows
        primaryEnvironmentId={null}
        savedEnvironments={[]}
        showSavedEnvironments
        refreshWhileEmpty={refreshWhileEmpty}
        empty={<p>Waiting for your computer to connect.</p>}
      />,
    );
  });
}

async function advance(milliseconds: number) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(milliseconds);
  });
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  page = Object.assign(new EventTarget(), { visibilityState: "visible" as const });
  browserWindow = new EventTarget();
  vi.stubGlobal("document", page);
  vi.stubGlobal("window", browserWindow);
  renderer = null;
  discovery.listeners.clear();
  discovery.state = {
    environments: new Map(),
    refreshing: false,
    offline: false,
    error: Option.none(),
  };
  discovery.listEnvironments.mockReset().mockResolvedValue(new Map());
  discovery.needsConfirming.clear();
  vi.mocked(toastManager.add).mockClear();
  discovery.register.mockReset().mockResolvedValue(AsyncResult.success(undefined));
  discovery.refresh.mockReset().mockImplementation(async () => {
    publish({ environments: new Map(), refreshing: true, offline: false, error: Option.none() });
    const environments = await discovery.listEnvironments();
    publish({ environments, refreshing: false, offline: false, error: Option.none() });
    return AsyncResult.success(undefined);
  });
});

afterEach(async () => {
  await act(async () => renderer?.unmount());
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("cloud environment offline reasons", () => {
  it("leaves a directly paired computer's optional T3 Connect route in its own Settings row", async () => {
    discovery.listEnvironments.mockResolvedValueOnce(linkedMachines);
    await act(async () => {
      renderer = create(
        <CloudEnvironmentConnectRows
          primaryEnvironmentId={null}
          savedEnvironments={[
            {
              environmentId: newMachineId,
              connection: { phase: "connected", error: null, traceId: null },
              relayManaged: false,
            },
          ]}
        />,
      );
    });
    expect(renderer!.root.findAllByType("p").flatMap((p) => p.children)).not.toContain(
      "Work laptop",
    );
    expect(discovery.register).not.toHaveBeenCalled();
  });

  it("keeps a failed lookup and its retry visible alongside saved computers", async () => {
    await act(async () => {
      renderer = create(
        <CloudEnvironmentConnectRows
          primaryEnvironmentId={null}
          savedEnvironments={[
            {
              environmentId: EnvironmentId.make("desk"),
              connection: { phase: "connected", error: null, traceId: null },
              relayManaged: false,
            },
          ]}
        />,
      );
    });
    const fail = async (reason: "network" | "relay-unavailable") =>
      act(async () =>
        publish({
          ...discovery.state!,
          error: Option.some(new ConnectionTransientError({ reason, detail: "HTTP 503" })),
        }),
      );
    const text = () =>
      renderer!.root
        .findAllByType("p")
        .flatMap((p) => p.children)
        .join(" ");
    await fail("network");
    expect(text()).toContain("Can't get a sign-in for T3 Connect");
    expect(text()).toContain("Connected computers still work");
    await fail("relay-unavailable");
    expect(text()).toContain("Can't load computers from T3 Connect");
    expect(text()).not.toContain("HTTP 503");
    discovery.listEnvironments.mockResolvedValueOnce(linkedMachines);
    await act(async () => renderer!.root.findByType("button").props.onClick());
    expect(text()).toContain("Work laptop");
    expect(text()).not.toContain("Can't load");
    expect(discovery.register).not.toHaveBeenCalled();
  });

  it("tells the user to update a computer whose idle tunnel was removed", async () => {
    const base = linkedMachines.get(newMachineId)!;
    const offlineEntry = (offlineReason?: "tunnel_released") => ({
      ...base,
      availability: "offline" as const,
      status: Option.some({
        environmentId: newMachineId,
        endpoint: base.environment.endpoint,
        status: "offline" as const,
        checkedAt: "2026-09-15T00:00:00Z",
        error: "Managed endpoint health request failed.",
        ...(offlineReason ? { offlineReason } : {}),
      }),
    });
    const rowText = () =>
      renderer!.root.findAllByType("p").flatMap((paragraph) => paragraph.children);

    discovery.listEnvironments.mockResolvedValue(new Map([[newMachineId, offlineEntry()]]));
    await mount();
    expect(rowText()).toContain("T3 Connect · Not added · No reply from this computer");

    await act(async () => {
      publish({
        environments: new Map([[newMachineId, offlineEntry("tunnel_released")]]),
        refreshing: false,
        offline: false,
        error: Option.none(),
      });
    });
    expect(rowText()).toContain(RELAY_TUNNEL_RELEASED_MESSAGE);
  });
});

describe("cloud onboarding discovery", () => {
  it("signals that the section can expand after initial discovery settles", async () => {
    let finishDiscovery!: (environments: DiscoveredEnvironments) => void;
    discovery.listEnvironments.mockReturnValue(
      new Promise((resolve) => {
        finishDiscovery = resolve;
      }),
    );
    const onDiscoveryReady = vi.fn();
    await act(async () => {
      renderer = create(
        <CloudEnvironmentConnectRows
          primaryEnvironmentId={null}
          savedEnvironments={[]}
          onDiscoveryReady={onDiscoveryReady}
        />,
      );
    });
    expect(onDiscoveryReady).not.toHaveBeenCalled();
    await act(async () => {
      finishDiscovery(linkedMachines);
    });
    expect(onDiscoveryReady).toHaveBeenCalledTimes(1);
    expect(renderer!.root.findByType("button").children).toEqual(["Add"]);
  });

  it("keeps incompatible discoveries unselected until the user enables a compatible server", async () => {
    const base = linkedMachines.get(newMachineId)!;
    const entry = (protocolVersion: number) => ({
      ...base,
      status: Option.some({
        environmentId: newMachineId,
        endpoint: base.environment.endpoint,
        status: "online" as const,
        checkedAt: "2026-09-15T00:00:00Z",
        descriptor: {
          environmentId: newMachineId,
          label: base.environment.label,
          platform: { os: "linux" as const, arch: "x64" as const },
          serverVersion: "1.0.0",
          orchestrationProtocolVersion: protocolVersion,
          capabilities: { repositoryIdentity: true },
        },
      }),
    });
    discovery.listEnvironments.mockResolvedValue(
      new Map([[newMachineId, entry(ORCHESTRATION_PROTOCOL_VERSION + 1)]]),
    );
    const onSelectionChange = vi.fn();
    const autoSelectedComputers = new Set<EnvironmentId>();
    function Setup() {
      const [selectedIds, setSelectedIds] = useState<ReadonlySet<EnvironmentId>>(
        new Set([newMachineId]),
      );
      return (
        <CloudEnvironmentConnectRows
          primaryEnvironmentId={null}
          savedEnvironments={[]}
          showSavedEnvironments
          selection={{
            autoSelectedComputers,
            selectedIds,
            onChange: (id, checked) => {
              onSelectionChange(id, checked);
              setSelectedIds((current) => {
                const next = new Set(current);
                if (checked) next.add(id);
                else next.delete(id);
                return next;
              });
            },
          }}
        />
      );
    }
    await act(async () => {
      renderer = create(<Setup />);
    });
    expect(discovery.register).not.toHaveBeenCalled();
    expect(onSelectionChange).toHaveBeenCalledWith(newMachineId, false);
    expect(renderer!.root.findByType("input").props.checked).toBe(false);
    expect(renderer!.root.findByType("input").props.disabled).toBe(true);
    expect(renderer!.root.findAllByType("span").flatMap((span) => span.children)).toContain(
      "Client not supported",
    );
    await act(async () => {
      await renderer!.root.findByType("input").props.onChange({ target: { checked: true } });
    });
    expect(discovery.register).not.toHaveBeenCalled();
    await act(async () =>
      publish({
        ...discovery.state!,
        environments: new Map([[newMachineId, entry(ORCHESTRATION_PROTOCOL_VERSION)]]),
      }),
    );
    expect(discovery.register).not.toHaveBeenCalled();
    expect(renderer!.root.findByType("input").props.checked).toBe(false);
    expect(renderer!.root.findByType("input").props.disabled).toBe(false);
    await act(async () => {
      await renderer!.root.findByType("input").props.onChange({ target: { checked: true } });
    });
    expect(discovery.register).toHaveBeenCalledTimes(1);
  });

  it("connects and selects discovered computers by default without overwriting deselection", async () => {
    discovery.listEnvironments.mockResolvedValue(linkedMachines);
    const autoSelectedComputers = new Set<EnvironmentId>();
    function Setup() {
      const [selectedIds, setSelectedIds] = useState<ReadonlySet<EnvironmentId>>(new Set());
      return (
        <CloudEnvironmentConnectRows
          primaryEnvironmentId={null}
          savedEnvironments={[]}
          showSavedEnvironments
          selection={{
            autoSelectedComputers,
            selectedIds,
            onChange: (id, checked) =>
              setSelectedIds((current) => {
                const next = new Set(current);
                if (checked) next.add(id);
                else next.delete(id);
                return next;
              }),
          }}
        />
      );
    }
    await act(async () => {
      renderer = create(<Setup />);
    });

    expect(discovery.register).toHaveBeenCalledTimes(1);
    expect(renderer!.root.findByType("input").props.checked).toBe(true);
    await act(async () => {
      await renderer!.root.findByType("input").props.onChange({ target: { checked: false } });
    });
    await act(async () => {
      publish({ ...discovery.state!, environments: new Map(linkedMachines) });
    });
    expect(renderer!.root.findByType("input").props.checked).toBe(false);
    expect(discovery.register).toHaveBeenCalledTimes(1);
  });

  it("shows a newly linked computer without remounting and stops polling once found", async () => {
    discovery.listEnvironments
      .mockResolvedValueOnce(new Map())
      .mockResolvedValueOnce(linkedMachines);
    await mount();
    expect(renderer!.root.findByType("p").children).toEqual([
      "Waiting for your computer to connect.",
    ]);

    await advance(5_000);

    expect(renderer!.root.findAllByType("p").map((node) => node.children)).toContainEqual([
      "Work laptop",
    ]);
    expect(renderer!.root.findByType("button").children).toEqual(["Add"]);
    await advance(30_000);
    expect(discovery.listEnvironments).toHaveBeenCalledTimes(2);
  });

  it("keeps a discovered computer visible when it is added to the browser", async () => {
    discovery.listEnvironments.mockResolvedValue(linkedMachines);
    await mount();
    expect(renderer!.root.findByType("button").children).toEqual(["Add"]);
    await act(async () => {
      renderer!.update(
        <CloudEnvironmentConnectRows
          primaryEnvironmentId={null}
          savedEnvironments={[
            {
              environmentId: newMachineId,
              connection: { phase: "connected", error: null, traceId: null },
              relayManaged: true,
            },
          ]}
          showSavedEnvironments
          refreshWhileEmpty
        />,
      );
    });
    expect(renderer!.root.findAllByType("p").map((node) => node.children)).toContainEqual([
      "Work laptop",
    ]);
    expect(renderer!.root.findByType("button").children).toEqual(["Connected"]);
  });

  it("waits while hidden and refreshes immediately when visible again", async () => {
    page.visibilityState = "hidden";
    await mount();
    await advance(30_000);
    expect(discovery.listEnvironments).not.toHaveBeenCalled();

    await act(async () => {
      page.visibilityState = "visible";
      page.dispatchEvent(new Event("visibilitychange"));
    });
    expect(discovery.listEnvironments).toHaveBeenCalledTimes(1);

    page.visibilityState = "hidden";
    page.dispatchEvent(new Event("visibilitychange"));
    browserWindow.dispatchEvent(new Event("focus"));
    await advance(30_000);
    expect(discovery.listEnvironments).toHaveBeenCalledTimes(1);
  });

  it("does not overlap a slow refresh or restart polling after unmount", async () => {
    let resolveRefresh!: (environments: DiscoveredEnvironments) => void;
    const pending = new Promise<DiscoveredEnvironments>((resolve) => {
      resolveRefresh = resolve;
    });
    discovery.listEnvironments.mockResolvedValueOnce(new Map()).mockReturnValueOnce(pending);
    await mount();
    await advance(5_000);
    expect(renderer!.root.findByType("p").children).toEqual([
      "Waiting for your computer to connect.",
    ]);

    browserWindow.dispatchEvent(new Event("focus"));
    page.dispatchEvent(new Event("visibilitychange"));
    await advance(30_000);
    expect(discovery.listEnvironments).toHaveBeenCalledTimes(2);

    await act(async () => renderer!.unmount());
    renderer = null;
    await act(async () => resolveRefresh(new Map()));
    await advance(30_000);
    expect(discovery.listEnvironments).toHaveBeenCalledTimes(2);
  });

  it("pauses while offline and resumes when discovery is online", async () => {
    await mount();
    await act(async () => publish({ ...discovery.state!, offline: true }));
    await advance(30_000);
    expect(discovery.listEnvironments).toHaveBeenCalledTimes(1);

    await act(async () => publish({ ...discovery.state!, offline: false }));
    await advance(5_000);
    expect(discovery.listEnvironments).toHaveBeenCalledTimes(2);
  });

  it("does not add polling to other cloud lists", async () => {
    await mount(false);
    await advance(30_000);
    expect(discovery.listEnvironments).toHaveBeenCalledTimes(1);
  });
});

describe("computers this browser cannot confirm yet (rule K)", () => {
  const refused = (startingUp = false) =>
    AsyncResult.failure(
      Cause.fail(
        new RelayAdditionRefusedError({
          environmentId: newMachineId,
          reason: startingUp ? "unavailable" : "needs-confirming",
          surface: "browser",
          ...(startingUp ? { startingUp: true as const } : {}),
        }),
      ),
    );

  it("says so on the row and explains on Add, without adding it", async () => {
    // Bug covered: Add registered whatever T3 Connect listed, so the relay both named the
    // computer and answered its first handshake.
    discovery.needsConfirming.add(newMachineId);
    discovery.listEnvironments.mockResolvedValue(linkedMachines);
    await mount();
    const rowText = renderer!.root.findAllByType("p").flatMap((paragraph) => paragraph.children);
    expect(rowText).toContain("T3 Connect · Not added · Needs confirming");
    await act(async () => renderer!.root.findByType("button").props.onClick());
    expect(discovery.register).not.toHaveBeenCalled();
    expect(toastManager.add).toHaveBeenCalledWith({
      type: "info",
      title: RELAY_NEEDS_CONFIRMING.browser,
    });
  });

  it.each([
    ["refused", false],
    ["still starting up", true],
  ])(
    "the welcome wizard's own selection leaves a %s computer out, quietly, and tries again",
    async (_case, startingUp) => {
      discovery.listEnvironments.mockResolvedValue(linkedMachines);
      discovery.register.mockResolvedValue(refused(startingUp));
      const autoSelectedComputers = new Set<EnvironmentId>();
      function Setup() {
        const [selectedIds, setSelectedIds] = useState<ReadonlySet<EnvironmentId>>(new Set());
        return (
          <CloudEnvironmentConnectRows
            primaryEnvironmentId={null}
            savedEnvironments={[]}
            showSavedEnvironments
            selection={{
              autoSelectedComputers,
              selectedIds,
              onChange: (id, checked) =>
                setSelectedIds((current) => {
                  const next = new Set(current);
                  if (checked) next.add(id);
                  else next.delete(id);
                  return next;
                }),
            }}
          />
        );
      }
      await act(async () => {
        renderer = create(<Setup />);
      });
      expect(discovery.register).toHaveBeenCalledTimes(1);
      expect(renderer!.root.findByType("input").props.checked).toBe(false);
      expect(toastManager.add).not.toHaveBeenCalled();
      // The Mac introduced it meanwhile: the next list tries again and adds it.
      discovery.register.mockResolvedValue(AsyncResult.success(true));
      await act(async () => {
        publish({ ...discovery.state!, environments: new Map(linkedMachines) });
      });
      expect(discovery.register).toHaveBeenCalledTimes(2);
      expect(renderer!.root.findByType("input").props.checked).toBe(true);
    },
  );
});
