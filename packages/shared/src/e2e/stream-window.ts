import { MIN_RECORD_BYTES } from "./records.ts";

export interface StreamClock {
  /** Monotonic time in milliseconds. A server clock must use elapsed time, not wall-clock time. */
  readonly now: () => number;
  /** Schedule asynchronously and return an idempotent cancellation function. */
  readonly schedule: (delayMs: number, run: () => void) => () => void;
}

const MIN_WINDOW = 64 * 1024;
export const INITIAL_SESSION_WINDOW = 512 * 1024;
export const MAX_SESSION_WINDOW = 4 * 1024 * 1024;
const MAX_SESSION_CREDIT = 2 ** 24;
/** Threshold for immediate session CREDIT return; strictly below RN 464's 7-record 128 KiB initial burst. */
export const SESSION_CREDIT_THRESHOLD = 96 * 1024;
/** Cumulative credit from a peer that resets the 30 s stall deadline (matches older 16 KiB peers). */
const STALL_CREDIT_THRESHOLD = 16 * 1024;
const ACK_WAIT = 10;
const STALL_WAIT = 30_000;
const CONTROL_INTERVAL = 100;
const BASE_AGE = 30_000;
// A partial acknowledgement can leave one outstanding record with fewer than 48 bytes.
const MAX_FLIGHTS = Math.floor(MAX_SESSION_WINDOW / MIN_RECORD_BYTES) + 1;

interface Flight {
  left: number;
  readonly sentAt: number;
}

interface Sample {
  readonly ms: number;
  readonly delay: number;
}

/** Tracks only P1–P3 ciphertext bytes, including record padding and tags. */
export class SessionWindow {
  readonly #clock: StreamClock;
  readonly #wake: () => void;
  readonly #stall: () => void;
  #lastNow: number;
  #size = INITIAL_SESSION_WINDOW;
  #inFlight = 0;
  #unacked = 0;
  #ackDue = false;
  #full = false;
  #flights: (Flight | undefined)[] = [];
  #flightHead = 0;
  #flightCount = 0;
  #minima: Sample[] = [];
  #minHead = 0;
  #samples: number[] = [];
  #saturated = false;
  #cancelAck: (() => void) | undefined;
  #cancelStall: (() => void) | undefined;
  #stallCredited = 0;
  #cancelControl: (() => void) | undefined;

  constructor(clock: StreamClock, wake: () => void, stall: () => void) {
    this.#clock = clock;
    this.#wake = wake;
    this.#stall = stall;
    this.#lastNow = clock.now();
  }

  now(): number {
    // A backwards reading contributes zero elapsed time.
    this.#lastNow = Math.max(this.#lastNow, this.#clock.now());
    return this.#lastNow;
  }

  get size() {
    return this.#size;
  }
  get inFlight() {
    return this.#inFlight;
  }

