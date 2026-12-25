// @vitest-environment jsdom
import { act, Activity } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import { ZoomIndicator } from "./ZoomIndicator";

let root: Root;
let host: HTMLDivElement;

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const show = (zoomFactor: number, mode: "visible" | "hidden" = "visible") =>
  act(() =>
    root.render(
      <Activity mode={mode}>
        <ZoomIndicator zoomFactor={zoomFactor} />
      </Activity>,
    ),
  );
const pillShown = () => host.querySelector("div")?.getAttribute("aria-hidden") === "false";
const wait = (ms: number) => act(() => vi.advanceTimersByTime(ms));

it("shows a new zoom for a moment, from the last change on", () => {
  show(1);
  expect(pillShown()).toBe(false);
  show(1.1);
  expect(pillShown()).toBe(true);
  wait(1000);
  show(1.25);
  wait(1000);
  expect(pillShown()).toBe(true);
  wait(600);
  expect(pillShown()).toBe(false);
});

it("still goes away when the chat was left right after zooming", () => {
  show(1);
  show(1.1);
  wait(200);
  show(1.1, "hidden");
  wait(10_000);
  show(1.1);
  wait(2000);
  expect(pillShown()).toBe(false);
});
