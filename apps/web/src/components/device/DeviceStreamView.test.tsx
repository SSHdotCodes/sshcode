import { act, useEffect, useSyncExternalStore } from "react";
import { create, type ReactTestRenderer } from "react-test-renderer";
import { EnvironmentId } from "@t3tools/contracts";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

// Like the real atom, a refresh yields a new access object and re-renders subscribers.
const ACCESS = { httpBase: "http://test", wsBase: "ws://test", query: {}, credentials: true };
const accessStore = {
  value: ACCESS as typeof ACCESS | null,
  /** A refresh that cannot mint a credential leaves the view without access. */
  refreshFails: false,
  listeners: new Set<() => void>(),
  refresh() {
    accessStore.value =
      accessStore.refreshFails || accessStore.value === null ? null : { ...accessStore.value };
    for (const listener of accessStore.listeners) listener();
  },
  subscribe(listener: () => void) {
    accessStore.listeners.add(listener);
    return () => accessStore.listeners.delete(listener);
  },
};
vi.mock("~/state/device", () => ({
  useDeviceHubAccess: () => useSyncExternalStore(accessStore.subscribe, () => accessStore.value),
  refreshDeviceHubAccess: () => accessStore.refresh(),
}));
// Replace GPU allocation while keeping the real React and stream lifecycles.
let viewerMounts = 0;
let viewerUnmounts = 0;
vi.mock("./DevicePhoneViewport", () => ({
  DevicePhoneViewport: function Viewer() {
    useEffect(() => {
      viewerMounts++;
      return () => {
        viewerUnmounts++;
      };
    }, []);
    return null;
  },
}));
import { DeviceStreamView } from "./DeviceStreamView";

class Image extends EventTarget {
  src = "";
  naturalWidth = 0;
  naturalHeight = 0;
  removeAttribute(name: string) {
    if (name === "src") this.src = "";
  }
}
let renderer: ReactTestRenderer | undefined;
let primes = 0;
let rejected = 0;
beforeEach(() => {
  accessStore.value = ACCESS;
  accessStore.refreshFails = false;
  rejected = 0;
  primes = 0;
  viewerMounts = 0;
  viewerUnmounts = 0;
});
afterEach(async () => {
  await act(async () => renderer?.unmount());
  renderer = undefined;
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

async function setup(h264 = false, { unauthorized = 0 } = {}) {
  vi.useFakeTimers();
  vi.stubGlobal("window", globalThis);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  let videoBody: ReadableStreamDefaultController<Uint8Array> | undefined;
  let output: VideoFrameOutputCallback | undefined;
  if (h264) {
    vi.stubGlobal(
      "VideoDecoder",
      class {
        static isConfigSupported = async () => ({ supported: true });
        state = "unconfigured";
        constructor(callbacks: VideoDecoderInit) {
          output = callbacks.output;
        }
        configure() {
          this.state = "configured";
        }
        close() {
          this.state = "closed";
        }
      },
    );
    vi.stubGlobal("EncodedVideoChunk", vi.fn());
  }
  vi.stubGlobal("fetch", (url: string, init: RequestInit) => {
    if (rejected < unauthorized) {
      // Stop answering past a ceiling so an unbounded loop fails the test instead of hanging it.
      if (rejected >= 200) return new Promise<Response>(() => {});
      rejected++;
      return Promise.resolve(new Response("Session token revoked.", { status: 401 }));
    }
    if (url.endsWith("stream.avcc")) {
      return Promise.resolve(
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              videoBody = controller;
              init.signal?.addEventListener("abort", () => controller.error(new Error("aborted")));
            },
          }),
        ),
      );
    }
    primes++;
    return Promise.resolve(new Response("prime"));
  });
  const sent: Uint8Array[] = [];
  const sockets: Array<{ onmessage?: (event: { data: ArrayBuffer }) => void }> = [];
  vi.stubGlobal(
    "WebSocket",
    class {
      static OPEN = 1;
      readyState = 1;
      constructor() {
        sockets.push(this);
      }
      onmessage?: (event: { data: ArrayBuffer }) => void;
      send(message: Uint8Array) {
        sent.push(message);
      }
      close() {}
    },
  );
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
  const images: Image[] = [];
  const view = (visible: boolean) => (
    <DeviceStreamView
      hostId="local"
      environmentId={EnvironmentId.make("test")}
      deviceId="test"
      platform="ios"
      visible={visible}
      allowPhoneView={h264}
    />
  );
  await act(async () => {
    renderer = create(view(true), {
      createNodeMock: (node) => {
        if (node.type === "img") {
          const image = new Image();
          images.push(image);
          return image;
        }
        return {
          getContext: () => ({ drawImage() {} }),
          style: { setProperty() {} },
          getBoundingClientRect: () => ({ width: 400, height: 800 }),
        };
      },
    });
  });
  return {
    images,
    view,
    keysSent: () =>
      sent.flatMap((message) => {
        const { type, usage } = JSON.parse(new TextDecoder().decode(message.subarray(1)));
        return usage === undefined ? [] : [`${type} ${usage}`];
      }),
    configure() {
      const json = new TextEncoder().encode(
        JSON.stringify({ width: 400, height: 800, orientation: "portrait" }),
      );
      const packet = new Uint8Array(1 + json.length);
      packet[0] = 0x82;
      packet.set(json, 1);
      sockets[0]?.onmessage?.({ data: Uint8Array.of(0x83).buffer });
      sockets[0]?.onmessage?.({ data: packet.buffer });
      videoBody?.enqueue(new Uint8Array([0, 0, 0, 5, 1, 1, 0x64, 0, 0x1f]));
    },
    frame() {
      output?.({ displayWidth: 400, displayHeight: 800, close() {} } as VideoFrame);
    },
  };
}

