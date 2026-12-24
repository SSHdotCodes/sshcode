import { copyBytes, TAG_BYTES } from "./primitives.ts";
import {
  checkPaddedCiphertext,
  MAX_RECORD_DATA_BYTES,
  MIN_RECORD_BYTES,
  type RecordFrame,
} from "./records.ts";
import {
  checkRecordFlags,
  closeData,
  creditData,
  decodeJson,
  defaultTextCodec,
  DEFLATE,
  encodeJson,
  EOM,
  FIN,
  isControl,
  isP0,
  isRequestHead,
  isResponseHead,
  Kind,
  LAST_STREAM_ID,
  MessageParts,
  MIN_COMPRESS_BYTES,
  readClose,
  readCredit,
  rpcByteLimit,
  RPC_QUEUE_LIMIT,
  SOCKET_MESSAGE_LIMIT,
  STREAM_INITIAL_CREDIT,
  STREAM_LIMIT,
  STREAM_MAX_CREDIT,
  TEXT,
  validResetReason,
  type ControlMessage,
  type RequestHead,
  type ResetReason,
  type ResponseHead,
  type StreamTextCodec,
} from "./stream-protocol.ts";
import { MAX_SESSION_WINDOW, SessionWindow, type StreamClock } from "./stream-window.ts";
import type { NoiseTransport } from "./transport.ts";

export type {
  ControlMessage,
  HeadersOnWire,
  RequestHead,
  ResetReason,
  ResponseHead,
  StreamTextCodec,
} from "./stream-protocol.ts";
export type { StreamClock } from "./stream-window.ts";

export type StreamSessionClose =
  | "closed"
  | "protocol"
  | "transport"
  | "application"
  | "overloaded"
  | "stalled"
  | "id-exhausted";
export type StreamEnd =
  | { readonly kind: "complete" }
  | { readonly kind: "reset"; readonly reason: ResetReason }
  | { readonly kind: "socket-close"; readonly code: number; readonly reason: string };

export interface EncryptedStream {
  readonly id: number;
  /** Server only. Call once, before writing any response body. */
  readonly respond: (head: ResponseHead, fin?: boolean) => Promise<void>;
  /** HTTP body chunk. May span multiple records; await before supplying the next chunk. */
  readonly writeBody: (bytes: Uint8Array, fin?: boolean) => Promise<void>;
  /** Return credit after reading bytes from a body event. */
  readonly consume: (bytes: number) => void;
  /** An accepted socket only. Await before supplying the next message. */
  readonly writeMessage: (message: string | Uint8Array) => Promise<void>;
  readonly closeSocket: (code: number, reason?: string) => Promise<void>;
  readonly reset: (reason?: ResetReason) => void;
}

export type StreamSessionEvent =
  | { readonly type: "control"; readonly message: ControlMessage }
  | { readonly type: "rpc"; readonly message: string | Uint8Array }
  | {
      readonly type: "request";
      readonly stream: EncryptedStream;
      readonly head: RequestHead;
      readonly fin: boolean;
    }
  | {
      readonly type: "response";
      readonly stream: EncryptedStream;
      readonly head: ResponseHead;
      readonly fin: boolean;
    }
  | {
      readonly type: "body";
      readonly stream: EncryptedStream;
      readonly bytes: Uint8Array;
      readonly fin: boolean;
    }
  | {
      readonly type: "message";
      readonly stream: EncryptedStream;
      readonly message: string | Uint8Array;
      /** Acknowledge once a bounded consumer queue has accepted this message. Idempotent. */
      readonly take: () => void;
    }
  | { readonly type: "stream-end"; readonly stream: EncryptedStream; readonly end: StreamEnd }
  | { readonly type: "session-close"; readonly reason: StreamSessionClose };

interface CommonOptions {
  readonly channel?: boolean;
  /** The session owns this transport exclusively after creation. */
  readonly transport: NoiseTransport;
  readonly clock: StreamClock;
  /** Resolve once the socket accepts bytes into its own buffer. The server's canSendData reflects that buffer. */
  readonly sendCiphertext: (bytes: Uint8Array) => void | Promise<void>;
  /** Keep this synchronous. Use consume() for HTTP pulls and message.take() for accepted socket messages. */
  readonly onEvent: (event: StreamSessionEvent) => void;
  readonly textCodec?: StreamTextCodec;
}

export type StreamSessionOptions = CommonOptions &
  (
    | {
        readonly role: "server";
        /** Gate every record on local socket buffer capacity. Call resumeWrites when it can become true. */
        readonly canSendData?: () => boolean;
      }
    | {
        readonly role: "client";
        /** Adapter must bound the allocation as it inflates and reject invalid raw DEFLATE. */
        readonly inflateRpc?: (compressed: Uint8Array, maxOutputBytes: number) => Uint8Array;
      }
  );

export interface OpenStreamOptions {
  readonly fin?: boolean;
  readonly signal?: AbortSignal;
}

export interface DeflatedRpc {
  readonly uncompressedBytes: number;
  readonly text: boolean;
}

export interface EncryptedStreamSession {
  readonly openStream: (head: RequestHead, options?: OpenStreamOptions) => Promise<EncryptedStream>;
  readonly sendControl: (message: ControlMessage) => Promise<void>;
  /** A server can supply already-compressed bytes together with their original size and type. */
  readonly writeRpc: (message: string | Uint8Array, deflated?: DeflatedRpc) => Promise<void>;
  readonly receiveCiphertext: (ciphertext: Uint8Array) => void;
  readonly resumeWrites: () => void;
  readonly close: () => void;
  readonly stats: () => {
    readonly window: number;
    readonly inFlight: number;
    readonly rpcQueuedBytes: number;
    readonly pendingPlaintextBytes: number;
    readonly openStreams: number;
    readonly pendingOpens: number;
  };
}

type Done = () => void;

function completion<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((pass, fail) => {
    resolve = pass;
    reject = fail;
  });
  return { promise, resolve, reject };
}

type Completion<T> = ReturnType<typeof completion<T>>;

