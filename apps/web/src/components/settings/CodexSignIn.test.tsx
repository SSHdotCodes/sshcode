// @vitest-environment jsdom
import {
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
} from "@t3tools/contracts";
import { act, type ReactNode, useSyncExternalStore } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

const h = vi.hoisted(() => {
  const listeners = new Set<() => void>();
  let answers: Record<string, { data?: unknown; error?: string | null }> = {};
  return {
    listeners,
    answers: () => answers,
    /** What the computer says about its sign-in and its installation. */
    say: (next: typeof answers) => {
      answers = { ...answers, ...next };
      for (const listener of listeners) listener();
    },
    start: vi.fn(),
    cancel: vi.fn(),
    complete: vi.fn(),
    install: vi.fn(),
    openExternal: vi.fn(),
  };
});
vi.mock("../../state/session", () => ({
  useEnvironmentScope: () => true,
  useOwnerActionsRefused: () => false,
}));
vi.mock("../../hooks/useNowMinute", () => ({ useNowMinuteMs: () => 0 }));
vi.mock("../../state/environments", () => ({
  useEnvironmentHttpBaseUrl: () => "http://127.0.0.1:1",
  usePrimaryEnvironmentId: () => null,
  useEnvironment: () => null,
}));
vi.mock("../../state/server", () => ({
  serverEnvironment: {
    providerAuthState: () => "auth",
    providerInstallState: () => "installation",
    startProviderAuth: h.start,
    cancelProviderAuth: h.cancel,
    completeProviderAuth: h.complete,
    startProviderInstall: h.install,
    refreshProviders: async () => ({ _tag: "Success", value: null }),
  },
}));
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: (command: unknown) => command }));
vi.mock("../../state/query", () => ({
  useEnvironmentQuery: (query: string | null) => {
    const answers = useSyncExternalStore(
      (listener) => {
        h.listeners.add(listener);
        return () => h.listeners.delete(listener);
      },
      () => h.answers(),
    );
    return { data: null, error: null, isPending: false, ...(query ? answers[query] : {}) };
  },
}));
vi.mock("../../localApi", () => ({
  ensureLocalApi: () => ({ shell: { openExternal: h.openExternal } }),
}));
vi.mock("./settingsLayout", () => ({
  SettingsRow: (props: { description: ReactNode; control: ReactNode }) => (
    <div>
      {props.description}
      {props.control}
    </div>
  ),
}));
vi.mock("./ChatGptAccountPicker", () => ({ ChatGptAccountPicker: () => null }));

import { CodexSetupSection } from "./CodexSetupSection";

const PAGE = "https://auth.openai.com/oauth/authorize?state=one";
const provider: ServerProvider = {
  instanceId: ProviderInstanceId.make("codex"),
  driver: ProviderDriverKind.make("codex"),
  displayName: "Codex",
  installed: true,
  enabled: true,
  version: "1.0.0",
  status: "ready",
  auth: { status: "unauthenticated" },
  checkedAt: "2026-09-02T00:00:00.000Z",
  models: [],
  skills: [],
  slashCommands: [],
  setup: { canAuthenticate: true, canInstall: true },
};
const idle = { phase: "idle", flowId: null, authorizationUrl: null, message: null };
const waiting = { phase: "waiting", flowId: "flow", authorizationUrl: PAGE, message: null };
const ok = async () => ({ _tag: "Success", value: null });

let root: Root;
const show = (props: object = {}) =>
  act(async () =>
    root.render(
      <CodexSetupSection
        environmentId={EnvironmentId.make("mac")}
        instanceId={provider.instanceId}
        provider={provider}
        mode="managed"
        enabled
        onModeChange={() => undefined}
        {...props}
      />,
    ),
  );
const text = () => document.body.textContent;
const button = (label: string) =>
  [...document.querySelectorAll("button")].find((element) => element.textContent === label);
const press = (label: string) => act(async () => button(label)!.click());
const say = (next: Parameters<typeof h.say>[0]) => act(async () => h.say(next));

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  for (const mock of [h.start, h.cancel, h.complete, h.install, h.openExternal])
    mock.mockReset().mockImplementation(ok);
  h.say({
    auth: { data: idle },
    installation: { data: { phase: "idle", installedVersion: "1.0.0", version: "1.0.0" } },
  });
  root = createRoot(document.body.appendChild(document.createElement("div")));
});
afterEach(async () => {
  await act(async () => root.unmount());
  document.body.replaceChildren();
  delete window.desktopBridge;
  vi.unstubAllGlobals();
});

