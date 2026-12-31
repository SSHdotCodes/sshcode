// @vitest-environment jsdom
import { VirtualizedFile } from "@pierre/diffs";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import { type FilePostRender, useFileLineReveal } from "./useFileLineReveal";
import { selectActiveRightPanelSurface, useRightPanelStore } from "~/rightPanelStore";

const LINE_HEIGHT = 20;
const VIEW_HEIGHT = 400;
let postRender: FilePostRender;
let root: Root;

function Panel(props: { path: string; line: number | null; request: number }) {
  postRender = useFileLineReveal(props.path, `chat:${props.path}`, props.line, props.request);
  return null;
}
const rect = (top: number, height: number) => ({ top, bottom: top + height, height }) as DOMRect;

/** The file's view as the viewer builds it anew for each opened tab: `lines` rows of one height. */
async function open(path: string, line: number | null, request: number, lines = 1_000) {
  await act(async () => root.render(<Panel path={path} line={line} request={request} />));
  const view = document.createElement("div");
  view.className = "file-preview-virtualizer";
  const file = document.createElement("div");
  view.append(file);
  document.body.append(view);
  Object.defineProperty(view, "clientHeight", { value: VIEW_HEIGHT });
  Object.defineProperty(view, "scrollHeight", { value: lines * LINE_HEIGHT });
  view.getBoundingClientRect = () => rect(0, VIEW_HEIGHT);
  file.getBoundingClientRect = () => rect(-view.scrollTop, lines * LINE_HEIGHT);
  for (let number = 1; number <= lines; number += 1) {
    const row = document.createElement("div");
    row.dataset.line = String(number);
    row.getBoundingClientRect = () =>
      rect((number - 1) * LINE_HEIGHT - view.scrollTop, LINE_HEIGHT);
    file.append(row);
  }
  const instance = Object.create(VirtualizedFile.prototype, {
    file: { value: { name: path, contents: "\n".repeat(lines - 1) } },
    height: { value: lines * LINE_HEIGHT },
    getLinePosition: {
      value: (number: number) => ({ top: (number - 1) * LINE_HEIGHT, height: LINE_HEIGHT }),
    },
  }) as VirtualizedFile;
  postRender(file, instance, "mount");
  await vi.advanceTimersToNextFrame();
  return {
    view,
    close: () => {
      postRender(file, instance, "unmount");
      view.remove();
    },
  };
}
const topOf = (line: number) => (line - 1) * LINE_HEIGHT;
const centered = (line: number) => topOf(line) - (VIEW_HEIGHT - LINE_HEIGHT) / 2;

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  root = createRoot(document.createElement("div"));
});
afterEach(async () => {
  await act(async () => root.unmount());
  document.body.replaceChildren();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("never highlights a different line when the requested one is missing", async () => {
  const missing = await open("short.log", 999, 1, 100);
  expect(missing.view.querySelector("[data-file-link-reveal]")).toBeNull();
  missing.close();
  const present = await open("short.log", 80, 2, 100);
  expect(present.view.querySelector("[data-file-link-reveal]")?.getAttribute("data-line")).toBe(
    "80",
  );
  present.close();
});

it("opens a file again at the line it was left at", async () => {
  const first = await open("read.ts", null, 1);
  first.view.scrollTop = topOf(300) + 5;
  first.close();
  (await open("other.ts", null, 1)).close();

  const again = await open("read.ts", null, 1);
  expect(again.view.scrollTop).toBe(topOf(300) + 5);
  again.close();

  // It got shorter meanwhile: its end.
  const shorter = await open("read.ts", null, 1, 100);
  expect(shorter.view.scrollTop).toBe(100 * LINE_HEIGHT - VIEW_HEIGHT);
});

it("goes to a line that is asked for, and later to where the reader went from there", async () => {
  const linked = await open("linked.ts", 500, 1);
  expect(linked.view.scrollTop).toBe(centered(500));
  linked.close();
  const again = await open("linked.ts", 500, 1);
  expect(again.view.scrollTop).toBe(centered(500));
  again.view.scrollTop = topOf(700);
  again.close();
  const readOn = await open("linked.ts", 500, 1);
  expect(readOn.view.scrollTop).toBe(topOf(700));
  readOn.close();

  const nextLink = await open("linked.ts", 100, 2);
  expect(nextLink.view.scrollTop).toBe(centered(100));
});

it("follows a chat link even when the file's previous tab was closed", async () => {
  const ref = { environmentId: EnvironmentId.make("computer"), threadId: ThreadId.make("chat") };
  const panel = useRightPanelStore.getState();
  const follow = (line: number) => {
    panel.openFile(ref, "example.ts", line);
    const file = selectActiveRightPanelSurface(useRightPanelStore.getState().byThreadKey, ref);
    if (file?.kind !== "file") throw new Error("Missing file tab");
    return open(file.relativePath, file.revealLine, file.revealRequestId);
  };
  for (const line of [200, 800, 800]) {
    const linked = await follow(line);
    expect(linked.view.scrollTop).toBe(centered(line));
    linked.view.scrollTop = topOf(400);
    panel.closeSurface(ref, "file:example.ts");
    linked.close();
  }
});
