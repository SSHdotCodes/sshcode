import * as Base64 from "effect/encoding/Base64";
import { describe, expect, it, vi } from "vite-plus/test";

vi.mock("expo", () => ({
  requireOptionalNativeModule: () => null,
}));

import {
  Connection,
  makeE2eWireSocketOpener,
  Sockets,
  type EarlyConnectionClaim,
  type EarlyConnectionStatus,
  type NativeModule,
} from "./nativeWebSocket.ios";

type ListenerMap = Map<string, Set<(event: unknown) => void>>;

function makeFakeNative(overrides: Partial<NativeModule> = {}) {
  let nextId = 1;
  const listeners: ListenerMap = new Map();
  const sentText: Array<{ id: number; text: string }> = [];
  const sentBinary: Array<{ id: number; bytes: Uint8Array }> = [];
  const closed: Array<{ id: number; code: number; reason: string }> = [];

  const native: NativeModule = {
    connect: vi.fn(() => nextId++),
    connectWithHeaders: vi.fn(() => nextId++),
    hasMatchingEarlySocket: vi.fn(() => false),
    claimEarlyConnection: vi.fn(() => null),
    earlyConnectionStatus: vi.fn((): EarlyConnectionStatus => ({ outcome: "none" })),
    setLaunchHint: vi.fn(),
    forgetLaunchHint: vi.fn(),
    sendText: vi.fn((id, text) => {
      sentText.push({ id, text });
    }),
    sendBinary: vi.fn((id, bytes) => {
      sentBinary.push({ id, bytes });
    }),
    close: vi.fn((id, code, reason) => {
      closed.push({ id, code, reason });
    }),
    addListener: vi.fn((event, listener) => {
      const set = listeners.get(event) ?? new Set();
      set.add(listener as (payload: unknown) => void);
      listeners.set(event, set);
      return {
        remove: () => {
          set.delete(listener as (payload: unknown) => void);
        },
      };
    }),
    ...overrides,
  };

  const emit = (event: string, payload: unknown) => {
    const entries = listeners.get(event);
    if (entries === undefined) return;
    for (const listener of Array.from(entries)) {
      listener(payload);
    }
  };

  return { native, emit, sentText, sentBinary, closed };
}