it("removes MJPEG requests while hidden and reconnects when shown", async () => {
  const { images, view } = await setup();
  expect(images[0]!.src).toContain("stream.mjpeg");
  await act(async () => renderer!.update(view(false)));
  expect(renderer!.root.findAllByType("img")).toHaveLength(0);
  expect(images[0]!.src).toBe("");
  expect(vi.getTimerCount()).toBe(0);
  await act(async () => renderer!.update(view(true)));
  expect(images.at(-1)!.src).toContain("stream.mjpeg");
});

it("offers Reconnect after the shared timeout and receives a frame after retry with unchanged access", async () => {
  const { images } = await setup();
  await act(async () => {
    await vi.advanceTimersByTimeAsync(15_000);
  });
  expect(
    renderer!.root.findByProps({ role: "alert" }).findByType("span").children.join(""),
  ).toContain("No video");
  expect(images[0]!.src).toBe("");
  await act(async () => renderer!.root.findByType("button").props.onClick());
  expect(renderer!.root.findAllByProps({ role: "alert" })).toHaveLength(0);
  expect(images[1]!.src).toContain("stream.mjpeg");
  await act(async () => {
    images[1]!.naturalWidth = 400;
    images[1]!.naturalHeight = 800;
    images[1]!.dispatchEvent(new Event("load"));
  });
  expect(renderer!.root.findAllByProps({ role: "status" })).toHaveLength(0);
  expect(renderer!.root.findAllByType("button")).toHaveLength(0);
  expect(vi.getTimerCount()).toBe(0);
});

it("starts exactly one new stream per Reconnect press", async () => {
  await setup();
  await act(async () => {
    await vi.advanceTimersByTimeAsync(15_000);
  });
  expect(primes).toBe(1);
  await act(async () => renderer!.root.findByType("button").props.onClick());
  expect(primes).toBe(2);
});

