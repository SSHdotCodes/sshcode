// @vitest-environment jsdom
import { EnvironmentId } from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import { AsyncResult } from "effect/reactivity";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vite-plus/test";

const mocks = vi.hoisted(() => ({
  commands: {} as Record<string, (input: unknown) => Promise<unknown>>,
  queries: {} as Record<
    string,
    { data?: unknown; error?: string | null; isPending?: boolean; refresh?: () => void }
  >,
  scopes: null as ReadonlyArray<string> | null,
  session: null as object | null,
  environments: [] as ReadonlyArray<unknown>,
  relay: new Map<string, unknown>(),
  issues: new Map<string, string>(),
  primary: { phase: "connected", error: null as string | null },
  active: null as object | null,
  confirm: vi.fn<(message: string) => Promise<boolean>>(),
  toast: vi.fn(),
  revokeOthers: vi.fn(async () => 2),
  revokeSession: vi.fn(async () => true),
}));

vi.mock("@effect/atom-react", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@effect/atom-react")>()),
  useAtomValue: (atom: unknown) => (atom === "update-state" ? { status: "idle" } : []),
}));
vi.mock("~/state/query", () => ({
  useEnvironmentQuery: (atom: string | null) => ({
    data: null,
    error: null,
    isPending: false,
    refresh: () => undefined,
    ...(atom === null ? {} : mocks.queries[atom]),
  }),
}));
vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: (name: string) => (input: unknown) => mocks.commands[name]!(input),
}));
vi.mock("~/state/auth", () => ({ authEnvironment: { accessChanges: () => "access" } }));
vi.mock("~/state/server", () => ({
  primaryServerKeybindingsAtom: "keybindings",
  serverEnvironment: { updateStateAtom: () => "update-state" },
}));
vi.mock("~/state/desktopNetworkAccess", () => ({
  desktopNetworkAccessStateAtom: "network",
  refreshDesktopNetworkAccessState: () => undefined,
}));
vi.mock("~/state/desktopWslState", () => ({
  desktopWslStateAtom: "wsl",
  refreshDesktopWslState: () => undefined,
}));
vi.mock("~/state/desktopSshHosts", () => ({
  desktopSshHostsStateAtom: "ssh-hosts",
  filterDiscoveredSshHosts: (hosts: unknown) => hosts,
}));
vi.mock("~/state/session", () => {
  const allowed = (_id: string, scope: string) =>
    mocks.scopes === null || mocks.scopes.includes(scope);
  return {
    readEnvironmentScope: allowed,
    useEnvironmentScope: allowed,
    usePreparedConnection: () => Option.fromNullishOr(mocks.active),
  };
});
vi.mock("~/state/environments", () => {
  const primary = {
    environmentId: "mac",
    label: "Mac",
    serverConfig: null,
    connection: mocks.primary,
    entry: { enabled: true, target: { _tag: "PrimaryConnectionTarget" } },
  };
  return {
    useEnvironments: () => ({ environments: [primary, ...mocks.environments] }),
    usePrimaryEnvironment: () => primary,
    usePrimaryEnvironmentId: () => primary.environmentId,
    useRelayEnvironmentDiscovery: () => ({ environments: mocks.relay }),
  };
});
vi.mock("~/state/presentation", () => ({
  useConnectionIssue: (id: string) =>
    mocks.issues.has(id)
      ? { kind: mocks.issues.get(id), since: Date.parse("2026-12-24T20:10:00Z") }
      : null,
}));
vi.mock("~/connection/catalog", () => ({
  environmentCatalog: {
    removeByUser: "remove",
    register: "register",
    retryNow: "retry",
    setEnabled: "set-enabled",
    connectWithoutEncryption: "plain",
    stopConnectingWithoutEncryption: "encrypt",
  },
}));
vi.mock("~/connection/onboarding", () => ({
  connectPairing: "pair",
  connectSshEnvironment: "ssh",
}));
vi.mock("~/environments/primary", () => ({
  createServerPairingCredential: vi.fn(async () => ({ id: "new-link", credential: "ABCD" })),
  revokeOtherServerClientSessions: mocks.revokeOthers,
  revokeServerClientSession: mocks.revokeSession,
  revokeServerPairingLink: vi.fn(),
  usePrimarySessionState: () => ({ data: mocks.session }),
}));
vi.mock("~/confirmDialog", () => ({ requestConfirmDialog: mocks.confirm }));
vi.mock("../ui/toast", () => ({
  toastManager: { add: mocks.toast },
  stackedThreadToast: (toast: unknown) => toast,
}));
vi.mock("~/cloud/publicConfig", () => ({ hasCloudPublicConfig: () => false }));
vi.mock("@t3tools/shared/cliRelease", async (original) => ({
  ...(await original<object>()),
  // As in a build whose servers can be downloaded, which SSH needs.
  serverDownloadsUnavailable: () => null,
}));
vi.mock("~/cloud/useCloudLinkController", () => ({ useCloudLinkController: () => null }));
vi.mock("./settingsLayout", () => ({
  SettingsPageContainer: ({ children }: { children: ReactNode }) => <main>{children}</main>,
  SettingsSection: (props: { title: string; headerAction?: ReactNode; children: ReactNode }) => (
    <section>
      <h2>{props.title}</h2>
      {props.headerAction}
      {props.children}
    </section>
  ),
  SettingsRow: (props: {
    title: ReactNode;
    description?: ReactNode;
    status?: ReactNode;
    control?: ReactNode;
  }) => (
    <div>
      <h3>{props.title}</h3>
      <div>{props.description}</div>
      <div>{props.status}</div>
      {props.control}
    </div>
  ),
  useRelativeTimeTick: () => Date.parse("2026-12-24T20:00:00Z"),
  useSettingsSearchTarget: () => () => undefined,
  useSettingsSearchTargetId: () => null,
}));
vi.mock("../ServerUpdateAction", () => ({
  OutdatedServerUpdateAction: () => null,
  ServerUpdateAction: () => null,
  ServerUpdateProgress: () => null,
  ServerUpdatesAction: () => null,
}));
vi.mock("./RemoteLinksSwitchSetting", () => ({ RemoteLinksSwitchSetting: () => null }));
vi.mock("./SessionPermissions", () => ({ SessionPermissions: () => null }));
vi.mock("./LocalEnvironmentSetting", () => ({ LocalEnvironmentSetting: () => null }));
vi.mock("./LocalVersionSettingsRow", () => ({ LocalVersionSettingsRow: () => null }));
vi.mock("./EnvironmentIconPicker", () => ({ EnvironmentIconMenu: () => null }));
vi.mock("./EnvironmentRoutesList", () => ({
  EnvironmentRoutesList: (props: { onAddRoute: () => void }) => (
    <button onClick={props.onAddRoute}>Another way to connect</button>
  ),
}));
vi.mock("./OutsideAgentsSettings", () => ({
  isOutsideAgentSession: () => false,
  OutsideAgentsSettings: () => null,
}));
vi.mock("./EncryptedDevicesSection", () => ({ EncryptedDevicesSections: () => null }));
vi.mock("./OwnerPhonesSection", () => ({ OwnerPhonesSections: () => null }));
vi.mock("./LoadBalancingSettings", () => ({ LoadBalancingSettings: () => null }));
vi.mock("./GitHubRoutingSettings", () => ({ GitHubRoutingSettings: () => null }));
vi.mock("../cloud/CloudEnvironmentConnectList", () => ({
  CloudEnvironmentConnectRows: () => null,
}));
vi.mock("../clerk/RemoveT3ConnectEnvironmentDialog", () => ({
  RemoveT3ConnectEnvironmentDialog: () => null,
}));

