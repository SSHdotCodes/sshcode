import { ThreadId, TurnItemId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import {
  turnItemOutputImageMetadata,
  turnItemOutputImages,
  turnItemOutputText,
} from "./itemDetail.ts";

const screenshot = {
  id: TurnItemId.make("tool-screenshot"),
  type: "dynamic_tool" as const,
  threadId: ThreadId.make("thread-1"),
  runId: null,
  nodeId: null,
  providerThreadId: null,
  providerTurnId: null,
  nativeItemRef: null,
  parentItemId: null,
  ordinal: 1,
  status: "completed" as const,
  title: null,
  toolName: "mcp__t3-code__device_screenshot",
  input: { deviceId: "phone" },
  // What a detail read returns: the image's position without its bytes.
  output: {
    content: [
      { type: "text", text: "Captured the home screen." },
      { type: "image", mimeType: "image/png" },
    ],
  },
  startedAt: DateTime.makeUnsafe("2026-10-05T00:00:00.000Z"),
  completedAt: DateTime.makeUnsafe("2026-10-05T00:00:01.000Z"),
  updatedAt: DateTime.makeUnsafe("2026-10-05T00:00:01.000Z"),
};

describe("tool output images", () => {
  it("reads projection metadata in asset order without requesting detail", () => {
    const item = {
      ...screenshot,
      output: undefined,
      outputOmitted: true,
      outputImages: [{ mimeType: "image/png", unavailable: true }, { mimeType: "image/jpeg" }],
    };
    expect(turnItemOutputImageMetadata(item)).toEqual([
      {
        resource: { _tag: "tool-output-image", threadId: item.threadId, itemId: item.id, index: 0 },
        mimeType: "image/png",
        unavailable: true,
      },
      {
        resource: { _tag: "tool-output-image", threadId: item.threadId, itemId: item.id, index: 1 },
        mimeType: "image/jpeg",
      },
    ]);
    expect(turnItemOutputImageMetadata(screenshot)).toHaveLength(1);
    expect(turnItemOutputImageMetadata({ ...screenshot, outputOmitted: true })).toEqual([]);
  });
  it("skips an oversized image without shifting later asset indices", () => {
    const output = {
      content: [
        { type: "image", mimeType: "image/png", imageUnavailable: true },
        { type: "image", mimeType: "image/png" },
      ],
    };
    const item = { ...screenshot, output };
    expect(turnItemOutputImages(item)).toEqual([
      {
        _tag: "tool-output-image",
        threadId: item.threadId,
        itemId: item.id,
        index: 1,
      },
    ]);
    expect(turnItemOutputText(item)).toBe("[image too large to preview]");
  });
  it("shows a screenshot as an image asset, not as text", () => {
    expect(turnItemOutputImages(screenshot)).toEqual([
      {
        _tag: "tool-output-image",
        threadId: screenshot.threadId,
        itemId: screenshot.id,
        index: 0,
      },
    ]);
    expect(turnItemOutputText(screenshot)).toBe("Captured the home screen.");
    expect(
      turnItemOutputText({ ...screenshot, output: { content: [screenshot.output.content[1]] } }),
    ).toBeNull();
  });

  it("keeps a placeholder for images it cannot show", () => {
    const output = { content: [{ type: "image", mimeType: "image/svg+xml" }] };
    expect(turnItemOutputImages({ ...screenshot, output })).toEqual([]);
    expect(turnItemOutputText({ ...screenshot, output })).toBe("[image]");
  });

  it("omits Claude Read's image placeholder when the file has a preview", () => {
    const output = {
      type: "image",
      file: { filePath: "/tmp/blk.png", type: "image/png", sizeBytes: 1024 },
    };
    const item = { ...screenshot, toolName: "Read", viewedImagePath: "/tmp/blk.png", output };

    expect(turnItemOutputImages(item)).toEqual([]);
    expect(turnItemOutputText(item)).toBeNull();
    expect(turnItemOutputText({ ...item, viewedImagePath: undefined })).toBe("[image]");
  });

  it("keeps accompanying text and literal image markers when the file has a preview", () => {
    const output = {
      content: [
        { type: "text", text: "Read /tmp/blk.png. Literal marker: [image]" },
        screenshot.output.content[1],
      ],
    };
    expect(turnItemOutputText({ ...screenshot, viewedImagePath: "/tmp/blk.png", output })).toBe(
      "Read /tmp/blk.png. Literal marker: [image]",
    );
  });

  it("keeps placeholders for unserved images in a list despite a file preview", () => {
    const blocks = [
      { type: "text", text: "Read /tmp/blk.png." },
      { type: "image", file: { type: "image/png", sizeBytes: 1024 } },
      screenshot.output.content[1],
      { type: "image", mimeType: "image/svg+xml" },
    ];
    for (const output of [blocks, { content: blocks }, { content: blocks, isError: false }]) {
      const item = { ...screenshot, viewedImagePath: "/tmp/blk.png", output };
      expect(turnItemOutputText(item)).toBe("Read /tmp/blk.png.\n[image]\n[image]");
      expect(turnItemOutputImages(item)).toHaveLength(1);
    }
  });
});

describe("tool text output formatting", () => {
  const textItem = (text: string) => ({
    ...screenshot,
    output: { content: [{ type: "text", text }] },
  });

  it("shows an MCP result's text when its server adds metadata", () => {
    const output = {
      content: "2 projects",
      structuredContent: { projects: ["a", "b"] },
      _meta: { "io.modelcontextprotocol/serverInfo": { name: "Example", version: "1.0.0" } },
    };
    expect(turnItemOutputText({ ...screenshot, output })).toBe("2 projects");
  });

  it("shows the text Codex kept as structured X results with line breaks and one post link", () => {
    const url = "https://x.com/example/status/123";
    const post = `First line\nSecond line\n\n${url}\n\nReplies unavailable.`;
    const search = { ...screenshot, toolName: "t3-code.search_x", output: { posts: post } };
    const read = { ...screenshot, toolName: "mcp__t3-code__read_x_post", output: { url, post } };
    expect(turnItemOutputText(search)).toBe(post);
    expect(turnItemOutputText(read)).toBe(post);
    expect(turnItemOutputText({ ...read, output: { url, post: "Text" } })).toBe(`Text\n\n${url}`);
    expect(turnItemOutputText({ ...search, toolName: "other.search_x" })).toBe(
      JSON.stringify(search.output, null, 2),
    );
  });

  it("shows a failed MCP call's message without dropping a partial result or extra data", () => {
    const error = "Search failed.\nTry again later.";
    const failed = { ...screenshot, status: "failed" as const };
    expect(turnItemOutputText({ ...failed, output: { error } })).toBe(error);
    expect(
      turnItemOutputText({
        ...failed,
        output: { error, result: [{ type: "text", text: "Partial" }] },
      }),
    ).toBe(`${error}\n\nPartial`);
    const output = { error, code: 42 };
    expect(turnItemOutputText({ ...failed, output })).toBe(JSON.stringify(output, null, 2));
  });

  it("displays Codex dynamic tool text blocks as plain output", () => {
    const item = {
      ...screenshot,
      toolName: "Read",
      input: { file_path: "notes.txt" },
      output: [{ type: "inputText", text: "draft\n  ready" }],
    };
    expect(turnItemOutputText(item)).toBe("draft\n  ready");
  });

  it.each([
    '{"id":1234567890123456789,"name":"x"}',
    '{"id":1}\n{"id":-9007199254740993}',
    '{"id":9.007199254740993e15}',
    '{"id":1e309}',
  ])("keeps %j as returned when parsing would change a number", (text) => {
    expect(turnItemOutputText(textItem(text))).toBe(text);
  });

  it.each(['{"id":42,"note":"12345678901234567890"}', '{"ratio":0.1234567890123456789}'])(
    "still pretty-prints %j",
    (text) => {
      expect(turnItemOutputText(textItem(text))).toBe(JSON.stringify(JSON.parse(text), null, 2));
    },
  );

  it("shows the lines of a structured Claude file read, including past 2,000 lines, not its JSON", () => {
    const filePath = "/repo/src/main.ts";
    const content = Array.from({ length: 2_001 }, (_, index) => `line ${index + 1}`).join("\n");
    const item = {
      ...screenshot,
      toolName: "Read",
      input: { file_path: filePath },
      output: { type: "text", file: { filePath, content, startLine: 1, numLines: 2_001 } },
    };
    expect(turnItemOutputText(item)).toBe(content);
  });

  it("shows the content of Grok and flat structured file reads instead of raw JSON", () => {
    const grokItem = {
      ...screenshot,
      toolName: "read_file",
      output: { file: { absolute_path: "/repo/a.ts", raw_output: "const x = 1;\n", offset: 1 } },
    };
    expect(turnItemOutputText(grokItem)).toBe("const x = 1;");

    const cursorItem = {
      ...screenshot,
      toolName: "read_file",
      output: { content: "alpha\nbeta\n", totalLines: 2, fileSize: 11 },
    };
    expect(turnItemOutputText(cursorItem)).toBe("alpha\nbeta");

    const emptyClaudeItem = {
      ...screenshot,
      toolName: "Read",
      output: { type: "text", file: { filePath: "/repo/empty.ts", content: "", numLines: 0 } },
    };
    expect(turnItemOutputText(emptyClaudeItem)).toBeNull();
  });
});

describe("ACP tool call content output", () => {
  it("shows the text of ACP content entries, not their JSON", () => {
    // ACP agents report a tool's result as content entries; the adapter stores them when no rawOutput is sent.
    const output = [
      { type: "content", content: { type: "text", text: "Cloud config is up to date." } },
      { type: "content", content: { type: "text", text: "2 profiles loaded." } },
    ];
    expect(turnItemOutputText({ ...screenshot, output })).toBe(
      "Cloud config is up to date.\n2 profiles loaded.",
    );
  });
});