interface Write {
  readonly frame: RecordFrame;
  readonly done?: Completion<void>;
  readonly before?: Done;
  readonly after?: Done;
}

interface Payload {
  readonly data: Uint8Array;
  readonly flags: number;
  readonly done: Completion<void>;
  offset: number;
}

interface RpcPayload {
  readonly chunks: Fifo<Uint8Array>;
  readonly flags: number;
  readonly done: Completion<void>;
  remaining: number;
}

interface StreamState {
  readonly handle: EncryptedStream;
  readonly id: number;
  readonly ws: boolean;
  readonly queue: Write[];
  exposed: boolean;
  localEnding: boolean;
  localDone: boolean;
  remoteDone: boolean;
  status?: number;
  responseSent: boolean;
  txCredit: number;
  rxCredit: number;
  rxTarget: number;
  rxExpanded: boolean;
  bodyStartedAt?: number;
  receivedBytes: number;
  unconsumed: number;
  pendingCredit: number;
  cancelCredit?: Done | undefined;
  socketCompleted: number;
  creditWrite?: Write | undefined;
  bodyWrite?: Write | undefined;
  payload?: Payload | undefined;
  gracefulClose?: Write | undefined;
  message?: MessageParts | undefined;
  cancelIdle?: Done | undefined;
  idleSince?: number | undefined;
  cancelEarlyResponse?: Done;
  cancelAbort?: Done;
  ended?: boolean;
}

interface PendingOpen {
  readonly data: Uint8Array;
  readonly ws: boolean;
  readonly options: OpenStreamOptions;
  readonly done: Completion<EncryptedStream>;
  cancelAbort?: Done;
}

class Fifo<T> {
  #values: (T | undefined)[] = [];
  #head = 0;
  get length() {
    return this.#values.length - this.#head;
  }
  peek(): T | undefined {
    return this.#values[this.#head];
  }
  push(value: T) {
    this.#values.push(value);
  }
  take(): T | undefined {
    const value = this.peek();
    if (value === undefined) return undefined;
    this.#values[this.#head] = undefined;
    this.#head++;
    if (this.#head * 2 >= this.#values.length) {
      this.#values = this.#values.slice(this.#head);
      this.#head = 0;
    }
    return value;
  }
  clear() {
    this.#values = [];
    this.#head = 0;
  }
}

const REQUEST_IDLE_MS = 60_000;
const EARLY_RESPONSE_GRACE_MS = 60_000;
const STREAM_CREDIT_THRESHOLD = 128 * 1024;
const STREAM_CREDIT_WAIT_MS = 10;
const UPLOAD_SAMPLE_BYTES = 1024 * 1024;
const FAST_UPLOAD_BYTES_PER_MS = 2_600; // 21 Mbit/s
// Separate headroom for bounded control bursts while ciphertext is being decrypted.
const MAX_RECEIVE_BYTES = 2 * MAX_SESSION_WINDOW;
const MAX_URGENT_BYTES = 1024 * 1024;
const MAX_SOCKET_RECEIVE_BYTES = 32 * 1024 * 1024;
// Allow one refusal per live slot for races without sustaining a RESET echo.
const MAX_CONSECUTIVE_REFUSALS = STREAM_LIMIT;

function shouldExpandResponseWindow(head: ResponseHead): boolean {
  if (head.z === true && typeof head.ul === "number" && head.ul > STREAM_INITIAL_CREDIT) {
    return true;
  }
  if (!head.h) return false;
  for (const [name, value] of head.h) {
    if (name.toLowerCase() === "content-length" && /^\d{1,15}$/.test(value)) {
      return Number(value) > STREAM_INITIAL_CREDIT;
    }
  }
  return false;
}

function cipherSize(dataLength: number) {
  return Math.ceil((dataLength + 7) / 32) * 32 + TAG_BYTES;
}

function rpcCharge(remainingBytes: number) {
  return Math.max(remainingBytes, MIN_RECORD_BYTES);
}

function frame(kind: number, streamId: number, data: Uint8Array, flags = 0): RecordFrame {
  return { kind, streamId, data, flags };
}

function error(message = "Encrypted stream is closed") {
  return new Error(message);
}

export function createStreamSession(options: StreamSessionOptions): EncryptedStreamSession {
  return new StreamSession(options);
}

class StreamSession implements EncryptedStreamSession {
  readonly #options: StreamSessionOptions;
  readonly #codec: StreamTextCodec;
  readonly #window: SessionWindow;
  readonly #streams = new Map<number, StreamState>();
  readonly #pending: PendingOpen[] = [];
  readonly #urgent = new Fifo<Write>();
  readonly #ingress = new Fifo<Uint8Array>();
  readonly #rpcs = new Fifo<RpcPayload>();
  readonly #rpcAdmissions = new Fifo<Completion<void>>();
  #rpcAdmitting = false;
  #highest = 0;
  #refusals = 0;
  #lastClientDataAt = -Infinity;
  #allocated = 0;
  #rrAfter = 0;
  #ingressBytes = 0;
  #urgentBytes = 0;
  #rpcBytes = 0;
  #socketReceiveBytes = 0;
  #rpcIn: MessageParts | undefined;
  #writing = false;
  #reading = false;
  #sending: Write | undefined;
  #wakeHandoff: Done | undefined;
  #closed = false;