it("keeps the 3D viewer mounted across iOS video recovery and releases it when hidden", async () => {
  const { configure, frame, view } = await setup(true);
  await act(async () => configure());
  expect(viewerMounts).toBe(0);
  await act(async () => frame());
  expect(viewerMounts).toBe(1);
  await act(async () => {
    await vi.advanceTimersByTimeAsync(15_000);
  });
  expect(viewerUnmounts).toBe(0);
  expect(viewerMounts).toBe(1);
  await act(async () => {
    await vi.advanceTimersByTimeAsync(1_000);
    configure();
  });
  await act(async () => frame());
  expect(viewerMounts).toBe(1);
  await act(async () => renderer!.update(view(false)));
  expect(viewerUnmounts).toBe(1);
  expect(vi.getTimerCount()).toBe(0);
});

const alertText = () =>
  renderer!.root.findByProps({ role: "alert" }).findByType("span").children.join("");

it("backs off and then stops when every refreshed credential is still rejected", async () => {
  await setup(true, { unauthorized: Infinity });
  await act(async () => {
    await vi.advanceTimersByTimeAsync(30_000);
  });
  // Five attempts (immediate, then 1 s, 2 s, 4 s apart), each a prime and a video request.
  expect(rejected).toBe(10);
  expect(alertText()).toBe("Device access was signed out. Reconnect to try again.");
  expect(vi.getTimerCount()).toBe(0);
  // Reconnect starts one more bounded round.
  await act(async () => renderer!.root.findByType("button").props.onClick());
  await act(async () => {
    await vi.advanceTimersByTimeAsync(30_000);
  });
  expect(rejected).toBe(20);
  expect(alertText()).toContain("Device access was signed out");
});

it("stops after one refresh when the credential cannot be refreshed", async () => {
  accessStore.refreshFails = true;
  await setup(true, { unauthorized: Infinity });
  await act(async () => {
    await vi.advanceTimersByTimeAsync(30_000);
  });
  expect(rejected).toBe(2);
  expect(vi.getTimerCount()).toBe(0);
  // Not "Connecting video…" forever: there is nothing left to connect with.
  expect(alertText()).toContain("Device access was signed out");

  // Reconnect asks for access again; once it is back the stream starts over.
  accessStore.refreshFails = false;
  accessStore.value = ACCESS;
  await act(async () => renderer!.root.findByType("button").props.onClick());
  await act(async () => {
    await vi.advanceTimersByTimeAsync(1_000);
  });
  expect(rejected).toBeGreaterThan(2);
});

it("recovers from an expired ticket at once and without an error", async () => {
  const { images } = await setup(false, { unauthorized: 1 });
  expect(rejected).toBe(1);
  expect(primes).toBe(1);
  expect(images.at(-1)!.src).toContain("stream.mjpeg");
  await act(async () => {
    images.at(-1)!.naturalWidth = 400;
    images.at(-1)!.naturalHeight = 800;
    images.at(-1)!.dispatchEvent(new Event("load"));
  });
  expect(renderer!.root.findAllByProps({ role: "alert" })).toHaveLength(0);
  expect(vi.getTimerCount()).toBe(0);
});

it("releases held keys when the window loses the keyboard and when Command is let go", async () => {
  const { configure, keysSent } = await setup();
  await act(async () => configure());
  const surface = renderer!.root.findByProps({ role: "application" }).props;
  const key = (code: string, key: string, metaKey = false) => ({
    target: surface,
    currentTarget: surface,
    code,
    key,
    metaKey,
    nativeEvent: { code, key },
    preventDefault() {},
  });

  // Control and an arrow switch to another desktop, which gets the release instead.
  surface.onKeyDown(key("ControlLeft", "Control"));
  surface.onBlur({ target: surface, currentTarget: surface });
  expect(keysSent()).toEqual(["down 224", "up 224"]);
  surface.onBlur({ target: surface, currentTarget: surface });
  expect(keysSent()).toHaveLength(2);

  // macOS never reports the release of a letter that was pressed with Command.
  surface.onKeyDown(key("KeyR", "r", true));
  surface.onKeyUp(key("MetaLeft", "Meta"));
  expect(keysSent().slice(2)).toEqual(["down 21", "up 21", "up 227"]);
});
