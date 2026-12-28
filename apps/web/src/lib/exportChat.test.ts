import { EnvironmentId, EnvironmentRequestInvalidError, ThreadId } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import remarkParse from "remark-parse";
import { unified } from "unified";
import { beforeEach, expect, it, vi } from "vite-plus/test";
import { makeStreamingTimelineFixture } from "../test-fixtures";
import { exportChat } from "./exportChat";

const mocks = vi.hoisted(() => ({
  run: vi.fn(),
  download: vi.fn<(file: Blob, name: string) => void>(),
  add: vi.fn(),
  saveFiles: true,
  connection: {},
}));
vi.mock("./environmentDownload", () => ({ downloadBlob: mocks.download }));
vi.mock("../components/ui/toast", () => ({
  toastManager: { add: mocks.add, close: vi.fn() },
}));
vi.mock("../rpc/atomRegistry", () => ({
  appAtomRegistry: {
    get: (environmentId: string) => ({ saveFiles: environmentId === "source" && mocks.saveFiles }),
  },
}));
vi.mock("../state/orchestration", () => ({
  orchestrationEnvironment: { threadTranscript: { run: mocks.run } },
}));
vi.mock("../state/server", () => ({
  serverEnvironment: { configValueAtom: (id: string) => id },
}));
vi.mock("../state/session", () => ({
  readEnvironmentScope: () => true,
  readPreparedConnection: () => mocks.connection,
}));

const fixture = makeStreamingTimelineFixture("Maps 界");
const ref = { environmentId: EnvironmentId.make("source"), threadId: fixture.threadId };
const transcript = {
  threadId: fixture.threadId,
  title: "Station\n# Guide",
  items: fixture.visibleTurnItems,
  updatedAt: fixture.visibleTurnItems.at(-1)!.item.updatedAt,
};

beforeEach(() => {
  mocks.saveFiles = true;
  mocks.add.mockReset();
  mocks.download.mockReset();
  mocks.run.mockReset().mockResolvedValue(AsyncResult.success(transcript));
});

it("downloads one structured file with the full server history from the selected computer", async () => {
  await exportChat(ref, "export-json");
  expect(mocks.run).toHaveBeenCalledWith(expect.anything(), {
    environmentId: ref.environmentId,
    input: { threadId: ref.threadId, forExport: true },
  });
  expect(mocks.download).toHaveBeenCalledTimes(1);
  const [file, name] = mocks.download.mock.calls[0]!;
  expect(name).toMatch(/\.json$/);
  expect(JSON.parse(await file.text())).toEqual(JSON.parse(JSON.stringify(transcript)));
});

it("keeps earlier turns, work output and an unfinished response in order in Markdown", async () => {
  await exportChat(ref, "export-markdown");
  const [file, name] = mocks.download.mock.calls[0]!;
  expect(name).toMatch(/\.md$/);
  const text = await file.text();
  expect(text).toContain("# Station \\# Guide");
  expect(text).toMatch(
    /## User\n\nInspect.*Test failed.*## Agent\n\nDone.*Continue.*Contents.*## Agent \(in progress\)\n\nMaps 界/s,
  );
});

it.each([
  "```ts\nlet value = 1;",
  "Before\n\n~~~~ts\nconst x = 2;\n~~~",
  "````markdown\n```ts\nlet value = 3;\n```",
  "```markdown\n> ```\nThis is still code",
  "> ```ts\n> an unfinished quote",
  "    ```literal",
  "```js\nclosed\n````",
])("keeps later turns outside a stopped reply's code block (%j)", async (text) => {
  const reply = transcript.items.find(({ item }) => item.type === "assistant_message")!;
  const user = transcript.items.find(({ item }) => item.type === "user_message")!;
  mocks.run.mockResolvedValueOnce(
    AsyncResult.success({
      ...transcript,
      items: [
        { ...reply, item: { ...reply.item, text, status: "interrupted", streaming: false } },
        { ...user, item: { ...user.item, text: "Please continue." } },
      ],
    }),
  );
  await exportChat(ref, "export-markdown");
  const [file] = mocks.download.mock.calls[0]!;
  const exported = await file.text();
  expect(exported).toContain(text);
  const blocks = unified().use(remarkParse).parse(exported).children;
  expect(blocks.at(-2)).toMatchObject({ type: "heading", depth: 2, children: [{ value: "User" }] });
  expect(blocks.at(-1)).toMatchObject({
    type: "paragraph",
    children: [{ value: "Please continue." }],
  });
});

it("omits withdrawn empty replies and thoughts from Markdown exports", async () => {
  const assistantRow = fixture.visibleTurnItems.find(
    (row) => row.item.type === "assistant_message",
  )!;
  if (assistantRow.item.type !== "assistant_message") throw new Error("Expected assistant item");
  mocks.run.mockResolvedValueOnce(
    AsyncResult.success({
      ...transcript,
      items: [
        {
          ...assistantRow,
          item: {
            ...assistantRow.item,
            status: "cancelled",
            text: "",
            streaming: false,
          },
        },
        ...transcript.items,
      ],
    }),
  );
  await exportChat(ref, "export-markdown");
  const [file] = mocks.download.mock.calls[0]!;
  const text = await file.text();
  expect(text).not.toContain("## Agent\n\n\n\n");
});

it("does not request an export for a non-owner even when another computer allows it", async () => {
  await exportChat({ ...ref, environmentId: EnvironmentId.make("other") }, "export-markdown");
  expect(mocks.run).not.toHaveBeenCalled();
  expect(mocks.download).not.toHaveBeenCalled();
});

it.each(["disconnected", "revoked", "wrong chat"])(
  "discards a finished download if %s",
  async (cause) => {
    mocks.run.mockImplementationOnce(async () => {
      if (cause === "revoked") mocks.saveFiles = false;
      if (cause === "disconnected") mocks.connection = {};
      return AsyncResult.success(
        cause === "wrong chat" ? { ...transcript, threadId: ThreadId.make("wrong") } : transcript,
      );
    });
    await exportChat(ref, "export-json");
    expect(mocks.download).not.toHaveBeenCalled();
    expect(mocks.add).toHaveBeenCalledWith(expect.objectContaining({ type: "error" }));
  },
);

it("reports a transcript over the limit without saving a partial transcript", async () => {
  mocks.run.mockResolvedValueOnce(
    AsyncResult.failure(
      Cause.fail(
        new EnvironmentRequestInvalidError({
          code: "invalid_request",
          reason: "thread_transcript_too_large",
          traceId: "t1",
        }),
      ),
    ),
  );
  await exportChat(ref, "export-markdown");
  expect(mocks.download).not.toHaveBeenCalled();
  expect(mocks.add).toHaveBeenCalledWith(
    expect.objectContaining({ description: expect.stringContaining("50 MiB") }),
  );
});