describe("nativeWebSocket.ios", () => {
  it("claims an already-open early socket, exposes sent bootstrap payloads, and flushes text + binary buffered messages in order", async () => {
    const binaryPayload = new Uint8Array([1, 2, 3, 4]);
    const bootConfigPayload = JSON.stringify({
      _tag: "Request",
      id: "boot:config",
      tag: "server.subscribeConfig",
    });
    const claim: EarlyConnectionClaim = {
      id: 7,
      alreadyOpen: true,
      alreadyClosed: false,
      sentBootstrapFrames: 1,
      sentBootstrapFramePayloads: [bootConfigPayload],
      bufferedMessages: [
        { type: "text", data: '{"_tag":"Chunk","requestId":"boot:config"}' },
        { type: "binary", data: Base64.encode(binaryPayload) },
      ],
      bufferOverflowed: false,
    };

    const { native, emit } = makeFakeNative({
      claimEarlyConnection: vi.fn(() => claim),
      earlyConnectionStatus: vi.fn((): EarlyConnectionStatus => ({ outcome: "claimed" })),
    });
    const sockets = new Sockets(native);

    const conn = new Connection(sockets, "wss://mac.ts.net/ws", [], {
      authorization: "Bearer token",
    });

    expect(conn.earlyClaimed).toBe(true);
    expect(conn.readyState).toBe(Connection.OPEN);
    expect(conn.sentBootstrapFrames).toBe(1);
    expect(conn.sentBootstrapFramePayloads).toEqual([bootConfigPayload]);
    expect(native.connectWithHeaders).not.toHaveBeenCalled();

    // Live frame arriving before JS attaches a message listener must queue strictly AFTER buffered frames.
    emit("message", { id: 7, text: '{"_tag":"Exit","requestId":"boot:config"}' });

    const received: Array<unknown> = [];
    conn.addEventListener("message", (event) => {
      received.push((event as { data?: unknown }).data);
    });

    await Promise.resolve();

    expect(received).toHaveLength(3);
    expect(received[0]).toBe('{"_tag":"Chunk","requestId":"boot:config"}');
    expect(received[1]).toEqual(binaryPayload);
    expect(received[2]).toBe('{"_tag":"Exit","requestId":"boot:config"}');

    sockets.dispose();
  });

  it("preserves upgradeStatus on a refused pre-open HTTP upgrade", () => {
    const { native, emit } = makeFakeNative();
    const sockets = new Sockets(native);
    const conn = new Connection(sockets, "wss://mac.ts.net/ws", [], {
      authorization: "Bearer token",
    });

    const events: Array<string> = [];
    conn.addEventListener("error", () => events.push("error"));
    conn.addEventListener("close", () => events.push("close"));

    emit("error", { id: 1, message: "Unauthorized", status: 401 });
    emit("close", { id: 1, code: 1006, reason: "", wasClean: false });

    expect(conn.upgradeStatus).toBe(401);
    expect(conn.readyState).toBe(Connection.CLOSED);
    expect(events).toEqual(["error", "close"]);

    sockets.dispose();
  });

  it("delivers buffered messages before a pending close on an early socket that closed after replying", async () => {
    const claim: EarlyConnectionClaim = {
      id: 9,
      alreadyOpen: true,
      alreadyClosed: true,
      closeCode: 1000,
      closeReason: "done",
      sentBootstrapFrames: 1,
      sentBootstrapFramePayloads: [],
      bufferedMessages: [{ type: "text", data: "final-frame" }],
      bufferOverflowed: false,
    };

    const { native } = makeFakeNative({
      claimEarlyConnection: vi.fn(() => claim),
      earlyConnectionStatus: vi.fn((): EarlyConnectionStatus => ({ outcome: "claimed" })),
    });
    const sockets = new Sockets(native);
    const conn = new Connection(sockets, "wss://mac.ts.net/ws", [], {
      authorization: "Bearer token",
    });

    const events: Array<string> = [];
    conn.addEventListener("message", (e) =>
      events.push(`msg:${String((e as { data?: unknown }).data)}`),
    );
    conn.addEventListener("close", (e) =>
      events.push(`close:${String((e as { code?: unknown }).code)}`),
    );

    await Promise.resolve();

    expect(events).toEqual(["msg:final-frame", "close:1000"]);
    expect(conn.readyState).toBe(Connection.CLOSED);

    sockets.dispose();
  });

  it("checks hasMatchingEarlySocket synchronously and stops probing once early socket settles", () => {
    let outcome: EarlyConnectionStatus["outcome"] = "pending";
    const { native } = makeFakeNative({
      hasMatchingEarlySocket: vi.fn(
        (url, _protocols, auth) => url === "wss://early/ws" && auth === "DPoP tok-1",
      ),
      claimEarlyConnection: vi.fn(() => null),
      earlyConnectionStatus: vi.fn((): EarlyConnectionStatus => ({ outcome })),
    });
    const sockets = new Sockets(native);

    expect(sockets.hasMatchingEarlySocket("wss://early/ws", [], "DPoP tok-1")).toBe(true);
    expect(sockets.hasMatchingEarlySocket("wss://other/ws", [], "DPoP tok-1")).toBe(false);

    outcome = "timeout";
    sockets.claimEarly("wss://other/ws", [], { authorization: "DPoP tok-1" });
    expect(sockets.hasMatchingEarlySocket("wss://early/ws", [], "DPoP tok-1")).toBe(false);

    sockets.dispose();
  });

  it("opens direct binary E2E sockets with phone origin and zero-base64 Uint8Array frames", () => {
    const { native, emit, sentBinary, closed } = makeFakeNative();
    const open = makeE2eWireSocketOpener(native);
    expect(open).toBeDefined();

    const wire = open!("wss://mac.lan/api/e2e/ws");
    expect(native.connectWithHeaders).toHaveBeenCalledExactlyOnceWith(
      "wss://mac.lan/api/e2e/ws",
      [],
      {
        origin: "t3code-phone://app",
      },
    );
    expect(native.claimEarlyConnection).not.toHaveBeenCalled();

    const events: Array<unknown> = [];
    const unlisten = wire.listen({
      open: () => events.push("open"),
      message: (data) => events.push(data),
      error: () => events.push("error"),
      close: () => events.push("close"),
    });

    emit("open", { id: 1 });
    const incoming = new Uint8Array([9, 8, 7, 6]);
    emit("message", { id: 1, data: incoming });
    const outgoing = new Uint8Array([1, 2, 3]);
    wire.send(outgoing);
    emit("close", { id: 1, code: 1000, reason: "", wasClean: true });
    unlisten();
    wire.close();

    expect(events).toEqual(["open", incoming, "close"]);
    expect(events[1]).toBe(incoming);
    expect(sentBinary).toEqual([{ id: 1, bytes: outgoing }]);
    expect(closed).toEqual([{ id: 1, code: 1000, reason: "" }]);
  });

  it("returns undefined for E2E wire socket opener when connectWithHeaders is absent", () => {
    const { native } = makeFakeNative({ connectWithHeaders: undefined });
    expect(makeE2eWireSocketOpener(native)).toBeUndefined();
  });
});
