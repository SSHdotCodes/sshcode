// @vitest-environment jsdom

import { EnvironmentId } from "@t3tools/contracts";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { AsyncResult } from "effect/reactivity";
import { afterEach, expect, it, vi } from "vite-plus/test";

const state = vi.hoisted(() => ({
  connected: [] as ReadonlyArray<string>,
  shellsLoaded: false,
  answered: false,
  shells: [] as ReadonlyArray<never>,
  configs: new Map<never, never>(),
}));

vi.mock("@effect/atom-react", async (original) => ({
  ...(await original<typeof import("@effect/atom-react")>()),
  useAtomValue: () => AsyncResult.initial(),
}));
vi.mock("@tanstack/react-router", async (original) => ({
  ...(await original<typeof import("@tanstack/react-router")>()),
  useNavigate: () => () => undefined,
}));
vi.mock("../../state/entities", async (original) => ({
  ...(await original<typeof import("../../state/entities")>()),
  useEnvironmentShellLoaded: () => state.shellsLoaded,
  useServerConfigs: () => state.configs,
  useThreadShells: () => state.shells,
}));
vi.mock("../../state/environments", async (original) => ({
  ...(await original<typeof import("../../state/environments")>()),
  useConnectedEnvironmentIds: () => state.connected,
  useEnvironment: () => undefined,
}));
vi.mock("../../state/query", async (original) => ({
  ...(await original<typeof import("../../state/query")>()),
  useEnvironmentQuery: () => ({
    data: undefined,
    error: null,
    isSuccess: state.answered,
    refresh: () => undefined,
  }),
}));
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => async () => undefined }));
vi.mock("../../state/use-orchestration-command", () => ({
  useOrchestrationCommand: () => async () => undefined,
}));
vi.mock("../OutsideAgentPrompt", () => ({
  OutsideAgentPromptDialog: () => null,
  useOutsideAgents: () => ({ pending: [] }),
}));

import { NeedsYouList } from "./NeedsYouList";

afterEach(() => vi.unstubAllGlobals());

it("counts as ready only once a connected computer has answered for its loaded chats", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const root = createRoot(document.createElement("div"));
  let ready: boolean | null = null;
  const onRowsChange = (_rows: unknown, next: boolean) => {
    ready = next;
  };
  const render = (next: Partial<typeof state>) => {
    Object.assign(state, next);
    // A new `stuckRows` array renders the list again with the changed state.
    return act(async () =>
      root.render(<NeedsYouList onRowsChange={onRowsChange} stuckRows={[]} />),
    );
  };
  try {
    await render({});
    expect(ready).toBe(false);
    await render({ connected: [EnvironmentId.make("here")], answered: true });
    expect(ready).toBe(false);
    await render({ shellsLoaded: true, shells: [] });
    expect(ready).toBe(true);
  } finally {
    await act(async () => root.unmount());
  }
});
