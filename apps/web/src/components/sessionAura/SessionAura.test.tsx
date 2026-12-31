// @vitest-environment jsdom
// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { RowWorkingGlow } from "./RowAura";
import { SessionAvatar } from "./SessionAvatar";
import { SessionAura, isSessionAuraRendered } from "./SessionAura";

interface ObservedRecord {
  readonly element: Element;
  readonly callback: IntersectionObserverCallback;
}

const observed: ObservedRecord[] = [];
const unobserved: Element[] = [];

class FakeIntersectionObserver implements IntersectionObserver {
  readonly root = null;
  readonly rootMargin: string;
  readonly scrollMargin = "0px";
  readonly thresholds = [0];
  private readonly callback: IntersectionObserverCallback;

  constructor(callback: IntersectionObserverCallback, options?: IntersectionObserverInit) {
    this.callback = callback;
    this.rootMargin = options?.rootMargin ?? "0px";
  }

  observe(element: Element) {
    observed.push({ element, callback: this.callback });
  }

  unobserve(element: Element) {
    unobserved.push(element);
  }

  disconnect() {}

  takeRecords(): IntersectionObserverEntry[] {
    return [];
  }
}

function triggerIntersection(element: Element, isIntersecting: boolean) {
  for (const record of observed) {
    if (record.element === element) {
      record.callback(
        [{ target: element, isIntersecting } as IntersectionObserverEntry],
        {} as IntersectionObserver,
      );
    }
  }
}

let root: Root | null = null;
let container: HTMLDivElement | null = null;

beforeEach(() => {
  observed.length = 0;
  unobserved.length = 0;
  vi.stubGlobal("IntersectionObserver", FakeIntersectionObserver);
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  container?.remove();
  container = null;
  vi.unstubAllGlobals();
});

describe("SessionAura", () => {
  it("fits a wide logo and resets the treatment when the picture changes", () => {
    act(() => root!.render(<SessionAvatar picture="logo.png" size={32} />));
    const logo = container!.querySelector("img")!;
    Object.defineProperties(logo, { naturalWidth: { value: 297 }, naturalHeight: { value: 80 } });
    act(() => {
      logo.dispatchEvent(new Event("load"));
    });
    expect(logo.hasAttribute("data-wordmark")).toBe(true);
    act(() => root!.render(<SessionAvatar picture="portrait.png" size={32} />));
    expect(container!.querySelector("img")!.hasAttribute("data-wordmark")).toBe(false);
  });

  it("skips mounting DOM nodes for quiet resting rows while keeping asking, unread, and live rows", () => {
    expect(isSessionAuraRendered("rest", "quiet")).toBe(false);
    expect(isSessionAuraRendered("rest", "failed")).toBe(false);
    expect(isSessionAuraRendered("rest", "working")).toBe(false);
    expect(isSessionAuraRendered("rest", "asking")).toBe(true);
    expect(isSessionAuraRendered("rest", "unread")).toBe(true);
    expect(isSessionAuraRendered("live", "quiet")).toBe(true);

    act(() =>
      root!.render(
        <>
          <SessionAura
            effect="waves"
            color="oklch(0.76 0.16 210)"
            seed="quiet-row"
            presence="rest"
            tone="quiet"
          />
          <SessionAura
            effect="waves"
            color="oklch(0.76 0.16 210)"
            seed="asking-row"
            presence="rest"
            tone="asking"
          />
          <SessionAura
            effect="waves"
            color="oklch(0.76 0.16 210)"
            seed="unread-row"
            presence="rest"
            tone="unread"
          />
        </>,
      ),
    );

    const auras = container!.querySelectorAll("[data-session-aura]");
    expect(auras).toHaveLength(2);
    expect([...auras].map((el) => el.getAttribute("data-tone"))).toEqual(["asking", "unread"]);
    expect(observed).toHaveLength(0);
  });

  it("pauses live aura animations via data-aura-offscreen when scrolled out of view and resumes in view", () => {
    act(() =>
      root!.render(
        <SessionAura
          effect="waves"
          color="oklch(0.76 0.16 210)"
          seed="working-row"
          presence="live"
          tone="working"
        />,
      ),
    );

    const aura = container!.querySelector<HTMLElement>("[data-session-aura]");
    expect(aura).not.toBeNull();
    expect(observed).toHaveLength(1);
    expect(observed[0]!.element).toBe(aura);
    expect(aura!.hasAttribute("data-aura-offscreen")).toBe(false);

    triggerIntersection(aura!, false);
    expect(aura!.hasAttribute("data-aura-offscreen")).toBe(true);

    triggerIntersection(aura!, true);
    expect(aura!.hasAttribute("data-aura-offscreen")).toBe(false);

    act(() => root!.unmount());
    root = null;
    expect(unobserved).toContain(aura);
  });

  it("takes the working glow's animation away while its row is out of sight", () => {
    // jsdom leaves out rules inside a media query, so this one comes without its wrapper.
    const css = NodeFS.readFileSync(NodePath.join(import.meta.dirname, "sessionAura.css"), "utf8")
      .replaceAll(/\/\*[\s\S]*?\*\//g, "")
      .replaceAll(
        /@media \(prefers-reduced-motion: no-preference\) \{((?:[^{}]*\{[^{}]*\})*)\s*\}/g,
        "$1",
      );
    const style = document.createElement("style");
    style.textContent = Array.from(css.matchAll(/[^{}]*\[data-row-glow\][^{}]*\{[^{}]*\}/g)).join(
      "\n",
    );
    document.head.append(style);
    try {
      act(() => root!.render(<RowWorkingGlow />));
      const glow = container!.querySelector<HTMLElement>("[data-row-glow]")!;
      const animation = () => getComputedStyle(glow).animation;
      expect(animation()).toContain("row-glow-breathe");
      triggerIntersection(glow, false);
      expect(animation()).toBe("none");
      triggerIntersection(glow, true);
      expect(animation()).toContain("row-glow-breathe");
    } finally {
      style.remove();
    }
  });

  it("groups additive layers inside one blend container while keeping normal layers outside", () => {
    act(() =>
      root!.render(
        <SessionAura
          effect="embers"
          color="oklch(0.76 0.16 210)"
          seed="embers-row"
          presence="live"
          tone="working"
        />,
      ),
    );

    const aura = container!.querySelector<HTMLElement>("[data-session-aura]")!;
    const blendGroups = aura.querySelectorAll('[data-aura="blend"]');
    expect(blendGroups).toHaveLength(1);
    const blendGroup = blendGroups[0]!;
    expect(blendGroup.querySelectorAll('[data-aura~="ember"]').length).toBeGreaterThan(0);
    expect(blendGroup.querySelector('[data-aura~="light"]')).not.toBeNull();
    expect(blendGroup.querySelector('[data-aura~="sheen"]')).not.toBeNull();
    expect(blendGroup.querySelector('[data-aura~="heat"]')).toBeNull();
    expect(aura.querySelector('[data-aura~="live"] > [data-aura~="heat"]')).not.toBeNull();
    expect(blendGroup.querySelector('[data-aura~="rim"]')).toBeNull();
    expect(aura.querySelector('[data-aura~="live"] > [data-aura~="rim"]')).not.toBeNull();
  });
});
