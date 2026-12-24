import { E2E_PHONE_ORIGIN } from "@t3tools/shared/e2e/enrollment";
import type { E2eWireSocket } from "@t3tools/shared/e2e/client/socket";
import * as Effect from "effect/Effect";
import * as Base64 from "effect/encoding/Base64";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import * as Socket from "effect/socket/Socket";
import { requireOptionalNativeModule } from "expo";

type EventType = "open" | "message" | "error" | "close";

interface NativeEvents {
  readonly open: { readonly id: number };
  readonly message: { readonly id: number; readonly text?: string; readonly data?: Uint8Array };
  /** `status` is the HTTP status of a refused upgrade. */
  readonly error: { readonly id: number; readonly message: string; readonly status?: number };
  readonly close: {
    readonly id: number;
    readonly code: number;
    readonly reason: string;
    readonly wasClean: boolean;
  };
}

/** A platform socket that keeps the HTTP status of a refused upgrade, which a browser's hides. */
export interface WebSocketWithUpgradeStatus extends Socket.WebSocketLike {
  readonly upgradeStatus?: number | undefined;
  readonly earlyClaimed?: boolean | undefined;
  readonly sentBootstrapFrames?: number | undefined;
  readonly sentBootstrapFramePayloads?: ReadonlyArray<string> | undefined;
  readonly bufferOverflowed?: boolean | undefined;
  readonly bufferedMessages?: ReadonlyArray<EarlyBufferedMessage> | undefined;
}

/** How the socket opened at process start fared. Times are milliseconds before the call. */
export interface EarlyConnectionStatus {
  readonly outcome:
    | "none"
    | "pending"
    | "claimed"
    | "mismatch"
    | "refused"
    | "closed"
    | "timeout"
    | "forgotten"
    | "overflow";
  readonly startedMsAgo?: number;
  readonly openedMsAgo?: number;
  readonly sentBootstrapFrames?: number;
  readonly bufferOverflowed?: boolean;
}

export interface EarlyBufferedMessage {
  readonly type: "text" | "binary";
  /** UTF-8 string for `"text"`, base64-encoded bytes for `"binary"`. */
  readonly data: string;
}

export interface EarlyConnectionClaim {
  readonly id: number;
  readonly alreadyOpen: boolean;
  readonly alreadyClosed: boolean;
  readonly closeCode?: number | undefined;
  readonly closeReason?: string | undefined;
  readonly sentBootstrapFrames: number;
  readonly sentBootstrapFramePayloads?: ReadonlyArray<string> | undefined;
  readonly bufferedMessages: ReadonlyArray<EarlyBufferedMessage>;
  readonly bufferOverflowed?: boolean | undefined;
}

export interface NativeModule {
  connect(url: string, protocols: ReadonlyArray<string>): number;
  /** Missing from dev clients built before upgrade headers. */
  connectWithHeaders?(
    url: string,
    protocols: ReadonlyArray<string>,
    headers: Readonly<Record<string, string>>,
  ): number;
  /** Synchronous check so JS can skip redundant work when an early socket already matches. */
  hasMatchingEarlySocket?(
    url: string,
    protocols: ReadonlyArray<string>,
    authorization: string,
  ): boolean;
  /**
   * Claims the socket iOS opened at process start when its target, protocols, and authorization
   * match. Returns synchronous state + drained buffered frames (or a bare numeric id on older
   * builds), or null when no matching early socket is pending.
   */
  claimEarlyConnection?(
    url: string,
    protocols: ReadonlyArray<string>,
    headers: Readonly<Record<string, string>>,
  ): EarlyConnectionClaim | number | null;
  earlyConnectionStatus?(): EarlyConnectionStatus;
  /** Saves what the next launch needs to open this socket early. */
  setLaunchHint?(hint: string): void;
  /** Drops the saved hint when it names this environment. */
  forgetLaunchHint?(environmentId: string): void;
  sendText(id: number, text: string): void;
  sendBinary(id: number, bytes: Uint8Array): void;
  close(id: number, code: number, reason: string): void;
  addListener<K extends keyof NativeEvents>(
    event: K,
    listener: (event: NativeEvents[K]) => void,
  ): { remove(): void };
}

