// @vitest-environment jsdom

import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { ConnectionTransientError } from "@t3tools/client-runtime/connection";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

const startTurn = vi.hoisted(() => vi.fn());
vi.mock("../../state/use-orchestration-command", () => ({
  useOrchestrationCommand: () => startTurn,
}));

import { TellSubagentButton } from "./TellSubagentButton";
import { heldRowOrder, useHeldKeys } from "./useHeldRows";

/** Two lists, as the subagent list has them: a row that finishes moves from one to the other. */
function Lists(props: { readonly live: readonly string[]; readonly finished: readonly string[] }) {
  const { live, finished } = props;
  const keyOf = (id: string) => id;
  const { held, holdProps, onMessagingChange } = useHeldKeys(() => live);
  const shown =
    held === null ? live : heldRowOrder({ rows: live, all: [...live, ...finished], held, keyOf });
  const row = (id: string) => (
    <li key={id}>
      <TellSubagentButton
        child={
          { environmentId: EnvironmentId.make("here"), id: ThreadId.make(id) } as Parameters<
            typeof TellSubagentButton
          >[0]["child"]
        }
        title={id}
        working={live.includes(id)}
        onOpenChange={onMessagingChange}
      />
    </li>
  );
  return (
    <div data-list {...holdProps}>
      <ul data-live>{shown.map(row)}</ul>
      <ul data-finished>{finished.filter((id) => !shown.includes(id)).map(row)}</ul>
    </div>
  );
}

let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(() => root.unmount());
  container.remove();
  startTurn.mockReset();
  vi.unstubAllGlobals();
});

const show = (live: readonly string[], finished: readonly string[]) =>
  act(() => root.render(<Lists live={live} finished={finished} />));
const press = (label: string) =>
  act(() => document.querySelector<HTMLElement>(`button[aria-label="${label}"]`)!.click());
const box = () => document.querySelector<HTMLTextAreaElement>("textarea");
const type = (text: string) =>
  act(() => {
    const field = box()!;
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(field, text);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
const names = (list: string) =>
  [...container.querySelectorAll(`[data-${list}] button`)].map((button) =>
    button.getAttribute("aria-label"),
  );

it("keeps the message being typed while its subagent finishes", async () => {
  await show(["one", "two"], []);
  await press("Message two");
  expect(document.body.textContent).toContain("after this turn");
  await type("Also check the iPad");
  await show(["one"], ["two"]);
  expect(box()?.value).toBe("Also check the iPad");
  expect(document.body.textContent).toContain("starts on this");
  expect(names("live")).toEqual(["Message one", "Message two"]);

  startTurn.mockResolvedValue({ _tag: "Success" });
  await act(async () => box()!.form!.requestSubmit());
  expect(startTurn).toHaveBeenCalledTimes(1);
  // Sending closes the box, and the finished row takes its place among the finished.
  expect(names("live")).toEqual(["Message one"]);
  expect(names("finished")).toEqual(["Message two"]);
});

it("still has the unsent words after the row has moved", async () => {
  await show(["one", "two"], []);
  await press("Message two");
  await type("Not sent yet");
  await press("Message two");
  await show(["one"], ["two"]);
  expect(names("finished")).toEqual(["Message two"]);
  await press("Message two");
  expect(box()?.value).toBe("Not sent yet");
});

it("a message sent again after a lost answer is the same message", async () => {
  await show(["one"], []);
  await press("Message one");
  await type("Also check the iPad");
  // The connection drops: the message may have arrived all the same.
  startTurn.mockResolvedValue(
    AsyncResult.failure(
      Cause.fail(new ConnectionTransientError({ reason: "timeout", detail: "No answer." })),
    ),
  );
  const send = () => act(async () => box()!.form!.requestSubmit());
  const sent = () =>
    startTurn.mock.calls.map(([{ input }]) => [input.commandId, input.message.messageId]);
  await send();
  await send();
  expect(sent()[1]).toEqual(sent()[0]);
  await press("Message one");
  await show([], ["one"]);
  await press("Message one");
  expect(box()?.value).toBe("Also check the iPad");
  await send();
  expect(sent()[2]).toEqual(sent()[0]);
  // Typed anew it is another message, even with the same words.
  await type("");
  await type("Also check the iPad");
  await send();
  expect(sent()[3]).not.toEqual(sent()[0]);
});

it("warns before sending again when the subagent may already have the message", async () => {
  await show(["one"], []);
  await press("Message one");
  await type("Check the report");
  startTurn.mockResolvedValueOnce(AsyncResult.failure(Cause.interrupt()));
  await act(async () => box()!.form!.requestSubmit());
  expect(box()?.value).toBe("Check the report");
  expect(document.body.textContent).toContain("Check the subagent’s chat");
});
