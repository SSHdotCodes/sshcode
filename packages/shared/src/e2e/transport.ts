import { aesGcmNonce, EMPTY, REKEY_NONCE } from "./constants.ts";
import {
  checkAeadKeyLength,
  disposeAeadKey,
  importOwnedAeadKey,
  KEY_BYTES,
  TAG_BYTES,
  type AeadKey,
  type NoisePrimitives,
} from "./primitives.ts";
import {
  checkPaddedCiphertext,
  decodeRecord,
  encodeRecord,
  MAX_RECORD_BYTES,
  type RecordFrame,
} from "./records.ts";

export const RECORD_LIMIT = 2 ** 32;
export const REKEY_INTERVAL = 2 ** 20;
const MAX_QUEUED_RECORDS = 8;

/**
 * Each direction allows eight queued records in addition to one in flight.
 * Callers must apply backpressure; overflow or any operation failure closes both directions.
 */
export interface NoiseTransport {
  /** Raw Noise payload; use sendRecord for the SSHCode padded layout. */
  readonly send: (plaintext: Uint8Array) => Promise<Uint8Array>;
  readonly receive: (ciphertext: Uint8Array) => Promise<Uint8Array>;
  readonly sendRecord: (record: RecordFrame) => Promise<Uint8Array>;
  readonly receiveRecord: (ciphertext: Uint8Array) => Promise<RecordFrame>;
  readonly close: () => void;
}

interface Direction {
  key: AeadKey | undefined;
  counter: number;
  active: boolean;
  tail: Promise<void>;
  readonly queued: Set<Uint8Array>;
}

function release(state: Direction) {
  const key = state.key;
  state.key = undefined;
  disposeAeadKey(key);
}

function checkCounter(counter: number) {
  if (!Number.isInteger(counter) || counter < 0 || counter > RECORD_LIMIT) {
    throw new Error("Invalid initial Noise counter");
  }
}

/** Only the handshake constructs production transports. Counter overrides are for boundary tests. */
export async function createTransport(
  primitives: NoisePrimitives,
  sendKey: Uint8Array,
  receiveKey: Uint8Array,
  initial = { send: 0, receive: 0 },
): Promise<NoiseTransport> {
  const { send, receive } = initial;
  checkAeadKeyLength(sendKey);
  checkAeadKeyLength(receiveKey);
  checkCounter(send);
  checkCounter(receive);
  const [outgoing, incoming] = await Promise.allSettled([
    importOwnedAeadKey(primitives, Uint8Array.from(sendKey)),
    importOwnedAeadKey(primitives, Uint8Array.from(receiveKey)),
  ]);
  if (outgoing.status !== "fulfilled" || incoming.status !== "fulfilled") {
    if (outgoing.status === "fulfilled") disposeAeadKey(outgoing.value);
    if (incoming.status === "fulfilled") disposeAeadKey(incoming.value);
    throw new Error("Noise transport key import failed");
  }
  if (outgoing.value === incoming.value) {
    disposeAeadKey(outgoing.value);
    throw new Error("Noise transport requires distinct key handles");
  }

  let closed = false;
  const tx: Direction = {
    key: outgoing.value,
    counter: send,
    active: false,
    tail: Promise.resolve(),
    queued: new Set(),
  };
  const rx: Direction = {
    key: incoming.value,
    counter: receive,
    active: false,
    tail: Promise.resolve(),
    queued: new Set(),
  };

  function close() {
    closed = true;
    for (const state of [tx, rx]) {
      for (const input of state.queued) input.fill(0);
      state.queued.clear();
      if (!state.active) release(state);
    }
  }

  async function rekey(key: AeadKey): Promise<AeadKey> {
    const next = await key.seal(aesGcmNonce(REKEY_NONCE), EMPTY, new Uint8Array(KEY_BYTES));
    let importing: Promise<AeadKey>;
    try {
      if (closed || next.length !== KEY_BYTES + TAG_BYTES) throw new Error("Noise rekey failed");
      importing = importOwnedAeadKey(primitives, Uint8Array.from(next.subarray(0, KEY_BYTES)));
    } finally {
      next.fill(0);
    }
    return importing;
  }

  function enqueue<Output>(
    sending: boolean,
    snapshot: () => Uint8Array,
    decode: (output: Uint8Array) => Output,
  ): Promise<Output> {
    const state = sending ? tx : rx;
    function overflow(): Promise<never> {
      close();
      return Promise.reject(
        new Error(`Noise transport ${sending ? "send" : "receive"} queue limit exceeded`),
      );
    }
    let input: Uint8Array;
    try {
      if (closed) throw new Error("Transport closed");
      if (state.queued.size >= MAX_QUEUED_RECORDS) return overflow();
      input = snapshot();
    } catch {
      close();
      return Promise.reject(new Error("Noise transport operation failed"));
    }

    // Frame accessors can re-enter the transport while taking the snapshot.
    if (closed || state.queued.size >= MAX_QUEUED_RECORDS) {
      input.fill(0);
      if (!closed) return overflow();
      return Promise.reject(new Error("Noise transport operation failed"));
    }
    state.queued.add(input);
    const pending = state.tail.then(async () => {
      state.queued.delete(input);
      state.active = true;
      try {
        let key = state.key;
        if (closed || !key || state.counter >= RECORD_LIMIT)
          throw new Error("Transport unavailable");
        if (state.counter !== 0 && state.counter % REKEY_INTERVAL === 0) {
          const next = await rekey(key);
          if (next === key || next === (sending ? rx : tx).key) {
            throw new Error("Noise transport requires distinct key handles");
          }
          state.key = next;
          key.dispose?.();
          key = next;
          if (closed) throw new Error("Transport closed");
        }
        const nonce = aesGcmNonce(state.counter);
        const result = await (sending
          ? key.seal(nonce, EMPTY, input)
          : key.open(nonce, EMPTY, input));
        let returned = false;
        try {
          if (closed) throw new Error("Transport closed");
          const output = decode(result);
          state.counter++;
          returned = output === result;
          return output;
        } finally {
          if (!returned) result.fill(0);
        }
      } catch {
        close();
        throw new Error("Noise transport operation failed");
      } finally {
        input.fill(0);
        state.active = false;
        if (closed) release(state);
      }
    });
    state.tail = pending.then(
      () => {},
      () => {},
    );
    return pending;
  }

  const identity = (bytes: Uint8Array) => bytes;
  function rawSnapshot(input: Uint8Array, sending: boolean) {
    const size = input.length + (sending ? TAG_BYTES : 0);
    if (size < TAG_BYTES || size > MAX_RECORD_BYTES) throw new Error("Invalid record size");
    return Uint8Array.from(input);
  }
  return {
    send: (bytes) => enqueue(true, () => rawSnapshot(bytes, true), identity),
    receive: (bytes) => enqueue(false, () => rawSnapshot(bytes, false), identity),
    sendRecord: (frame) => enqueue(true, () => encodeRecord(frame), identity),
    receiveRecord: (bytes) =>
      enqueue(false, () => Uint8Array.from(checkPaddedCiphertext(bytes)), decodeRecord),
    close,
  };
}