interface T3NativeControlsWebSocketModule {
  wsConnect?(url: string, protocols: ReadonlyArray<string>): number;
  wsConnectWithHeaders?(
    url: string,
    protocols: ReadonlyArray<string>,
    headers: Readonly<Record<string, string>>,
  ): number;
  wsHasMatchingEarlySocket?(
    url: string,
    protocols: ReadonlyArray<string>,
    authorization: string,
  ): boolean;
  wsClaimEarlyConnection?(
    url: string,
    protocols: ReadonlyArray<string>,
    headers: Readonly<Record<string, string>>,
  ): EarlyConnectionClaim | number | null;
  wsEarlyConnectionStatus?(): EarlyConnectionStatus;
  wsSetLaunchHint?(hint: string): void;
  wsForgetLaunchHint?(environmentId: string): void;
  wsSendText?(id: number, text: string): void;
  wsSendBinary?(id: number, bytes: Uint8Array): void;
  wsClose?(id: number, code: number, reason: string): void;
  addListener?(event: string, listener: (event: unknown) => void): { remove(): void };
}

const CONTROLS_EVENT_NAMES: Readonly<Record<keyof NativeEvents, string>> = {
  open: "wsOpen",
  message: "wsMessage",
  error: "wsError",
  close: "wsClose",
};

function adaptNativeControlsModule(
  controls: T3NativeControlsWebSocketModule | null,
): NativeModule | null {
  if (
    controls === null ||
    typeof controls.wsConnect !== "function" ||
    typeof controls.wsSendText !== "function" ||
    typeof controls.wsSendBinary !== "function" ||
    typeof controls.wsClose !== "function" ||
    typeof controls.addListener !== "function"
  ) {
    return null;
  }
  const wsConnect = controls.wsConnect.bind(controls);
  const wsConnectWithHeaders = controls.wsConnectWithHeaders?.bind(controls);
  const wsHasMatchingEarlySocket = controls.wsHasMatchingEarlySocket?.bind(controls);
  const wsClaimEarlyConnection = controls.wsClaimEarlyConnection?.bind(controls);
  const wsEarlyConnectionStatus = controls.wsEarlyConnectionStatus?.bind(controls);
  const wsSetLaunchHint = controls.wsSetLaunchHint?.bind(controls);
  const wsForgetLaunchHint = controls.wsForgetLaunchHint?.bind(controls);
  const wsSendText = controls.wsSendText.bind(controls);
  const wsSendBinary = controls.wsSendBinary.bind(controls);
  const wsClose = controls.wsClose.bind(controls);
  const addListener = controls.addListener.bind(controls);

  return {
    connect: (url, protocols) => wsConnect(url, protocols),
    ...(wsConnectWithHeaders !== undefined
      ? {
          connectWithHeaders: (
            url: string,
            protocols: ReadonlyArray<string>,
            headers: Readonly<Record<string, string>>,
          ) => wsConnectWithHeaders(url, protocols, headers),
        }
      : {}),
    ...(wsHasMatchingEarlySocket !== undefined
      ? {
          hasMatchingEarlySocket: (
            url: string,
            protocols: ReadonlyArray<string>,
            authorization: string,
          ) => wsHasMatchingEarlySocket(url, protocols, authorization),
        }
      : {}),
    ...(wsClaimEarlyConnection !== undefined
      ? {
          claimEarlyConnection: (
            url: string,
            protocols: ReadonlyArray<string>,
            headers: Readonly<Record<string, string>>,
          ) => wsClaimEarlyConnection(url, protocols, headers),
        }
      : {}),
    ...(wsEarlyConnectionStatus !== undefined
      ? { earlyConnectionStatus: () => wsEarlyConnectionStatus() }
      : {}),
    ...(wsSetLaunchHint !== undefined
      ? { setLaunchHint: (hint: string) => wsSetLaunchHint(hint) }
      : {}),
    ...(wsForgetLaunchHint !== undefined
      ? { forgetLaunchHint: (environmentId: string) => wsForgetLaunchHint(environmentId) }
      : {}),
    sendText: (id, text) => wsSendText(id, text),
    sendBinary: (id, bytes) => wsSendBinary(id, bytes),
    close: (id, code, reason) => wsClose(id, code, reason),
    addListener: <K extends keyof NativeEvents>(
      event: K,
      listener: (payload: NativeEvents[K]) => void,
    ) => addListener(CONTROLS_EVENT_NAMES[event], listener as (payload: unknown) => void),
  };
}

interface Listener {
  readonly listener: (event: Socket.WebSocketEvent) => void;
  readonly once: boolean;
}

type PendingBufferedEntry =
  | { readonly kind: "raw"; readonly message: EarlyBufferedMessage }
  | { readonly kind: "decoded"; readonly data: string | Uint8Array };