import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { ConnectionsSettings } from "./ConnectionsSettings";
import { deferred } from "../../test/deferred";

const client = (sessionId: string, label: string, current = false) => ({
  sessionId,
  subject: "client",
  scopes: ["orchestration:read"],
  client: { label, deviceType: "unknown" },
  issuedAt: DateTime.makeUnsafe("2026-12-24T10:00:00Z"),
  expiresAt: DateTime.makeUnsafe("2027-12-24T10:00:00Z"),
  lastConnectedAt: null,
  connected: true,
  current,
});
const access = {
  data: {
    type: "snapshot",
    payload: {
      pairingLinks: [],
      clientSessions: [client("a", "This Mac", true), client("b", "iPhone")],
    },
  },
};
const tower = {
  environmentId: EnvironmentId.make("tower"),
  label: "Tower",
  serverConfig: null,
  relayManaged: false,
  displayUrl: "https://tower.example",
  connection: { phase: "connected" },
  entry: {
    enabled: true,
    target: { _tag: "BearerConnectionTarget", environmentId: "tower", connectionId: "one" },
    profile: Option.none(),
  },
};

const savedDesk = {
  environmentId: EnvironmentId.make("desk"),
  label: "Desk",
  serverConfig: null,
  relayManaged: false,
  displayUrl: "https://desk.example",
  connection: { phase: "connected" },
  entry: {
    enabled: true,
    target: { _tag: "BearerConnectionTarget", environmentId: "desk", connectionId: "one" },
    profile: Option.none(),
  },
};

