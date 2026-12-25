// @vitest-environment jsdom
import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  RouterContextProvider,
} from "@tanstack/react-router";
import { type PendingThreadRequests } from "@t3tools/client-runtime/state/thread-requests";
import { Atom } from "effect/reactivity";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import { useComposerDraftStore } from "../composerDraftStore";
import { questionAttachmentDraftId } from "../questionAttachments";
import { AppAtomRegistryProvider, appAtomRegistry } from "../rpc/atomRegistry";
import { makeThreadFixture } from "../test-fixtures";
import ChatView from "./ChatView";

const thread = makeThreadFixture();
const bootstrap = {
  shell: thread,
  detailRef: { environmentId: thread.environmentId, threadId: thread.id },
};
/** What the chat is waiting for; null until it has loaded. */
const requestsAtom = Atom.make<PendingThreadRequests | null>(null).pipe(Atom.keepAlive);

vi.mock("../state/entities", async (load) => ({
  ...(await load<typeof import("../state/entities")>()),
  useThreadBootstrap: () => bootstrap,
}));
vi.mock("../state/threads", async (load) => {
  const actual = await load<typeof import("../state/threads")>();
  return {
    ...actual,
    environmentThreadDetails: {
      ...actual.environmentThreadDetails,
      pendingRequestsAtom: () => requestsAtom,
    },
  };
});
vi.mock("./chat/ChatHeader", () => ({ ChatHeader: () => null }));
vi.mock("./chat/ChatComposer", () => ({ ChatComposer: () => null }));

const router = createRouter({
  routeTree: createRootRoute(),
  history: createMemoryHistory({ initialEntries: ["/"] }),
});
let root: Root;
const render = () =>
  act(async () =>
    root.render(
      <AppAtomRegistryProvider>
        <RouterContextProvider router={router}>
          <ChatView routeKind="server" environmentId={thread.environmentId} threadId={thread.id} />
        </RouterContextProvider>
      </AppAtomRegistryProvider>,
    ),
  );

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  vi.stubGlobal("matchMedia", () => ({
    matches: false,
    addEventListener() {},
    removeEventListener() {},
  }));
  root = createRoot(document.createElement("div"));
});
afterEach(async () => {
  await act(async () => root.unmount());
  vi.unstubAllGlobals();
});

it("keeps the files of a half-answered question until the chat says the question is gone", async () => {
  const key = questionAttachmentDraftId(thread.environmentId, thread.id, "request", "question");
  const files = () => useComposerDraftStore.getState().getComposerDraft(key)?.files.length ?? 0;
  useComposerDraftStore.getState().addFiles(key, [
    {
      type: "file",
      id: "file-1",
      name: "plan.txt",
      mimeType: "text/plain",
      sizeBytes: 3,
      file: new File(["abc"], "plan.txt", { type: "text/plain" }),
    },
  ]);
  expect(files()).toBe(1);

  // The chat's row is known before its messages and questions arrive.
  await render();
  expect(files()).toBe(1);

  // Loaded, without that question: nothing can send them any more.
  await act(async () => appAtomRegistry.set(requestsAtom, { approvals: [], userInputs: [] }));
  expect(files()).toBe(0);
});
