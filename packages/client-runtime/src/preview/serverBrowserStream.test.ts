import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { PREVIEW_STREAM_HOST_SETUP_CLOSE_CODE } from "@t3tools/contracts";

import {
  createPreviewStreamClient,
  type PreviewStreamControl,
  uploadPreviewStreamFiles,
} from "./serverBrowserStream.ts";

class FakeSocket extends EventTarget {
  static readonly OPEN = 1;
  static current: FakeSocket;
  readyState = 1;
  binaryType = "";
  readonly sent: string[] = [];
  readonly url: string;
  constructor(url: string) {
    super();
    this.url = url;
    FakeSocket.current = this;
  }
  send(value: string) {
    this.sent.push(value);
  }
  close() {
    this.readyState = 3;
  }
  message(data: unknown) {
    this.dispatchEvent(new MessageEvent("message", { data }));
  }
  control(value: PreviewStreamControl) {
    this.message(JSON.stringify({ type: "control", ...value }));
  }
}

const target = {
  access: {
    httpBase: "http://preview.test/api/preview-stream",
    wsBase: "ws://preview.test/api/preview-stream",
    query: {},
    credentials: true,
  },
  threadId: "thread",
  tabId: "tab",
  maxWidth: 800,
  maxHeight: 600,
};

describe("preview stream control", () => {
  beforeEach(() => vi.stubGlobal("WebSocket", FakeSocket));
  afterEach(() => vi.unstubAllGlobals());
  const connect = () => {
    const onFrame = vi.fn();
    const onControl = vi.fn();
    const client = createPreviewStreamClient(target, {
      onFrame,
      onControl,
      onViewport: vi.fn(),
      onConnectedChange: vi.fn(),
      onUnauthorized: vi.fn(),
    });
    return { client, socket: FakeSocket.current, onFrame, onControl };
  };
  const agent: PreviewStreamControl = {
    canOperate: true,
    controller: "agent",
    generation: 1,
    dialog: null,
  };

  it("marks passive viewers without changing active viewer URLs", () => {
    const { client, socket } = connect();
    expect(new URL(socket.url).searchParams.has("interactive")).toBe(false);
    client.stop();
    const passive = createPreviewStreamClient(
      { ...target, interactive: false },
      {
        onFrame: vi.fn(),
        onViewport: vi.fn(),
        onConnectedChange: vi.fn(),
        onUnauthorized: vi.fn(),
      },
    );
    expect(new URL(FakeSocket.current.url).searchParams.get("interactive")).toBe("false");
    passive.stop();
  });

  it("does not resize or navigate before ownership is granted", () => {
    const { client, socket } = connect();
    expect(client.send({ type: "resize", width: 390, height: 844 })).toBe(false);
    expect(client.send({ type: "navigate", url: "http://example.test" })).toBe(false);
    socket.control(agent);
    expect(client.send({ type: "takeControl" })).toBe(true);
    expect(client.send({ type: "text", text: "premature" })).toBe(false);
    socket.control({ ...agent, controller: "you", generation: 2 });
    expect(client.send({ type: "text", text: "owned" })).toBe(true);
    expect(socket.sent.map((entry) => JSON.parse(entry))).toEqual([
      { type: "takeControl" },
      { type: "text", text: "owned" },
    ]);
    client.stop();
  });

  it("sends long pasted text in pieces the server takes whole", () => {
    const { client, socket } = connect();
    socket.control({ ...agent, controller: "you" });
    // The first piece would end in the middle of the emoji.
    const text = `${"a".repeat(9_999)}😀${"b".repeat(15_000)}`;
    expect(client.send({ type: "text", text })).toBe(true);
    const pieces = socket.sent.map((message) => JSON.parse(message));
    expect(pieces.map((piece) => [piece.type, piece.text.length])).toEqual([
      ["text", 9_999],
      ["text", 10_000],
      ["text", 5_002],
    ]);
    expect(pieces.map((piece) => piece.text).join("")).toBe(text);
    expect(pieces.every((piece) => piece.text.isWellFormed())).toBe(true);
    client.stop();
  });

  it("does not grant control from malformed dialog metadata", () => {
    const { client, socket, onControl } = connect();
    socket.message(
      JSON.stringify({
        type: "control",
        ...agent,
        controller: "you",
        dialog: { type: "prompt", message: 42, defaultValue: "" },
      }),
    );
    expect(onControl).not.toHaveBeenCalled();
    expect(client.send({ type: "reload" })).toBe(false);
    client.stop();
  });

  it("keeps read-only frames flowing while refusing takeover and every mutation", () => {
    const { client, socket, onFrame } = connect();
    socket.control({ ...agent, canOperate: false });
    const frame = new ArrayBuffer(3);
    socket.message(frame);
    expect(onFrame).toHaveBeenCalledWith(frame);
    expect(client.send({ type: "takeControl" })).toBe(false);
    expect(client.send({ type: "resize", width: 390, height: 844 })).toBe(false);
    expect(client.send({ type: "reload" })).toBe(false);
    expect(socket.sent).toEqual(['{"type":"ack"}']);
    client.stop();
  });

  it("revokes input immediately on release and exposes pending dialog state", () => {
    const { client, socket, onControl } = connect();
    const owned = {
      ...agent,
      controller: "you" as const,
      dialog: { type: "prompt", message: "Name?", defaultValue: "initial" },
    };
    socket.control(owned);
    expect(onControl).toHaveBeenLastCalledWith(owned);
    expect(client.send({ type: "dialog", accept: true, promptText: "answer" })).toBe(true);
    expect(client.send({ type: "releaseControl" })).toBe(true);
    socket.control({ ...agent, generation: 2 });
    expect(client.send({ type: "text", text: "late input" })).toBe(false);
    expect(client.send({ type: "dialog", accept: false })).toBe(false);
    client.stop();
  });
});

