// @vitest-environment jsdom
import {
  EMPTY_ENVIRONMENT_THREAD_STATE,
  type EnvironmentThreadState,
} from "@t3tools/client-runtime/state/threads";
import * as Option from "effect/Option";
import { Atom } from "effect/reactivity";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { trackOpeningImages } from "../components/chat/chatIntent";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { makeStreamingTimelineFixture, makeThreadProjectionFixture } from "../test-fixtures";
import { Route } from "./_chat.$environmentId.$threadId";

const chat = vi.hoisted(() => ({ exists: true, loads: 0 }));
const images = vi.hoisted(() => vi.fn<(signal: AbortSignal) => Promise<void>>());
vi.mock("../components/chat/chatOpeningImages", () => ({
  prepareChatImages: (_ref: unknown, _projection: unknown, signal: AbortSignal) => images(signal),
}));
const messages = Atom.make<EnvironmentThreadState>(EMPTY_ENVIRONMENT_THREAD_STATE);
const state = Atom.make((get) => {
  chat.loads++;
  return get(messages);
}).pipe(Atom.setIdleTTL(0));
vi.mock("../state/threads", () => ({
  environmentThreadDetails: { stateAtom: () => state },
  environmentThreadShells: {
    threadShellAtom: () => Atom.make(chat.exists ? { id: "next" } : null),
  },
}));

function open(preload = false, abortController = new AbortController(), afterSettle = false) {
  const before = Route.options.beforeLoad;
  return before?.({
    params: { environmentId: "env", threadId: "next" },
    location: { state: { afterSettle } },
    preload,
    abortController,
  } as Parameters<NonNullable<typeof before>>[0]);
}

beforeEach(() => {
  vi.useFakeTimers();
  chat.exists = true;
  chat.loads = 0;
});

afterEach(() => {
  vi.runAllTimers();
  appAtomRegistry.reset();
  vi.useRealTimers();
});

it("keeps the previous route until the next chat can draw its messages, then hands the read to the view", async () => {
  const shown = vi.fn();
  const pending = Promise.resolve(open()).then(shown);
  await vi.advanceTimersByTimeAsync(1);
  expect(shown).not.toHaveBeenCalled();
  appAtomRegistry.set(messages, { ...EMPTY_ENVIRONMENT_THREAD_STATE, status: "live" });
  await pending;
  expect(shown).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(16);
  expect(appAtomRegistry.get(state).status).toBe("live");
  expect(chat.loads).toBe(2);
  expect(open()).toBeUndefined();
});

it("leaves slow and failed reads to the normal chat loading UI", async () => {
  const shown = vi.fn();
  void Promise.resolve(open()).then(shown);
  await vi.advanceTimersByTimeAsync(55);
  expect(shown).toHaveBeenCalledOnce();
  appAtomRegistry.set(messages, { ...EMPTY_ENVIRONMENT_THREAD_STATE, error: Option.some("away") });
  expect(open()).toBeUndefined();
});

it("skips speculative routes and draft ids which have no server chat", () => {
  expect(open(true)).toBeUndefined();
  chat.exists = false;
  expect(open()).toBeUndefined();
  expect(chat.loads).toBe(0);
});

it("releases a superseded read without waiting for the computer", async () => {
  const controller = new AbortController();
  const shown = vi.fn();
  void Promise.resolve(open(false, controller)).then(shown);
  controller.abort();
  await vi.advanceTimersByTimeAsync(1);
  expect(shown).toHaveBeenCalledOnce();
  expect(appAtomRegistry.getNodes().has(state)).toBe(false);
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function loadPicture() {
  const data = {
    ...makeThreadProjectionFixture(),
    visibleTurnItems: makeStreamingTimelineFixture("![plot](plot.png)").visibleTurnItems,
  };
  appAtomRegistry.set(messages, { ...EMPTY_ENVIRONMENT_THREAD_STATE, data: Option.some(data) });
}

it("joins only the selected chat's pending picture read when its messages are ready", async () => {
  const release = appAtomRegistry.mount(state);
  loadPicture();
  const header = deferred<void>();
  trackOpeningImages("env:other", header.promise);
  expect(open()).toBeUndefined();
  trackOpeningImages("env:next", header.promise);
  const shown = vi.fn();
  const pending = Promise.resolve(open()).then(shown);
  await vi.advanceTimersByTimeAsync(1);
  expect(shown).not.toHaveBeenCalled();
  header.resolve();
  await pending;
  expect(open()).toBeUndefined();
  release();
});

it("keeps picture sizes through the handover to a newly loaded chat", async () => {
  const header = deferred<void>();
  images.mockReturnValueOnce(header.promise);
  const pending = open();
  loadPicture();
  header.resolve();
  await pending;
  const handover = images.mock.calls.at(-1)![0];
  expect(handover.aborted).toBe(false);
  await vi.advanceTimersByTimeAsync(250);
  expect(handover.aborted).toBe(true);
});

it("shows cached text immediately without waiting for image preparation", () => {
  appAtomRegistry.set(messages, {
    ...EMPTY_ENVIRONMENT_THREAD_STATE,
    data: Option.some(makeThreadProjectionFixture()),
  });
  expect(open()).toBeUndefined();
});

it("lets a second click cancel a pending picture without holding the old read", async () => {
  const started = deferred<AbortSignal>();
  const header = deferred<void>();
  images.mockImplementationOnce((signal) => {
    started.resolve(signal);
    return header.promise;
  });
  const controller = new AbortController();
  const pending = open(false, controller);
  loadPicture();
  const signal = await started.promise;
  controller.abort();
  await pending;
  expect(signal.aborted).toBe(true);
  header.resolve();
  await vi.advanceTimersByTimeAsync(1);
  expect(appAtomRegistry.getNodes().has(state)).toBe(false);
});

it("opens the next chat on settle without waiting for messages or pictures", () => {
  expect(open(false, undefined, true)).toBeUndefined();
  loadPicture();
  const header = deferred<void>();
  trackOpeningImages("env:next", header.promise);
  expect(open(false, undefined, true)).toBeUndefined();
  header.resolve();
});
