// @vitest-environment jsdom
import {
  EnvironmentId,
  ProjectId,
  ThreadId,
  type AuthEnvironmentScope,
  type ServerConfig,
} from "@t3tools/contracts";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { act, Profiler, type ComponentProps, type ReactNode, useSyncExternalStore } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

interface TestServerConfigAtom {
  readonly _tag: "TestServerConfigAtom";
  readonly environmentId: EnvironmentId | null;
  readonly subscribe: (listener: () => void) => () => void;
}

const store = vi.hoisted(() => {
  const globalListeners = new Set<() => void>();
  const configListeners = new Map<EnvironmentId | null, Set<() => void>>();
  const configAtoms = new Map<EnvironmentId | null, TestServerConfigAtom>();

  const notifyGlobal = () => {
    for (const listener of globalListeners) listener();
  };
  const notifyServerConfig = (environmentId: EnvironmentId) => {
    const listeners = configListeners.get(environmentId);
    if (listeners) {
      for (const listener of listeners) listener();
    }
    notifyGlobal();
  };

  return {
    notifyGlobal,
    notifyServerConfig,
    subscribeGlobal: (listener: () => void) => {
      globalListeners.add(listener);
      return () => {
        globalListeners.delete(listener);
      };
    },
    subscribeServerConfig: (environmentId: EnvironmentId | null, listener: () => void) => {
      let listeners = configListeners.get(environmentId);
      if (!listeners) {
        listeners = new Set();
        configListeners.set(environmentId, listeners);
      }
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    getConfigAtom: (environmentId: EnvironmentId | null): TestServerConfigAtom => {
      let atom = configAtoms.get(environmentId);
      if (!atom) {
        atom = {
          _tag: "TestServerConfigAtom",
          environmentId,
          subscribe: (listener) => store.subscribeServerConfig(environmentId, listener),
        };
        configAtoms.set(environmentId, atom);
      }
      return atom;
    },
    projects: [] as ReadonlyArray<EnvironmentProject>,
    serverConfigs: new Map<EnvironmentId, ServerConfig>(),
    setServerConfig: (environmentId: EnvironmentId, config: ServerConfig) => {
      store.serverConfigs = new Map(store.serverConfigs).set(environmentId, config);
      notifyServerConfig(environmentId);
    },
    primaryEnvironmentId: null as EnvironmentId | null,
    pullRequestLinksOpenInApp: true,
    openedPullRequests: [] as Array<unknown>,
    contextMenuItems: [] as Array<ReadonlyArray<{ readonly id: string }>>,
    navigate: vi.fn(),
  };
});

vi.mock("@tanstack/react-router", () => ({
  useNavigate: () => store.navigate,
}));
vi.mock("../state/server", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../state/server")>();
  return {
    ...actual,
    serverEnvironment: {
      ...actual.serverEnvironment,
      configValueAtom: (environmentId: EnvironmentId | null) => store.getConfigAtom(environmentId),
    },
  };
});
vi.mock("@effect/atom-react", () => ({
  useAtomValue: (atom: unknown) => {
    if (
      typeof atom !== "object" ||
      atom === null ||
      !("_tag" in atom) ||
      (atom as { _tag: unknown })._tag !== "TestServerConfigAtom"
    ) {
      throw new Error(`Unexpected atom passed to useAtomValue in test: ${String(atom)}`);
    }
    const { environmentId, subscribe } = atom as TestServerConfigAtom;
    return useSyncExternalStore(subscribe, () =>
      environmentId === null ? null : (store.serverConfigs.get(environmentId) ?? null),
    );
  },
}));
vi.mock("../hooks/useFileMetadata", () => ({ useFileMetadata: () => null }));
vi.mock("./chat/MermaidDiagram", () => ({
  MermaidDiagram: () => <svg aria-label="Diagram" />,
}));
vi.mock("../hooks/useTheme", () => ({ useTheme: () => ({ resolvedTheme: "dark" }) }));
vi.mock("../hooks/useSettings", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../hooks/useSettings")>();
  const defaults = actual.getClientSettings();
  return {
    ...actual,
    getClientSettings: () => ({
      ...defaults,
      pullRequestLinksOpenInApp: store.pullRequestLinksOpenInApp,
    }),
    useClientSettings: (select?: (value: typeof defaults) => unknown) => {
      const value = useSyncExternalStore(store.subscribeGlobal, () =>
        select
          ? select({ ...defaults, pullRequestLinksOpenInApp: store.pullRequestLinksOpenInApp })
          : { ...defaults, pullRequestLinksOpenInApp: store.pullRequestLinksOpenInApp },
      );
      return value;
    },
  };
});
vi.mock("./ui/tooltip", async () => {
  const { cloneElement, isValidElement } = await import("react");
  return {
    Tooltip: ({ children }: { children: ReactNode }) => <>{children}</>,
    TooltipTrigger({
      render,
      children,
    }: ComponentProps<typeof import("./ui/tooltip").TooltipTrigger>) {
      if (!isValidElement(render)) return <>{children}</>;
      return children === undefined ? render : cloneElement(render, undefined, children);
    },
    TooltipPopup: () => null,
  };
});
vi.mock("./pullRequest/PullRequestLinkPreview", () => ({
  PullRequestLinkPreview: ({
    link,
    target,
  }: {
    readonly link: ReactNode;
    readonly target: { readonly input: { readonly number: number; readonly projectId: string } };
  }) => <span data-pr-preview={`${target.input.projectId}#${target.input.number}`}>{link}</span>,
}));
vi.mock("../state/use-atom-query-runner", () => ({ useAtomQueryRunner: () => vi.fn() }));
vi.mock("../state/use-atom-command", () => ({ useAtomCommand: () => vi.fn() }));
vi.mock("../state/session", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../state/session")>();
  const { AuthStandardClientScopes } = await import("@t3tools/contracts");
  const grantedScopes = new Set<AuthEnvironmentScope>(AuthStandardClientScopes);
  const hasScope = (environmentId: EnvironmentId | null, scope: AuthEnvironmentScope) =>
    environmentId !== null && grantedScopes.has(scope);
  return {
    ...actual,
    useEnvironmentScope: hasScope,
    readEnvironmentScope: hasScope,
    usePreparedConnection: () => ({ _tag: "Loading" }),
  };
});
vi.mock("../state/entities", () => ({
  readThreadShell: () => ({ linkedPullRequest: null, pullRequests: [] }),
  readEnvironmentSupportsServerBrowser: () => false,
  readProjects: () => store.projects,
  useProjects: () => useSyncExternalStore(store.subscribeGlobal, () => store.projects),
  readServerConfigs: () => store.serverConfigs,
  useServerConfigs: () => useSyncExternalStore(store.subscribeGlobal, () => store.serverConfigs),
}));
vi.mock("../state/environments", () => ({
  readPrimaryEnvironmentId: () => store.primaryEnvironmentId,
  usePrimaryEnvironmentId: () =>
    useSyncExternalStore(store.subscribeGlobal, () => store.primaryEnvironmentId),
}));
vi.mock("../rightPanelStore", () => ({
  useRightPanelStore: {
    getState: () => ({
      openPullRequest: (_ref: unknown, input: unknown) => {
        store.openedPullRequests.push(input);
      },
      openFile: vi.fn(),
    }),
  },
}));
vi.mock("../remoteOpen", () => ({
  useRemoteOpenResolution: () => ({ state: { mode: "local-exec" }, isResolved: true }),
}));
vi.mock("../editorPreferences", () => ({
  useOpenInPreferredEditor: () => vi.fn(),
  usePreferredEditor: () => [null, vi.fn()],
}));
vi.mock("../localApi", () => ({
  readLocalApi: () => ({
    contextMenu: {
      show: (items: ReadonlyArray<{ readonly id: string }>) => {
        store.contextMenuItems.push(items);
        return Promise.resolve(null);
      },
    },
    shell: { openExternal: vi.fn() },
  }),
}));

