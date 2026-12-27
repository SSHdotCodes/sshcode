import { EnvironmentId, ThreadId, type AssetResource } from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";
import { makeStreamingTimelineFixture, makeThreadProjectionFixture } from "../../test-fixtures";
import { prepareChatImages } from "./chatOpeningImages";

const access = vi.hoisted(() => ({ allowed: true }));
const requests: AssetResource[] = [];
const held = new Set<AssetResource>();
vi.mock("../../state/session", () => ({ readEnvironmentScope: () => access.allowed }));
vi.mock("../../state/entities", () => ({ readProject: () => ({ workspaceRoot: "/project" }) }));
vi.mock("../../state/assets", () => ({
  assetEnvironment: {
    createUrl: ({ input }: { input: { resource: AssetResource } }) =>
      Atom.make((get) => {
        requests.push(input.resource);
        held.add(input.resource);
        get.addFinalizer(() => {
          held.delete(input.resource);
        });
        return AsyncResult.success({
          relativeUrl: "/asset",
          imageDimensions: { width: 40, height: 80 },
        });
      }),
  },
}));

const ref = { threadId: ThreadId.make("chat"), environmentId: EnvironmentId.make("computer") };
const withReply = (text: string) => ({
  ...makeThreadProjectionFixture(),
  visibleTurnItems: makeStreamingTimelineFixture(text).visibleTurnItems,
});

it("gets dimensions for embedded files under the same chat and message as the image", async () => {
  requests.length = 0;
  await prepareChatImages(
    ref,
    withReply(
      "![chart](plot.png)\n\n`![example](other.png)`\n\n![site](https://example.invalid/image.png)",
    ),
  );
  expect(requests).toEqual([
    {
      _tag: "media-file",
      threadId: ref.threadId,
      scope: "live-assistant",
      path: "/project/plot.png",
      hostOnly: true,
    },
  ]);
});

it("bounds work on galleries and skips it when access is missing", async () => {
  requests.length = 0;
  const gallery = withReply(
    Array.from({ length: 20 }, (_, i) => `![image](${i}.png)`).join("\n\n"),
  );
  access.allowed = false;
  try {
    await prepareChatImages(ref, gallery);
  } finally {
    access.allowed = true;
  }
  expect(requests).toHaveLength(0);
  await prepareChatImages(ref, gallery);
  expect(requests).toHaveLength(4);
  expect(requests.at(-1)).toMatchObject({ path: "/project/19.png" });
});

it("keeps the header available while a chat is being prepared and releases it on leave", async () => {
  const hover = new AbortController();
  await prepareChatImages(ref, withReply("![plot](plot.png)"), hover.signal);
  const resource = requests.at(-1)!;
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(held.has(resource)).toBe(true);
  hover.abort();
  await vi.waitFor(() => expect(held.has(resource)).toBe(false));
});
