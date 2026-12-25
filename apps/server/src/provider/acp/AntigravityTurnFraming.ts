import { AntigravityInstructionEcho } from "./AntigravityInstructionEcho.ts";

// The wrappers agy 1.5 puts around incoming turns, plus SSHCode's own ACP
// instruction wrapper. A reply quoting one of them is common; a reply holding
// two of them on lines of their own within WINDOW characters is not.
const wrapperTokens = new Set(
  [
    "USER_REQUEST",
    "ADDITIONAL_METADATA",
    "SYSTEM_MESSAGE",
    "EPHEMERAL_MESSAGE",
    "t3_code_instructions",
  ]
    .flatMap((name) => [`<${name}>`, `</${name}>`])
    .concat("</USER_REQUEST><ADDITIONAL_METADATA>"),
);
// Counts only as the second token of a pair.
const label = "USER_REQUEST:";
// A partial line is held while it could still become any token, in any case,
// so nothing shown is taken back when the line completes.
const tokenPrefixes = [...wrapperTokens].map((token) => token.toLowerCase());
// A real fabricated block (SSHCode's subagent report wrapped in <USER_REQUEST>) ran
// about 3.7 KB between its opening and closing wrapper lines. 10,000 characters
// covers that with room to spare; a longer block is released, then cut at its
// closing pair.
const WINDOW = 10_000;
// A legitimate reply with one wrapper-shaped line waits at most this long before
// it is released byte for byte. Long enough for a 10,000-character block to
// stream at normal model speed.
const HOLD_MS = 15_000;
const cutByteLimit = 16 * 1024;

// Zero-width characters and a BOM; an alternation, since \u200D joins inside a class.
const invisible = /^(?:\u200B|\u200C|\u200D|\u2060|\uFEFF)+/;
const newline = /\r\n|\n|\r(?!$)/;
const fenceStart = /^ {0,3}(?:(?:[-+*]|\d+[.)])[ \t]+)?(`{3,}|~{3,})/;
const fenceEnd = /^ {0,3}(`{3,}|~{3,})[ \t]*$/;
const quoteLine = /^ {0,3}>/;
const blank = /^[ \t]*$/;
// NotificationMailbox.delegatedCompletionWakeDetail writes this header with
// SubagentSeen.seenLineForLead's `App saw:` line right below it. The test takes its header
// from there, so a new wording cannot leave this behind again.
const subagentHeader =
  /^Subagent (?:"[^"]*" \(t[\w-]+\)|t[\w-]+) (?:completed|FAILED|cancelled|interrupted) \(/;
