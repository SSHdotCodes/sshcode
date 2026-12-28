// @vitest-environment jsdom
import { useAuth } from "@clerk/react";
import { act, useEffect } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import BrowserManagedAuthShell from "./BrowserManagedAuthShell";
import ElectronManagedAuthShell from "./ElectronManagedAuthShell";
import { T3ConnectSidebarSignIn } from "./T3ConnectSidebarSignIn";

const removeRelayEnvironments = vi.hoisted(() => vi.fn(async () => ({ _tag: "Success" })));
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => removeRelayEnvironments }));
vi.mock("../../connection/catalog", () => ({ environmentCatalog: {} }));
vi.mock("./T3ConnectAccountPages", () => ({ T3_CONNECT_ACCOUNT_PAGES: [] }));
vi.mock("../../cloud/publicConfig", async (original) => ({
  ...(await original<typeof import("../../cloud/publicConfig")>()),
  hasCloudPublicConfig: () => true,
}));
vi.mock("../../lib/runtime", () => ({
  runtime: { runPromiseExit: async () => ({ _tag: "Success" }) },
}));

// Runs the real Clerk packages, whose private parts the retry relies on.
let online = false;
let onDownloaded = () => {};
let seen: ReturnType<typeof useAuth> | undefined;
let downloads: MutationObserver;

function Probe() {
  const auth = useAuth({ treatPendingAsSignedOut: false });
  useEffect(() => {
    seen = auth;
  });
  return null;
}

const part = (value: object) => btoa(JSON.stringify(value)).replace(/=+$/, "");
const token = `${part({ alg: "RS256" })}.${part({ sub: "user_1", sid: "sess_1", iat: 1, exp: 4e9 })}.c2ln`;
const client = {
  object: "client",
  id: "client_1",
  sessions: [
    {
      object: "session",
      id: "sess_1",
      status: "active",
      expire_at: Date.now() + 86_400_000,
      last_active_at: Date.now(),
      user: { object: "user", id: "user_1", email_addresses: [] },
      last_active_token: { object: "token", jwt: token },
    },
  ],
  last_active_session_id: "sess_1",
};

let accountClient: object = client;

/** The desktop app brings Clerk with it; a browser downloads it, and gets this. */
const browserClerk = () => {
  const session = { id: "sess_1", status: "active", lastActiveToken: { jwt: { claims: {} } } };
  const clerk = {
    loaded: false,
    status: "loading",
    __internal_lastEmittedResources: { client, session, user: { id: "user_1" } },
    load: async () => {
      clerk.loaded = true;
      clerk.status = "ready";
    },
    addListener: (listener: () => void) => {
      listener();
      return () => {};
    },
    on: (_event: string, handler: (status: string) => void) => handler(clerk.status),
    off: () => {},
  };
  return clerk;
};

/** Stands in for the part of Clerk that a page downloads. Without internet nothing answers. */
const runDownload = (script: HTMLScriptElement) => {
  if (!online) return;
  if (script.src.includes("/@clerk/ui@")) {
    vi.stubGlobal(
      "__internal_ClerkUICtor",
      class {
        ensureMounted = () => new Promise(() => {});
      },
    );
  }
  if (script.src.includes("/@clerk/clerk-js@")) vi.stubGlobal("Clerk", browserClerk());
  script.dispatchEvent(new Event("load"));
  onDownloaded();
};

beforeEach(() => {
  online = false;
  onDownloaded = () => {};
  accountClient = client;
  removeRelayEnvironments.mockClear();
  seen = undefined;
  Reflect.deleteProperty(globalThis, "Clerk");
  document.body.replaceChildren();
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(navigator, "onLine", "get").mockImplementation(() => online);
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: URL | string) => {
      if (!online) throw new TypeError("Failed to fetch");
      const url = String(input);
      if (url.includes("/client/sessions/")) return Response.json({ response: client.sessions[0] });
      return Response.json({ response: url.includes("/client") ? accountClient : {} });
    }),
  );
  downloads = new MutationObserver((changes) => {
    for (const node of changes.flatMap((change) => [...change.addedNodes]))
      if (node instanceof HTMLScriptElement) runDownload(node);
  });
  downloads.observe(document, { childList: true, subtree: true });
});

