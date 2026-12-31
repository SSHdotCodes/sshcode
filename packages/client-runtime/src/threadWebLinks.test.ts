import {
  MessageId,
  type OrchestrationV2ProjectedTurnItem,
  type OrchestrationV2TurnItem,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import { filterThreadWebLinks, shortWebAddress, threadWebLinks } from "./threadWebLinks.ts";

const threadId = ThreadId.make("thread");
let count = 0;

function message(from: "user" | "agent" | "other agent", text: string) {
  const id = `item-${++count}`;
  const at = DateTime.makeUnsafe(count * 60_000);
  const base = {
    id: TurnItemId.make(id),
    threadId,
    runId: null,
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: count,
    status: "completed" as const,
    title: null,
    startedAt: at,
    completedAt: at,
    updatedAt: at,
    messageId: MessageId.make(`message-${count}`),
    text,
  };
  const item: OrchestrationV2TurnItem =
    from === "agent"
      ? { ...base, type: "assistant_message", streaming: false }
      : {
          ...base,
          type: "user_message",
          inputIntent: "turn_start",
          createdBy: from === "user" ? "user" : "agent",
          creationSource: from === "user" ? "web" : "mcp",
          attachments: [],
        };
  const row: OrchestrationV2ProjectedTurnItem = {
    sourceThreadId: threadId,
    sourceItemId: item.id,
    visibility: "local",
    position: count,
    item,
  };
  return row;
}
const read = (...visibleTurnItems: OrchestrationV2ProjectedTurnItem[]) =>
  threadWebLinks({ visibleTurnItems, messages: [] });
const found = (...rows: OrchestrationV2ProjectedTurnItem[]) =>
  read(...rows).map(({ url, label }) => [url, label]);

describe("the web links of a chat", () => {
  it("finds what the chat shows as a link", () => {
    expect(
      found(
        message(
          "agent",
          [
            "The build is [ready to **install**](https://builds.example.com/42).",
            "It fixes https://github.com/acme/app/issues/7, see also <https://example.com/a_(b)>.",
            "Preview: `http://127.0.0.1:5173/settings`, notes in [the log][log] and [here](docs/log.md).",
            "",
            "```sh",
            "curl https://example.com/in-a-command",
            "```",
            "",
            "[log]: https://example.com/log",
          ].join("\n"),
        ),
      ),
    ).toEqual([
      ["https://example.com/log", "the log"],
      ["http://127.0.0.1:5173/settings", null],
      ["https://example.com/a_(b)", null],
      ["https://github.com/acme/app/issues/7", null],
      ["https://builds.example.com/42", "ready to install"],
    ]);
  });

  it("lists an address once, at its newest place, with the words it had before", () => {
    const first = message("agent", "[Release notes](https://example.com/notes)");
    const other = message("other agent", "https://example.com/other");
    const last = message("user", "https://EXAMPLE.com/notes is wrong");
    const links = read(first, other, last);
    expect(links.map(({ url, label, byUser }) => [url, label, byUser])).toEqual([
      ["https://EXAMPLE.com/notes", "Release notes", true],
      ["https://example.com/other", null, false],
    ]);
    expect(links[0]).toMatchObject({
      at: count * 60_000,
      target: { sourceItemId: last.sourceItemId, sourceThreadId: threadId },
    });
  });

  it("does not trip over an address no browser can read", () => {
    expect(found(message("agent", "[a](https://[broken) and [b](https://example.com)"))).toEqual([
      ["https://example.com", "b"],
    ]);
  });

  it("rejects dangerous schemes and strips control characters from encoded URLs", () => {
    expect(
      found(
        message(
          "agent",
          [
            "[js](javascript:alert(1))",
            "[data](data:text/html,<script>alert(1)</script>)",
            "[file](file:///etc/passwd)",
            "[nl](<https://example.com/a&#10;b>)",
          ].join(" "),
        ),
      ),
    ).toEqual([["https://example.com/ab", "nl"]]);
  });

  it("skips queued messages that are not in the timeline yet", () => {
    const kept = message("agent", "https://example.com/kept");
    const queued = message("user", "https://example.com/queued");
    const queuedRow: OrchestrationV2ProjectedTurnItem = {
      ...queued,
      item: {
        ...(queued.item as Extract<OrchestrationV2TurnItem, { type: "user_message" }>),
        inputIntent: "queued_turn",
      },
    };
    expect(found(kept, queuedRow)).toEqual([["https://example.com/kept", null]]);
  });

  it("finds one again by any words of its text and address", () => {
    const links = read(
      message("agent", "[Release notes](https://example.com/v2) https://example.com/build/42"),
    );
    const urls = (query: string) => filterThreadWebLinks(links, query).map(({ url }) => url);
    expect(urls("V2 notes")).toEqual(["https://example.com/v2"]);
    expect(urls("example 42")).toEqual(["https://example.com/build/42"]);
    expect(urls("nothing")).toEqual([]);
    expect(urls("  ")).toHaveLength(2);
  });

  it("shortens an address to what tells it apart", () => {
    expect(shortWebAddress("https://www.example.com/a/")).toBe("example.com/a");
    expect(shortWebAddress("http://127.0.0.1:5173/")).toBe("127.0.0.1:5173");
  });
});
