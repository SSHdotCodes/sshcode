// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import {
  focusSecretRequestWhenSeen,
  useSecretRequestCardRef,
  useSecretRequestHidden,
} from "./secretRequestView";

let root: Root;
let host: HTMLDivElement;
/** Scrolls the card in or out of sight, as the browser reports it. */
let observers: Array<
  (
    entries: Array<{
      isIntersecting?: boolean;
      intersectionRatio: number;
      intersectionRect?: { height: number };
    }>,
  ) => void
> = [];
const scroll = (ratio: number, height = 0, index = observers.length - 1) =>
  act(async () =>
    observers[index]?.([
      { isIntersecting: ratio > 0, intersectionRatio: ratio, intersectionRect: { height } },
    ]),
  );

const Card = () => (
  <div ref={useSecretRequestCardRef("key")}>
    <input type="radio" />
    <input aria-label="Key" />
  </div>
);
const Notice = () => (useSecretRequestHidden("key") ? <p>Needs a key</p> : null);
const draw = (card: boolean) =>
  act(async () =>
    root.render(
      <>
        {card ? <Card /> : null}
        <Notice />
      </>,
    ),
  );
const wait = (ms: number) => act(async () => vi.advanceTimersByTime(ms));

beforeEach(() => {
  observers = [];
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal(
    "IntersectionObserver",
    class {
      constructor(
        report: (
          entries: Array<{
            isIntersecting?: boolean;
            intersectionRatio: number;
            intersectionRect?: { height: number };
          }>,
        ) => void,
      ) {
        observers.push(report);
      }
      observe() {}
      disconnect() {}
    },
  );
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("tells of a card only while it stays out of sight", async () => {
  await draw(true);
  await scroll(1);
  await wait(1000);
  expect(host.textContent).toBe("");
  // Scrolled by for a moment, then for good.
  await scroll(0);
  await wait(200);
  await scroll(1);
  await wait(1000);
  expect(host.textContent).toBe("");
  await scroll(0.2);
  await wait(300);
  expect(host.textContent).toBe("Needs a key");
  await scroll(1);
  expect(host.textContent).toBe("");
  // The timeline drops rows far from the ones shown.
  await draw(false);
  await wait(300);
  expect(host.textContent).toBe("Needs a key");
});

it("puts the cursor in the field once the card it was asked for comes into sight", async () => {
  await draw(true);
  await scroll(0);
  focusSecretRequestWhenSeen("key");
  expect(document.activeElement).toBe(document.body);
  await scroll(1);
  expect(document.activeElement).toBe(host.querySelector('[aria-label="Key"]'));
  // Only that once.
  (document.activeElement as HTMLElement).blur();
  await scroll(0);
  await scroll(1);
  expect(document.activeElement).toBe(document.body);
});

it("treats a tall card filling the viewport as visible, keeps split-view cards tracked independently, and drops focus if the user types first", async () => {
  await act(async () =>
    root.render(
      <>
        <Card key="pane-a" />
        <Card key="pane-b" />
        <Notice />
      </>,
    ),
  );
  // A tall card (e.g. at 200% zoom) can fill the viewport while intersectionRatio stays below 0.5.
  await scroll(0.3, 120, 0);
  await scroll(0.3, 120, 1);
  await wait(400);
  expect(host.textContent).toBe("");

  // Unmounting one split pane must not mark the still-visible pane's card as hidden.
  await act(async () =>
    root.render(
      <>
        <Card key="pane-a" />
        <Notice />
      </>,
    ),
  );
  await wait(400);
  expect(host.textContent).toBe("");

  // If the user starts typing before Show scrolls the card into view, do not steal focus later.
  await scroll(0, 0, 0);
  focusSecretRequestWhenSeen("key");
  window.dispatchEvent(new Event("keydown"));
  await scroll(1, 200, 0);
  expect(document.activeElement).toBe(document.body);
});