import ChatMarkdown from "./ChatMarkdown";
import { useOpenChangeRequestLink } from "../lib/openPullRequestLink";
import { usePullRequestLinkActions } from "../hooks/usePullRequestLinking";

const ENV_MAC = EnvironmentId.make("env-mac");
const ENV_OTHER = EnvironmentId.make("env-other");
const THREAD_REF = { environmentId: ENV_MAC, threadId: ThreadId.make("thread-1") };
const OTHER_THREAD_REF = { environmentId: ENV_OTHER, threadId: ThreadId.make("thread-other") };

function makeConfig(capabilities: {
  readonly pullRequests: boolean;
  readonly threadPullRequests: boolean;
}): ServerConfig {
  return {
    environment: {
      capabilities,
      platform: { os: "darwin" },
    },
    availableEditors: [],
  } as unknown as ServerConfig;
}

function makeProject(id: string, environmentId: EnvironmentId, repo: string): EnvironmentProject {
  return {
    id: ProjectId.make(id),
    environmentId,
    repositoryIdentity: {
      canonicalKey: `github.com/${repo}`,
      displayName: repo,
      provider: "github",
      locator: {
        source: "git-remote",
        remoteName: "origin",
        remoteUrl: `https://github.com/${repo}.git`,
      },
    },
  } as unknown as EnvironmentProject;
}

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  store.projects = [makeProject("proj-1", ENV_MAC, "acme/repo")];
  store.serverConfigs = new Map([
    [ENV_MAC, makeConfig({ pullRequests: true, threadPullRequests: false })],
  ]);
  store.primaryEnvironmentId = ENV_MAC;
  store.pullRequestLinksOpenInApp = true;
  store.openedPullRequests.length = 0;
  store.contextMenuItems.length = 0;
  store.navigate.mockReset();
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