let root: Root;
let container: HTMLElement;

async function mount() {
  container = document.body.appendChild(document.createElement("div"));
  root = createRoot(container);
  await act(async () => root.render(<ConnectionsSettings />));
}
const button = (text: string, within: ParentNode = document) =>
  [...within.querySelectorAll("button")].find((node) => node.textContent?.trim() === text)!;
const click = (node: HTMLElement) =>
  act(async () => {
    node.click();
    await Promise.resolve();
  });
const type = (input: HTMLInputElement, value: string) =>
  act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
const failure = (message: string) => AsyncResult.failure(Cause.fail(new Error(message)));

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  mocks.commands = {};
  mocks.queries = { access };
  mocks.scopes = null;
  mocks.session = null;
  mocks.environments = [];
  mocks.relay.clear();
  mocks.issues.clear();
  mocks.active = null;
  Object.assign(mocks.primary, { phase: "connected", error: null });
  mocks.confirm.mockResolvedValue(true);
  __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  delete window.desktopBridge;
  vi.clearAllMocks();
});

describe("computer status", () => {
  const saved = {
    ...savedDesk,
    label: "Desk",
    connection: { phase: "reconnecting", error: "ECONNREFUSED", traceId: null },
    entry: {
      ...savedDesk.entry,
      profile: Option.some({ _tag: "BearerConnectionProfile", httpBaseUrl: "https://desk.local" }),
      alternateRoutes: [{ target: { _tag: "RelayConnectionTarget" }, profile: Option.none() }],
    },
  };

  it("dates a continuing outage and the first list failure when the new year starts", async () => {
    vi.useFakeTimers({ now: new Date(2026, 11, 31, 23, 59, 50) });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    mocks.environments = [saved];
    mocks.issues.set(saved.environmentId, "unreachable");
    mocks.queries = { access: { ...access, error: "HTTP 503" } };
    await mount();
    await click(button("Devices and linksCouldn't load"));
    expect(container.textContent).toContain("First seen 11:59 PM");
    expect(container.textContent).not.toMatch(/Since Dec \d+, 2026/);
    await act(() => {
      vi.advanceTimersByTime(20_000);
    });
    expect(container.textContent).toMatch(/Since Dec \d+, 2026/);
    expect(container.textContent).toContain("First seen Dec 31, 2026, 11:59 PM");
  });

  it("names the live route and offers a retry only to the computer that stopped answering", async () => {
    const retry = vi.fn(async () => AsyncResult.success(undefined));
    mocks.commands.retry = retry;
    mocks.environments = [{ ...saved, connection: { phase: "connected" } }];
    mocks.active = { target: { _tag: "RelayConnectionTarget" } };
    await mount();
    expect(container.textContent).toContain("Connected via T3 Connect");
    expect(button("Try again")).toBeUndefined();
    mocks.issues.set(saved.environmentId, "unreachable");
    mocks.environments = [saved];
    await act(async () => root.render(<ConnectionsSettings />));
    expect(container.textContent).toContain("Can't reach Desk");
    // On the viewer's own clock, whatever zone the tests run in.
    expect(container.textContent).toContain(
      new Date("2026-12-24T20:10:00Z").toLocaleTimeString("en-US", {
        hour: "numeric",
        minute: "2-digit",
      }),
    );
    expect(container.textContent).not.toMatch(/via T3 Connect|ECONNREFUSED|LAN/);
    await click(button("Try again"));
    expect(retry).toHaveBeenCalledExactlyOnceWith(saved.environmentId);
    await click(button("2 routes"));
    expect(container.textContent).toContain("ECONNREFUSED");
  });

  it("opens direct pairing on the right computer when its pairing expired", async () => {
    mocks.issues.set(saved.environmentId, "expired");
    mocks.environments = [
      { ...saved, connection: { phase: "error", error: "The saved pairing has expired." } },
    ];
    await mount();
    expect(button("Try again")).toBeUndefined();
    await click(button("Pair again"));
    const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
    expect(dialog.textContent).toContain("Desk");
    expect(dialog.textContent).toContain("Pairing code");
  });

  it("reports a restarting local service without blaming the network", async () => {
    window.desktopBridge = {} as NonNullable<typeof window.desktopBridge>;
    Object.assign(mocks.primary, { phase: "reconnecting", error: "HTTP 503" });
    mocks.issues.set("mac", "unreachable");
    const retry = vi.fn(async () => AsyncResult.success(undefined));
    mocks.commands.retry = retry;
    await mount();
    expect(container.textContent).toContain("Can't reach SSHCode on this computer");
    expect(container.textContent).not.toContain("HTTP 503");
    await click(button("Try again"));
    expect(retry).toHaveBeenCalledExactlyOnceWith("mac");
  });
});

