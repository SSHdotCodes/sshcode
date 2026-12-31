// @vitest-environment jsdom
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import { Atom } from "effect/reactivity";
import * as Option from "effect/Option";
import { act, useEffect } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi, afterEach, beforeEach } from "vite-plus/test";
import { Route } from "../../routes/_chat.$environmentId.$threadId";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { makeThreadProjectionFixture } from "../../test-fixtures";
import { hoverChat } from "./chatIntent";
import { KeptChatPane } from "./KeptChatPane";
import { usePreparedChat } from "./usePreparedChat";

const local = EnvironmentId.make("local");
const thread = scopeThreadRef(local, ThreadId.make("one"));
const key = scopedThreadKey(thread);
const data = Atom.make(Option.none<ReturnType<typeof makeThreadProjectionFixture>>()).pipe(
  Atom.keepAlive,
);
const reads: string[] = [];
const detail = Atom.make((get) => ({ data: get(data), error: Option.none() })).pipe(
  Atom.setIdleTTL(0),
);
const catalog = Atom.make({});
vi.mock("../../connection/catalog", () => ({
  environmentCatalog: {
    get catalogValueAtom() {
      return catalog;
    },
  },
}));
vi.mock("../../state/entities", () => ({ readThreadShell: () => ({ source: {} }) }));
vi.mock("../../state/threads", () => ({
  environmentThreadShells: { threadShellAtom: () => Atom.make({ id: "one" }) },
  localKeepAliveEnvironmentIds: () => [local],
  environmentThreadDetails: {
    stateAtom: ({ threadId }: { threadId: string }) => {
      reads.push(threadId);
      return detail;
    },
  },
}));
vi.mock("../../env", () => ({ isElectron: true }));
const prepareImages = vi.hoisted(() => vi.fn(async () => {}));
vi.mock("./chatOpeningImages", () => ({ prepareChatImages: prepareImages }));
const visible = vi.fn();
function Pane() {
  useEffect(() => {
    visible();
  }, []);
  return <input />;
}
function Surface({ show = false }) {
  const prepared = usePreparedChat([]);
  return show || prepared ? (
    <KeptChatPane key={show ? key : prepared?.key} hidden={!show}>
      <Pane />
    </KeptChatPane>
  ) : null;
}

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  reads.length = 0;
  prepareImages.mockClear();
  visible.mockClear();
  await act(() => root.render(<Surface />));
});
afterEach(async () => {
  await act(() => root.unmount());
  container.remove();
  await vi.runAllTimersAsync();
  appAtomRegistry.reset();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});
it("passes over rows and remote chats without starting a read", async () => {
  const stop = hoverChat(key);
  await vi.advanceTimersByTimeAsync(40);
  stop?.leave();
  const hover = hoverChat(
    scopedThreadKey({ ...thread, environmentId: EnvironmentId.make("remote") }),
  );
  await vi.advanceTimersByTimeAsync(500);
  hover?.leave();
  expect(reads).toEqual([]);
});
it("prepares one local chat without running its effects, then reveals the same editor", async () => {
  const hover = hoverChat(key);
  await vi.advanceTimersByTimeAsync(150);
  expect(reads).toEqual(["one"]);
  expect(container.querySelector("input")).toBeNull();
  await act(async () => appAtomRegistry.set(data, Option.some(makeThreadProjectionFixture())));
  const editor = container.querySelector("input");
  expect(editor).not.toBeNull();
  expect(visible).not.toHaveBeenCalled();
  await act(() => root.render(<Surface show />));
  expect(container.querySelector("input")).toBe(editor);
  expect(visible).toHaveBeenCalledOnce();
  await act(() => hover?.leave());
});

it("drops work when the pointer leaves or stays parked", async () => {
  const hover = hoverChat(key);
  await vi.advanceTimersByTimeAsync(150);
  hover?.leave();
  await act(async () => appAtomRegistry.set(data, Option.some(makeThreadProjectionFixture())));
  expect(container.querySelector("input")).toBeNull();
  const parked = hoverChat(key);
  await act(async () => vi.advanceTimersByTimeAsync(150));
  expect(container.querySelector("input")).not.toBeNull();
  await act(async () => vi.advanceTimersByTimeAsync(3000));
  expect(container.querySelector("input")).toBeNull();
  await vi.runAllTimersAsync();
  expect(appAtomRegistry.getNodes().has(detail)).toBe(false);
  parked?.leave();
});

it("prepares a chat on press without restarting the hover read", async () => {
  const intent = hoverChat(key);
  await vi.advanceTimersByTimeAsync(20);
  await act(async () => appAtomRegistry.set(data, Option.some(makeThreadProjectionFixture())));
  await act(async () => intent?.press());
  const editor = container.querySelector("input");
  expect(editor).not.toBeNull();
  expect(visible).not.toHaveBeenCalled();
  await act(async () => vi.advanceTimersByTimeAsync(150));
  await act(async () => intent?.press());
  expect(reads).toEqual(["one"]);
  expect(container.querySelector("input")).toBe(editor);
  await act(() => intent?.leave());
  expect(container.querySelector("input")).toBeNull();
});

function pressAndOpen(abortController = new AbortController()) {
  const intent = hoverChat(key);
  intent?.press();
  const before = Route.options.beforeLoad!;
  const opening = before({
    params: { environmentId: "local", threadId: "one" },
    location: { state: {} },
    preload: false,
    abortController,
  } as Parameters<typeof before>[0]);
  return { intent, opening };
}

it("hands a quick press to the route before the transcript arrives", async () => {
  const { intent, opening } = pressAndOpen();
  await act(async () => {
    appAtomRegistry.set(data, Option.some(makeThreadProjectionFixture()));
    await opening;
  });
  // The new route is about to render the chat. A hidden one would race it.
  expect(prepareImages).toHaveBeenCalledOnce();
  expect(container.querySelector("input")).toBeNull();
  intent?.leave();
  expect(appAtomRegistry.getNodes().has(detail)).toBe(true);
  await vi.runAllTimersAsync();
  expect(appAtomRegistry.getNodes().has(detail)).toBe(false);
});

it("does not build a hidden chat for a superseded click while the pointer stays put", async () => {
  const controller = new AbortController();
  const { intent, opening } = pressAndOpen(controller);
  controller.abort();
  await opening;
  // The transcript still arrives for another reader, such as the sidebar.
  await act(async () => appAtomRegistry.set(data, Option.some(makeThreadProjectionFixture())));
  expect(container.querySelector("input")).toBeNull();
  expect(prepareImages).not.toHaveBeenCalled();
  intent?.leave();
});
