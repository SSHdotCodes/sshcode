import { EnvironmentId } from "@t3tools/contracts";
import { act, useSyncExternalStore } from "react";
import { create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

// Like the real atom: a refresh or a new connection to the environment yields a new access object.
const accessStore = vi.hoisted(() => {
  let tickets = 0;
  const makeAccess = () => ({
    httpBase: "http://test",
    wsBase: "ws://test",
    query: { wsTicket: `ticket-${++tickets}` },
    credentials: false,
  });
  const listeners = new Set<() => void>();
  const store = {
    value: makeAccess(),
    mint: vi.fn(async () => makeAccess()),
    renew() {
      store.value = makeAccess();
      for (const listener of listeners) listener();
    },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
  return store;
});
vi.mock("~/state/previewStream", () => ({
  usePreviewStreamAccess: () =>
    useSyncExternalStore(accessStore.subscribe, () => accessStore.value),
  refreshPreviewStreamAccess: () => accessStore.renew(),
  mintPreviewStreamAccess: accessStore.mint,
}));
const toasts = vi.hoisted(
  () => [] as Array<{ title: string; actionProps?: { children: string; onClick: () => void } }>,
);
vi.mock("~/components/ui/toast", () => ({
  toastManager: { add: (toast: (typeof toasts)[number]) => toasts.push(toast), close: () => {} },
}));
vi.mock("~/lib/observeResize", () => ({
  observeResize: (_element: Element, callback: () => void) => {
    callback();
    return () => undefined;
  },
}));

import { ServerBrowserSurface } from "./ServerBrowserSurface";

let renderer: ReactTestRenderer | undefined;
let reachable = false;
const sockets: EventTarget[] = [];
const sent: string[] = [];

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("window", globalThis);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  sockets.length = 0;
  toasts.length = 0;
  sent.length = 0;
  vi.stubGlobal(
    "WebSocket",
    class extends EventTarget {
      static OPEN = 1;
      readyState = 0;
      constructor() {
        super();
        sockets.push(this);
        setTimeout(() => {
          if (reachable) this.readyState = 1;
          this.dispatchEvent(
            reachable
              ? new Event("open")
              : Object.assign(new Event("close"), { code: 1006, reason: "" }),
          );
        });
      }
      send(message: string) {
        sent.push(message);
      }
      close() {}
    },
  );
});
afterEach(async () => {
  await act(async () => renderer?.unmount());
  renderer = undefined;
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const open = () =>
  act(async () => {
    renderer = create(
      <ServerBrowserSurface
        environmentId={EnvironmentId.make("local")}
        threadId="thread"
        tabId="tab"
        visible
      />,
      {
        createNodeMock: () => ({
          parentElement: { getBoundingClientRect: () => ({ width: 800, height: 600 }) },
          addEventListener: () => undefined,
          removeEventListener: () => undefined,
          getContext: () => null,
          focus: () => undefined,
          blur: () => undefined,
          value: "",
        }),
      },
    );
  });

it("connects again by itself once the environment is back after an outage", async () => {
  reachable = false;
  await open();
  const refused = () => JSON.stringify(renderer?.toJSON()).includes("connection was refused");
  // React renders between acts, so the time passes in steps.
  const pass = async (seconds: number) => {
    for (let second = 0; second < seconds; second++)
      await act(async () => vi.advanceTimersByTimeAsync(1_000));
  };
  await pass(10);
  expect(refused()).toBe(true);
  const attempts = sockets.length;
  // It rests until something changed.
  await pass(20);
  expect(sockets).toHaveLength(attempts);

  reachable = true;
  await act(async () => accessStore.renew());
  await pass(1);
  expect(sockets).toHaveLength(attempts + 1);
  expect(refused()).toBe(false);
});

it("sends and saves files with new access, however long the page has been open", async () => {
  reachable = true;
  await open();
  await act(async () => vi.advanceTimersByTimeAsync(1_000));
  const say = (message: object) =>
    act(async () => {
      sockets[0]!.dispatchEvent(
        Object.assign(new Event("message"), { data: JSON.stringify(message) }),
      );
    });
  const connectedWith = accessStore.value.query.wsTicket;
  // The ticket the page connected with lasts five minutes.
  await act(async () => vi.advanceTimersByTimeAsync(30 * 60_000));
  const ticketOf = (url: unknown) => new URL(String(url)).searchParams.get("wsTicket");

  const fetched = vi.fn(async (_url: string) => new Response(null, { status: 204 }));
  vi.stubGlobal("fetch", fetched);
  await say({
    type: "control",
    canOperate: true,
    controller: "you",
    generation: 1,
    dialog: null,
  });
  await say({ type: "fileChooser", id: "chooser", multiple: false, accept: "" });
  const input = renderer!.root.findByProps({ type: "file" });
  await act(async () =>
    input.props.onChange({ currentTarget: { files: [new File(["a"], "a.txt")], value: "" } }),
  );
  expect(fetched).toHaveBeenCalledOnce();
  const uploadUrl = fetched.mock.calls[0]![0];
  expect(new URL(uploadUrl).searchParams.get("chooser")).toBe("chooser");
  expect(ticketOf(uploadUrl)).not.toBe(connectedWith);

  const saved: string[] = [];
  vi.stubGlobal("document", {
    createElement: () => {
      const anchor = { href: "", download: "", click: () => saved.push(anchor.href) };
      return anchor;
    },
  });
  await say({ type: "download", id: "report", fileName: "report.pdf", sizeBytes: 10 });
  accessStore.mint.mockRejectedValueOnce(new Error("offline"));
  await act(async () => toasts.at(-1)!.actionProps!.onClick());
  expect(saved).toEqual([]);
  expect(toasts.at(-1)!.title).toBe("Could not save report.pdf");
  await act(async () => toasts.at(-1)!.actionProps!.onClick());
  expect(saved).toHaveLength(1);
  expect(ticketOf(saved[0])).not.toBe(connectedWith);
  // Neither made the page connect again, which would have closed its file picker.
  expect(sockets).toHaveLength(1);
});

it("drops a file picker offered before the tab was hidden, which the server no longer takes an answer to", async () => {
  reachable = true;
  await open();
  await act(async () => vi.advanceTimersByTimeAsync(1_000));
  const say = (message: object) =>
    act(async () => {
      sockets
        .at(-1)!
        .dispatchEvent(Object.assign(new Event("message"), { data: JSON.stringify(message) }));
    });
  const control = { type: "control", canOperate: true, controller: "you", dialog: null };
  await say({ ...control, generation: 1 });
  await say({ type: "fileChooser", id: "chooser", multiple: false, accept: "" });
  const asks = () => JSON.stringify(renderer?.toJSON()).includes("The page asks for");
  expect(asks()).toBe(true);

  const show = (visible: boolean) =>
    act(async () => {
      renderer!.update(
        <ServerBrowserSurface
          environmentId={EnvironmentId.make("local")}
          threadId="thread"
          tabId="tab"
          visible={visible}
        />,
      );
      await vi.advanceTimersByTimeAsync(1_000);
    });
  await show(false);
  await show(true);
  expect(sockets).toHaveLength(2);
  await say({ ...control, generation: 2 });
  expect(asks()).toBe(false);
});

it("finds in the controlled page, ignores old replies and drops the search when control ends", async () => {
  reachable = true;
  await open();
  for (let step = 0; step < 2; step++) await act(async () => vi.advanceTimersByTimeAsync(10));
  const say = (message: object) =>
    act(async () => {
      sockets[0]!.dispatchEvent(
        Object.assign(new Event("message"), { data: JSON.stringify(message) }),
      );
    });
  const control = {
    type: "control",
    canOperate: true,
    controller: "you",
    generation: 1,
    dialog: null,
  };
  await say(control);
  const surface = renderer!.root.findByProps({ "data-server-browser-surface": "tab" });
  const shortcut = () =>
    act(async () => {
      surface.props.onKeyDownCapture({
        key: "f",
        metaKey: true,
        nativeEvent: {},
        preventDefault() {},
        stopPropagation() {},
      });
    });
  await shortcut();
  const field = () => renderer!.root.findByType("input");
  await act(async () => field().props.onChange({ target: { value: "Lift" } }));
  const submit = (shiftKey: boolean) =>
    act(async () => {
      field().props.onKeyDown({
        key: "Enter",
        shiftKey,
        nativeEvent: {},
        preventDefault() {},
        stopPropagation() {},
      });
    });
  await submit(false);
  await submit(true);
  const requests = sent.map((event) => JSON.parse(event)).filter((event) => event.type === "find");
  expect(requests).toMatchObject([
    { text: "Lift", backwards: false },
    { text: "Lift", backwards: true },
  ]);
  await say({ type: "find", sequence: requests[1].sequence, found: false });
  await say({ type: "find", sequence: requests[0].sequence, found: true });
  expect(JSON.stringify(renderer?.toJSON())).toContain("No match");
  await say({ ...control, generation: 2, controller: "agent" });
  expect(renderer!.root.findAllByType("input")).toHaveLength(0);
});

it("closes Find when a page dialog or file picker opens so it is not trapped on screen", async () => {
  reachable = true;
  await open();
  for (let step = 0; step < 2; step++) await act(async () => vi.advanceTimersByTimeAsync(10));
  const say = (message: object) =>
    act(async () => {
      sockets[0]!.dispatchEvent(
        Object.assign(new Event("message"), { data: JSON.stringify(message) }),
      );
    });
  const control = {
    type: "control",
    canOperate: true,
    controller: "you",
    generation: 1,
    dialog: null,
  };
  await say(control);
  const surface = renderer!.root.findByProps({ "data-server-browser-surface": "tab" });
  const openFind = () =>
    act(async () => {
      surface.props.onKeyDownCapture({
        key: "f",
        metaKey: true,
        nativeEvent: {},
        preventDefault() {},
        stopPropagation() {},
      });
    });
  const searchBars = () => renderer!.root.findAllByProps({ role: "search" });

  await openFind();
  expect(searchBars()).toHaveLength(1);
  await say({
    ...control,
    dialog: { type: "alert", message: "Saved", defaultValue: "" },
  });
  expect(searchBars()).toHaveLength(0);

  await say(control);
  expect(searchBars()).toHaveLength(0);

  await openFind();
  expect(searchBars()).toHaveLength(1);
  await say({ type: "fileChooser", id: "chooser", multiple: false, accept: "" });
  expect(searchBars()).toHaveLength(0);
});

it("tells the page that a key is held, and lets go of it when the panel loses the keyboard", async () => {
  reachable = true;
  await act(async () => {
    renderer = create(
      <ServerBrowserSurface
        environmentId={EnvironmentId.make("local")}
        threadId="thread"
        tabId="tab"
        visible
      />,
      {
        createNodeMock: () => ({
          parentElement: { getBoundingClientRect: () => ({ width: 800, height: 600 }) },
          addEventListener: () => undefined,
          removeEventListener: () => undefined,
          getContext: () => null,
          blur: () => undefined,
          value: "",
        }),
      },
    );
  });
  // React renders between acts: it measures first and connects then.
  for (let step = 0; step < 2; step++) await act(async () => vi.advanceTimersByTimeAsync(10));
  const control = { canOperate: true, controller: "you", generation: 1, dialog: null };
  await act(async () => {
    sockets[0]!.dispatchEvent(
      Object.assign(new Event("message"), {
        data: JSON.stringify({ type: "control", ...control }),
      }),
    );
  });
  sent.length = 0;
  const page = renderer!.root.findByType("textarea");
  const event = (key: string, code: string, keyCode: number, repeat = false) => ({
    key,
    code,
    keyCode,
    repeat,
    nativeEvent: { isComposing: false },
    preventDefault: () => undefined,
    stopPropagation: () => undefined,
  });
  const press = (repeat: boolean) => page.props.onKeyDown(event(" ", "Space", 32, repeat));
  await act(async () => {
    press(false);
    press(true);
    page.props.onBlur();
    page.props.onBlur();
  });
  const keys = () =>
    sent
      .splice(0)
      .map((message) => JSON.parse(message))
      .filter(({ type }) => type === "key")
      .map(({ action, code, repeat }) => [action, code, repeat ?? false]);
  expect(keys()).toEqual([
    ["down", "Space", false],
    ["down", "Space", true],
    ["up", "Space", false],
  ]);

  // macOS keeps the release of a letter to itself while Cmd is down.
  await act(async () => {
    page.props.onKeyDown(event("Meta", "MetaLeft", 91));
    page.props.onKeyDown(event("b", "KeyB", 66));
    page.props.onKeyUp(event("Meta", "MetaLeft", 91));
    page.props.onBlur();
  });
  expect(keys()).toEqual([
    ["down", "MetaLeft", false],
    ["down", "KeyB", false],
    ["up", "KeyB", false],
    ["up", "MetaLeft", false],
  ]);

  // A Chinese input method makes `，` of a comma; Chrome on macOS names it in the keypress.
  await act(async () => {
    const down = { ...event(",", "Comma", 188), preventDefault: vi.fn() };
    page.props.onKeyDown(down);
    if (down.preventDefault.mock.calls.length === 0)
      page.props.onKeyPress(event("\uff0c", "Comma", 0xff0c));
    page.props.onKeyUp(event(",", "Comma", 188));
  });
  expect(sent.splice(0).map((message) => JSON.parse(message))).toEqual([
    expect.objectContaining({ action: "down", key: ",", code: "Comma", text: "\uff0c" }),
    expect.objectContaining({ action: "up", key: ",", code: "Comma" }),
  ]);
});