const subagentName = /^Subagent (?:"[^"]*" \(t[\w-]+\)|t[\w-]+)/;
/** A name still being written, up to its last character but one. */
const subagentNameStart = /^Subagent (?:$|t$|"[^"]*(?:$|"(?:$| (?:$|\((?:$|t[\w-]*$)))))/;
const subagentTails = [" completed (", " FAILED (", " cancelled (", " interrupted ("];
const seenLine = "App saw:";

/** `USER_REQUEST` is matched in any case; the other names as agy and SSHCode write them. */
function normalized(line: string) {
  return line
    .replace(invisible, "")
    .replace(/[ \t\r]+$/, "")
    .replace(/user_request/gi, "USER_REQUEST");
}

function couldBecomeToken(partial: string) {
  const text = normalized(partial);
  if (text === "") return partial !== "";
  const lower = text.toLowerCase();
  if (tokenPrefixes.some((token) => token.startsWith(lower))) return true;
  if ("Subagent ".startsWith(text) || subagentNameStart.test(text)) return true;
  const name = subagentName.exec(text)?.[0];
  if (name === undefined) return false;
  const rest = text.slice(name.length);
  return subagentHeader.test(text) || subagentTails.some((tail) => tail.startsWith(rest));
}

/** Markdown context of each line, enough to tell a column-0 line of prose from code or quotes. */
class LineContext {
  fence: string | undefined;
  lazy = false;
  inline = 0;
  // Open HTML <pre> and <code> elements, which hold code like a fence does.
  pre = 0;
  code = 0;

  /** Inside code that started on an earlier line. */
  get inCode() {
    return this.fence !== undefined || this.inline > 0 || this.pre > 0 || this.code > 0;
  }

  /** Whether a token on this line could be framing, before the line updates the context. */
  eligible(line: string) {
    return !this.inCode && !this.lazy && !quoteLine.test(line) && !/^[ \t]/.test(line);
  }

  feed(line: string) {
    if (this.fence !== undefined) {
      const closer = fenceEnd.exec(line)?.[1];
      if (closer !== undefined && closer[0] === this.fence[0] && closer.length >= this.fence.length)
        this.fence = undefined;
      return;
    }
    if (blank.test(line)) {
      // A blank line ends a paragraph, and with it inline code; a <pre> block runs on.
      this.lazy = false;
      this.inline = 0;
      this.code = 0;
      return;
    }
    const fence = fenceOpener(line);
    if (fence !== undefined && this.pre === 0 && this.code === 0) {
      this.fence = fence;
      this.lazy = false;
      this.inline = 0;
      return;
    }
    // A quote swallows the following unindented lines until a blank line.
    if (quoteLine.test(line)) this.lazy = true;
    if (this.inline === 0) this.countHtml(line);
    this.inline = inlineAfter(line, this.inline);
  }

  countHtml(line: string) {
    // Tags quoted in backtick spans are text, not elements.
    for (const [, closing, name] of line
      .replace(/(`+)[^`]*?\1/g, "")
      .matchAll(/<(\/?)(pre|code)\b[^>]*>/gi)) {
      const key = name!.toLowerCase() === "pre" ? "pre" : "code";
      this[key] = Math.max(0, this[key] + (closing === "" ? 1 : -1));
    }
  }
}

/** CommonMark: a backtick fence's opening line has no other backtick. */
function fenceOpener(line: string) {
  const match = fenceStart.exec(line);
  const fence = match?.[1];
  if (fence === undefined) return undefined;
  if (fence[0] === "`" && line.slice(match!.index + match![0].length).includes("`"))
    return undefined;
  return fence;
}

/** The width of the code span still open after `line`, CommonMark-style backtick runs. */
function inlineAfter(line: string, open: number) {
  for (const match of line.matchAll(/`+/g)) {
    if (open === 0) {
      let escapes = 0;
      while (line[match.index - escapes - 1] === "\\") escapes += 1;
      open = match[0].length - (escapes % 2);
    } else if (match[0].length === open) open = 0;
  }
  return open;
}

/** Whether `offset` lies in prose: not in a code span, fenced or indented code, or a blockquote. */
function proseAt(text: string, offset: number) {
  const context = new LineContext();
  let start = 0;
  for (;;) {
    const match = newline.exec(text.slice(start));
    const end = match === null ? text.length : start + match.index;
    if (end >= offset || match === null) {
      const line = text.slice(start, end);
      if (context.fence !== undefined || context.lazy) return false;
      if (quoteLine.test(line) || /^(?: {4}|\t)/.test(line)) return false;
      const before = line.slice(0, offset - start);
      if (context.inline === 0) context.countHtml(before);
      return context.pre === 0 && context.code === 0 && inlineAfter(before, context.inline) === 0;
    }
    context.feed(text.slice(start, end));
    start = end + match[0].length;
  }
}

/**
 * Splits an Antigravity reply at the point where the model starts writing a
 * turn of its own. Text is held back only after a candidate token, and is
 * released exactly as received when the candidate is not confirmed.
 */
export class AntigravityTurnFramingFilter {
  private raw = "";
  private lineStart = 0;
  private context = new LineContext();
  private releasedLine = -1;
  private hold: number | undefined;
  private header: number | undefined;
  // When the current wrapper/header/partial-line hold and the echo hold began.
  private holdSince: number | undefined;
  private echoSince: number | undefined;
  // How far the text has been shown; a cut never takes shown text back.
  private shown = 0;
  private cutAt: number | undefined;
  private cut = "";
  private cutFull = false;
  private discarded = 0;
  private readonly echo: AntigravityInstructionEcho | undefined;

  constructor(instructions: readonly string[] = []) {
    this.echo =
      instructions.length === 0 ? undefined : new AntigravityInstructionEcho(instructions);
  }

  get text() {
    if (this.cutAt !== undefined) return this.raw;
    return this.raw.slice(0, this.visibleEnd());
  }

  get cutText() {
    return this.cutAt === undefined ? undefined : this.cut;
  }

  /** Characters discarded since the cut, including what the cap left out of `cutText`. */
  get cutLength() {
    return this.discarded;
  }

  /** Clock millis since which text has been held back, if any. */
  get heldSince() {
    const since = Math.min(this.holdSince ?? Infinity, this.echoSince ?? Infinity);
    return since === Infinity ? undefined : since;
  }

  /** Clock millis at which `releaseStale` releases the oldest hold. */
  get releaseAt() {
    const since = this.heldSince;
    return since === undefined ? undefined : since + HOLD_MS;
  }

  append(chunk: string, nowMs = 0) {
    if (chunk === "") return;
    if (this.cutAt !== undefined) return this.appendCut(chunk);
    this.raw += chunk;
    this.scanLines(false);
    this.expireWindow();
    if (this.cutAt === undefined && this.echo !== undefined) {
      const match = this.echo.append(chunk, (offset) => proseAt(this.raw, offset));
      if (match !== undefined) this.startCut(match.offset);
    }
    this.track(nowMs);
  }

  /** Releases anything still held, as received. The filter keeps accepting text. */
  finish() {
    if (this.cutAt !== undefined) return;
    this.scanLines(true);
    if (this.cutAt !== undefined) return;
    this.releaseHold();
    this.echo?.finish();
    this.echoSince = undefined;
    this.shown = this.raw.length;
  }

  /** Releases what is held, as received, and forgets earlier lines: a new reply starts here. */
  restart() {
    this.finish();
    if (this.cutAt !== undefined) return;
    this.context = new LineContext();
  }

  /** Releases a hold older than HOLD_MS. Returns whether the visible text changed. */
  releaseStale(nowMs: number) {
    if (this.cutAt !== undefined) return false;
    const before = this.visibleEnd();
    // Each hold expires on its own clock: an expired wrapper hold leaves a
    // recitation still being matched alone.
    if (this.holdSince !== undefined && nowMs - this.holdSince >= HOLD_MS) this.releaseHold();
    if (this.echoSince !== undefined && nowMs - this.echoSince >= HOLD_MS) {
      this.echo?.finish();
      this.echoSince = undefined;
    }
    this.track(nowMs);
    return this.visibleEnd() !== before;
  }

  private releaseHold() {
    this.hold = undefined;
    this.header = undefined;
    if (this.raw.length > this.lineStart) this.releasedLine = this.lineStart;
    this.holdSince = undefined;
  }

  /** No second token can start within WINDOW of the first any more. */
  private expireWindow() {
    const hold = this.hold;
    if (hold === undefined || this.raw.length - hold <= WINDOW) return;
    const partial = this.raw.slice(this.lineStart);
    if (this.lineStart - hold <= WINDOW && couldBecomeToken(partial)) return;
    this.hold = undefined;
  }

  private track(nowMs: number) {
    if (this.cutAt !== undefined) {
      this.holdSince = this.echoSince = undefined;
      return;
    }
    if (this.wrapperEnd() < this.raw.length) this.holdSince ??= nowMs;
    else this.holdSince = undefined;
    if ((this.echo?.safeLength ?? Infinity) < this.raw.length) this.echoSince ??= nowMs;
    else this.echoSince = undefined;
    this.shown = Math.max(this.shown, this.visibleEnd());
  }

  /** Where a wrapper token, subagent header, or a line that may become one holds text. */
  private wrapperEnd() {
    const end = Math.min(this.hold ?? Infinity, this.header ?? Infinity);
    if (end !== Infinity) return end;
    const partial = this.raw.slice(this.lineStart);
    return this.releasedLine !== this.lineStart &&
      this.context.eligible(partial) &&
      couldBecomeToken(partial)
      ? this.lineStart
      : this.raw.length;
  }

  private visibleEnd() {
    // Text already shown stays shown, whatever a later candidate does.
    return Math.max(
      this.shown,
      Math.min(this.wrapperEnd(), this.echo?.safeLength ?? Infinity, this.raw.length),
    );
  }

  private scanLines(final: boolean) {
    while (this.cutAt === undefined) {
      const rest = this.raw.slice(this.lineStart);
      const match = (final ? /\r\n|\n|\r/ : newline).exec(rest);
      if (match === null && !(final && rest !== "")) return;
      const line = match === null ? rest : rest.slice(0, match.index);
      const start = this.lineStart;
      this.lineStart += match === null ? rest.length : match.index + match[0].length;
      this.commitLine(line, start);
      if (match === null) return;
    }
  }

  private commitLine(line: string, start: number) {
    const released = this.releasedLine === start;
    const eligible = !released && this.context.eligible(line);
    this.context.feed(line);
    if (this.hold !== undefined && start - this.hold > WINDOW) this.hold = undefined;
    const header = this.header;
    this.header = undefined;
    if (!eligible) return;
    const text = normalized(line);
    if (header !== undefined && text.startsWith(seenLine)) {
      return this.startCut(Math.min(header, this.hold ?? Infinity));
    }
    if (wrapperTokens.has(text) || (text === label && this.hold !== undefined)) {
      if (this.hold !== undefined) return this.startCut(this.hold);
      this.hold = start;
    } else if (subagentHeader.test(text)) {
      this.header = start;
    }
  }

  private startCut(start: number) {
    const offset = Math.max(start, this.shown);
    const cut = this.raw.slice(offset);
    const kept = this.raw.slice(0, offset).replace(/(?:\r\n|\r|\n)[ \t\r\n]*$/, "");
    // Only blank space before the cut leaves no reply at all.
    this.raw = kept.trim() === "" ? "" : kept;
    this.cutAt = offset;
    this.hold = undefined;
    this.header = undefined;
    this.holdSince = this.echoSince = undefined;
    this.appendCut(cut);
  }

  private appendCut(chunk: string) {
    this.discarded += chunk.length;
    if (this.cutFull) return;
    // Slice before counting bytes, even if a single provider chunk is huge.
    const text = (this.cut + chunk).slice(0, cutByteLimit + 1);
    if (Buffer.byteLength(text) <= cutByteLimit) {
      this.cut = text;
      return;
    }
    let bytes = 0;
    let end = 0;
    for (const character of text) {
      bytes += Buffer.byteLength(character);
      if (bytes > cutByteLimit) break;
      end += character.length;
    }
    this.cut = text.slice(0, end);
    this.cutFull = true;
  }
}