  permits(length: number): boolean {
    if (this.#inFlight + length <= this.#size) return true;
    this.#full = true;
    this.#startInterval();
    return false;
  }

  sent(length: number): void {
    if (this.#inFlight === 0) this.#armStall();
    this.#inFlight += length;
    if (this.#flightCount === this.#flights.length) this.#expandRing();
    const tail = (this.#flightHead + this.#flightCount) % this.#flights.length;
    this.#flights[tail] = { left: length, sentAt: this.now() };
    this.#flightCount++;
    if (this.#inFlight === this.#size) {
      this.#full = true;
      this.#startInterval();
    }
  }

  acknowledge(increment: number): boolean {
    if (increment < 1 || increment > MAX_SESSION_CREDIT || increment > this.#inFlight) return false;
    this.#inFlight -= increment;
    this.#stallCredited += increment;
    // Require 16 KiB of cumulative credit, or all outstanding bytes if fewer.
    if (this.#inFlight === 0 || this.#stallCredited >= STALL_CREDIT_THRESHOLD) {
      this.#cancelStall?.();
      this.#cancelStall = undefined;
      this.#stallCredited = 0;
      if (this.#inFlight > 0) this.#armStall();
    }

    const now = this.now();
    while (increment > 0) {
      const flight = this.#flights[this.#flightHead]!;
      if (increment < flight.left) {
        flight.left -= increment;
        break;
      }
      increment -= flight.left;
      this.#flights[this.#flightHead] = undefined;
      this.#flightHead = (this.#flightHead + 1) % this.#flights.length;
      this.#flightCount--;
      this.#sample(now, now - flight.sentAt);
    }
    this.#wake();
    return true;
  }

  received(length: number): void {
    this.#unacked += length;
    if (this.#unacked >= SESSION_CREDIT_THRESHOLD) this.#makeAckDue();
    else if (!this.#cancelAck && !this.#ackDue) {
      this.#cancelAck = this.#clock.schedule(ACK_WAIT, () => this.#makeAckDue());
    }
  }

  takeAck(): number {
    if (!this.#ackDue) return 0;
    const credit = Math.min(this.#unacked, MAX_SESSION_CREDIT);
    this.#unacked -= credit;
    this.#ackDue = this.#unacked > 0;
    return credit;
  }

  close(): void {
    this.#cancelAck?.();
    this.#cancelControl?.();
    this.#cancelStall?.();
    this.#inFlight = 0;
    this.#flights = [];
    this.#minima = [];
    this.#samples = [];
  }

  #expandRing() {
    const capacity = Math.min(MAX_FLIGHTS, Math.max(8, this.#flightCount * 2));
    const ring = Array.from<Flight | undefined>({ length: capacity });
    for (let index = 0; index < this.#flightCount; index++) {
      ring[index] = this.#flights[(this.#flightHead + index) % this.#flights.length];
    }
    this.#flights = ring;
    this.#flightHead = 0;
  }

  #armStall() {
    this.#cancelStall = this.#clock.schedule(STALL_WAIT, this.#stall);
  }

  #makeAckDue() {
    this.#cancelAck?.();
    this.#cancelAck = undefined;
    if (this.#ackDue) return;
    this.#ackDue = true;
    this.#wake();
  }

  #expireBase(now: number) {
    const cutoff = Math.floor(now - BASE_AGE) - 1;
    while (this.#minHead < this.#minima.length && this.#minima[this.#minHead]!.ms <= cutoff) {
      this.#minHead++;
    }
    if (this.#minHead * 2 >= this.#minima.length) {
      this.#minima = this.#minima.slice(this.#minHead);
      this.#minHead = 0;
    }
  }

  #sample(now: number, delay: number) {
    this.#expireBase(now);
    const ms = Math.floor(now);
    const previous = this.#minima.at(-1);
    if (previous?.ms !== ms || previous.delay >= delay) {
      while (this.#minima.length > this.#minHead && this.#minima.at(-1)!.delay >= delay) {
        this.#minima.pop();
      }
      this.#minima.push({ ms, delay });
    }
    if (this.#samples.length < MAX_FLIGHTS) {
      this.#samples.push(delay);
    } else {
      this.#saturated = true;
    }
    this.#startInterval();
  }

  #startInterval() {
    this.#cancelControl ??= this.#clock.schedule(CONTROL_INTERVAL, () => {
      this.#cancelControl = undefined;
      const full = this.#full;
      this.#full = false;
      const samples = this.#samples;
      this.#samples = [];
      const saturated = this.#saturated;
      this.#saturated = false;
      if (samples.length === 0) return;
      this.#expireBase(this.now());
      const base = this.#minima[this.#minHead]?.delay;
      if (base === undefined) return;
      const before = this.#size;
      if (!saturated && full && samples.every((delay) => delay <= base + 100)) {
        this.#size = Math.min(MAX_SESSION_WINDOW, this.#size * 2);
      } else if (samples.some((delay) => delay > base + 250)) {
        samples.sort((left, right) => left - right);
        const median =
          (samples[Math.floor((samples.length - 1) / 2)]! +
            samples[Math.floor(samples.length / 2)]!) /
          2;
        if (median > base + 250) this.#size = Math.max(MIN_WINDOW, Math.floor(this.#size / 2));
      }
      if (this.#size !== before) this.#wake();
    });
  }
}
