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
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

type EditCommandMock = (input: { input: { action: string } }) => Promise<unknown>;

const harness = vi.hoisted(() => ({
  statusAvailable: true,
  command: vi.fn<EditCommandMock>(),
}));

vi.mock("@effect/atom-react", () => ({ useAtomValue: () => true }));
vi.mock("react-native", () => ({
  ScrollView: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  View: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
}));
vi.mock("../../components/AppText", () => ({ AppText: "span" }));
vi.mock("../../state/queries", () => ({
  useTurnItemDetail: () => ({ data: undefined, isPending: false }),
}));
vi.mock("../../state/server", () => ({
  serverEnvironment: { threadLinksEdits: { permissionAtom: () => ({}) } },
}));
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => harness.command }));
vi.mock("./RequestActionButton", () => ({
  RequestActionButton: ({
    label,
    disabled,
    onPress,
  }: {
    label: string;
    disabled?: boolean;
    onPress?: () => void;
  }) => (
    <button disabled={disabled} onClick={onPress}>
      {label}
    </button>
  ),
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