describe("adding a computer", () => {
  it("does not open with the failure of another action", async () => {
    mocks.environments = [tower];
    mocks.commands["set-enabled"] = async () => failure("Saved computers could not be written.");
    await mount();
    await click(document.querySelector<HTMLElement>('[aria-label="Switch off Tower"]')!);
    expect(mocks.toast).toHaveBeenCalledOnce();

    await click(button("Add computer"));
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain("Pairing code");
    expect(document.querySelector('[role="dialog"]')?.textContent).not.toContain(
      "Saved computers could not be written.",
    );
  });

  it("says that SSH failed although the dialog was closed meanwhile", async () => {
    window.desktopBridge = {} as NonNullable<typeof window.desktopBridge>;
    let fail = () => {};
    mocks.commands.ssh = () =>
      new Promise((resolve) => (fail = () => resolve(failure("Connection refused"))));
    await mount();
    await click(button("Add computer"));
    const dialog = document.querySelector('[role="dialog"]')!;
    await click(
      [...dialog.querySelectorAll("button")].find((b) => b.textContent?.startsWith("SSH"))!,
    );
    await type(document.querySelector<HTMLInputElement>("#saved-backend-ssh-host")!, "devbox");
    await click(button("Add computer", dialog));
    expect(button("Adding…", dialog)).toBeDefined();
    await act(async () => fail());
    expect(mocks.toast).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        title: "Could not add computer",
        description: "Connection refused",
      }),
    );
  });
});

it("refuses an SSH port that is not a number instead of reading its first digits", async () => {
  window.desktopBridge = {} as NonNullable<typeof window.desktopBridge>;
  const connect = vi.fn(async () => failure("Connection refused"));
  mocks.commands.ssh = connect;
  await mount();
  await click(button("Add computer"));
  const dialog = document.querySelector('[role="dialog"]')!;
  await click(
    [...dialog.querySelectorAll("button")].find((b) => b.textContent?.startsWith("SSH"))!,
  );
  await type(document.querySelector<HTMLInputElement>("#saved-backend-ssh-host")!, "devbox");
  await type(document.querySelector<HTMLInputElement>('input[placeholder="22"]')!, "22abc");
  await click(button("Add computer", dialog));
  expect(connect).not.toHaveBeenCalled();
  expect(dialog.textContent).toContain("SSH port must be between 1 and 65535.");
});

it("names no computer while names are hidden, also in the question before it is removed", async () => {
  __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, screenRecordingPrivacy: true });
  mocks.environments = [tower];
  mocks.confirm.mockResolvedValueOnce(false);
  await mount();
  const more = document.querySelector<HTMLElement>('[aria-label^="More actions for Computer "]')!;
  const name = more.getAttribute("aria-label")!.replace("More actions for ", "");
  await click(more);
  await click(
    [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((item) =>
      item.textContent?.startsWith("Remove"),
    )!,
  );
  expect(mocks.confirm.mock.calls[0]![0]).toContain(`Remove ${name} from this device?`);
  const headings = [...document.querySelectorAll("h2")].map((item) => item.textContent);
  expect(headings).toContainEqual(expect.stringMatching(/^Computer [0-9a-z]{7}$/));
  expect(headings).not.toContain("Mac");
});