afterEach(() => {
  downloads.disconnect();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const wait = (seconds: number) =>
  act(async () => {
    for (let second = 0; second < seconds; second++) await vi.advanceTimersByTimeAsync(1_000);
  });

// First, and signed out before signed in: Clerk keeps the last account it read for all its instances.
it("an ended last session after an offline open still removes the signed-out account's computers", async () => {
  accountClient = {
    ...client,
    sessions: [{ ...client.sessions[0], id: "sess_ended", status: "ended" }],
    last_active_session_id: "sess_ended",
  };
  online = true;
  onDownloaded = () => {
    online = false;
  };
  vi.mocked(fetch).mockImplementation(async (input) => {
    if (!online) throw new TypeError("Failed to fetch");
    const url = String(input);
    if (url.includes("/client/sessions/")) {
      return Response.json(
        { errors: [{ code: "session_not_found", message: "Session ended" }] },
        { status: 404 },
      );
    }
    return Response.json({ response: url.includes("/client") ? accountClient : {} });
  });
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () =>
    root.render(
      <ElectronManagedAuthShell publishableKey={`pk_test_${btoa("clerk-ended.example.test$")}`}>
        <Probe />
      </ElectronManagedAuthShell>,
    ),
  );
  await wait(120);
  expect(seen).toMatchObject({ isLoaded: true, isSignedIn: false });
  expect(removeRelayEnvironments).not.toHaveBeenCalled();

  online = true;
  window.dispatchEvent(new Event("online"));
  await wait(100);
  expect(seen).toMatchObject({ isLoaded: true, isSignedIn: false });
  expect(removeRelayEnvironments).toHaveBeenCalledTimes(1);
  await act(async () => root.unmount());
});

it("after an offline open, a blocked Clerk is asked less and less often once online", async () => {
  online = true;
  onDownloaded = () => {
    online = false;
  };
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () =>
    root.render(
      <ElectronManagedAuthShell
        publishableKey={`pk_test_${btoa("clerk-blocked-offline.example.test$")}`}
      >
        <Probe />
      </ElectronManagedAuthShell>,
    ),
  );
  await wait(120);
  expect(seen).toMatchObject({ isLoaded: true, isSignedIn: false });

  vi.mocked(fetch).mockRejectedValue(new TypeError("Failed to fetch"));
  online = true;
  window.dispatchEvent(new Event("online"));
  await wait(600);
  const asked = vi.mocked(fetch).mock.calls.length;
  await wait(3_000);
  expect(vi.mocked(fetch).mock.calls.length - asked).toBeGreaterThan(0);
  // Five times as long, and not more often than before.
  expect(vi.mocked(fetch).mock.calls.length - asked).toBeLessThanOrEqual(asked);
  await act(async () => root.unmount());
});

describe.each([false, true])("the internet goes away while the desktop app loads", (signedIn) => {
  it(`and ${signedIn ? "a signed-in account keeps" : "a signed-out one loses"} its computers`, async () => {
    accountClient = signedIn ? client : { ...client, sessions: [], last_active_session_id: null };
    online = true;
    onDownloaded = () => {
      online = false;
    };
    const root = createRoot(document.body.appendChild(document.createElement("div")));
    await act(async () =>
      root.render(
        <ElectronManagedAuthShell
          publishableKey={`pk_test_${btoa(`clerk-${signedIn}.example.test$`)}`}
        >
          <Probe />
        </ElectronManagedAuthShell>,
      ),
    );
    await wait(120);
    expect(seen).toMatchObject({ isLoaded: true, isSignedIn: false });
    expect(removeRelayEnvironments).not.toHaveBeenCalled();

    online = true;
    window.dispatchEvent(new Event("online"));
    await wait(100);
    expect(seen).toMatchObject({ isLoaded: true, isSignedIn: signedIn });
    expect(removeRelayEnvironments).toHaveBeenCalledTimes(signedIn ? 0 : 1);
    await act(async () => root.unmount());
  });
});

const shells = [
  { app: "desktop app", Shell: ElectronManagedAuthShell, key: "clerk.example.test$" },
  { app: "browser", Shell: BrowserManagedAuthShell, key: "clerk2.example.test$" },
];

it.each(shells)(
  "a window of the $app opened without internet signs in to T3 Connect once it is back",
  async ({ Shell, key }) => {
    const root = createRoot(document.body.appendChild(document.createElement("div")));
    await act(async () =>
      root.render(
        <Shell publishableKey={`pk_test_${btoa(key)}`}>
          <Probe />
          <T3ConnectSidebarSignIn />
        </Shell>,
      ),
    );
    await wait(120);
    expect(seen).toMatchObject({ isLoaded: false });
    expect(document.body.textContent).toContain("Can't load T3 Connect sign-in");
    expect(document.body.textContent).toContain("Add computer");

    online = true;
    window.dispatchEvent(new Event("online"));
    await wait(100);
    expect(seen).toMatchObject({ isLoaded: true, isSignedIn: true, userId: "user_1" });
    expect(document.body.textContent).not.toContain("Can't load T3 Connect sign-in");
    await act(async () => root.unmount());
  },
);

it("a Clerk that a network blocks is asked less and less often", async () => {
  online = true;
  onDownloaded = () => {
    vi.mocked(fetch).mockRejectedValue(new TypeError("Failed to fetch"));
  };
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () =>
    root.render(
      <ElectronManagedAuthShell publishableKey={`pk_test_${btoa("clerk4.example.test$")}`}>
        <Probe />
      </ElectronManagedAuthShell>,
    ),
  );
  await wait(600);
  const asked = vi.mocked(fetch).mock.calls.length;
  await wait(3_000);
  expect(vi.mocked(fetch).mock.calls.length - asked).toBeGreaterThan(0);
  // Five times as long, and not more often than before.
  expect(vi.mocked(fetch).mock.calls.length - asked).toBeLessThanOrEqual(asked);
  await act(async () => root.unmount());
});
