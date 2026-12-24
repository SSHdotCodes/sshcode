import {
  appendTerminalOutput,
  EMPTY_TERMINAL_OUTPUT,
  TERMINAL_OUTPUT_TAIL_CHARS,
  type TerminalOutputState,
} from "@t3tools/shared/terminalOutput";

/**
 * The normalized end of one running command's output.
 *
 * A command can print thousands of small chunks that nobody watches, and normalizing one replays
 * it on a small terminal. So text waits here as it came until somebody reads the tail. Once the
 * output outgrows the tail, each chunk is normalized as it arrives: from there on, where a chunk
 * ends can decide which lines are dropped.
 */
export class CommandOutputTail {
  private state: TerminalOutputState;
  private pending = "";
  private received: number;

  constructor(initial = "") {
    this.state = EMPTY_TERMINAL_OUTPUT;
    this.received = 0;
    this.append(initial);
  }

  append(chunk: string): void {
    this.received += chunk.length;
    if (this.received <= TERMINAL_OUTPUT_TAIL_CHARS) {
      this.pending += chunk;
    } else {
      this.state = appendTerminalOutput(this.read(), chunk);
    }
  }

  read(): TerminalOutputState {
    if (this.pending !== "") {
      this.state = appendTerminalOutput(this.state, this.pending);
      this.pending = "";
    }
    return this.state;
  }
}