describe("authorized clients", () => {
  it("labels a stale device list and lets it refresh without revoking a sign-in", async () => {
    const refresh = vi.fn();
    mocks.queries = { access: { ...access, error: "HTTP 503", refresh } };
    await mount();
    await click(button("Devices and linksCouldn't load"));
    expect(container.textContent).toContain("Showing the last list");
    expect(container.textContent).not.toContain("HTTP 503");
    expect(container.textContent).toContain("iPhone");
    await click(button("Try again"));
    expect(refresh).toHaveBeenCalledOnce();
    expect(mocks.revokeSession).not.toHaveBeenCalled();
  });

  it("distinguishes an expired sign-in from a live connection past its expiry", async () => {
    const expiresAt = DateTime.makeUnsafe("2026-12-24T19:42:00Z");
    const clientSessions = [
      {
        ...client("a", "Tablet"),
        expiresAt,
        lastConnectedAt: DateTime.makeUnsafe("2026-12-24T19:00:00Z"),
      },
      { ...client("b", "Phone"), expiresAt, connected: false, method: "bearer-access-token" },
    ];
    mocks.queries = {
      access: { data: { type: "snapshot", payload: { pairingLinks: [], clientSessions } } },
    };
    await mount();
    await click(container.querySelector<HTMLButtonElement>("#authorized-clients button")!);
    const row = (name: string) =>
      [...container.querySelectorAll("h3")].find((el) => el.textContent === name)!.parentElement!
        .parentElement!;
    expect(row("Tablet").textContent).toContain("Connected since");
    expect(row("Tablet").textContent).not.toContain("expired");
    expect(row("Phone").textContent).toContain("Sign-in expired");
    expect(row("Phone").textContent).toContain(
      new Date("2026-12-24T19:42:00Z").toLocaleTimeString("en-US", {
        hour: "numeric",
        minute: "2-digit",
      }),
    );
    expect(row("Phone").textContent).toContain("Create link");
  });

  it("shows the empty state when the only link has expired", async () => {
    const pairingLinks = [
      {
        id: "past",
        scopes: ["orchestration:read"],
        subject: "client",
        createdAt: DateTime.makeUnsafe("2026-12-24T19:00:00Z"),
        expiresAt: DateTime.makeUnsafe("2026-12-24T19:59:00Z"),
      },
    ];
    mocks.queries = {
      access: { data: { type: "snapshot", payload: { pairingLinks, clientSessions: [] } } },
    };
    await mount();
    await click(container.querySelector<HTMLButtonElement>("#authorized-clients button")!);
    expect(container.textContent).toContain("Create a pairing link to connect another device.");
  });
  it("asks before every other device loses access", async () => {
    mocks.confirm.mockResolvedValueOnce(false);
    await mount();
    await click(button("Revoke others"));
    expect(mocks.confirm).toHaveBeenCalledOnce();
    expect(mocks.revokeOthers).not.toHaveBeenCalled();

    await click(button("Revoke others"));
    expect(mocks.revokeOthers).toHaveBeenCalledOnce();
  });

  it("names the device before it loses access", async () => {
    mocks.confirm.mockResolvedValueOnce(false);
    await mount();
    await click(button("Devices and links2 sign-ins"));
    await click(button("Revoke"));
    expect(mocks.confirm.mock.calls[0]?.[0]).toContain("Revoke iPhone?");
    expect(mocks.revokeSession).not.toHaveBeenCalled();

    await click(button("Revoke"));
    expect(mocks.revokeSession).toHaveBeenCalledExactlyOnceWith("b");
  });

  it("counts no pairing link that ran out", async () => {
    const link = (id: string, expiresAt: string) => ({
      id,
      scopes: ["orchestration:read"],
      subject: "client",
      createdAt: DateTime.makeUnsafe("2026-12-24T19:00:00Z"),
      expiresAt: DateTime.makeUnsafe(expiresAt),
    });
    const { payload } = access.data;
    const pairingLinks = [
      link("over", "2026-12-24T19:59:00Z"),
      link("open", "2026-12-24T20:30:00Z"),
    ];
    mocks.queries = {
      access: { data: { type: "snapshot", payload: { ...payload, pairingLinks } } },
    };
    await mount();
    expect(button("Devices and links2 sign-ins · 1 pairing link")).toBeDefined();
  });

  it.each([
    ["may not see them", ["access:write"], access],
    ["could not load them", null, { error: "The connection was lost." }],
    ["still loads them", null, { isPending: true }],
  ])("counts no clients while this connection %s", async (_, scopes, query) => {
    mocks.scopes = scopes;
    mocks.queries = { access: query };
    await mount();
    const heading = [...document.querySelectorAll("button")].find((node) =>
      node.textContent?.startsWith("Devices and links"),
    )!;
    expect(heading.textContent).toBe(
      "error" in query ? "Devices and linksCouldn't load" : "Devices and links",
    );
    await click(heading);
    expect(container.textContent).not.toContain("No devices or links");
  });
});

