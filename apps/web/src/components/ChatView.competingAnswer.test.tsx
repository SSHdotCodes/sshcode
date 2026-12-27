// @vitest-environment jsdom
import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  RouterContextProvider,
} from "@tanstack/react-router";
import { RuntimeRequestId } from "@t3tools/contracts";
import type { PendingThreadRequests } from "@t3tools/client-runtime/state/thread-requests";
import * as Cause from "effect/Cause";
import { AsyncResult, Atom } from "effect/reactivity";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import { AppAtomRegistryProvider, appAtomRegistry } from "../rpc/atomRegistry";
import { makeThreadFixture } from "../test-fixtures";

const harness = vi.hoisted(() => ({
  toastAdd: vi.fn(),
  respondApproval: vi.fn(),
  respondUserInput: vi.fn(),
  composerProps: null as null | {
    onRespondToApproval: (requestId: RuntimeRequestId, decision: string) => Promise<unknown>;
    onSelectActivePendingUserInputOption: (questionId: string, optionValue: string) => void;
    onAdvanceActivePendingUserInput: () => void;
  },
}));

const thread = makeThreadFixture();
const bootstrap = {
  shell: thread,
  detailRef: { environmentId: thread.environmentId, threadId: thread.id },
};
const requestsAtom = Atom.make<PendingThreadRequests | null>(null).pipe(Atom.keepAlive);

vi.mock("./ui/toast", async (load) => {
  const actual = await load<typeof import("./ui/toast")>();
  return {
    ...actual,
    toastManager: { ...actual.toastManager, add: harness.toastAdd },
  };
});
vi.mock("../state/entities", async (load) => ({
  ...(await load<typeof import("../state/entities")>()),
  useThreadBootstrap: () => bootstrap,
}));
vi.mock("../state/session", async (load) => ({
  ...(await load<typeof import("../state/session")>()),
  readEnvironmentScope: () => true,
  useEnvironmentScope: () => true,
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
vi.mock("../state/use-orchestration-command", async (load) => {
  const actual = await load<typeof import("../state/use-orchestration-command")>();
  const { threadEnvironment } = await import("../state/threads");
  return {
    ...actual,
    useOrchestrationCommand: (command: unknown, options?: unknown) => {
      if (command === threadEnvironment.respondToApproval) return harness.respondApproval;
      if (command === threadEnvironment.respondToUserInput) return harness.respondUserInput;
      return actual.useOrchestrationCommand(command as never, options as never);
    },
  };
});
vi.mock("./chat/ChatHeader", () => ({ ChatHeader: () => null }));
vi.mock("./chat/ChatComposer", () => ({
  ChatComposer: (props: typeof harness.composerProps) => {
    harness.composerProps = props;
    return null;
  },
}));

const { default: ChatView } = await import("./ChatView");

const router = createRouter({
  routeTree: createRootRoute(),
  history: createMemoryHistory({ initialEntries: ["/"] }),
});

let host: HTMLDivElement;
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
  harness.toastAdd.mockReset();
  harness.respondApproval.mockReset();
  harness.respondUserInput.mockReset();
  harness.composerProps = null;
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

it("shows a warning toast without a stuck error banner when another device answers a question or approval first", async () => {
  const approvalId = RuntimeRequestId.make("req-approval-1");
  const questionRequestId = RuntimeRequestId.make("req-question-1");
  appAtomRegistry.set(requestsAtom, {
    approvals: [
      {
        requestId: approvalId,
        requestKind: "command",
        createdAt: "2026-12-26T22:00:00.000Z",
        detail: "Run tests",
        responseCapability: "live",
      },
    ],
    userInputs: [
      {
        requestId: questionRequestId,
        createdAt: "2026-12-26T22:00:00.000Z",
        responseCapability: "live",
        dismissible: true,
        questions: [
          {
            id: "choice",
            header: "Choice",
            question: "Pick one",
            multiSelect: false,
            options: [{ label: "First", description: "Option 1" }],
          },
        ],
      },
    ],
  });

  await render();
  expect(harness.composerProps).not.toBeNull();

  // Losing device answers the approval after another device already answered.
  harness.respondApproval.mockResolvedValueOnce(
    AsyncResult.failure(Cause.fail(new Error("This was already answered."))),
  );
  await act(async () => {
    await harness.composerProps!.onRespondToApproval(approvalId, "accept");
  });
  expect(harness.toastAdd).toHaveBeenCalledWith(
    expect.objectContaining({
      type: "warning",
      title: "This was already answered.",
      description: "Your answer wasn't sent.",
    }),
  );
  expect(host.textContent).not.toContain("This was already answered.");

  // Losing device answers the question after another device already answered.
  harness.toastAdd.mockClear();
  harness.respondUserInput.mockResolvedValueOnce(
    AsyncResult.failure(Cause.fail(new Error("This no longer needs an answer."))),
  );
  await act(async () => {
    harness.composerProps!.onSelectActivePendingUserInputOption("choice", "First");
  });
  await act(async () => {
    harness.composerProps!.onAdvanceActivePendingUserInput();
  });
  expect(harness.toastAdd).toHaveBeenCalledWith(
    expect.objectContaining({
      type: "warning",
      title: "This no longer needs an answer.",
      description: "Your answer wasn't sent.",
    }),
  );
  expect(host.textContent).not.toContain("This no longer needs an answer.");
});