function decodeBufferedMessage(message: EarlyBufferedMessage): string | Uint8Array {
  if (message.type === "text") return message.data;
  return Result.match(Base64.decode(message.data), {
    onSuccess: (bytes) => bytes,
    onFailure: () => new Uint8Array(0),
  });
}

function decodePendingEntry(entry: PendingBufferedEntry): string | Uint8Array {
  return entry.kind === "raw" ? decodeBufferedMessage(entry.message) : entry.data;
}

function normalizeClaim(raw: EarlyConnectionClaim | number | null): EarlyConnectionClaim | null {
  if (raw === null) return null;
  if (typeof raw === "number") {
    return {
      id: raw,
      alreadyOpen: false,
      alreadyClosed: false,
      sentBootstrapFrames: 0,
      sentBootstrapFramePayloads: [],
      bufferedMessages: [],
      bufferOverflowed: false,
    };
  }
  return raw;
}

/** Subset of the WHATWG WebSocket API that Effect's socket layer touches, over the native module. */
export class Connection implements WebSocketWithUpgradeStatus {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;

  readonly url: string;
  readonly earlyClaimed: boolean;
  readonly sentBootstrapFrames: number;
  readonly sentBootstrapFramePayloads: ReadonlyArray<string> | undefined;
  readonly bufferOverflowed: boolean;
  readonly bufferedMessages: ReadonlyArray<EarlyBufferedMessage>;
  readyState: number = Connection.CONNECTING;
  upgradeStatus: number | undefined;

  readonly #id: number;
  readonly #sockets: Sockets;
  readonly #listeners = new Map<EventType, Array<Listener>>();
  #pendingBuffered: Array<PendingBufferedEntry> = [];
  #pendingError: NativeEvents["error"] | undefined;
  #pendingClose: NativeEvents["close"] | undefined;
  #flushScheduled = false;
  #messageListenerEverAttached = false;
  #errorListenerEverAttached = false;
  #closeListenerEverAttached = false;
  #drainedManually = false;
  #closeDispatched = false;