it("stops saying Loading when network access could not be read", async () => {
  window.desktopBridge = {} as NonNullable<typeof window.desktopBridge>;
  mocks.queries = {
    access,
    network: { error: "The network settings of this computer could not be read. Try again." },
  };
  await mount();
  expect(container.textContent).toContain(
    "The network settings of this computer could not be read. Try again.",
  );
  expect(container.textContent).not.toContain("Loading…");
});

it.each(["refused", "interrupted", "saved"])(
  "reports a late route result (%s) without blaming the next computer",
  async (outcome) => {
    const desk = {
      ...savedDesk,
      label: "Desk",
      entry: { ...savedDesk.entry, target: { ...savedDesk.entry.target, label: "Desk" } },
    };
    mocks.environments = [desk];
    mocks.relay.set(desk.environmentId, {
      environment: {
        environmentId: desk.environmentId,
        endpoint: { httpBaseUrl: "https://relay.example" },
      },
    });
    const result = deferred<unknown>();
    mocks.commands.register = () => result.promise;
    await mount();
    await click(document.querySelector<HTMLElement>('[aria-label="More actions for Desk"]')!);
    await click(
      [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(
        (item) => item.textContent === "Routes",
      )!,
    );
    await click(button("Another way to connect"));
    await click(button("Add T3 Connect"));
    const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
    await act(async () => {
      dialog.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
      );
    });
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    await click(button("Add computer"));
    if (outcome === "saved") {
      await act(async () => result.resolve(AsyncResult.success(undefined)));
      expect(mocks.toast).toHaveBeenCalledWith(expect.objectContaining({ title: "Route added" }));
      expect(document.querySelector('[role="dialog"]')?.textContent).toContain("Add computer");
      return;
    }
    const refused = outcome === "refused";
    await act(async () =>
      result.resolve(refused ? failure("Disk full") : AsyncResult.failure(Cause.interrupt())),
    );
    expect(mocks.toast).toHaveBeenCalledWith(
      expect.objectContaining({
        title: refused ? "Could not add route" : "Route not confirmed",
        description: refused ? "Disk full" : expect.stringContaining("Check"),
      }),
    );
    expect(document.querySelector('[role="dialog"]')?.textContent).not.toMatch(
      /Disk full|Check your computers/,
    );
  },
);

it("keeps a display-only number out of the saved fallback route", async () => {
  const desk = {
    ...tower,
    label: "Quartz 2",
    entry: { ...tower.entry, target: { ...tower.entry.target, label: "Quartz" } },
  };
  mocks.environments = [desk];
  mocks.relay.set(desk.environmentId, {
    environment: {
      environmentId: desk.environmentId,
      endpoint: { httpBaseUrl: "https://relay.example" },
    },
  });
  const register = vi.fn(async () => AsyncResult.success(undefined));
  mocks.commands.register = register;
  await mount();
  await click(document.querySelector<HTMLElement>('[aria-label="More actions for Quartz 2"]')!);
  await click(
    [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(
      (item) => item.textContent === "Routes",
    )!,
  );
  await click(button("Another way to connect"));
  await click(button("Add T3 Connect"));
  expect(register).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      target: expect.objectContaining({ environmentId: desk.environmentId, label: "Quartz" }),
    }),
  );
  expect(mocks.toast).toHaveBeenCalledWith(
    expect.objectContaining({
      description: expect.stringContaining("Quartz 2"),
      data: {
        whenNamesHidden: { description: expect.stringMatching(/^Computer [0-9a-z]{7} falls back/) },
      },
    }),
  );
});

it("names no computer in the message after a route was added while names are hidden", async () => {
  __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, screenRecordingPrivacy: true });
  mocks.environments = [tower];
  mocks.commands.pair = async () => AsyncResult.success("tower");
  await mount();
  await click(document.querySelector<HTMLElement>('[aria-label^="More actions for Computer "]')!);
  await click(
    [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(
      (item) => item.textContent === "Routes",
    )!,
  );
  await click(button("Another way to connect"));
  const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
  await type(
    dialog.querySelector<HTMLInputElement>('input[placeholder="backend.example.com"]')!,
    "https://tower.example/pair#token=ABCD",
  );
  await click(button("Add route", dialog));
  expect(mocks.toast).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      title: "Route added",
      description: expect.stringMatching(/^Computer [0-9a-z]{7} now has another way to connect/),
      data: {
        whenNamesHidden: {
          description: expect.stringMatching(
            /^Computer [0-9a-z]{7} now has another way to connect/,
          ),
        },
      },
    }),
  );
});

