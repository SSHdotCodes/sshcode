// @vitest-environment jsdom
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { act, type ComponentProps } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import { ProviderSubagentBar } from "./ProviderSubagentBar";

type Send = NonNullable<ComponentProps<typeof ProviderSubagentBar>["onSendThroughParent"]>;

let host: HTMLDivElement;
let root: Root;
/** What reached the parent chat. */
let sent: Array<{ readonly id: string; readonly text: string }>;
let answerArrives: boolean;

const send: Send = async (text, sendOnce) => {
  const result = await sendOnce([text], async (id) => {
    sent.push({ id, text });
    return answerArrives ? AsyncResult.success({}) : AsyncResult.failure(Cause.interrupt());
  });
  return result._tag === "Success";
};
const show = (threadKey: string) =>
  act(async () =>
    root.render(
      <ProviderSubagentBar
        threadKey={threadKey}
        provider={null}
        showInstanceBadge={false}
        modelLabel="Haiku"
        effortLabel={null}
        status={null}
        onOpenParent={null}
        onSendThroughParent={send}
        sentThroughParent={[]}
      />,
    ),
  );
const field = () => host.querySelector("input")!;
const type = (text: string) =>
  act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field(), text);
    field().dispatchEvent(new Event("input", { bubbles: true }));
  });
const press = () =>
  act(async () =>
    host
      .querySelector("form")!
      .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })),
  );

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.createElement("div");
  root = createRoot(host);
  sent = [];
  answerArrives = true;
});
afterEach(async () => {
  await act(async () => root.unmount());
  vi.unstubAllGlobals();
});

it("sends a message again under its first id after a lost answer, and typed anew as another", async () => {
  await show("mac:one");
  await type("go on");
  answerArrives = false;
  await press();
  expect(field().value).toBe("go on");
  answerArrives = true;
  await press();
  expect(field().value).toBe("");
  await type("go on");
  await press();
  expect(sent).toHaveLength(3);
  expect(sent[1]!.id).toBe(sent[0]!.id);
  expect(sent[2]!.id).not.toBe(sent[0]!.id);
});

it("keeps what was typed with its own subagent when another one is shown in its place", async () => {
  await show("mac:one");
  await type("only for one");
  await show("mac:two");
  expect(field().value).toBe("");
  await show("mac:one");
  expect(field().value).toBe("only for one");
});

it("keeps a lost send with the draft when its bar is reopened", async () => {
  await show("mac:reopen");
  await type("check both");
  answerArrives = false;
  await press();
  await act(async () => root.render(null));
  await show("mac:reopen");
  expect(field().value).toBe("check both");
  answerArrives = true;
  await press();
  expect(sent[1]).toEqual(sent[0]);
});
