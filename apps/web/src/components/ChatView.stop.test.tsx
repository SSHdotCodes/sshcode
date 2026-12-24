// @vitest-environment jsdom
import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  RouterContextProvider,
} from "@tanstack/react-router";
import { MessageId, type OrchestrationV2Run, RunId } from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import { makeThreadFixture, makeThreadProjectionFixture } from "../test-fixtures";
import ChatView from "./ChatView";

const thread = makeThreadFixture();
const base = makeThreadProjectionFixture();
const run = (id: string, ordinal: number, status: OrchestrationV2Run["status"]) =>
  ({
    id: RunId.make(id),
    threadId: thread.id,
    ordinal,
    providerInstanceId: base.thread.providerInstanceId,
    modelSelection: base.thread.modelSelection,
    providerThreadId: null,
    userMessageId: MessageId.make(`message-${id}`),
    rootNodeId: null,
    activeAttemptId: null,
    status,
    requestedAt: base.thread.createdAt,
    startedAt: base.thread.createdAt,
    completedAt: null,
    checkpointId: null,
    contextHandoffId: null,
  }) satisfies OrchestrationV2Run;

const state = vi.hoisted(() => ({
  status: "live",
  detail: null as unknown,
  sent: [] as Array<unknown>,
}));
const bootstrap = { shell: thread, detailRef: null };

vi.mock("../state/entities", async (load) => ({
  ...(await load<typeof import("../state/entities")>()),
  useThreadBootstrap: () => bootstrap,
  useThreadProjection: () => state.detail,
  useThreadStatus: () => state.status,
}));
vi.mock("../state/session", async (load) => ({
  ...(await load<typeof import("../state/session")>()),
  readEnvironmentScope: () => true,
}));
vi.mock("../state/use-orchestration-command", async (load) => ({
  ...(await load<typeof import("../state/use-orchestration-command")>()),
  useOrchestrationCommand: () => async (command: { readonly input: unknown }) => {
    state.sent.push(command.input);
    return AsyncResult.success({ sequence: 1 });
  },
}));
vi.mock("./chat/ChatHeader", () => ({ ChatHeader: () => null }));
vi.mock("./chat/ChatComposer", () => ({
  ChatComposer: (props: { onInterrupt: () => void; onStopReply: () => void }) => (
    <>
      <button type="button" id="stop" onClick={props.onInterrupt} />
      <button type="button" id="stop-reply" onClick={props.onStopReply} />
    </>
  ),
}));

const router = createRouter({
  routeTree: createRootRoute(),
  history: createMemoryHistory({ initialEntries: ["/"] }),
});
let root: Root;
let host: HTMLDivElement;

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
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

async function press(
  button: "stop" | "stop-reply",
  status: string,
  runs: ReadonlyArray<OrchestrationV2Run>,
) {
  Object.assign(state, { status, detail: { projection: { ...base, runs } } });
  await act(async () =>
    root.render(
      <RouterContextProvider router={router}>
        <ChatView routeKind="server" environmentId={thread.environmentId} threadId={thread.id} />
      </RouterContextProvider>,
    ),
  );
  state.sent.length = 0;
  await act(async () => host.querySelector<HTMLButtonElement>(`#${button}`)!.click());
  return state.sent;
}

it("names the working run, so Stop does not read the chat first", async () => {
  const runs = [
    run("done", 1, "completed"),
    run("working", 2, "running"),
    run("next", 3, "queued"),
  ];
  expect(await press("stop", "live", runs)).toEqual([{ threadId: thread.id, runId: "working" }]);
});

it("leaves the choice to the server's copy while the chat is not in sync", async () => {
  const runs = [run("working", 1, "running")];
  expect(await press("stop", "cached", runs)).toEqual([{ threadId: thread.id }]);
});

it("does not name a run that only waits for its helpers when the reply is stopped", async () => {
  const runs = [run("waiting", 1, "waiting")];
  expect(await press("stop-reply", "live", runs)).toEqual([
    { threadId: thread.id, keepHelpers: true },
  ]);
  expect(await press("stop", "live", runs)).toEqual([{ threadId: thread.id, runId: "waiting" }]);
});