  constructor(
    sockets: Sockets,
    url: string,
    protocols?: string | ReadonlyArray<string>,
    headers?: Readonly<Record<string, string>>,
  ) {
    this.url = url;
    this.#sockets = sockets;
    const protocolList =
      protocols === undefined ? [] : typeof protocols === "string" ? [protocols] : protocols;
    const native = sockets.native;
    let claim: EarlyConnectionClaim | null = null;
    if (headers === undefined) {
      this.#id = native.connect(url, protocolList);
    } else if (native.connectWithHeaders !== undefined) {
      claim = sockets.claimEarly(url, protocolList, headers);
      this.#id = claim?.id ?? native.connectWithHeaders(url, protocolList, headers);
    } else {
      throw new TypeError("This build's native WebSocket cannot send upgrade headers");
    }

    if (claim !== null) {
      const sentPayloads = Array.isArray(claim.sentBootstrapFramePayloads)
        ? claim.sentBootstrapFramePayloads.filter(
            (frame): frame is string => typeof frame === "string",
          )
        : [];
      this.earlyClaimed = true;
      this.sentBootstrapFrames = claim.sentBootstrapFrames;
      this.sentBootstrapFramePayloads = Object.freeze([...sentPayloads]);
      this.bufferOverflowed = claim.bufferOverflowed === true;
      this.bufferedMessages = Object.freeze([...claim.bufferedMessages]);
      this.#pendingBuffered = claim.bufferedMessages.map((message) => ({ kind: "raw", message }));

      if (claim.alreadyOpen) {
        this.readyState = Connection.OPEN;
      }
      if (claim.alreadyClosed) {
        const code = claim.closeCode ?? 1006;
        const reason = claim.closeReason ?? "";
        this.#pendingClose = {
          id: claim.id,
          code,
          reason,
          wasClean: code !== 1006 && code !== 1005,
        };
        if (this.#pendingBuffered.length === 0) {
          this.readyState = Connection.CLOSED;
        }
      } else {
        sockets.register(this.#id, this);
      }
    } else {
      this.earlyClaimed = false;
      this.sentBootstrapFrames = 0;
      this.sentBootstrapFramePayloads = undefined;
      this.bufferOverflowed = false;
      this.bufferedMessages = Object.freeze([]);
      sockets.register(this.#id, this);
    }
  }

  /**
   * Synchronously drains buffered early-socket frames if the consumer prefers immediate access
   * over microtask `"message"` events; prevents duplicate delivery on the microtask flush.
   */
  drainBufferedMessages(): ReadonlyArray<string | Uint8Array> {
    this.#drainedManually = true;
    if (this.#pendingBuffered.length === 0) return [];
    const pending = this.#pendingBuffered;
    this.#pendingBuffered = [];
    if (this.#pendingClose !== undefined && !this.#closeDispatched) {
      this.readyState = Connection.CLOSED;
    }
    if (
      (this.#pendingError !== undefined && this.#hasListeners("error")) ||
      (this.#pendingClose !== undefined && this.#hasListeners("close"))
    ) {
      this.#scheduleFlush();
    }
    return pending.map(decodePendingEntry);
  }

  addEventListener(
    type: EventType,
    listener: (event: Socket.WebSocketEvent) => void,
    options?: { readonly once?: boolean },
  ): void {
    const entries = this.#listeners.get(type) ?? [];
    if (entries.some((entry) => entry.listener === listener)) return;
    entries.push({ listener, once: options?.once === true });
    this.#listeners.set(type, entries);

    if (type === "message") {
      this.#messageListenerEverAttached = true;
      if (this.#pendingBuffered.length > 0) {
        this.#scheduleFlush();
      }
    } else if (type === "error") {
      this.#errorListenerEverAttached = true;
      if (this.#pendingError !== undefined && this.#pendingBuffered.length === 0) {
        this.#scheduleFlush();
      }
    } else if (type === "close") {
      this.#closeListenerEverAttached = true;
      if (this.#pendingClose !== undefined && this.#pendingBuffered.length === 0) {
        this.#scheduleFlush();
      }
    }
  }

  removeEventListener(type: EventType, listener: (event: Socket.WebSocketEvent) => void): void {
    const entries = this.#listeners.get(type);
    if (entries === undefined) return;
    this.#listeners.set(
      type,
      entries.filter((entry) => entry.listener !== listener),
    );
  }

  send(data: string | Uint8Array<ArrayBuffer>): void {
    if (this.readyState === Connection.CONNECTING) {
      throw new Error("InvalidStateError: WebSocket is still connecting");
    }
    // Browsers drop writes after close instead of throwing.
    if (this.readyState !== Connection.OPEN) return;
    if (typeof data === "string") {
      this.#sockets.native.sendText(this.#id, data);
    } else {
      this.#sockets.native.sendBinary(this.#id, data);
    }
  }

  close(code = 1000, reason = ""): void {
    if (this.readyState >= Connection.CLOSING) return;
    this.#pendingBuffered = [];
    this.#pendingError = undefined;
    this.readyState = Connection.CLOSING;
    if (this.#pendingClose === undefined) {
      this.#sockets.native.close(this.#id, code, reason);
    } else if (this.#hasListeners("close")) {
      this.#scheduleFlush();
    } else {
      this.readyState = Connection.CLOSED;
    }
  }

  handleOpen(_event: NativeEvents["open"]): void {
    if (this.readyState !== Connection.CONNECTING) return;
    this.readyState = Connection.OPEN;
    this.#dispatch("open", { type: "open" });
  }

  handleMessage(event: NativeEvents["message"]): void {
    if (this.readyState !== Connection.OPEN) return;
    if (
      this.earlyClaimed &&
      !this.#messageListenerEverAttached &&
      !this.#drainedManually &&
      !this.#hasListeners("message")
    ) {
      const data = event.text ?? event.data;
      if (data !== undefined) {
        this.#pendingBuffered.push({ kind: "decoded", data });
      }
      return;
    }
    this.#flushBufferedMessages();
    if (this.readyState !== Connection.OPEN) return;
    this.#dispatch("message", { type: "message", data: event.text ?? event.data });
  }

  handleError(event: NativeEvents["error"]): void {
    if (this.readyState === Connection.CLOSED) return;
    if (this.readyState === Connection.CONNECTING) this.upgradeStatus = event.status;
    if (this.#hasListeners("message")) {
      this.#flushBufferedMessages();
    }
    if (
      this.#pendingBuffered.length > 0 ||
      (this.earlyClaimed && !this.#errorListenerEverAttached && !this.#hasListeners("error"))
    ) {
      this.#pendingError ??= event;
      return;
    }
    this.#dispatch("error", { type: "error", message: event.message });
  }

  handleClose(event: NativeEvents["close"]): void {
    if (this.#closeDispatched) return;
    if (this.#hasListeners("message")) {
      this.#flushBufferedMessages();
    }
    if (this.#pendingBuffered.length > 0) {
      this.#pendingClose ??= event;
      this.#sockets.unregister(this.#id);
      return;
    }
    if (this.#pendingError !== undefined && this.#hasListeners("error")) {
      const pendingError = this.#pendingError;
      this.#pendingError = undefined;
      this.#dispatch("error", { type: "error", message: pendingError.message });
    }
    if (
      this.earlyClaimed &&
      this.readyState !== Connection.CLOSING &&
      !this.#closeListenerEverAttached &&
      !this.#hasListeners("close")
    ) {
      this.#pendingClose ??= event;
      this.readyState = Connection.CLOSED;
      this.#sockets.unregister(this.#id);
      return;
    }
    this.#pendingClose = undefined;
    this.#completeClose(event);
  }

  #hasListeners(type: EventType): boolean {
    const entries = this.#listeners.get(type);
    return entries !== undefined && entries.length > 0;
  }

  #scheduleFlush(): void {
    if (this.#flushScheduled) return;
    this.#flushScheduled = true;
    queueMicrotask(() => {
      this.#flushScheduled = false;
      this.#flushBuffered();
    });
  }

  #flushBufferedMessages(): void {
    if (this.#pendingBuffered.length === 0) return;
    const pending = this.#pendingBuffered;
    this.#pendingBuffered = [];
    for (const entry of pending) {
      if (this.readyState !== Connection.OPEN) break;
      this.#dispatch("message", { type: "message", data: decodePendingEntry(entry) });
    }
  }

  #flushBuffered(): void {
    if (this.#pendingBuffered.length > 0 && this.#hasListeners("message")) {
      this.#flushBufferedMessages();
    }
    if (this.#pendingBuffered.length > 0) return;

    if (this.#pendingError !== undefined && this.#hasListeners("error")) {
      const pendingError = this.#pendingError;
      this.#pendingError = undefined;
      this.#dispatch("error", { type: "error", message: pendingError.message });
    }

    if (this.#pendingClose !== undefined) {
      if (this.#hasListeners("close")) {
        const pendingClose = this.#pendingClose;
        this.#pendingClose = undefined;
        this.#completeClose(pendingClose);
      } else {
        this.readyState = Connection.CLOSED;
        this.#sockets.unregister(this.#id);
      }
    }
  }

  #completeClose(event: NativeEvents["close"]): void {
    if (this.#closeDispatched) return;
    this.#closeDispatched = true;
    this.readyState = Connection.CLOSED;
    this.#sockets.unregister(this.#id);
    this.#dispatch("close", {
      type: "close",
      code: event.code,
      reason: event.reason,
      wasClean: event.wasClean,
    });
  }

  #dispatch(type: EventType, event: Socket.WebSocketEvent & Record<string, unknown>): void {
    const entries = this.#listeners.get(type);
    if (entries === undefined || entries.length === 0) return;
    const snapshot = [...entries];
    this.#listeners.set(
      type,
      entries.filter((entry) => !entry.once),
    );
    for (const entry of snapshot) {
      try {
        entry.listener(event);
      } catch {
        // Isolate failing listeners so remaining handlers still observe socket lifecycle events.
      }
    }
  }
}

