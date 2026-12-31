// @vitest-environment jsdom
import {
  CommandId,
  EnvironmentId,
  ThreadId,
  TurnItemId,
  TrimmedNonEmptyString,
  type OrchestrationV2ProjectedTurnItem,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { AsyncResult } from "effect/reactivity";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

type EditCommandMock = (input: { input: { action: string } }) => Promise<unknown>;

const harness = vi.hoisted(() => ({
  statusAvailable: true,
  command: vi.fn<EditCommandMock>(),
}));

vi.mock("@effect/atom-react", () => ({ useAtomValue: () => true }));
vi.mock("~/state/use-atom-command", () => ({ useAtomCommand: () => harness.command }));
vi.mock("~/state/queries", () => ({
  useTurnItemDetail: () => ({ data: undefined, isPending: false }),
}));

import { LinkedEditRow } from "./LinkedEditRow";

const environmentId = EnvironmentId.make("mac");
const threadId = ThreadId.make("chat");
const now = DateTime.makeUnsafe("2026-01-01T00:00:00.000Z");
const item = {
  id: TurnItemId.make("edit-item"),
  threadId,
  runId: null,
  nodeId: null,
  providerThreadId: null,
  providerTurnId: null,
  nativeItemRef: null,
  parentItemId: null,
  ordinal: 0,
  status: "completed",
  title: null,
  startedAt: now,
  completedAt: now,
  updatedAt: now,
  type: "file_change",
  fileName: TrimmedNonEmptyString.make("src/linked.txt"),
  diffStr: "--- a/src/linked.txt\n+++ b/src/linked.txt\n@@ -1 +1 @@\n-old\n+new\n",
  linkedEdit: { linkId: CommandId.make("remote-link"), editId: "edit-1", peer: "Peer" },
} satisfies OrchestrationV2TurnItem;
const projected: OrchestrationV2ProjectedTurnItem = {
  position: 0,
  visibility: "local",
  sourceThreadId: threadId,
  sourceItemId: item.id,
  item,
};

let host: HTMLDivElement;
let root: Root;

const render = () =>
  act(() =>
    root.render(
      <LinkedEditRow
        item={{ ...item, linkedEdit: item.linkedEdit! }}
        projected={projected}
        environmentId={environmentId}
      />,
    ),
  );
const flush = () => act(async () => Promise.resolve());

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  harness.statusAvailable = true;
  harness.command.mockReset();
  harness.command.mockImplementation(async ({ input }) =>
    AsyncResult.success(
      input.action === "status"
        ? { available: harness.statusAvailable }
        : { available: false, undone: 1 },
    ),
  );
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

it("reads Undone after this side undoes the linked edit", async () => {
  render();
  await flush();
  const undo = [...host.querySelectorAll("button")].find(
    (button) => button.textContent?.trim() === "Undo",
  );
  expect(undo).toBeDefined();
  await act(async () => undo!.click());
  expect(host.textContent).toContain("Undone");
  expect(host.textContent).not.toContain("Undo no longer available");
});

it("keeps Undo no longer available when undo is already gone", async () => {
  harness.statusAvailable = false;
  render();
  await flush();
  expect(host.textContent).toContain("Undo no longer available");
  expect(host.textContent).not.toContain("Undone");
});

it("redraws a linked edit and its conflict without losing the target of Undo", async () => {
  const { __setClientSettingsForTests, persistClientSettingsPatch } =
    await import("../../hooks/useSettings");
  const { DEFAULT_CLIENT_SETTINGS } = await import("@t3tools/contracts/settings");
  __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
  render();
  await flush();
  act(() => host.querySelector<HTMLButtonElement>("[aria-expanded]")!.click());
  expect(host.querySelector("pre")?.textContent).toContain("+++ b/src/linked.txt");
  expect(host.textContent).toContain("Peer");
  expect(host.textContent).toContain("src/linked.txt");
  harness.command.mockResolvedValueOnce(
    AsyncResult.success({ conflicts: ["conflicts/marble.txt"] }),
  );
  await act(async () =>
    Array.from(host.querySelectorAll("button"))
      .find((node) => node.textContent === "Undo")!
      .click(),
  );
  expect(host.textContent).toContain("conflicts/marble.txt");
  try {
    await act(async () =>
      persistClientSettingsPatch({ screenRecordingPrivacy: true }, async () => {}),
    );
    expect(host.querySelector("pre")?.textContent).toContain("+new");
    expect(host.textContent).not.toMatch(/Peer|linked\.txt|marble/);
    expect(host.textContent).toMatch(/Undo all from “Chat \w+”/);
    expect(host.textContent).toMatch(/Changed since this edit: File \w+/);
    await act(async () =>
      Array.from(host.querySelectorAll("button"))
        .find((node) => node.textContent?.startsWith("Undo all"))!
        .click(),
    );
    expect(harness.command).toHaveBeenLastCalledWith({
      environmentId,
      input: {
        threadId,
        linkId: item.linkedEdit.linkId,
        editId: item.linkedEdit.editId,
        action: "undo-all",
      },
    });
  } finally {
    await act(async () =>
      persistClientSettingsPatch({ screenRecordingPrivacy: false }, async () => {}),
    );
  }
});