describe("adding a computer, the rest", () => {
  const openDialog = async (label = "Add computer") => {
    await click(button(label));
    return document.querySelector<HTMLElement>('[role="dialog"]')!;
  };
  const press = (node: HTMLElement, key: string) =>
    act(async () => {
      node.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
      await Promise.resolve();
    });
  const host = () =>
    document.querySelector<HTMLInputElement>('input[placeholder="backend.example.com"]')!;
  const code = () => document.querySelector<HTMLInputElement>('input[placeholder="PAIRCODE"]')!;

  it("adds the computer with Enter, like the SSH form", async () => {
    const pair = vi.fn(async (_input: unknown) => failure("No answer"));
    mocks.commands.pair = pair;
    await mount();
    await openDialog();
    await type(host(), "tower.example");
    await press(host(), "Enter");
    // Nothing to send yet, and it says what is missing.
    expect(pair).not.toHaveBeenCalled();
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain(
      "Enter a pairing code.",
    );
    await type(code(), "ABCD");
    await press(code(), "Enter");
    expect(pair).toHaveBeenCalledExactlyOnceWith({ host: "tower.example", pairingCode: "ABCD" });
  });

  it("reads a whole pairing link pasted into the pairing code", async () => {
    await mount();
    expect(container.textContent).toContain("SSHCode on another computer");
    await openDialog();
    await type(code(), "https://tower.example/pair#token=ABCD");
    expect([host().value, code().value]).toEqual(["https://tower.example", "ABCD"]);
    await type(code(), "WXYZ");
    expect([host().value, code().value]).toEqual(["https://tower.example", "WXYZ"]);
  });
});

it("a cancelled pairing link leaves nothing behind for the next one", async () => {
  mocks.session = {
    authenticated: true,
    scopes: ["orchestration:read", "access:write"],
    auth: {},
  };
  await mount();
  await click(button("Create link"));
  const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]')!;
  const manage = () =>
    [...dialog().querySelectorAll("label")]
      .find((label) => label.textContent?.includes("Manage access"))!
      .querySelector<HTMLElement>('[role="checkbox"]')!;
  const before = manage().getAttribute("aria-checked");
  await click(manage());
  await type(dialog().querySelector<HTMLInputElement>("input[placeholder]")!, "Old iPad");
  expect(manage().getAttribute("aria-checked")).not.toBe(before);
  await click(button("Cancel", dialog()));
  await click(button("Create link"));
  expect(manage().getAttribute("aria-checked")).toBe(before);
  expect(dialog().querySelector<HTMLInputElement>("input[placeholder]")!.value).toBe("");
});

it("unfolds the list that holds a new pairing link and brings it into view", async () => {
  const scrolledTo: string[] = [];
  // jsdom has no layout, so it does not bring this along.
  Element.prototype.scrollIntoView = function (this: Element) {
    scrolledTo.push(this.id);
  };
  onTestFinished(() => {
    delete (Element.prototype as Partial<Element>).scrollIntoView;
  });
  mocks.session = {
    authenticated: true,
    scopes: ["orchestration:read", "access:write"],
    auth: {},
  };
  await mount();
  const heading = () =>
    [...document.querySelectorAll("button")].find((node) =>
      node.textContent?.startsWith("Devices and links"),
    )!;
  expect(heading().getAttribute("aria-expanded")).toBe("false");
  await click(button("Create link"));
  await click(button("Create link", document.querySelector<HTMLElement>('[role="dialog"]')!));
  expect(heading().getAttribute("aria-expanded")).toBe("true");
  expect(scrolledTo).toEqual(["authorized-clients"]);
});

