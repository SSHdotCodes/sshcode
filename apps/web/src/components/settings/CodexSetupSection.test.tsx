import { cloneElement, isValidElement, type FunctionComponent } from "react";
import {
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
} from "@t3tools/contracts";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import { visitElements } from "../../test/reactElementTree";
import { reactHookHarness as hooks } from "../../test/reactHookHarness";

const setup = vi.hoisted(() => ({
  logout: vi.fn(),
  confirm: vi.fn(),
  auth: null as unknown,
}));

vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();
  const { reactHookHarness } = await import("../../test/reactHookHarness");
  return {
    ...actual,
    useCallback: (callback: unknown) => callback,
    useEffect: () => undefined,
    useId: () => "id",
    useRef: reactHookHarness.useRef,
    useState: reactHookHarness.useState,
  };
});
vi.mock("react/compiler-runtime", async () => {
  const { reactHookHarness } = await import("../../test/reactHookHarness");
  return { c: reactHookHarness.useMemoCache };
});
vi.mock("../../hooks/usePrivacyMode", () => ({ usePrivacyMode: () => false }));
vi.mock("../../state/session", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../state/session")>()),
  useEnvironmentScope: () => true,
  useOwnerActionsRefused: () => false,
}));
vi.mock("../../hooks/useNowMinute", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../hooks/useNowMinute")>()),
  useNowMinuteMs: () => 0,
}));
vi.mock("../../state/environments", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../state/environments")>()),
  useEnvironmentHttpBaseUrl: () => "http://127.0.0.1:1",
  usePrimaryEnvironmentId: () => null,
  useEnvironment: () => null,
}));
vi.mock("../../state/server", () => ({
  serverEnvironment: {
    providerAuthState: () => "auth",
    providerInstallState: () => "installation",
    logoutProviderAuth: setup.logout,
  },
}));
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: (command: unknown) => command }));
vi.mock("../../state/query", () => ({
  useEnvironmentQuery: (query: unknown) => ({
    data: query === "auth" ? setup.auth : null,
    error: null,
    isPending: false,
  }),
}));
vi.mock("../../localApi", () => ({
  ensureLocalApi: () => ({ dialogs: { confirm: setup.confirm } }),
}));

import { CodexSetupSection } from "./CodexSetupSection";
import { RedactedSensitiveText } from "./RedactedSensitiveText";

const environmentId = EnvironmentId.make("computer");
const instanceId = ProviderInstanceId.make("codex_work");
const provider: ServerProvider = {
  instanceId,
  driver: ProviderDriverKind.make("codex"),
  displayName: "Codex Work",
  installed: true,
  enabled: true,
  version: "test-version",
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-09-02T00:00:00.000Z",
  models: [],
  skills: [],
  slashCommands: [],
  setup: { canAuthenticate: true, canInstall: true },
};

/** Calls the card's own function components, so the elements inside them can be found. */
function card(shown = provider) {
  hooks.beginRender();
  const expand = (node: unknown): unknown => {
    if (Array.isArray(node)) return node.map(expand);
    if (!isValidElement<Record<string, unknown>>(node)) return node;
    if (typeof node.type === "function" && node.type.name === "ManagedCodexSetup")
      return expand((node.type as FunctionComponent<Record<string, unknown>>)(node.props));
    return cloneElement(
      node,
      Object.fromEntries(Object.entries(node.props).map(([key, value]) => [key, expand(value)])),
    );
  };
  return expand(
    CodexSetupSection({
      environmentId,
      instanceId,
      provider: shown,
      mode: "managed",
      enabled: true,
      readOnly: false,
      onModeChange: vi.fn(),
    }),
  );
}
const disconnectButton = () =>
  visitElements(card(), (element) => element.props.children === "Disconnect");

beforeEach(() => {
  hooks.reset();
  vi.stubGlobal("window", { location: new URL("http://127.0.0.1:1/settings/providers") });
  setup.logout.mockReset().mockResolvedValue({ _tag: "Success", value: null });
  setup.confirm.mockReset();
  setup.auth = null;
});

afterEach(() => vi.unstubAllGlobals());

it("asks before Disconnect signs out and stops running chats", async () => {
  const press = async () => {
    (disconnectButton()!.props.onClick as () => void)();
    await vi.waitFor(() => expect(setup.confirm).toHaveBeenCalled());
    await Promise.resolve();
  };
  setup.confirm.mockResolvedValueOnce(false);
  await press();
  expect(setup.confirm.mock.calls[0]?.[0]).toMatch(/^Disconnect Codex Work\? This stops running/);
  expect(setup.logout).not.toHaveBeenCalled();

  setup.confirm.mockResolvedValueOnce(true);
  await press();
  await vi.waitFor(() =>
    expect(setup.logout).toHaveBeenCalledWith({ environmentId, input: { instanceId } }),
  );
});

it("blurs the address of the account to reconnect, like everywhere else", () => {
  setup.auth = {
    phase: "idle",
    methods: [{ id: "chatgpt", name: "ChatGPT", accountEmail: "someone@example.com" }],
  };
  const view = card({ ...provider, auth: { status: "unauthenticated" } });
  const row = visitElements(view, (element) => element.props.title === "ChatGPT account")!;
  expect(row.props.description).toMatchObject({
    type: RedactedSensitiveText,
    props: { value: "someone@example.com" },
  });
});
