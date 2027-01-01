import type { ResponseStreamingMode } from "@t3tools/contracts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";

// An opening fence may sit at any indentation, since fences inside list
// items are indented past the marker. A closing fence may be indented at most
// three spaces more than its opener. Deeper lines are content in the block.
// Backticks later on the line make it code within a paragraph, not a fence.
const MARKDOWN_FENCE_PATTERN = /^( *)(`{3,}(?!.*`)|~{3,})/;
// CommonMark blank lines hold only spaces and tabs. Other whitespace, such as
// a no-break space, is paragraph content.
const BLANK_LINE_PATTERN = /^[ \t]*$/;
// A bullet or ordered marker followed by whitespace, at any indentation so
// nested items count. The trailing space is required, so a partial `-` or
// `1.` never matches before the model finishes the marker.
const LIST_ITEM_START_PATTERN = /^[ \t]*(?:[-*+]|\d{1,9}[.)])[ \t]/;
// A section title: an ATX heading, or a line of only bold text, which models
// often use as a heading.
const SECTION_TITLE_PATTERN = /^ {0,3}(?:#{1,6}(?:[ \t]|$)|\*\*(?:[^*]|\*(?!\*))+\*\*:?$)/;
// An unindented ATX heading ends the paragraph or list above it, even with no
// blank line between them. A bold line would continue the paragraph instead.
const TOP_LEVEL_HEADING_PATTERN = /^#{1,6}(?:[ \t]|$)/;
// The row of dashes that makes the line above it a table's header.
const TABLE_DELIMITER_PATTERN = /^[ \t]*\|?[ \t]*:?-+:?[ \t]*(?:\|[ \t]*:?-+:?[ \t]*)*\|?$/;

/**
 * Splits buffered assistant text at the last blank line, closing code fence,
 * or list item start that is not inside an open fenced code block. `ready` is
 * safe to deliver now because the markdown before it will not change shape as
 * more text arrives. `rest` stays buffered until the next boundary or
 * completion. Only fully terminated lines count, so a trailing partial line
 * never leaks; a list item start is the one lookahead that may sit on the
 * partial line, since tight lists have no blank lines between items and would
 * otherwise land all at once.
 *
 * A section title holds the boundary until a content line follows it, so a
 * title never lands alone and waits above a block that is still streaming.
 *
 * `rows` is where the last finished row of a table still being written ends,
 * or 0. A table has no boundary of its own, and a long one takes a while.
 */
export function splitBufferedAssistantText(text: string): {
  ready: string;
  rest: string;
  rows: number;
} {
  let openFence: { marker: string; indent: number } | null = null;
  let boundary = -1;
  let lineStart = 0;
  let titleAwaitingContent = false;
  let lineAbove = "";
  let inTable = false;
  let rows = 0;
  for (;;) {
    const newline = text.indexOf("\n", lineStart);
    const line = text
      .slice(lineStart, newline === -1 ? text.length : newline)
      .replace(/[ \t\r]+$/, "");
    if (
      openFence === null &&
      lineStart > 0 &&
      !titleAwaitingContent &&
      LIST_ITEM_START_PATTERN.test(line)
    ) {
      boundary = lineStart;
    }
    if (newline === -1) {
      break;
    }
    const fenceMatch = MARKDOWN_FENCE_PATTERN.exec(line);
    if (inTable && !fenceMatch && line.includes("|")) {
      rows = newline + 1;
    } else {
      inTable =
        openFence === null &&
        line.includes("|") &&
        lineAbove.includes("|") &&
        TABLE_DELIMITER_PATTERN.test(line);
      rows = 0;
    }
    lineAbove = line;
    if (fenceMatch) {
      const indent = fenceMatch[1]!.length;
      const marker = fenceMatch[2]!;
      if (openFence === null) {
        openFence = { marker, indent };
        titleAwaitingContent = false;
      } else if (
        marker[0] === openFence.marker[0] &&
        marker.length >= openFence.marker.length &&
        indent <= openFence.indent + 3 &&
        line.length === indent + marker.length
      ) {
        // CommonMark: a closing fence carries no info string.
        openFence = null;
        boundary = newline + 1;
      }
    } else if (openFence === null && BLANK_LINE_PATTERN.test(line) && lineStart > 0) {
      if (!titleAwaitingContent) {
        boundary = newline + 1;
      }
    } else if (openFence === null) {
      if (lineStart > 0 && !titleAwaitingContent && TOP_LEVEL_HEADING_PATTERN.test(line)) {
        boundary = lineStart;
      }
      titleAwaitingContent = SECTION_TITLE_PATTERN.test(line);
    }
    lineStart = newline + 1;
  }
  if (boundary === -1) {
    return { ready: "", rest: text, rows };
  }
  return { ready: text.slice(0, boundary), rest: text.slice(boundary), rows };
}

/**
 * Buffer assistant messages and reasoning alike, keeping unfinished markdown out of the read model.
 *
 * `releaseBefore` hands back the text still held when another kind of item first appears,
 * such as a tool call. Some providers keep a message open across its tool calls, so a
 * one-paragraph "Let me check X." would otherwise be stored, and take its place in the
 * chat, only when the next message starts: after the tool calls it introduced.
 */
// Slice equality uses V8's fast string comparison instead of startsWith's code-unit loop on growing snapshots.
function extendsPrefix(text: string, prefix: string): boolean {
  if (prefix.length === 0) return true;
  if (text.length < prefix.length) return false;
  return text.length === prefix.length ? text === prefix : text.slice(0, prefix.length) === prefix;
}

// Well above any real marker, so a long reply is not trimmed and matched each time it grows.
const BROWSER_COMPLETE_MAX_LENGTH = 1_000;
const BROWSER_COMPLETE_START = '::browser-complete{title="';
const BROWSER_COMPLETE_PATTERN = /^::browser-complete\{title="(?:[^"\\\n]|\\.)*"\}$/;
const PARTIAL_BROWSER_COMPLETE_PATTERN =
  /^::browser-complete\{title="(?:[^"\\\n]|\\.)*(?:"\}?|\\)?$/;

/**
 * Whether a message is, or so far may be, nothing but the marker that OpenAI's Computer Use plugin
 * has agents send after each stretch of work. It tells a client that the activity ended; it is no
 * part of the reply.
 */
function isBrowserComplete({ text, streaming }: { text: string; streaming: boolean }): boolean {
  if (text.length > BROWSER_COMPLETE_MAX_LENGTH) return false;
  const line = text.trim();
  if (!streaming) return BROWSER_COMPLETE_PATTERN.test(line);
  if (line === "") return false;
  return BROWSER_COMPLETE_START.startsWith(line) || PARTIAL_BROWSER_COMPLETE_PATTERN.test(line);
}

// A short table lands whole. A longer one shows its finished rows, seldom enough that its columns
// hardly move and the chat isn't stored again for every row.
const TABLE_WAIT_MS = 3_000;
const TABLE_ROWS_EVERY_MS = 2_000;

export function makeAssistantStreamingFilter(mode: ResponseStreamingMode) {
  const delivered = new Map<string, { text: string; at: number; released?: boolean }>();
  // The latest event of each message whose full text has not been delivered yet.
  const held = new Map<string, ProviderAdapter.ProviderAdapterV2Event>();
  const seenOtherItems = new Set<string>();
  // When the finished rows of a message's open table may be shown.
  const tableDueAt = new Map<string, number>();
  const filter = (
    event: ProviderAdapter.ProviderAdapterV2Event,
    now: number,
  ): ProviderAdapter.ProviderAdapterV2Event | null => {
    if (
      event.type === "node.updated" &&
      event.node.kind === "assistant_message" &&
      event.node.status === "running"
    )
      return null;
    const message =
      event.type === "message.updated" && event.message.role === "assistant"
        ? event.message
        : event.type === "turn_item.updated" &&
            (event.turnItem.type === "assistant_message" || event.turnItem.type === "reasoning")
          ? event.turnItem
          : null;
    if (!message) return event;
    const key = `${event.type}:${message.id}`;
    if (isBrowserComplete(message)) {
      held.delete(key);
      return null;
    }
    if (!message.streaming) {
      delivered.delete(key);
      held.delete(key);
      tableDueAt.delete(key);
      return event;
    }
    if (mode === "turn") return null;
    held.set(key, event);
    const previous = delivered.get(key);
    if (previous && now - previous.at < 400) return null;
    const split = splitBufferedAssistantText(message.text);
    const due = tableDueAt.get(key) ?? now + TABLE_WAIT_MS;
    if (split.rows <= split.ready.length) tableDueAt.delete(key);
    else tableDueAt.set(key, now >= due ? now + TABLE_ROWS_EVERY_MS : due);
    const released = split.rows > split.ready.length && now >= due;
    const ready = released ? message.text.slice(0, split.rows) : split.ready;
    // Text released ahead of a tool call, and the rows of an open table, may run past the last
    // boundary; never step back.
    if (!ready || ready === previous?.text) return null;
    if (previous?.released && extendsPrefix(previous.text, ready)) return null;
    delivered.set(key, { text: ready, at: now, released });
    if (ready === message.text) held.delete(key);
    if (event.type === "message.updated")
      return { ...event, message: { ...event.message, text: ready } };
    if (
      event.type === "turn_item.updated" &&
      (event.turnItem.type === "assistant_message" || event.turnItem.type === "reasoning")
    )
      return { ...event, turnItem: { ...event.turnItem, text: ready } };
    return event;
  };
  const releaseBefore = (
    event: ProviderAdapter.ProviderAdapterV2Event,
    now: number,
  ): ReadonlyArray<ProviderAdapter.ProviderAdapterV2Event> => {
    if (
      event.type !== "turn_item.updated" ||
      event.turnItem.type === "assistant_message" ||
      event.turnItem.type === "reasoning" ||
      seenOtherItems.has(event.turnItem.id)
    )
      return [];
    // Only an item's first appearance is a boundary; its later progress is not.
    seenOtherItems.add(event.turnItem.id);
    const released = [...held];
    held.clear();
    return released.map(([key, heldEvent]) => {
      const text =
        heldEvent.type === "message.updated"
          ? heldEvent.message.text
          : heldEvent.type === "turn_item.updated" &&
              (heldEvent.turnItem.type === "assistant_message" ||
                heldEvent.turnItem.type === "reasoning")
            ? heldEvent.turnItem.text
            : "";
      delivered.set(key, { text, at: now, released: true });
      return heldEvent;
    });
  };
  return Object.assign(filter, { releaseBefore });
}