describe("ChatMarkdown subscription isolation", () => {
  it("keeps real mounted bubbles at 0 re-renders when projects or other environments update", () => {
    let bubbleRenders = 0;
    let clickHookRenders = 0;
    let linkActionsRenders = 0;
    function ImperativeHookProbe() {
      useOpenChangeRequestLink(THREAD_REF);
      return null;
    }
    function LinkActionsProbe() {
      usePullRequestLinkActions(ENV_MAC);
      return null;
    }

    act(() => {
      root.render(
        <div>
          <Profiler
            id="click-hook"
            onRender={() => {
              clickHookRenders += 1;
            }}
          >
            <ImperativeHookProbe />
          </Profiler>
          <Profiler
            id="link-actions"
            onRender={() => {
              linkActionsRenders += 1;
            }}
          >
            <LinkActionsProbe />
          </Profiler>
          {Array.from({ length: 10 }, (_, i) => (
            <Profiler
              key={i}
              id={`bubble-${i}`}
              onRender={() => {
                bubbleRenders += 1;
              }}
            >
              <ChatMarkdown
                cwd="/repo"
                threadRef={THREAD_REF}
                text={`Message ${i} with [docs](https://example.com/${i})`}
              />
            </Profiler>
          ))}
        </div>,
      );
    });
    expect(bubbleRenders).toBe(10);
    expect(clickHookRenders).toBe(1);
    expect(linkActionsRenders).toBe(1);

    // Mutate projects, another environment's server config, primaryEnvironmentId, and PR link setting.
    act(() => {
      store.projects = [...store.projects, makeProject("proj-2", ENV_OTHER, "other/repo")];
      store.primaryEnvironmentId = ENV_OTHER;
      store.pullRequestLinksOpenInApp = false;
      store.setServerConfig(
        ENV_OTHER,
        makeConfig({ pullRequests: false, threadPullRequests: false }),
      );
    });

    expect(bubbleRenders).toBe(10);
    expect(clickHookRenders).toBe(1);
    expect(linkActionsRenders).toBe(1);

    // Mutating the bubble's own environment config DOES re-render each mounted bubble, proving
    // the profiler and per-environment atom subscription are live.
    act(() => {
      store.setServerConfig(
        ENV_MAC,
        makeConfig({ pullRequests: false, threadPullRequests: false }),
      );
    });
    expect(bubbleRenders).toBeGreaterThanOrEqual(20);
  });

  it("reads per-environment server configs so bubbles on different environments stay isolated", () => {
    store.projects = [
      makeProject("proj-1", ENV_MAC, "acme/repo"),
      makeProject("proj-other", ENV_OTHER, "other/repo"),
    ];
    store.serverConfigs = new Map([
      [ENV_MAC, makeConfig({ pullRequests: true, threadPullRequests: false })],
      [ENV_OTHER, makeConfig({ pullRequests: false, threadPullRequests: false })],
    ]);

    let macBubbleRenders = 0;
    let otherBubbleRenders = 0;

    act(() => {
      root.render(
        <div>
          <Profiler
            id="mac-bubble"
            onRender={() => {
              macBubbleRenders += 1;
            }}
          >
            <ChatMarkdown
              cwd="/repo"
              threadRef={THREAD_REF}
              text="See [PR 42](https://github.com/acme/repo/pull/42)"
            />
          </Profiler>
          <Profiler
            id="other-bubble"
            onRender={() => {
              otherBubbleRenders += 1;
            }}
          >
            <ChatMarkdown
              cwd="/other"
              threadRef={OTHER_THREAD_REF}
              text="See [PR 99](https://github.com/other/repo/pull/99)"
            />
          </Profiler>
        </div>,
      );
    });

    expect(macBubbleRenders).toBe(1);
    expect(otherBubbleRenders).toBe(1);
    expect(host.querySelector('[data-pr-preview="proj-1#42"]')).not.toBeNull();
    // ENV_OTHER has pullRequests disabled, so a wrong-environment lookup to ENV_MAC would fail here.
    expect(host.querySelector('[data-pr-preview="proj-other#99"]')).toBeNull();

    // Enabling pullRequests on ENV_OTHER updates only ENV_OTHER's bubble and leaves ENV_MAC untouched.
    act(() => {
      store.setServerConfig(
        ENV_OTHER,
        makeConfig({ pullRequests: true, threadPullRequests: false }),
      );
    });
    expect(macBubbleRenders).toBe(1);
    expect(otherBubbleRenders).toBeGreaterThanOrEqual(2);
    expect(host.querySelector('[data-pr-preview="proj-other#99"]')).not.toBeNull();
  });

  it("uses live replacement-server capabilities and projects on click, right-click, and PR previews", () => {
    const prUrl = "https://github.com/acme/repo/pull/42";
    act(() => {
      root.render(
        <ChatMarkdown cwd="/repo" threadRef={THREAD_REF} text={`See [PR 42](${prUrl})`} />,
      );
    });

    expect(host.innerHTML).toContain('data-pr-preview="proj-1#42"');

    // Replace the server behind the same environmentId with a new project and pullRequests disabled.
    act(() => {
      store.projects = [makeProject("proj-replacement", ENV_MAC, "acme/repo")];
      store.setServerConfig(ENV_MAC, makeConfig({ pullRequests: false, threadPullRequests: true }));
    });

    // Click sees the replacement server's disabled pullRequests capability immediately (no stale cache).
    const anchor = host.querySelector("a");
    expect(anchor).not.toBeNull();
    act(() => {
      anchor!.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    });
    expect(store.openedPullRequests).toEqual([]);

    // Re-enable pullRequests on the replacement server; click now opens against proj-replacement.
    act(() => {
      store.setServerConfig(ENV_MAC, makeConfig({ pullRequests: true, threadPullRequests: true }));
    });
    expect(host.querySelector('[data-pr-preview="proj-replacement#42"]')).not.toBeNull();

    act(() => {
      host
        .querySelector("a")!
        .dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    });
    expect(store.openedPullRequests).toEqual([
      expect.objectContaining({ projectId: "proj-replacement", number: 42 }),
    ]);

    // Context menu reads the live replacement server config without a subscription on the bubble.
    act(() => {
      host.querySelector("a")!.dispatchEvent(
        new MouseEvent("contextmenu", {
          bubbles: true,
          cancelable: true,
          clientX: 10,
          clientY: 10,
        }),
      );
    });
    expect(store.contextMenuItems).toHaveLength(1);
    expect(store.contextMenuItems[0]?.some((item) => item.id === "link-to-thread")).toBe(true);
  });
});
