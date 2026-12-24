import { act } from "react";
import { create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import { createMemoryStorage } from "../lib/storage";

let renderer: ReactTestRenderer;

/** A fresh window over what the last one saved. */
async function openWindow() {
  vi.resetModules();
  const { useKeptText } = await import("./useKeptText");
  return (box: string) => {
    const Field = (_props: { kept: ReturnType<typeof useKeptText> }) => null;
    const Box = () => <Field kept={useKeptText(box)} />;
    act(() => {
      renderer = create(<Box />);
    });
    const kept = () => renderer.root.findByType(Field).props.kept as ReturnType<typeof useKeptText>;
    return {
      text: () => kept()[0],
      write: (text: Parameters<ReturnType<typeof kept>[1]>[0]) => act(() => kept()[1](text)),
      close: () => act(() => renderer.unmount()),
    };
  };
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("window", new EventTarget());
  vi.stubGlobal("localStorage", createMemoryStorage());
});
afterEach(() => {
  act(() => renderer.unmount());
  vi.unstubAllGlobals();
  vi.resetModules();
});

it("keeps each box's own text through closing it and a restart, until it is emptied", async () => {
  const before = await openWindow();
  const comment = before("pull-request-comment:one");
  comment.write("Half a comm");
  comment.write((current) => `${current}ent`);
  comment.close();
  const other = before("pull-request-comment:two");
  expect(other.text()).toBe("");
  other.write("Sent already");
  other.write("");
  other.close();
  window.dispatchEvent(new Event("t3code:flush-pending-storage"));

  const after = await openWindow();
  const reopened = after("pull-request-comment:one");
  expect(reopened.text()).toBe("Half a comment");
  reopened.close();
  expect(after("pull-request-comment:two").text()).toBe("");
});