describe("preview stream downloads", () => {
  beforeEach(() => vi.stubGlobal("WebSocket", FakeSocket));
  afterEach(() => vi.unstubAllGlobals());

  it("says why a page did not open and tries again only while that helps", () => {
    vi.useFakeTimers();
    try {
      const onUnavailable = vi.fn();
      const onUnauthorized = vi.fn();
      createPreviewStreamClient(target, {
        onFrame: vi.fn(),
        onViewport: vi.fn(),
        onConnectedChange: vi.fn(),
        onUnauthorized,
        onUnavailable,
      });
      const fails = (message: string, retrying: boolean) => {
        const socket = FakeSocket.current;
        socket.dispatchEvent(new Event("open"));
        socket.message(JSON.stringify({ type: "unavailable", message, retrying }));
        socket.dispatchEvent(
          Object.assign(new Event("close"), { code: retrying ? 1013 : 1008, reason: "" }),
        );
        return socket;
      };
      const first = fails("Still downloading.", true);
      expect(onUnavailable).toHaveBeenLastCalledWith({
        message: "Still downloading.",
        retrying: true,
      });
      vi.advanceTimersByTime(500);
      const second = FakeSocket.current;
      expect(second).not.toBe(first);
      // The words stay until a page is there.
      second.dispatchEvent(new Event("open"));
      expect(onUnavailable).toHaveBeenCalledTimes(1);
      second.message(JSON.stringify({ type: "viewport", width: 800, height: 600 }));
      expect(onUnavailable).toHaveBeenLastCalledWith(null);

      fails("The disk is full.", false);
      expect(onUnavailable).toHaveBeenLastCalledWith({
        message: "The disk is full.",
        retrying: false,
      });
      vi.advanceTimersByTime(60_000);
      expect(FakeSocket.current).toBe(second);
      expect(onUnauthorized).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("offers a download at a URL carrying the stream's ticket", () => {
    const onDownload = vi.fn();
    createPreviewStreamClient(
      {
        ...target,
        access: { ...target.access, query: { wsTicket: "ticket" }, credentials: false },
      },
      {
        onFrame: vi.fn(),
        onDownload,
        onViewport: vi.fn(),
        onConnectedChange: vi.fn(),
        onUnauthorized: vi.fn(),
      },
    );
    FakeSocket.current.message(
      JSON.stringify({ type: "download", id: "d1", fileName: "a b.csv", sizeBytes: 3 }),
    );
    expect(onDownload).toHaveBeenCalledExactlyOnceWith({
      fileName: "a b.csv",
      sizeBytes: 3,
      url: "http://preview.test/api/preview-stream/download?threadId=thread&tabId=tab&id=d1&wsTicket=ticket",
    });
  });
});

describe("preview stream host setup", () => {
  beforeEach(() => vi.stubGlobal("WebSocket", FakeSocket));
  afterEach(() => vi.unstubAllGlobals());

  it("asks an older server's host for the plain setup command, never an npm package", () => {
    const onHostSetup = vi.fn();
    createPreviewStreamClient(target, {
      onFrame: vi.fn(),
      onHostSetup,
      onViewport: vi.fn(),
      onConnectedChange: vi.fn(),
      onUnauthorized: vi.fn(),
    });
    FakeSocket.current.dispatchEvent(
      new CloseEvent("close", { code: PREVIEW_STREAM_HOST_SETUP_CLOSE_CODE, reason: "" }),
    );
    expect(onHostSetup).toHaveBeenCalledExactlyOnceWith({
      need: "sandbox",
      command: "sudo sshcode browser setup",
    });
  });
});

describe("preview stream agent pointer", () => {
  beforeEach(() => vi.stubGlobal("WebSocket", FakeSocket));
  afterEach(() => vi.unstubAllGlobals());

  it("reports where the agent moves and clicks, ignoring malformed points", () => {
    const onPointer = vi.fn();
    createPreviewStreamClient(target, {
      onFrame: vi.fn(),
      onPointer,
      onViewport: vi.fn(),
      onConnectedChange: vi.fn(),
      onUnauthorized: vi.fn(),
    });
    FakeSocket.current.message(
      JSON.stringify({ type: "pointer", phase: "drag", x: 1, y: 2, sequence: 1 }),
    );
    FakeSocket.current.message(
      JSON.stringify({ type: "pointer", phase: "click", x: 140, y: 50, sequence: 2 }),
    );
    expect(onPointer).toHaveBeenCalledExactlyOnceWith({
      phase: "click",
      x: 140,
      y: 50,
      sequence: 2,
    });
  });
});

describe("uploadPreviewStreamFiles", () => {
  const chooser = {
    multiple: true,
    accept: "",
    uploadUrl: "http://preview.test/api/preview-stream/upload?chooser=1",
    credentials: true,
  };
  const file = (size: number) => ({ name: "a.bin", size }) as unknown as File;

  it("names the limit instead of sending files the server refuses", async () => {
    const fetched = vi.fn(async () => new Response(null, { status: 413 }));
    vi.stubGlobal("fetch", fetched);
    const limit = "Choose up to 20 files, together no more than 100 MB.";
    const small = Array.from({ length: 21 }, () => new File(["a"], "a.txt"));
    await expect(uploadPreviewStreamFiles(chooser, small)).rejects.toThrow(limit);
    const large = [file(60 * 1024 ** 2), file(60 * 1024 ** 2)];
    await expect(uploadPreviewStreamFiles(chooser, large)).rejects.toThrow(limit);
    expect(fetched).not.toHaveBeenCalled();
    fetched.mockResolvedValue(new Response(null, { status: 204 }));
    await uploadPreviewStreamFiles(chooser, small.slice(1));
    expect(fetched).toHaveBeenCalledOnce();
  });
});