describe("a dialog that is closing", () => {
  // A fade that is still running, which is what keeps a closing dialog on screen.
  beforeEach(() => {
    Element.prototype.getAnimations = () => [
      { finished: new Promise<Animation>(() => undefined) } as Animation,
    ];
  });
  afterEach(() => {
    Reflect.deleteProperty(Element.prototype, "getAnimations");
  });

  it("keeps the words of the WSL question", async () => {
    window.desktopBridge = {} as NonNullable<typeof window.desktopBridge>;
    mocks.queries = {
      access,
      wsl: {
        data: {
          available: true,
          enabled: true,
          wslOnly: false,
          distro: null,
          distros: [{ name: "Ubuntu", isDefault: true }],
          preflightError: null,
        },
      },
    };
    await mount();
    await click(document.querySelector<HTMLElement>('[aria-label="Run WSL only"]')!);
    const dialog = document.querySelector<HTMLElement>('[role="alertdialog"]')!;
    const asked = dialog.textContent;
    expect(asked).toContain("Run only the WSL backend?");
    await click(button("Cancel", dialog));
    expect(dialog.isConnected).toBe(true);
    expect(dialog.textContent).toBe(asked);
  });

  it("keeps the address in the Tailscale setup", async () => {
    window.desktopBridge = {} as NonNullable<typeof window.desktopBridge>;
    mocks.queries = {
      access,
      network: {
        data: {
          serverExposureState: { mode: "local-only", tailscaleServePort: 443 },
          advertisedEndpoints: [
            {
              id: "tailscale-magicdns:mac",
              label: "Tailscale HTTPS",
              httpBaseUrl: "https://mac.tail.ts.net",
              status: "unavailable",
              reachability: "private-network",
              provider: { id: "tailscale" },
              compatibility: { hostedHttpsApp: "compatible" },
            },
          ],
        },
      },
    };
    await mount();
    await click(document.querySelector<HTMLElement>('[aria-label="Enable Tailscale HTTPS"]')!);
    const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
    const asked = dialog.textContent;
    expect(asked).toContain("https://mac.tail.ts.net");
    await click(button("Cancel", dialog));
    expect(dialog.isConnected).toBe(true);
    expect(dialog.textContent).toBe(asked);
  });
});

it("shows a Tailscale failure at Tailscale, not at network access", async () => {
  window.desktopBridge = {
    setTailscaleServeEnabled: async () => {
      throw new Error("Tailscale is stopped.");
    },
  } as unknown as NonNullable<typeof window.desktopBridge>;
  mocks.queries = {
    access,
    network: {
      data: {
        serverExposureState: { mode: "local-only", tailscaleServePort: 443 },
        advertisedEndpoints: [
          {
            id: "tailscale-magicdns:mac",
            label: "Tailscale HTTPS",
            httpBaseUrl: "https://mac.tail.ts.net",
            status: "available",
            reachability: "private-network",
            provider: { id: "tailscale" },
            compatibility: { hostedHttpsApp: "compatible" },
          },
        ],
      },
    },
  };
  await mount();
  await click(document.querySelector<HTMLElement>('[aria-label="Enable Tailscale HTTPS"]')!);
  await click(button("Restart and disable"));
  const row = (title: string) =>
    [...container.querySelectorAll("h3")].find((node) => node.textContent === title)!
      .parentElement!;
  expect(row("Tailscale HTTPS").textContent).toContain("Tailscale is stopped.");
  expect(row("Network access").textContent).not.toContain("Tailscale is stopped.");
});

it("protects a discovered SSH computer and its notice while connecting to its actual alias", async () => {
  __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, screenRecordingPrivacy: true });
  const target = {
    alias: "marble-box",
    hostname: "marble.invalid",
    username: "marble-team",
    port: 22,
  };
  mocks.queries["ssh-hosts"] = { data: [target] };
  const resolveSshHost = vi.fn(async () => target);
  window.desktopBridge = { resolveSshHost } as unknown as NonNullable<typeof window.desktopBridge>;
  const connect = vi.fn(async () => AsyncResult.success("computer"));
  mocks.commands.ssh = connect;
  await mount();
  await click(button("Add computer"));
  const dialog = document.querySelector('[role="dialog"]')!;
  await click(
    [...dialog.querySelectorAll("button")].find((b) => b.textContent?.startsWith("SSH"))!,
  );
  const field = document.querySelector<HTMLInputElement>("#saved-backend-ssh-host")!;
  await act(async () => {
    field.focus();
    field.click();
  });
  await type(field, "m");
  await act(async () => {
    field.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
  });
  expect(field.type).toBe("password");
  const option = document.querySelector<HTMLElement>("[role=option]")!;
  expect(option.textContent).not.toContain("marble");
  expect(option.textContent).toMatch(/Computer \w+/);
  await click(option);
  expect(resolveSshHost).toHaveBeenCalledWith(target.alias);
  expect(connect).toHaveBeenCalledWith(expect.objectContaining({ target }));
  expect(mocks.toast).toHaveBeenCalledWith(
    expect.objectContaining({
      title: "Computer connected",
      data: { whenNamesHidden: { description: expect.stringMatching(/^Computer \w+ is ready/) } },
    }),
  );
});
