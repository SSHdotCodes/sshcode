// @vitest-environment jsdom
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

const state = vi.hoisted(() => ({ ids: 0, startTurn: vi.fn(), remember: vi.fn() }));
vi.mock("../../lib/uuid", () => ({ uuidv4: () => `id-${++state.ids}` }));
vi.mock("../../state/threads", () => ({ threadEnvironment: {} }));
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => state.startTurn }));
vi.mock("./relayedSubagentMessages", () => ({ rememberRelayedSubagentMessage: state.remember }));

import { useSendThroughParent } from "./useSendThroughParent";

it("passes a message on once when it is sent again after a lost answer", async () => {
  let bar!: ReturnType<typeof useSendThroughParent>;
  const subagent = {
    id: ThreadId.make("child"),
    environmentId: EnvironmentId.make("mac"),
    title: "Reviewer",
    lineage: { parentThreadId: ThreadId.make("parent") },
    runtimeMode: "full-access",
    interactionMode: "default",
  } as Parameters<typeof useSendThroughParent>[0];
  function Bar() {
    bar = useSendThroughParent(subagent);
    return null;
  }
  const root = createRoot(document.createElement("div"));
  await act(async () => root.render(<Bar />));

  state.startTurn.mockResolvedValue(AsyncResult.failure(Cause.interrupt()));
  expect(await bar.send("continue")).toBe(false);
  expect(await bar.send("continue")).toBe(false);
  expect(state.remember).not.toHaveBeenCalled();
  // Taken out of the field and typed anew, it is another message.
  bar.edited();
  state.startTurn.mockResolvedValue(AsyncResult.success(undefined));
  expect(await bar.send("continue")).toBe(true);
  expect(state.remember).toHaveBeenCalledExactlyOnceWith("child", "continue");

  const sent = state.startTurn.mock.calls.map(([call]) => call);
  expect(sent[0]).toMatchObject({ environmentId: "mac", input: { threadId: "parent" } });
  const ids = sent.map(({ input }) => [input.commandId, input.message.messageId]);
  expect(ids[1]).toEqual(ids[0]);
  expect(ids[2]).not.toEqual(ids[0]);
  await act(async () => root.unmount());
});