/** The desktop app's listener for the page OpenAI sends the browser back to. */
function desktopApp() {
  const waits: { url: string; reject: (error: Error) => void }[] = [];
  window.desktopBridge = {
    receiveProviderAuthCallback: (url: string) =>
      new Promise<string>((_, reject) => waits.push({ url, reject })),
    cancelProviderAuthCallback: async (url: string) => {
      for (const wait of waits) if (wait.url === url) wait.reject(new Error("cancelled"));
    },
  } as unknown as NonNullable<Window["desktopBridge"]>;
  return waits;
}

it("offers sign-in again when the computer restarted in the middle of one", async () => {
  await show();
  await press("Continue with ChatGPT");
  await say({ auth: { data: waiting } });
  expect(button("Open sign-in page")).toBeDefined();

  await say({ auth: { data: idle } });
  expect(button("Continue with ChatGPT")!.disabled).toBe(false);
  expect(text()).toContain("Sign-in was interrupted. Try again.");
});

it("listens again when the sign-in page is opened after a failed wait", async () => {
  const waits = desktopApp();
  await show();
  await press("Continue with ChatGPT");
  await say({ auth: { data: waiting } });
  expect(waits).toHaveLength(1);
  await act(async () => waits[0]!.reject(new Error("The port is in use.")));
  expect(text()).toContain("Could not finish sign-in on this computer.");

  await press("Open sign-in page");
  expect(waits).toHaveLength(2);
});

it("shows no error after Cancel in the desktop app", async () => {
  const waits = desktopApp();
  await show();
  await press("Continue with ChatGPT");
  await say({ auth: { data: waiting } });
  expect(waits).toHaveLength(1);
  h.cancel.mockImplementation(async () => {
    h.say({ auth: { data: { ...idle, phase: "cancelled", message: "Sign-in cancelled." } } });
    return ok();
  });
  await press("Cancel");
  expect(text()).toContain("Sign-in cancelled.");
  expect(document.querySelector('[role="alert"]')).toBeNull();
});

it("lets go of an automatic sign-in that could not begin", async () => {
  const cancelled = vi.fn();
  await say({ auth: { data: null, error: "Not connected." } });
  await show({ autoStart: true, onSignInCancelled: cancelled });
  await press("Cancel");
  expect(cancelled).toHaveBeenCalledOnce();
  expect(button("Cancel")).toBeUndefined();
});

it("blurs the address it goes on with", async () => {
  const methods = [{ id: "chatgpt", name: "ChatGPT", accountEmail: "someone@example.com" }];
  await say({ auth: { data: { ...idle, methods } } });
  await show();
  await press("Continue with ChatGPT");
  await say({ auth: { data: { ...waiting, methods } } });
  expect(text()).toMatch(/Continue as \S+ on OpenAI\./);
  expect(text()).not.toContain("someone@example.com");
});

it.each([
  ["a failed download", { phase: "failed", installedVersion: null }],
  ["an older Codex", { phase: "idle", installedVersion: "0.9.0", source: "managed" }],
])(
  "signs in once Codex is installed over %s, also when the start is answered first",
  async (_, before) => {
    const states = {
      before: {
        operationId: "one",
        downloadedBytes: 0,
        totalBytes: 9,
        version: "1.0.0",
        ...before,
      },
      running: {
        operationId: "two",
        downloadedBytes: 1,
        totalBytes: 9,
        version: "1.0.0",
        phase: "downloading",
        installedVersion: before.installedVersion,
      },
    };
    await say({ installation: { data: states.before } });
    h.install.mockResolvedValue({ _tag: "Success", value: states.running });
    await show();
    await press("Continue with ChatGPT");
    expect(h.start).not.toHaveBeenCalled();

    await say({ installation: { data: states.running } });
    expect(h.start).not.toHaveBeenCalled();
    await say({
      installation: { data: { ...states.running, phase: "succeeded", installedVersion: "1.0.0" } },
    });
    expect(h.start).toHaveBeenCalledOnce();
  },
);