  constructor(options: StreamSessionOptions) {
    this.#options = options;
    this.#codec = options.textCodec ?? defaultTextCodec();
    this.#window = new SessionWindow(
      options.clock,
      () => this.resumeWrites(),
      () => this.#endSession("stalled"),
    );
  }

  stats() {
    let pendingPlaintextBytes =
      this.#rpcBytes + this.#urgentBytes + (this.#sending?.frame.data.length ?? 0);
    for (const stream of this.#streams.values()) {
      for (const write of stream.queue) pendingPlaintextBytes += write.frame.data.length;
      if (stream.payload)
        pendingPlaintextBytes += stream.payload.data.length - stream.payload.offset;
      if (stream.gracefulClose) pendingPlaintextBytes += stream.gracefulClose.frame.data.length;
    }
    return {
      window: this.#window.size,
      inFlight: this.#window.inFlight,
      rpcQueuedBytes: this.#rpcBytes,
      pendingPlaintextBytes,
      openStreams: this.#streams.size,
      pendingOpens: this.#pending.length,
    };
  }

  close = () => {
    this.#endSession("closed");
  };

  openStream(head: RequestHead, options: OpenStreamOptions = {}): Promise<EncryptedStream> {
    if (this.#closed || this.#options.role !== "client") return Promise.reject(error());
    if (options.signal?.aborted) return Promise.reject(error("Encrypted stream open cancelled"));
    if (
      !isRequestHead(head) ||
      (head.ws && options.fin) ||
      (this.#options.channel && this.#allocated !== 0)
    ) {
      return Promise.reject(error("Invalid encrypted stream open"));
    }
    let data: Uint8Array;
    try {
      data = encodeJson(this.#codec, head);
    } catch {
      return Promise.reject(error("Invalid request head"));
    }

    const done = completion<EncryptedStream>();
    const pending: PendingOpen = { data, ws: head.ws, options, done };
    const signal = options.signal;
    if (signal) {
      const abort = () => {
        const index = this.#pending.indexOf(pending);
        if (index < 0) return;
        this.#pending.splice(index, 1);
        pending.cancelAbort?.();
        done.reject(error("Encrypted stream open cancelled"));
      };
      signal.addEventListener("abort", abort);
      pending.cancelAbort = () => signal.removeEventListener("abort", abort);
    }
    this.#pending.push(pending);
    this.#admitOpens();
    return done.promise;
  }

  #admitOpens() {
    while (
      !this.#closed &&
      this.#streams.size < STREAM_LIMIT &&
      this.#pending.length > 0 &&
      this.#allocated < LAST_STREAM_ID
    ) {
      const pending = this.#pending.shift()!;
      pending.cancelAbort?.();
      const id = this.#allocated === 0 ? 1 : this.#allocated + 2;
      this.#allocated = id;
      const stream = this.#newStream(id, pending.ws, false);
      const fin = pending.options.fin === true;
      stream.localEnding = fin;
      stream.queue.push({
        frame: frame(Kind.REQ_HEAD, id, pending.data, fin ? FIN : 0),
        before: () => this.#sentFin(stream, fin),
      });
      const signal = pending.options.signal;
      if (signal) {
        const abort = () => this.#reset(stream, 1);
        signal.addEventListener("abort", abort);
        stream.cancelAbort = () => signal.removeEventListener("abort", abort);
      }
      pending.done.resolve(stream.handle);
      this.resumeWrites();
    }
    if (this.#allocated === LAST_STREAM_ID) {
      for (const pending of this.#pending.splice(0)) {
        pending.cancelAbort?.();
        pending.done.reject(error("Encrypted stream IDs exhausted"));
      }
      if (this.#streams.size === 0 && this.#urgent.length === 0 && !this.#sending) {
        this.#endSession("id-exhausted");
      }
    }
  }

  sendControl(message: ControlMessage): Promise<void> {
    if (this.#closed) return Promise.reject(error());
    if (!isControl(message, this.#options.channel === true, this.#options.role)) {
      return Promise.reject(error("Invalid control message"));
    }
    let data: Uint8Array;
    try {
      data = encodeJson(this.#codec, message);
    } catch {
      return Promise.reject(error("Invalid control message"));
    }
    const done = completion<void>();
    this.#queueUrgent({ frame: frame(Kind.CONTROL, 0, data, FIN), done });
    return done.promise;
  }

  async writeRpc(message: string | Uint8Array, deflated?: DeflatedRpc): Promise<void> {
    if (this.#closed || this.#options.channel) throw error();
    let flags = typeof message === "string" ? TEXT : 0;
    if (deflated) {
      if (
        this.#options.role !== "server" ||
        typeof message === "string" ||
        message.length === 0 ||
        !Number.isInteger(deflated.uncompressedBytes) ||
        deflated.uncompressedBytes < MIN_COMPRESS_BYTES ||
        deflated.uncompressedBytes > rpcByteLimit("server", false)
      ) {
        throw error("Invalid deflated RPC message");
      }
      flags = DEFLATE | (deflated.text ? TEXT : 0);
    }
    const limit = rpcByteLimit(this.#options.role, deflated !== undefined);
    // Encoding can only match or exceed the UTF-16 code unit count.
    if (message.length > limit) throw error("RPC message exceeds size limit");
    if (this.#rpcBytes >= RPC_QUEUE_LIMIT || this.#rpcAdmitting || this.#rpcAdmissions.length > 0) {
      const admission = completion<void>();
      this.#rpcAdmissions.push(admission);
      await admission.promise;
      this.#rpcAdmitting = false;
    }
    if (this.#closed) throw error();
    try {
      const data = typeof message === "string" ? this.#codec.encode(message) : message;
      if (data.length > limit) throw error("RPC message exceeds size limit");
      const chunks = new Fifo<Uint8Array>();
      for (let offset = 0; offset < data.length; offset += MAX_RECORD_DATA_BYTES) {
        chunks.push(copyBytes(data, offset, offset + MAX_RECORD_DATA_BYTES));
      }
      if (chunks.length === 0) chunks.push(new Uint8Array());
      const done = completion<void>();
      this.#rpcs.push({ chunks, flags, done, remaining: data.length });
      this.#rpcBytes += rpcCharge(data.length);
      this.resumeWrites();
      return done.promise;
    } finally {
      this.#admitRpc();
    }
  }

  #admitRpc() {
    if (this.#rpcAdmitting || this.#rpcBytes >= RPC_QUEUE_LIMIT) return;
    const admission = this.#rpcAdmissions.take();
    if (!admission) return;
    this.#rpcAdmitting = true;
    admission.resolve();
  }

  receiveCiphertext = (ciphertext: Uint8Array): void => {
    if (this.#closed) return;
    try {
      checkPaddedCiphertext(ciphertext);
    } catch {
      this.#endSession("protocol");
      return;
    }
    if (this.#ingressBytes + ciphertext.length > MAX_RECEIVE_BYTES) {
      this.#endSession("overloaded");
      return;
    }
    this.#ingress.push(copyBytes(ciphertext));
    this.#ingressBytes += ciphertext.length;
    if (this.#reading) return;
    this.#reading = true;
    void this.#readLoop();
  };

  async #readLoop() {
    try {
      while (!this.#closed) {
        const bytes = this.#ingress.take();
        if (!bytes) return;
        let record: RecordFrame;
        try {
          record = await this.#options.transport.receiveRecord(bytes);
        } catch {
          this.#endSession("transport");
          return;
        }
        if (this.#closed) return;
        this.#ingressBytes -= bytes.length;
        this.#receiveRecord(record);
        if (!this.#closed && !isP0(record.kind)) this.#window.received(bytes.length);
      }
    } catch {
      this.#endSession("protocol");
    } finally {
      this.#reading = false;
    }
  }

  #receiveRecord(record: RecordFrame) {
    const { kind, flags, streamId: id, data } = record;
    const sender = this.#options.role === "server" ? "client" : "server";
    checkRecordFlags(record, sender);
    if (sender === "client" && data.length > 0 && (kind === Kind.RPC || kind === Kind.BODY)) {
      this.#lastClientDataAt = this.#window.now();
    }
    if (kind === Kind.CONTROL) {
      const message = decodeJson(this.#codec, data);
      if (!isControl(message, this.#options.channel === true, sender))
        throw error("Invalid control");
      this.#emit({ type: "control", message });
      return;
    }
    if (kind === Kind.RPC) {
      if (this.#options.channel) throw error("RPC on channel");
      this.#receiveRpc(flags, data, sender);
      return;
    }
    if (id === 0 && kind === Kind.CREDIT) {
      if (!this.#window.acknowledge(readCredit(data))) throw error("Invalid session credit");
      return;
    }
    if (id < 1 || id > LAST_STREAM_ID || id % 2 === 0) throw error("Invalid stream id");
    if (kind === Kind.REQ_HEAD) {
      this.#receiveOpen(id, flags, data);
      return;
    }
    const stream = this.#streams.get(id);
    // Locally allocated IDs are not known to the peer before the head is sent.
    if (id > this.#highest || (stream && !stream.exposed)) throw error("Unopened stream id");
    if (!stream) return;
    switch (kind) {
      case Kind.RES_HEAD:
        this.#receiveResponse(stream, flags, data);
        break;
      case Kind.BODY:
        this.#receiveBody(stream, flags, data);
        break;
      case Kind.CREDIT:
        this.#receiveCredit(stream, data);
        break;
      case Kind.RESET: {
        const reason = data[0] ?? 0;
        if (data.length !== 1 || !validResetReason(reason)) this.#reset(stream, 3);
        else this.#retire(stream, { kind: "reset", reason });
        break;
      }
      case Kind.WS_CLOSE: {
        if (!this.#socketAccepted(stream)) {
          this.#reset(stream, 3);
          break;
        }
        let close: ReturnType<typeof readClose>;
        try {
          close = readClose(this.#codec, data);
        } catch {
          this.#reset(stream, 3);
          break;
        }
        this.#retire(stream, { kind: "socket-close", ...close });
        break;
      }
    }
  }

  #receiveRpc(flags: number, data: Uint8Array, sender: "server" | "client") {
    const type = flags & (TEXT | DEFLATE);
    const compressed = (type & DEFLATE) !== 0;
    const final = (flags & FIN) !== 0;
    let bytes = data;
    if (this.#rpcIn || !final) {
      const parts = (this.#rpcIn ??= new MessageParts(type));
      if (parts.flags !== type || !parts.append(data, rpcByteLimit(sender, compressed))) {
        throw error("Invalid RPC fragments");
      }
      if (!final) return;
      this.#rpcIn = undefined;
      bytes = parts.take();
    }
    if (compressed) {
      const inflate = this.#options.role === "client" ? this.#options.inflateRpc : undefined;
      const maxOutput = rpcByteLimit("server", false);
      if (!inflate || bytes.length === 0) throw error("RPC inflate unavailable");
      bytes = inflate(bytes, maxOutput);
      if (bytes.length < MIN_COMPRESS_BYTES || bytes.length > maxOutput)
        throw error("Invalid inflated RPC size");
    }
    this.#emit({ type: "rpc", message: (type & TEXT) !== 0 ? this.#codec.decode(bytes) : bytes });
  }

  #receiveOpen(id: number, flags: number, data: Uint8Array) {
    if (
      this.#options.role !== "server" ||
      id <= this.#highest ||
      (this.#options.channel && (this.#highest !== 0 || id !== 1))
    )
      throw error("Invalid REQ_HEAD id or direction");
    this.#highest = id;
    if (this.#streams.size >= STREAM_LIMIT) {
      this.#refuseOpen(id, 2);
      return;
    }
    const fin = (flags & FIN) !== 0;
    let head: unknown;
    try {
      head = decodeJson(this.#codec, data);
    } catch {
      this.#refuseOpen(id, 3);
      return;
    }
    if (!isRequestHead(head) || (fin && head.ws)) {
      this.#refuseOpen(id, 3);
      return;
    }
    this.#refusals = 0;
    const stream = this.#newStream(id, head.ws, true);
    stream.remoteDone = fin;
    this.#updateIdle(stream);
    this.#emit({ type: "request", stream: stream.handle, head, fin });
  }

  #refuseOpen(id: number, reason: 2 | 3) {
    if (++this.#refusals >= MAX_CONSECUTIVE_REFUSALS) this.#endSession("overloaded");
    else this.#queueReset(id, reason);
  }

  #receiveResponse(stream: StreamState, flags: number, data: Uint8Array) {
    if (this.#options.role !== "client" || stream.status !== undefined) {
      this.#reset(stream, 3);
      return;
    }
    const fin = (flags & FIN) !== 0;
    let head: unknown;
    try {
      head = decodeJson(this.#codec, data);
    } catch {
      this.#reset(stream, 3);
      return;
    }
    if (!isResponseHead(head) || (head.s === 101 && (!stream.ws || fin))) {
      this.#reset(stream, 3);
      return;
    }
    stream.status = head.s;
    stream.responseSent = true;
    if (fin) this.#markRemoteFin(stream);
    else if (!stream.ws && shouldExpandResponseWindow(head)) {
      this.#expandRxWindow(stream);
    }
    this.#emit({ type: "response", stream: stream.handle, head, fin });
    if (fin) this.#finishRemote(stream);
  }

  #receiveBody(stream: StreamState, flags: number, bytes: Uint8Array) {
    const { role } = this.#options;
    const fin = (flags & FIN) !== 0;
    const socket = this.#socketAccepted(stream);
    const upload = role === "server";
    if (
      stream.remoteDone ||
      (!upload && !stream.responseSent) ||
      (stream.ws && upload && !socket && !stream.localDone) ||
      (socket ? fin : (flags & (TEXT | EOM)) !== 0)
    ) {
      this.#reset(stream, 3);
      return;
    }
    if (bytes.length > stream.rxCredit) {
      this.#reset(stream, 4);
      return;
    }
    stream.rxCredit -= bytes.length;
    stream.receivedBytes += bytes.length;
    if (fin) this.#markRemoteFin(stream);
    else if (
      !stream.ws &&
      !stream.rxExpanded &&
      (upload ? this.#outrunsUploadWindow(stream) : stream.receivedBytes >= STREAM_CREDIT_THRESHOLD)
    ) {
      this.#expandRxWindow(stream);
    }
    this.#updateIdle(stream);
    if (upload && stream.localDone) {
      if (fin) this.#finishRemote(stream);
      return;
    }
    stream.unconsumed += bytes.length;
    if (socket) {
      this.#receiveMessage(stream, flags, bytes);
      return;
    }
    this.#emit({ type: "body", stream: stream.handle, bytes, fin });
    if (fin) this.#finishRemote(stream);
  }

  #receiveMessage(stream: StreamState, flags: number, bytes: Uint8Array) {
    const text = flags & TEXT;
    const final = (flags & EOM) !== 0;
    let parts = stream.message;
    if (parts && parts.flags !== text) {
      this.#reset(stream, 3);
      return;
    }
    if (this.#socketReceiveBytes + bytes.length > MAX_SOCKET_RECEIVE_BYTES) {
      this.#endOversizeSocket(stream);
      return;
    }
    if (parts || !final) {
      parts = stream.message ??= new MessageParts(text);
      if (!parts.append(bytes, SOCKET_MESSAGE_LIMIT)) {
        this.#endOversizeSocket(stream);
        return;
      }
    }
    this.#socketReceiveBytes += bytes.length;
    if (!final) {
      this.#grantSocketCredit(stream);
      return;
    }
    const data = parts?.take() ?? bytes;
    stream.message = undefined;
    const size = data.length;
    stream.socketCompleted += size;
    let output: string | Uint8Array;
    try {
      output = text ? this.#codec.decode(data) : data;
    } catch {
      this.#reset(stream, 3);
      return;
    }
    this.#grantSocketCredit(stream);
    let taken = false;
    this.#emit({
      type: "message",
      stream: stream.handle,
      message: output,
      take: () => {
        if (taken || stream.ended) return;
        taken = true;
        stream.socketCompleted -= size;
        this.#socketReceiveBytes -= size;
        this.#grantSocketCredit(stream);
      },
    });
  }

  #grantSocketCredit(stream: StreamState) {
    if (stream.socketCompleted < STREAM_INITIAL_CREDIT) {
      this.#consume(stream, stream.unconsumed);
    } else if (stream.creditWrite || stream.pendingCredit > 0) {
      // Revoke credit still queued in plaintext. A selected record keeps its nonce.
      if (stream.creditWrite) stream.unconsumed += readCredit(stream.creditWrite.frame.data);
      stream.unconsumed += stream.pendingCredit;
      this.#dropUnsentCredit(stream);
    }
  }

  #receiveCredit(stream: StreamState, data: Uint8Array) {
    if (stream.localDone) return;
    const increment = readCredit(data);
    if (
      increment < 1 ||
      increment > STREAM_MAX_CREDIT ||
      stream.txCredit + increment > STREAM_MAX_CREDIT
    ) {
      this.#reset(stream, 4);
      return;
    }
    stream.txCredit += increment;
    this.#stageBody(stream);
    this.resumeWrites();
  }

  #newStream(id: number, ws: boolean, exposed: boolean): StreamState {
    const handle: EncryptedStream = {
      id,
      respond: (head, fin) => this.#respond(stream, head, fin === true),
      writeBody: (bytes, fin) => this.#writeBody(stream, bytes, fin === true),
      consume: (bytes) => {
        if (this.#socketAccepted(stream))
          throw error("Acknowledge socket messages with message.take()");
        this.#consume(stream, bytes);
      },
      writeMessage: (message) => this.#writeMessage(stream, message),
      closeSocket: (code, reason = "") => this.#closeSocket(stream, code, reason),
      reset: (reason = 1) => {
        if (!validResetReason(reason)) throw error("Invalid reset reason");
        const sending = this.#sending?.frame;
        const committedResponseFin = sending?.streamId === id && (sending.flags & FIN) !== 0;
        if (this.#options.role !== "server" || (!stream.localDone && !committedResponseFin)) {
          this.#reset(stream, reason);
        }
      },
    };
    const stream: StreamState = {
      id,
      handle,
      ws,
      exposed,
      queue: [],
      localEnding: false,
      localDone: false,
      remoteDone: false,
      responseSent: false,
      txCredit: STREAM_INITIAL_CREDIT,
      rxCredit: STREAM_INITIAL_CREDIT,
      rxTarget: STREAM_INITIAL_CREDIT,
      rxExpanded: false,
      receivedBytes: 0,
      unconsumed: 0,
      pendingCredit: 0,
      socketCompleted: 0,
    };
    this.#streams.set(id, stream);
    return stream;
  }

  #respond(stream: StreamState, head: ResponseHead, fin: boolean): Promise<void> {
    if (
      stream.ended ||
      this.#options.role !== "server" ||
      stream.status !== undefined ||
      !isResponseHead(head) ||
      (head.s === 101 && (!stream.ws || fin))
    ) {
      return Promise.reject(error("Invalid response head"));
    }
    let data: Uint8Array;
    try {
      data = encodeJson(this.#codec, head);
    } catch {
      return Promise.reject(error("Invalid response head"));
    }
    stream.status = head.s;
    stream.localEnding = fin;
    const done = completion<void>();
    stream.queue.push({
      frame: frame(Kind.RES_HEAD, stream.id, data, fin ? FIN : 0),
      done,
      before: () => {
        stream.responseSent = true;
        this.#sentFin(stream, fin);
      },
    });
    this.resumeWrites();
    return done.promise;
  }

  #writeBody(stream: StreamState, bytes: Uint8Array, fin: boolean): Promise<void> {
    const server = this.#options.role === "server";
    if (
      stream.ended ||
      stream.localEnding ||
      stream.payload ||
      stream.bodyWrite ||
      bytes.length > SOCKET_MESSAGE_LIMIT ||
      (server ? stream.status === undefined || stream.status === 101 : stream.ws)
    ) {
      return Promise.reject(error("Invalid or overlapping HTTP body write"));
    }
    stream.localEnding = fin;
    return this.#queuePayload(stream, copyBytes(bytes), fin ? FIN : 0);
  }

  #writeMessage(stream: StreamState, message: string | Uint8Array): Promise<void> {
    if (
      stream.ended ||
      stream.localEnding ||
      stream.payload ||
      stream.bodyWrite ||
      !this.#socketAccepted(stream)
    ) {
      return Promise.reject(error("Invalid or overlapping socket message write"));
    }
    if (message.length > SOCKET_MESSAGE_LIMIT) {
      this.#endOversizeSocket(stream);
      return Promise.reject(error("Socket message exceeds size limit"));
    }
    const bytes = typeof message === "string" ? this.#codec.encode(message) : copyBytes(message);
    if (bytes.length > SOCKET_MESSAGE_LIMIT) {
      this.#endOversizeSocket(stream);
      return Promise.reject(error("Socket message exceeds size limit"));
    }
    return this.#queuePayload(stream, bytes, EOM | (typeof message === "string" ? TEXT : 0));
  }

  #queuePayload(stream: StreamState, data: Uint8Array, flags: number) {
    const done = completion<void>();
    stream.payload = { data, flags, done, offset: 0 };
    this.#stageBody(stream);
    this.resumeWrites();
    return done.promise;
  }

  #closeSocket(stream: StreamState, code: number, reason: string): Promise<void> {
    if (stream.ended || stream.localEnding || !this.#socketAccepted(stream)) {
      return Promise.reject(error("Socket stream is not open"));
    }
    let data: Uint8Array;
    try {
      data = closeData(this.#codec, code, reason);
    } catch {
      return Promise.reject(error("Invalid socket close"));
    }
    const done = completion<void>();
    stream.localEnding = true;
    const end = { kind: "socket-close", code, reason } as const;
    stream.gracefulClose = {
      frame: frame(Kind.WS_CLOSE, stream.id, data),
      done,
      before: () => this.#retire(stream, end, false),
      after: () => this.#emit({ type: "stream-end", stream: stream.handle, end }),
    };
    this.resumeWrites();
    return done.promise;
  }

  #endOversizeSocket(stream: StreamState) {
    const end = { kind: "socket-close", code: 1009, reason: "" } as const;
    this.#queueUrgent({
      frame: frame(Kind.WS_CLOSE, stream.id, closeData(this.#codec, 1009, "")),
      after: () => this.#emit({ type: "stream-end", stream: stream.handle, end }),
    });
    this.#retire(stream, end, false);
  }

  #socketAccepted(stream: StreamState) {
    return stream.ws && stream.status === 101 && stream.responseSent;
  }

  /**
   * The starting window caps an upload at 256 KiB per round trip, about 25 Mbit at 80 ms. One that
   * runs near that has a faster link than the window lets it use. A slower one fills its link
   * already, and a wider window would only make messages queue behind it.
   */
  #outrunsUploadWindow(stream: StreamState) {
    const now = this.#window.now();
    const started = (stream.bodyStartedAt ??= now);
    return (
      stream.receivedBytes >= UPLOAD_SAMPLE_BYTES &&
      stream.receivedBytes >= (now - started) * FAST_UPLOAD_BYTES_PER_MS
    );
  }

  #expandRxWindow(stream: StreamState) {
    if (stream.rxExpanded || stream.ended || stream.remoteDone) return;
    stream.rxExpanded = true;
    const extra = STREAM_MAX_CREDIT - stream.rxTarget;
    if (extra <= 0) return;
    stream.rxTarget = STREAM_MAX_CREDIT;
    this.#queueStreamCredit(stream, extra);
  }

  #queueStreamCredit(stream: StreamState, count: number) {
    if (count <= 0) return;
    if (stream.creditWrite) {
      const data = stream.creditWrite.frame.data;
      new DataView(data.buffer, data.byteOffset, 4).setUint32(0, readCredit(data) + count);
    } else {
      const data = creditData(count);
      const write: Write = {
        frame: frame(Kind.CREDIT, stream.id, data),
        before: () => {
          stream.rxCredit += readCredit(data);
          this.#updateIdle(stream);
        },
      };
      stream.creditWrite = write;
      stream.queue.push(write);
    }
    this.resumeWrites();
  }

  #flushPendingCredit(stream: StreamState) {
    stream.cancelCredit?.();
    stream.cancelCredit = undefined;
    if (
      stream.ended ||
      stream.remoteDone ||
      (this.#options.role === "server" && stream.localDone)
    ) {
      stream.pendingCredit = 0;
      return;
    }
    const count = stream.pendingCredit;
    if (count <= 0) return;
    stream.pendingCredit = 0;
    this.#queueStreamCredit(stream, count);
  }

  #consume(stream: StreamState, count: number) {
    if (!Number.isInteger(count) || count < 0) throw error("Invalid consumed byte count");
    if (stream.ended || stream.remoteDone || (this.#options.role === "server" && stream.localDone))
      return;
    // Keep credit moving while the final outbound message is draining. Once
    // close is eligible, later inbound BODY must not keep moving it back.
    if (stream.ws && stream.localEnding && !stream.payload && !stream.bodyWrite) return;
    if (count > stream.unconsumed) throw error("Cannot grant credit for unread bytes");
    if (count === 0) return;
    stream.unconsumed -= count;
    stream.pendingCredit += count;
    const threshold = Math.min(STREAM_CREDIT_THRESHOLD, Math.floor(stream.rxTarget / 2));
    if (
      stream.ws ||
      stream.pendingCredit >= threshold ||
      stream.rxCredit <= Math.floor(stream.rxTarget / 2)
    ) {
      this.#flushPendingCredit(stream);
    } else if (!stream.cancelCredit) {
      stream.cancelCredit = this.#options.clock.schedule(STREAM_CREDIT_WAIT_MS, () => {
        this.#flushPendingCredit(stream);
      });
    }
  }

  #updateIdle(stream: StreamState) {
    if (this.#options.role !== "server" || stream.ws) return;
    if (stream.ended || stream.remoteDone || stream.localDone || stream.rxCredit === 0) {
      stream.cancelIdle?.();
      stream.cancelIdle = undefined;
      stream.idleSince = undefined;
      return;
    }
    if (stream.cancelIdle) return;
    const since = (stream.idleSince ??= this.#window.now());
    const expiresAt = () => Math.max(since, this.#lastClientDataAt) + REQUEST_IDLE_MS;
    stream.cancelIdle = this.#options.clock.schedule(
      Math.max(0, expiresAt() - this.#window.now()),
      () => {
        stream.cancelIdle = undefined;
        if (this.#window.now() >= expiresAt()) this.#reset(stream, 6);
        else this.#updateIdle(stream);
      },
    );
  }

  #markRemoteFin(stream: StreamState) {
    stream.remoteDone = true;
    this.#dropUnsentCredit(stream);
    this.#updateIdle(stream);
  }

  #sentFin(stream: StreamState, fin: boolean) {
    if (!fin || stream.ended) return;
    stream.localDone = true;
    if (this.#options.role === "server") {
      this.#dropUnsentCredit(stream);
      if (!stream.remoteDone) {
        stream.cancelEarlyResponse = this.#options.clock.schedule(EARLY_RESPONSE_GRACE_MS, () => {
          this.#retire(stream, { kind: "complete" });
        });
      }
    }
    this.#updateIdle(stream);
  }

  #dropUnsentCredit(stream: StreamState) {
    stream.cancelCredit?.();
    stream.cancelCredit = undefined;
    stream.pendingCredit = 0;
    if (stream.creditWrite) {
      stream.queue.splice(stream.queue.indexOf(stream.creditWrite), 1);
      stream.creditWrite = undefined;
    }
  }

  #finishRemote(stream: StreamState) {
    if (stream.ended) return;
    if (!stream.localDone && this.#options.role === "server") return;
    if (!stream.localDone) this.#queueReset(stream.id, 1);
    this.#retire(stream, { kind: "complete" });
  }

  #queueReset(id: number, reason: ResetReason) {
    this.#queueUrgent({ frame: frame(Kind.RESET, id, Uint8Array.of(reason)) });
  }

  #reset(stream: StreamState, reason: ResetReason) {
    if (stream.ended) return;
    if (stream.exposed || this.#sending?.frame.streamId === stream.id)
      this.#queueReset(stream.id, reason);
    this.#retire(stream, { kind: "reset", reason });
  }

  #discardStream(stream: StreamState) {
    stream.ended = true;
    stream.cancelIdle?.();
    stream.cancelEarlyResponse?.();
    stream.cancelAbort?.();
    stream.cancelCredit?.();
    stream.cancelCredit = undefined;
    stream.pendingCredit = 0;
    stream.payload?.done.reject(error());
    stream.payload = undefined;
    stream.bodyWrite = undefined;
    this.#socketReceiveBytes -= (stream.message?.size ?? 0) + stream.socketCompleted;
    stream.message = undefined;
    stream.socketCompleted = 0;
    for (const write of stream.queue) write.done?.reject(error());
    stream.queue.length = 0;
    stream.creditWrite = undefined;
    stream.gracefulClose?.done?.reject(error());
    stream.gracefulClose = undefined;
  }

  #retire(stream: StreamState, end: StreamEnd, notify = true) {
    if (stream.ended) return;
    this.#discardStream(stream);
    this.#streams.delete(stream.id);
    if (notify) this.#emit({ type: "stream-end", stream: stream.handle, end });
    this.#admitOpens();
  }

  #queueUrgent(write: Write) {
    if (
      this.#closed ||
      this.#urgentBytes + cipherSize(write.frame.data.length) > MAX_URGENT_BYTES
    ) {
      write.done?.reject(error());
      this.#endSession("overloaded");
      return;
    }
    this.#urgent.push(write);
    this.#urgentBytes += cipherSize(write.frame.data.length);
    this.resumeWrites();
  }

  resumeWrites = () => {
    this.#wakeHandoff?.();
    if (this.#closed || this.#writing) return;
    this.#writing = true;
    void Promise.resolve().then(() => this.#writeLoop());
  };

  async #writeLoop() {
    try {
      while (!this.#closed) {
        const write = this.#nextWrite();
        if (!write) return;
        this.#sending = write;
        const { frame: record } = write;
        const ciphertext = await this.#options.transport.sendRecord(record);
        if (ciphertext.length !== cipherSize(record.data.length))
          throw error("Invalid ciphertext size");
        const counted = !isP0(record.kind);
        // The local buffer can fill while sealing. Keep the selected record
        // until handoff, since its nonce has already been used.
        while (!this.#closed && !this.#socketWritable()) {
          await new Promise<void>((resolve) => {
            this.#wakeHandoff = resolve;
          });
          this.#wakeHandoff = undefined;
        }
        if (this.#closed) return;
        const stream = this.#streams.get(record.streamId);
        if (record.kind === Kind.REQ_HEAD) {
          this.#highest = record.streamId;
          if (stream) stream.exposed = true;
        }
        if (counted) this.#window.sent(ciphertext.length);
        write.before?.();
        if (this.#closed) return;
        const sending = this.#options.sendCiphertext(ciphertext);
        // Peer traffic can arrive before the local socket's send callback.
        const completed = stream && stream.localDone && stream.remoteDone && !stream.ended;
        if (completed) this.#retire(stream, { kind: "complete" }, false);
        await sending;
        if (this.#closed) return;
        this.#sending = undefined;
        write.done?.resolve();
        write.after?.();
        if (completed)
          this.#emit({ type: "stream-end", stream: stream.handle, end: { kind: "complete" } });
        if (this.#allocated === LAST_STREAM_ID) this.#admitOpens();
      }
    } catch {
      this.#endSession("transport");
    } finally {
      this.#writing = false;
    }
  }

  #socketWritable(): boolean {
    return this.#options.role !== "server" || this.#options.canSendData?.() !== false;
  }

  #nextWrite(): Write | undefined {
    if (!this.#socketWritable()) return undefined;
    const ack = this.#window.takeAck();
    if (ack > 0) return { frame: frame(Kind.CREDIT, 0, creditData(ack)) };
    const urgent = this.#urgent.take();
    if (urgent) {
      this.#urgentBytes -= cipherSize(urgent.frame.data.length);
      return urgent;
    }
    for (const stream of this.#streams.values()) {
      const first = stream.queue[0];
      if (first && isP0(first.frame.kind)) return this.#takeStreamFrame(stream);
      if (!first && !stream.payload && stream.gracefulClose) {
        const close = stream.gracefulClose;
        stream.gracefulClose = undefined;
        return close;
      }
    }
    for (const stream of this.#streams.values()) {
      const first = stream.queue[0];
      if (first && (first.frame.kind === Kind.REQ_HEAD || first.frame.kind === Kind.RES_HEAD)) {
        if (!this.#window.permits(cipherSize(first.frame.data.length))) return undefined;
        return this.#takeStreamFrame(stream);
      }
    }
    const rpc = this.#rpcs.peek();
    if (rpc) {
      const data = rpc.chunks.peek()!;
      if (!this.#window.permits(cipherSize(data.length))) return undefined;
      rpc.chunks.take();
      const last = rpc.chunks.length === 0;
      this.#rpcBytes -=
        rpcCharge(rpc.remaining) - (last ? 0 : rpcCharge(rpc.remaining - data.length));
      rpc.remaining -= data.length;
      if (last) this.#rpcs.take();
      this.#admitRpc();
      return {
        frame: frame(Kind.RPC, 0, data, rpc.flags | (last ? FIN : 0)),
        ...(last && { done: rpc.done }),
      };
    }
    // Only the head of each stream is eligible. BODY contenders rotate by stream ID.
    const streams = [...this.#streams.values()];
    const previous = streams.findIndex((stream) => stream.id > this.#rrAfter);
    const start = previous === -1 ? 0 : previous;
    for (let index = 0; index < streams.length; index++) {
      const stream = streams[(start + index) % streams.length]!;
      const body = stream.queue[0];
      if (body?.frame.kind !== Kind.BODY) continue;
      if (!this.#window.permits(cipherSize(body.frame.data.length))) return undefined;
      this.#rrAfter = stream.id;
      return this.#takeStreamFrame(stream);
    }
    return undefined;
  }

  #stageBody(stream: StreamState) {
    const payload = stream.payload;
    if (!payload || stream.bodyWrite) return;
    const remaining = payload.data.length - payload.offset;
    const size = Math.min(remaining, stream.txCredit, MAX_RECORD_DATA_BYTES);
    // Never order a credit-starved BODY ahead of CREDIT going the other way.
    if (size === 0 && remaining > 0) return;
    const end = payload.offset + size;
    const last = end === payload.data.length;
    const flags = last ? payload.flags : payload.flags & TEXT;
    const data = payload.data.subarray(payload.offset, end);
    payload.offset = end;
    if (last) stream.payload = undefined;
    const body: Write = {
      frame: frame(Kind.BODY, stream.id, data, flags),
      ...(last && { done: payload.done }),
      before: () => {
        stream.txCredit -= size;
        this.#sentFin(stream, (flags & FIN) !== 0);
      },
      after: () => {
        stream.bodyWrite = undefined;
        this.#stageBody(stream);
      },
    };
    stream.bodyWrite = body;
    stream.queue.push(body);
  }

  #takeStreamFrame(stream: StreamState) {
    const write = stream.queue.shift()!;
    if (write === stream.creditWrite) stream.creditWrite = undefined;
    return write;
  }

  #emit(event: StreamSessionEvent) {
    try {
      this.#options.onEvent(event);
    } catch {
      this.#endSession("application");
    }
  }

  #endSession(reason: StreamSessionClose) {
    if (this.#closed) return;
    this.#closed = true;
    this.#wakeHandoff?.();
    this.#options.transport.close();
    this.#window.close();
    this.#sending?.done?.reject(error());
    this.#sending = undefined;
    for (const stream of this.#streams.values()) this.#discardStream(stream);
    this.#streams.clear();
    for (const pending of this.#pending.splice(0)) {
      pending.cancelAbort?.();
      pending.done.reject(error());
    }
    for (let write = this.#urgent.take(); write; write = this.#urgent.take())
      write.done?.reject(error());
    for (let rpc = this.#rpcs.take(); rpc; rpc = this.#rpcs.take()) rpc.done.reject(error());
    for (
      let admission = this.#rpcAdmissions.take();
      admission;
      admission = this.#rpcAdmissions.take()
    ) {
      admission.reject(error());
    }
    this.#rpcIn = undefined;
    this.#ingress.clear();
    this.#ingressBytes = 0;
    this.#urgentBytes = 0;
    this.#rpcBytes = 0;
    this.#emit({ type: "session-close", reason });
  }
}