/** Routes the module's per-id events to the sockets that own them. Native assigns the ids, so a reload cannot reuse one. */
export class Sockets {
  readonly native: NativeModule;
  readonly #open = new Map<number, Connection>();
  readonly #subscriptions: ReadonlyArray<{ remove(): void }>;
  #earlySettled = false;

  constructor(native: NativeModule) {
    this.native = native;
    this.#subscriptions = [
      native.addListener("open", (event) => this.#open.get(event.id)?.handleOpen(event)),
      native.addListener("message", (event) => this.#open.get(event.id)?.handleMessage(event)),
      native.addListener("error", (event) => this.#open.get(event.id)?.handleError(event)),
      native.addListener("close", (event) => this.#open.get(event.id)?.handleClose(event)),
    ];
  }

  /** Synchronous check so JS can skip redundant work when an early socket matches. */
  hasMatchingEarlySocket(
    url: string,
    protocols: ReadonlyArray<string>,
    authorization: string,
  ): boolean {
    if (this.#earlySettled || this.native.hasMatchingEarlySocket === undefined) return false;
    return this.native.hasMatchingEarlySocket(url, protocols, authorization);
  }

  /** Header sockets try to claim the early socket until it is claimed or closed. */
  claimEarly(
    url: string,
    protocols: ReadonlyArray<string>,
    headers: Readonly<Record<string, string>>,
  ): EarlyConnectionClaim | null {
    if (this.#earlySettled || this.native.claimEarlyConnection === undefined) return null;
    const claim = normalizeClaim(this.native.claimEarlyConnection(url, protocols, headers));
    const status = this.native.earlyConnectionStatus?.();
    if (claim !== null || (status !== undefined && status.outcome !== "pending")) {
      this.#earlySettled = true;
    }
    return claim;
  }

  register(id: number, socket: Connection): void {
    this.#open.set(id, socket);
  }

  unregister(id: number): void {
    this.#open.delete(id);
  }

  dispose(): void {
    for (const subscription of this.#subscriptions) subscription.remove();
    for (const socket of this.#open.values()) {
      socket.close(1001);
      socket.handleClose({ id: 0, code: 1001, reason: "", wasClean: false });
    }
  }
}

export function layerFromModule(native: NativeModule): Layer.Layer<Socket.WebSocketConstructor> {
  return Layer.effect(
    Socket.WebSocketConstructor,
    Effect.map(
      Effect.acquireRelease(
        Effect.sync(() => new Sockets(native)),
        (sockets) => Effect.sync(() => sockets.dispose()),
      ),
      (sockets) => (url, options) =>
        options === undefined || typeof options === "string" || Array.isArray(options)
          ? new Connection(sockets, url, options)
          : new Connection(sockets, url, options.protocols, options.headers),
    ),
  );
}

const native = adaptNativeControlsModule(
  requireOptionalNativeModule<T3NativeControlsWebSocketModule>("T3NativeControls"),
);

export const supportsUpgradeHeaders = native?.connectWithHeaders !== undefined;

export function hasMatchingEarlySocket(
  url: string,
  protocols: ReadonlyArray<string>,
  authorization: string,
): boolean {
  return native?.hasMatchingEarlySocket?.(url, protocols, authorization) === true;
}

export function setLaunchHint(hint: string): void {
  native?.setLaunchHint?.(hint);
}

export function forgetLaunchHint(environmentId: string): void {
  native?.forgetLaunchHint?.(environmentId);
}

export function earlyConnectionStatus(): EarlyConnectionStatus | undefined {
  return native?.earlyConnectionStatus?.();
}

type E2eSocketHandlers = Parameters<E2eWireSocket["listen"]>[0];

/**
 * Direct binary E2E wire socket over iOS `URLSessionWebSocketTask`, bypassing React Native's
 * legacy SocketRocket bridge and per-frame JS base64 encode/decode.
 */
export function makeE2eWireSocketOpener(
  nativeModule: NativeModule,
): ((url: string) => E2eWireSocket) | undefined {
  const connectWithHeaders = nativeModule.connectWithHeaders;
  if (connectWithHeaders === undefined) return undefined;
  const handlers = new Map<number, E2eSocketHandlers>();
  let subscribed = false;
  const ensureSubscribed = () => {
    if (subscribed) return;
    subscribed = true;
    nativeModule.addListener("open", (event) => {
      handlers.get(event.id)?.open();
    });
    nativeModule.addListener("message", (event) => {
      const target = handlers.get(event.id);
      if (target === undefined) return;
      if (event.data instanceof Uint8Array) {
        target.message(event.data);
      } else if (typeof event.text === "string") {
        target.message(event.text);
      } else {
        target.error();
      }
    });
    nativeModule.addListener("error", (event) => {
      handlers.get(event.id)?.error();
    });
    nativeModule.addListener("close", (event) => {
      const target = handlers.get(event.id);
      handlers.delete(event.id);
      target?.close();
    });
  };

  return (url: string): E2eWireSocket => {
    ensureSubscribed();
    const id = connectWithHeaders(url, [], { origin: E2E_PHONE_ORIGIN });
    let closed = false;
    return {
      listen(events) {
        if (!closed) handlers.set(id, events);
        return () => {
          if (handlers.get(id) === events) handlers.delete(id);
        };
      },
      send(bytes) {
        if (!closed) nativeModule.sendBinary(id, bytes);
      },
      close() {
        if (closed) return;
        closed = true;
        handlers.delete(id);
        nativeModule.close(id, 1000, "");
      },
    };
  };
}

export const openE2eWireSocket: ((url: string) => E2eWireSocket) | undefined =
  native === null ? undefined : makeE2eWireSocketOpener(native);

// A dev client built before ws* methods shipped still has SocketRocket.
export const layer: Layer.Layer<Socket.WebSocketConstructor> =
  native === null ? Socket.layerWebSocketConstructorGlobal : layerFromModule(native);
