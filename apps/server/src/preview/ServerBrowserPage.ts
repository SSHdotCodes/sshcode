// @effect-diagnostics nodeBuiltinImport:off globalDate:off globalTimers:off - Playwright callbacks run outside the Effect runtime.

import {
  PREVIEW_WAIT_TEXT_CASE_MISMATCH,
  PROVIDER_SEND_TURN_MAX_FILE_BYTES,
  type PreviewAutomationClickInput,
  type PreviewAutomationConsoleEntry,
  type PreviewAutomationDragInput,
  type PreviewAutomationEvaluateInput,
  type PreviewAutomationHoverInput,
  type PreviewAutomationNetworkEntry,
  type PreviewAutomationPressInput,
  type PreviewAutomationScrollInput,
  type PreviewAutomationSelectInput,
  type PreviewAutomationSelectResult,
  type PreviewAutomationSnapshot,
  type PreviewAutomationTypeInput,
  type PreviewAutomationUploadInput,
  type PreviewAutomationWaitForInput,
} from "@t3tools/contracts";
import { constVoid } from "effect/Function";
import type { CDPSession, ElementHandle, Frame, JSHandle, Locator, Page } from "playwright-core";
import * as NodeCrypto from "node:crypto";
import * as NodeZlib from "node:zlib";
import { BrowserControlInterrupted } from "./SessionControl.ts";

const MAX_EVALUATION_BYTES = 64_000;
const MAX_VISIBLE_TEXT_LENGTH = 20_000;
// Observations compact the tree and then apply the agent's maxChars, so the raw
// tree must hold more than that budget or compaction can't show more of the page.
const MAX_ACCESSIBILITY_TREE_LENGTH = 400_000;
const MAX_SCREENSHOT_WIDTH = 1280;
const WAIT_POLL_MS = 100;
export const DIAGNOSTIC_BUFFER_LIMIT = 200;

export class ServerBrowserOperationError extends Error {
  readonly tag: string;
  readonly detail: unknown;

  constructor(tag: string, message: string, detail?: unknown) {
    super(message);
    this.tag = tag;
    this.detail = detail;
  }
}

export const toOperationError = (cause: unknown): ServerBrowserOperationError => {
  if (cause instanceof BrowserControlInterrupted)
    return new ServerBrowserOperationError(
      "PreviewAutomationControlInterruptedError",
      cause.message,
      cause.reason,
    );
  if (cause instanceof ServerBrowserOperationError) return cause;
  const message = cause instanceof Error ? cause.message : String(cause);
  const firstLine = (message.split("\n")[0] ?? message).slice(0, 500);
  // Playwright's first line omits the actionable part of its call log.
  const timeoutReason = /intercepts pointer events/i.test(message)
    ? "covered"
    : /element is not visible/i.test(message)
      ? "hidden"
      : /element is not enabled/i.test(message)
        ? "disabled"
        : /element.*(?:detached|not attached)/i.test(message)
          ? "detached"
          : undefined;
  if (
    /aria-ref/.test(message) &&
    (timeoutReason === "detached" ||
      (timeoutReason === undefined && /not found|no element|failed to find|Timeout/i.test(message)))
  ) {
    return new ServerBrowserOperationError("PreviewAutomationInvalidSelectorError", "Stale ref.", {
      staleRef: true,
    });
  }
  if (cause instanceof Error && cause.name === "TimeoutError") {
    // It is there and enabled, so waiting longer would not help either.
    if (/element is not editable/i.test(message))
      return new ServerBrowserOperationError(
        "PreviewAutomationTargetNotEditableError",
        "This field is read-only.",
      );
    return new ServerBrowserOperationError("PreviewAutomationTimeoutError", firstLine, {
      ...(timeoutReason !== undefined
        ? { reason: timeoutReason }
        : /waiting for locator|locator\./i.test(message)
          ? { reason: "absent" }
          : {}),
      // Playwright logs this right before it sends the page any input.
      ...(/performing .* action/i.test(message) ? {} : { notRun: true }),
    });
  }
  if (
    /while parsing (?:css )?selector|Unknown engine|Unexpected token|strict mode violation|not a valid selector/i.test(
      message,
    )
  ) {
    return new ServerBrowserOperationError("PreviewAutomationInvalidSelectorError", firstLine);
  }
  if (/not an <input>|not editable|not an editable/i.test(message)) {
    return new ServerBrowserOperationError("PreviewAutomationTargetNotEditableError", firstLine);
  }
  if (navigationInterrupted(cause))
    return new ServerBrowserOperationError(
      "PreviewAutomationExecutionError",
      "Navigation interrupted observation.",
      {
        navigationInterrupted: true,
      },
    );
  return new ServerBrowserOperationError("PreviewAutomationExecutionError", firstLine);
};

const navigationInterrupted = (cause: unknown): boolean =>
  cause instanceof ServerBrowserOperationError
    ? typeof cause.detail === "object" &&
      cause.detail !== null &&
      "navigationInterrupted" in cause.detail &&
      cause.detail.navigationInterrupted === true
    : cause instanceof Error &&
      /Execution context was destroyed|Cannot find context with specified id|Unable to adopt element handle from a different document/i.test(
        cause.message,
      );

const DEFAULT_TIMEOUT_MS = 15_000;

interface PageRefs {
  generation: number;
  /** Of refs inside the page's frames, which navigate on their own, as adverts do. */
  frameGeneration: number;
  navigation: number;
  /** Playwright's own ref for each one the latest snapshot shows. */
  refs: Map<string, string>;
  /** The number each of Playwright's refs goes by while its document stays. */
  readonly numbers: Map<string, string>;
  /** Fields already seen as hidden in each frame, so a "show password" toggle stays masked. */
  readonly seenHidden: Map<Frame, JSHandle<WeakSet<object>>>;
}

const pageRefs = new WeakMap<Page, PageRefs>();
let refGeneration = 0;
const nextRefGeneration = () => ++refGeneration;
// Refs appear on every control, and a plain number costs a model about half of what mixed
// letters do. One count for all tabs from a random start, so a ref from another page, another
// tab or before a server restart never names a new element.
const FIRST_REF = 100_000;
const AFTER_LAST_REF = 1_000_000;
let nextRef = NodeCrypto.randomInt(FIRST_REF, AFTER_LAST_REF);
const newRef = () => {
  const ref = `e${nextRef}`;
  nextRef = nextRef + 1 === AFTER_LAST_REF ? FIRST_REF : nextRef + 1;
  return ref;
};
/** A page that replaces its elements for days would otherwise keep a number for each. */
const MAX_NUMBERED_REFS = 20_000;

/** A takeover revokes previously issued refs even when the document stays unchanged. */
export const invalidateRefs = (page: Page) => {
  const state = pageRefs.get(page);
  if (state) {
    state.generation = nextRefGeneration();
    state.frameGeneration = nextRefGeneration();
    state.refs.clear();
    state.numbers.clear();
  }
};

const isFrameRef = (nativeRef: string) => nativeRef.startsWith("f");

/** A frame that navigates or leaves takes only the frames' refs with it. */
const invalidateFrameRefs = (state: PageRefs) => {
  state.frameGeneration = nextRefGeneration();
  for (const [ref, nativeRef] of state.refs) if (isFrameRef(nativeRef)) state.refs.delete(ref);
  for (const nativeRef of state.numbers.keys())
    if (isFrameRef(nativeRef)) state.numbers.delete(nativeRef);
};

const refsFor = (page: Page) => {
  let state = pageRefs.get(page);
  if (!state) {
    state = {
      generation: nextRefGeneration(),
      frameGeneration: nextRefGeneration(),
      navigation: 0,
      refs: new Map<string, string>(),
      numbers: new Map<string, string>(),
      seenHidden: new Map<Frame, JSHandle<WeakSet<object>>>(),
    };
    pageRefs.set(page, state);
    const current = state;
    const forgetHidden = (frame?: Frame) => {
      if (frame !== undefined) {
        const handle = current.seenHidden.get(frame);
        if (handle) {
          current.seenHidden.delete(frame);
          void handle.dispose().catch(constVoid);
        }
        return;
      }
      for (const handle of current.seenHidden.values()) void handle.dispose().catch(constVoid);
      current.seenHidden.clear();
    };
    const navigated = (frame: Frame) => {
      current.navigation++;
      if (frame === page.mainFrame()) {
        forgetHidden();
        invalidateRefs(page);
      } else {
        forgetHidden(frame);
        invalidateFrameRefs(current);
      }
    };
    page.on("framenavigated", navigated);
    page.on("framedetached", navigated);
  }
  return state;
};

/**
 * The ref in a locator that is only a ref, however it was copied: `[ref=e123456]`, `e123456`.
 * `ab12-e3` is one from before refs were numbers, which an agent may still have in its chat.
 */
const refIn = (page: Page, selector: string): string | undefined => {
  const ref = selector.replace(/^[\s@[]*(?:(?:aria-)?ref\s*=)?[\s"'<[]*|[\s"'>\]]*$/g, "");
  return pageRefs.get(page)?.refs.has(ref) || /^(?:[0-9a-z]{4}-)?(?:f\d+)?e\d+$/.test(ref)
    ? ref
    : undefined;
};

const visibleTarget = (locator: Locator): Locator =>
  typeof locator.filter === "function" ? locator.filter({ visible: true }) : locator;

/** When a visible-only locator times out as absent, report "hidden" if matching hidden nodes exist. */
const reclassifyHiddenTimeout = async <A>(
  rawLocators: ReadonlyArray<Locator | null | undefined>,
  run: () => Promise<A>,
): Promise<A> => {
  try {
    return await run();
  } catch (cause) {
    const error = toOperationError(cause);
    const detail =
      typeof error.detail === "object" && error.detail !== null
        ? (error.detail as { readonly reason?: string; readonly notRun?: boolean })
        : undefined;
    if (error.tag === "PreviewAutomationTimeoutError" && detail?.reason === "absent") {
      for (const raw of rawLocators) {
        if (!raw || typeof raw.count !== "function") continue;
        const [total, visible] = await withDeadline(
          Promise.all([raw.count(), visibleTarget(raw).count()]),
          150,
          () => new Error("timeout"),
        ).catch(() => [0, 0] as const);
        if (total > 0 && visible === 0) {
          throw new ServerBrowserOperationError(error.tag, error.message, {
            ...detail,
            reason: "hidden",
          });
        }
      }
    }
    throw cause;
  }
};

interface ResolvedTarget {
  readonly locator: Locator;
  /** Non-null when visibility filtering was applied to a non-ref locator. */
  readonly raw: Locator | null;
}

const resolveTarget = async (
  page: Page,
  input: {
    readonly locator?: string | undefined;
    readonly selector?: string | undefined;
    readonly timeoutMs?: number | undefined;
  },
  mode: "action" | "wait" | "upload" = "action",
): Promise<ResolvedTarget | null> => {
  const selector = input.locator ?? input.selector;
  if (selector === undefined) return null;
  // Ignore quoted/escaped CSS values when looking for a selector-engine boundary.
  const engines = selector.replace(
    /\\.|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`/g,
    " ",
  );
  const count = (locator: Locator) =>
    withDeadline(
      locator.count(),
      input.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      () =>
        new ServerBrowserOperationError(
          "PreviewAutomationTimeoutError",
          "The page did not answer.",
          { notRun: true },
        ),
    );
  const ref = refIn(page, selector);
  if (ref !== undefined || /(?:^|>>)\s*\*?aria-ref\s*=/.test(engines)) {
    const nativeRef = ref === undefined ? undefined : pageRefs.get(page)?.refs.get(ref);
    // A ref names a node that was already present. Waiting for a replacement
    // wastes the action timeout and could act on the next document instead.
    const locator = nativeRef === undefined ? undefined : page.locator(`aria-ref=${nativeRef}`);
    if (!locator || (await count(locator)) === 0 || !pageRefs.get(page)?.refs.has(ref!)) {
      throw new ServerBrowserOperationError(
        "PreviewAutomationInvalidSelectorError",
        "This element ref is stale or belongs to another tab. Take a fresh snapshot and use its locator.",
        { staleRef: true },
      );
    }
    return { locator, raw: null };
  }
  const locator = page.locator(selector);
  // Responsive layouts can have hidden and visible copies of a control, including ones
  // that render after the call starts. Keep strict matching among visible copies.
  if (mode === "upload") return { locator, raw: null };
  if (mode === "wait") return (await count(locator)) > 0 ? { locator, raw: null } : null;
  const visible = visibleTarget(locator);
  return { locator: visible, raw: visible === locator ? null : locator };
};

const targetLocator = async (
  page: Page,
  input: {
    readonly locator?: string | undefined;
    readonly selector?: string | undefined;
    readonly timeoutMs?: number | undefined;
  },
  mode: "action" | "wait" | "upload" = "action",
): Promise<Locator | null> => (await resolveTarget(page, input, mode))?.locator ?? null;

/** Shows the agent's pointer to viewers before an action lands at that point. */
export type PointerReporter = (
  point: { readonly x: number; readonly y: number },
  phase: "move" | "click",
) => Promise<void>;
const noPointer: PointerReporter = async () => {};

/**
 * The part of the page on screen, in the page's own pixels. Playwright knows only the size it set itself:
 * not that of a tab the desktop app draws, nor how much of the page a zoomed tab shows.
 */
const shownView = (page: Page) =>
  page.evaluate(
    "({ width: innerWidth, height: innerHeight, pixelRatio: devicePixelRatio })",
  ) as Promise<{ readonly width: number; readonly height: number; readonly pixelRatio: number }>;

/** Scrolling and showing the cursor spend the same timeout as the input.
 * Playwright treats zero as unlimited. Never start late input with it. */
const pointerDeadline = (timeoutMs = DEFAULT_TIMEOUT_MS) => {
  const deadline = performance.now() + timeoutMs;
  return () => {
    const left = Math.ceil(deadline - performance.now());
    if (left <= 0)
      throw new ServerBrowserOperationError(
        "PreviewAutomationTimeoutError",
        "The target was not ready in time.",
        { notRun: true },
      );
    return left;
  };
};

/** The viewport point an action will hit: the target's center after scrolling it into view. */
const targetPoint = async (
  page: Page,
  locator: Locator | null,
  input: { readonly x?: number | undefined; readonly y?: number | undefined },
  remaining: () => number,
) => {
  if (locator === null) {
    const point = { x: input.x ?? 0, y: input.y ?? 0 };
    const view = await shownView(page).catch(() => null);
    // Chrome drops a click out there without a word.
    if (view && (point.x < 0 || point.y < 0 || point.x >= view.width || point.y >= view.height))
      throw new ServerBrowserOperationError(
        "PreviewAutomationExecutionError",
        `Point ${point.x},${point.y} is outside the ${view.width}x${view.height} view. Scroll first.`,
      );
    return point;
  }
  for (;;) {
    try {
      await locator.scrollIntoViewIfNeeded({ timeout: remaining() });
      break;
    } catch (cause) {
      // The page drew the element anew in that moment. Actions wait for the next one by themselves,
      // while a ref names just the one that is gone.
      const message = String(cause);
      if (!/not attached to the DOM/.test(message) || /aria-ref/.test(message)) throw cause;
    }
  }
  const box = await locator.boundingBox({ timeout: remaining() });
  if (box) return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
  const view = await shownView(page);
  return { x: view.width / 2, y: view.height / 2 };
};

const SNAPSHOT_SCRIPT = `(() => {
  return {
    url: location.href,
    title: document.title,
    loading: document.readyState !== "complete",
    visibleText: (document.body?.innerText || "").slice(0, ${MAX_VISIBLE_TEXT_LENGTH}),
    interactiveElements: [],
  };
})()`;

/**
 * A screenshot waits for the page's next frame, and a page that is not being
 * painted never sends one. Past this the snapshot fails, so the tab's capture
 * lock and control queue free for the next request; the desktop app answers
 * sooner with the reason when it can tell.
 */
export const SNAPSHOT_SCREENSHOT_TIMEOUT_MS = 12_000;

/** Settles with `work`, or rejects with `onTimeout()` after `timeoutMs`. `work` keeps running. */
export const withDeadline = <A>(
  work: Promise<A>,
  timeoutMs: number,
  onTimeout: () => Error,
): Promise<A> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(onTimeout()), timeoutMs);
  });
  void work.catch(constVoid);
  return Promise.race([work, expired]).finally(() => clearTimeout(timer));
};

/**
 * Chromium opens a <select>'s list in a window of its own. A viewer sees at most a picture of it, and
 * clicks meant for the list land on the page beneath. When `personPresses` ran just before a press on a
 * <select>, the page draws that list itself, where clicks arrive. Agents choose without opening the list.
 */
export const LIST_SCRIPT = `(() => {
  let pressedUntil = 0;
  let drawn;
  globalThis.personPresses = () => { pressedUntil = performance.now() + 5000; };
  addEventListener("mousedown", (event) => {
    const byPerson = performance.now() < pressedUntil;
    pressedUntil = 0;
    const select = event.composedPath()[0];
    if (!byPerson || !event.isTrusted || event.button !== 0 || !(select instanceof HTMLSelectElement)) return;
    if (select.multiple || select.size > 1 || select.matches(":open")) return;
    // The style of the list pressed before would count for this one too, and go with that list.
    if (drawn && drawn.select !== select) drawn.remove();
    const look = getComputedStyle(select);
    if (look.appearance === "base-select") return;
    const root = select.getRootNode();
    const sheet = new CSSStyleSheet();
    const open = "select:is(:active, :open)";
    const ownArrow = look.appearance === "none";
    // Open it looks as it does closed, and its list like Chromium's own.
    const kept = ["color", "background-color", "border-radius", "font-family", "font-size", "font-style", "font-weight"];
    sheet.replaceSync(
      open + ", " + open + "::picker(select) { appearance: base-select !important; }" +
      open + " { " + kept.map((name) => name + ": " + look.getPropertyValue(name) + "; ").join("") +
      "box-sizing: border-box !important; min-height: 0 !important; align-items: center; white-space: nowrap; " +
      "width: " + select.offsetWidth + "px !important; height: " + select.offsetHeight + "px !important; " +
      "padding: " + (ownArrow ? look.padding : "0 4px") + "; }" +
      open + " option::checkmark { display: none; }" +
      open + " option:checked { background: Highlight; color: HighlightText; }" +
      (ownArrow ? open + "::picker-icon { display: none; }" : "")
    );
    root.adoptedStyleSheets = [...root.adoptedStyleSheets, sheet];
    const remove = () => {
      root.adoptedStyleSheets = root.adoptedStyleSheets.filter((other) => other !== sheet);
      if (drawn?.select === select) drawn = undefined;
    };
    drawn = { select, remove };
    const settle = () => {
      if (select.matches(":is(:active, :open)")) requestAnimationFrame(settle);
      else remove();
    };
    requestAnimationFrame(settle);
  }, true);
  // Such a list takes any space for a pick: "New Z" would choose New York. Chromium's own finds New Zealand.
  let typed = "";
  let typedUntil = 0;
  addEventListener("keydown", (event) => {
    if (!event.isTrusted || event.key === "Shift" || !drawn?.select.matches(":open")) return;
    if (event.key.length !== 1 || event.ctrlKey || event.metaKey) {
      typed = "";
      return;
    }
    typed = ((performance.now() < typedUntil ? typed : "") + event.key).trimStart().toLowerCase();
    typedUntil = performance.now() + 1000;
    if (!typed.includes(" ")) return;
    event.preventDefault();
    [...drawn.select.options]
      .find((option) => !option.matches(":disabled") && option.label.trim().toLowerCase().startsWith(typed))
      ?.focus();
  }, true);
})();`;

// Scaled captures repaint live screencasts, so callers pause them. Clips use document offsets.
export const captureViewport = async (
  page: Page,
  cdp: CDPSession,
  options: { readonly format: "png" | "jpeg"; readonly quality?: number; readonly scale: number },
) => {
  let clip;
  if (options.scale < 1) {
    const { width, height } = await shownView(page);
    const { cssVisualViewport } = await cdp.send("Page.getLayoutMetrics");
    // A clip counts in the window's pixels, of which a page the desktop app zooms has more or fewer.
    const zoom = cssVisualViewport.zoom ?? 1;
    clip = {
      x: cssVisualViewport.pageX * zoom,
      y: cssVisualViewport.pageY * zoom,
      width: width * zoom,
      height: height * zoom,
      scale: options.scale,
    };
  }
  const { data } = await cdp.send("Page.captureScreenshot", {
    format: options.format,
    ...(options.quality === undefined ? {} : { quality: options.quality }),
    ...(clip ? { clip } : {}),
  });
  return data;
};

/*
 * Playwright's tree prints the value of every input and textarea, whatever its
 * role, and folds a field's value into other elements' names when they are
 * labelled by it. Agents read this tree from tabs a person types into, so text
 * a field hides on screen is hidden here too. Each frame's hidden fields are
 * read before and after the tree, and every place the tree prints a value
 * either read saw is masked. A value can still go A→C→A between the reads, so
 * each frame also counts edits to its hidden fields from before the first read
 * to after the second. When the reads or the count cannot vouch for the tree,
 * it is captured once more and then withheld, never shown partly checked.
 */
const MASK = "••••••••";
// Values this short also occur inside unrelated words, so they are masked only
// where they stand alone.
const MIN_INFIX_MASK_LENGTH = 4;
const HIDDEN_FIELDS_READ_TIMEOUT_MS = 2_000;
/** How long the tree waits for frames that answered nothing until then; they stay empty in it. */
const SILENT_FRAMES_TREE_TIMEOUT_MS = 3_000;
// Fit one Playwright retry (1 s) inside the two seconds for an action's observation.
const PENDING_FRAMES_TREE_TIMEOUT_MS = 1_200;
// What one snapshot checks. Past this the tree is withheld; values are never
// shortened to fit.
const HIDDEN_FIELD_LIMITS = { fields: 200, length: 8_192 };
const TOO_MUCH_HIDDEN_TEXT = "the page has more hidden field text than a snapshot checks.";
const FRAME_UNCHECKED = "a frame's password fields could not be checked.";

const withheldTree = (reason: string) =>
  `(Accessibility tree withheld: ${reason} Take another snapshot.)`;

/** The reads around a capture could not vouch for its tree; capture once more. */
class HiddenFieldsUnsettled extends Error {}

/** A frame did not answer in time, such as one that hangs or whose server never replies. */
class FrameSilent extends Error {}

interface ViewportRect {
  readonly left: number;
  readonly top: number;
  readonly width: number;
  readonly height: number;
}

interface HiddenFieldSnapshot {
  readonly values: ReadonlyArray<string>;
  /** For each value, whether the field gives none of it away on screen: it is empty or draws dots. */
  readonly covered: ReadonlyArray<boolean>;
  readonly rects: ReadonlyArray<ViewportRect & { readonly covered: boolean }>;
}

/**
 * One frame's hidden fields in document order: password inputs, password fields
 * a "show password" toggle revealed, and fields CSS masks. Empty ones count, so
 * clearing a field reads as a change. Runs read-only on Playwright's
 * shadow-piercing `input, textarea` match, and returns null past the limits
 * without sending any value.
 */
const hiddenFieldsInFrame = (
  elements: ReadonlyArray<unknown>,
  {
    limits,
    seen,
  }: {
    readonly limits: { readonly fields: number; readonly length: number };
    readonly seen?: WeakSet<object> | undefined;
  },
): HiddenFieldSnapshot | null => {
  const values: Array<string> = [];
  const allCovered: Array<boolean> = [];
  const rects: Array<ViewportRect & { readonly covered: boolean }> = [];
  for (const element of elements) {
    const field = element as {
      readonly type: string;
      readonly value: string;
      getAttribute(name: string): string | null;
      getBoundingClientRect(): ViewportRect;
    };
    // Browsers draw a password input's dots with this property too.
    const dots = !/^(?:none)?$/.test(
      (
        globalThis as unknown as {
          getComputedStyle(element: unknown): { getPropertyValue(name: string): string };
        }
      )
        .getComputedStyle(field)
        .getPropertyValue("-webkit-text-security"),
    );
    const hidden =
      dots ||
      field.type === "password" ||
      /\b(?:(?:current|new)-password|one-time-code|cc-(?:number|csc))\b/i.test(
        field.getAttribute("autocomplete") ?? "",
      ) ||
      seen?.has(field) === true;
    if (!hidden) continue;
    seen?.add(field);
    const value = field.value;
    if (values.length === limits.fields || value.length > limits.length) return null;
    const covered = dots || value === "";
    values.push(value);
    allCovered.push(covered);
    const rect = field.getBoundingClientRect();
    if (rect.width > 0 && rect.height > 0) {
      const { left, top, width, height } = rect;
      rects.push({ left, top, width, height, covered });
    }
  }
  return { values, covered: allCovered, rects };
};

type HiddenFieldRead =
  | (Omit<HiddenFieldSnapshot, "rects"> & { readonly rects: HiddenFieldSnapshot["rects"] | null })
  | "overflow"
  | "unread";

interface HiddenFieldEditCount {
  readonly seen: WeakSet<object>;
  stop(): number;
}

/**
 * Counts `input` and `reset` events on one frame's hidden fields. Typing,
 * pasting, autofill and Playwright's fill all send a composed `input` event,
 * which reaches the window from any shadow root. `change` is left out: it also
 * fires when a field typed into earlier loses focus. The count lives only in
 * the handle this process holds: no value is kept, and nothing is added to the
 * page's globals, DOM or prototypes. Edits a script makes without an event are
 * not counted; the reads around the tree still catch those that stay.
 */
const startHiddenFieldEditCount = (existing?: WeakSet<object>): HiddenFieldEditCount => {
  const seen = existing ?? new WeakSet<object>();
  const isHidden = (element: unknown) => {
    const field = element as {
      readonly type?: string;
      getAttribute?(name: string): string | null;
    };
    const hidden =
      field.type === "password" ||
      /\b(?:(?:current|new)-password|one-time-code|cc-(?:number|csc))\b/i.test(
        field.getAttribute?.("autocomplete") ?? "",
      ) ||
      !/^(?:none)?$/.test(
        (
          globalThis as unknown as {
            getComputedStyle(element: unknown): { getPropertyValue(name: string): string };
          }
        )
          .getComputedStyle(field)
          .getPropertyValue("-webkit-text-security"),
      ) ||
      seen.has(field);
    if (hidden) seen.add(field);
    return hidden;
  };
  const types = ["input", "reset"];
  let edits = 0;
  const onEdit = (event: unknown) => {
    try {
      const target = (event as { composedPath(): ReadonlyArray<unknown> }).composedPath()[0] as
        | { readonly localName?: string; readonly elements?: ArrayLike<unknown> }
        | undefined;
      const fields =
        target?.localName === "form"
          ? Array.from(target.elements ?? [])
          : target?.localName === "input" || target?.localName === "textarea"
            ? [target]
            : [];
      if (fields.some(isHidden)) edits++;
    } catch {
      edits++;
    }
  };
  const win = globalThis as unknown as {
    addEventListener(type: string, listener: (event: unknown) => void, capture: boolean): void;
    removeEventListener(type: string, listener: (event: unknown) => void, capture: boolean): void;
  };
  for (const type of types) win.addEventListener(type, onEdit, true);
  return {
    seen,
    stop: () => {
      for (const type of types) win.removeEventListener(type, onEdit, true);
      return edits;
    },
  };
};

/** Stops a count, returning its edits, or null when it was lost with its document. */
const stopEditCount = async (count: JSHandle<HiddenFieldEditCount>) => {
  const stopped = count
    .evaluate((counter) => counter.stop())
    .finally(() => count.dispose().catch(constVoid));
  try {
    return await withDeadline(
      stopped,
      HIDDEN_FIELDS_READ_TIMEOUT_MS,
      () => new Error("Stopping the hidden field edit count timed out."),
    );
  } catch {
    return null;
  }
};

// Evaluating in a frame with no document waits for navigation. A sandboxed
// srcdoc can also have an empty URL, so check for its root before skipping it.
const awaitingDocument = async (page: Page, frame: Frame) => {
  if (frame === page.mainFrame() || frame.url() !== "") return false;
  return frame
    .locator(":root")
    .waitFor({ state: "attached", timeout: 50 })
    .then(
      () => false,
      () => true,
    );
};

/**
 * Starts counting hidden-field edits in every frame. `stop` ends that: each frame's edits, or null
 * where a count was not running. `silent` are the frames in the page that did not answer at all.
 */
const countHiddenFieldEdits = async (page: Page, state: PageRefs) => {
  const silent = new Set<Frame>();
  const navigation = state.navigation;
  const counts = await Promise.all(
    page.frames().map(async (frame) => {
      // Mask it like any silent frame. A commit during capture triggers a retry.
      if (await awaitingDocument(page, frame)) {
        silent.add(frame);
        return [frame, undefined] as const;
      }
      let started: Promise<JSHandle<HiddenFieldEditCount>> | undefined;
      const existingSeen = state.seenHidden.get(frame);
      try {
        started = frame.evaluateHandle(startHiddenFieldEditCount, existingSeen) as Promise<
          JSHandle<HiddenFieldEditCount>
        >;
        const count = await withDeadline(
          started,
          HIDDEN_FIELDS_READ_TIMEOUT_MS,
          () => new FrameSilent("Counting hidden field edits timed out."),
        );
        if (!existingSeen && typeof count.getProperty === "function") {
          const seenHandle = await withDeadline(
            count.getProperty("seen") as Promise<JSHandle<WeakSet<object>>>,
            HIDDEN_FIELDS_READ_TIMEOUT_MS,
            () => new FrameSilent("Saving hidden field tracker timed out."),
          );
          if (state.navigation === navigation && !frame.isDetached()) {
            const previous = state.seenHidden.get(frame);
            state.seenHidden.set(frame, seenHandle);
            void previous?.dispose().catch(constVoid);
          } else {
            void seenHandle.dispose().catch(constVoid);
          }
        }
        return [frame, count] as const;
      } catch (cause) {
        if (cause instanceof FrameSilent && frame !== page.mainFrame()) silent.add(frame);
        else if (existingSeen && state.seenHidden.get(frame) === existingSeen) {
          state.seenHidden.delete(frame);
          void existingSeen.dispose().catch(constVoid);
        }
        // A count that starts after its deadline must not keep listening.
        void started?.then(stopEditCount, constVoid);
        return [frame, undefined] as const;
      }
    }),
  );
  const stop = async (): Promise<ReadonlyMap<Frame, number | null>> =>
    new Map(
      await Promise.all(
        counts.map(
          async ([frame, count]) =>
            [frame, count === undefined ? null : await stopEditCount(count)] as const,
        ),
      ),
    );
  return { silent: silent as ReadonlySet<Frame>, stop };
};

interface FrameViewportTransform {
  readonly x: number;
  readonly y: number;
  readonly scaleX: number;
  readonly scaleY: number;
}

const frameElementViewportTransform = (element: unknown): FrameViewportTransform => {
  const iframe = element as {
    readonly offsetWidth: number;
    readonly offsetHeight: number;
    readonly clientLeft: number;
    readonly clientTop: number;
    readonly getBoundingClientRect: () => ViewportRect;
  };
  const { getComputedStyle } = globalThis as unknown as {
    readonly getComputedStyle: (element: unknown) => {
      readonly paddingLeft: string;
      readonly paddingTop: string;
    };
  };
  const style = getComputedStyle(iframe);
  const rect = iframe.getBoundingClientRect();
  const scaleX = iframe.offsetWidth > 0 ? rect.width / iframe.offsetWidth : 1;
  const scaleY = iframe.offsetHeight > 0 ? rect.height / iframe.offsetHeight : 1;
  return {
    x: rect.left + (iframe.clientLeft + Number.parseFloat(style.paddingLeft)) * scaleX,
    y: rect.top + (iframe.clientTop + Number.parseFloat(style.paddingTop)) * scaleY,
    scaleX,
    scaleY,
  };
};

const frameElementOuterRect = (element: unknown): ViewportRect => {
  const rect = (element as { getBoundingClientRect(): ViewportRect }).getBoundingClientRect();
  return { left: rect.left, top: rect.top, width: rect.width, height: rect.height };
};

const frameViewportTransform = async (
  page: Page,
  frame: Frame,
): Promise<FrameViewportTransform | null> => {
  const chain: Array<FrameViewportTransform> = [];
  let current: Frame | null = frame;
  while (current !== null && current !== page.mainFrame()) {
    try {
      const owner = await withDeadline(
        current.frameElement(),
        HIDDEN_FIELDS_READ_TIMEOUT_MS,
        () => new Error("Locating hidden-field iframe timed out."),
      );
      try {
        const box = await withDeadline(
          owner.evaluate(frameElementViewportTransform),
          HIDDEN_FIELDS_READ_TIMEOUT_MS,
          () => new Error("Measuring hidden-field iframe timed out."),
        );
        chain.push(box);
      } finally {
        await owner.dispose().catch(constVoid);
      }
    } catch {
      return null;
    }
    current = current.parentFrame();
  }
  let offset: FrameViewportTransform = { x: 0, y: 0, scaleX: 1, scaleY: 1 };
  for (let i = chain.length - 1; i >= 0; i -= 1) {
    const step = chain[i]!;
    offset = {
      x: offset.x + step.x * offset.scaleX,
      y: offset.y + step.y * offset.scaleY,
      scaleX: offset.scaleX * step.scaleX,
      scaleY: offset.scaleY * step.scaleY,
    };
  }
  return offset;
};

const frameViewportOuterRect = async (page: Page, frame: Frame): Promise<ViewportRect | null> => {
  const parent = frame.parentFrame();
  if (parent === null) return null;
  const parentOffset = await frameViewportTransform(page, parent);
  if (parentOffset === null) return null;
  try {
    const owner = await withDeadline(
      frame.frameElement(),
      HIDDEN_FIELDS_READ_TIMEOUT_MS,
      () => new Error("Locating silent iframe timed out."),
    );
    try {
      const box = await withDeadline(
        owner.evaluate(frameElementOuterRect),
        HIDDEN_FIELDS_READ_TIMEOUT_MS,
        () => new Error("Measuring silent iframe timed out."),
      );
      return {
        left: parentOffset.x + box.left * parentOffset.scaleX,
        top: parentOffset.y + box.top * parentOffset.scaleY,
        width: box.width * parentOffset.scaleX,
        height: box.height * parentOffset.scaleY,
      };
    } finally {
      await owner.dispose().catch(constVoid);
    }
  } catch {
    return null;
  }
};

/** Every frame's hidden fields, but for the `silent` ones, which the tree must then show nothing of. */
const readHiddenFields = async (
  page: Page,
  silent: ReadonlySet<Frame>,
  includeRects: boolean,
  seenHidden: ReadonlyMap<Frame, JSHandle<WeakSet<object>>>,
): Promise<ReadonlyMap<Frame, HiddenFieldRead>> => {
  const frames = page.frames().filter((frame) => !silent.has(frame));
  return new Map(
    await Promise.all(
      frames.map(async (frame): Promise<readonly [Frame, HiddenFieldRead]> => {
        try {
          const seen = seenHidden.get(frame);
          const snapshot = await withDeadline(
            frame.locator("input, textarea").evaluateAll(hiddenFieldsInFrame, {
              limits: HIDDEN_FIELD_LIMITS,
              ...(seen === undefined ? {} : { seen: seen as unknown as WeakSet<object> }),
            }),
            HIDDEN_FIELDS_READ_TIMEOUT_MS,
            () => new Error("Reading hidden fields timed out."),
          );
          if (snapshot === null) return [frame, "overflow"];
          if (
            typeof snapshot !== "object" ||
            !Array.isArray(snapshot.values) ||
            !Array.isArray(snapshot.covered) ||
            !Array.isArray(snapshot.rects)
          ) {
            return [frame, "unread"];
          }
          if (!includeRects || snapshot.rects.length === 0) {
            return [frame, { ...snapshot, rects: [] }];
          }
          const offset = await frameViewportTransform(page, frame);
          if (offset === null) return [frame, { ...snapshot, rects: null }];
          const rects = snapshot.rects.map((rect) => ({
            covered: rect.covered,
            left: offset.x + rect.left * offset.scaleX,
            top: offset.y + rect.top * offset.scaleY,
            width: rect.width * offset.scaleX,
            height: rect.height * offset.scaleY,
          }));
          return [frame, { ...snapshot, rects }];
        } catch {
          // A page error can quote page state, so none of it is kept.
          return [frame, "unread"];
        }
      }),
    ),
  );
};

/** Whether `tree`, as Playwright printed it, shows anything of these frames. */
const treeShows = async (page: Page, tree: string, frames: ReadonlySet<Frame>) => {
  // What a frame holds stands below its line, which then ends with a colon.
  for (const [, ref] of tree.matchAll(/^\s*- iframe .*\[ref=((?:f\d+)?e\d+)\].*:$/gm)) {
    const printed = page
      .locator(`aria-ref=${ref}`)
      .elementHandle({ timeout: HIDDEN_FIELDS_READ_TIMEOUT_MS })
      .then((element) => element!.contentFrame());
    const frame = await withDeadline(
      printed,
      HIDDEN_FIELDS_READ_TIMEOUT_MS,
      () => new Error("Finding a frame of the tree timed out."),
    ).catch(() => null);
    if (frame === null || frames.has(frame)) return true;
  }
  return false;
};

/** Whether multiset `a` is contained in multiset `b`. */
const containedIn = (a: ReadonlyArray<string>, b: ReadonlyArray<string>) => {
  const counts = new Map<string, number>();
  for (const value of b) counts.set(value, (counts.get(value) ?? 0) + 1);
  return a.every((value) => {
    const count = counts.get(value) ?? 0;
    counts.set(value, count - 1);
    return count > 0;
  });
};

/**
 * The values to mask, or why the reads around a capture cannot vouch for its
 * tree. Fields may appear, disappear or stop hiding between the reads: the
 * tree then printed a value one of them saw. An edited value may have printed
 * in a state neither read saw, and a missed read saw nothing, so neither
 * capture is trusted.
 */
const hiddenValuesToMask = (
  before: ReadonlyMap<Frame, HiddenFieldRead>,
  after: ReadonlyMap<Frame, HiddenFieldRead>,
  edits: ReadonlyMap<Frame, number | null>,
):
  | {
      readonly values: ReadonlyArray<string>;
      readonly rects: ReadonlyArray<ViewportRect> | null;
    }
  | { readonly withheld: string; readonly retry: boolean } => {
  const values = new Set<string>();
  const rects: Array<ViewportRect> = [];
  let rectsComplete = true;
  for (const frame of new Set([...before.keys(), ...after.keys()])) {
    const first = before.get(frame);
    const second = after.get(frame);
    if (first === "overflow" || second === "overflow") {
      return { withheld: TOO_MUCH_HIDDEN_TEXT, retry: false };
    }
    const edited = edits.get(frame) ?? null;
    const firstValues = first === undefined || first === "unread" ? [] : first.values;
    const secondValues = second === undefined || second === "unread" ? [] : second.values;
    // A frame whose count did not start or was lost cannot vouch for its
    // fields. That matters only where it has hidden fields.
    if (
      first === "unread" ||
      second === "unread" ||
      (edited === null && firstValues.length + secondValues.length > 0)
    ) {
      return { withheld: FRAME_UNCHECKED, retry: true };
    }
    if (
      (edited !== null && edited > 0) ||
      (!containedIn(firstValues, secondValues) && !containedIn(secondValues, firstValues))
    ) {
      return { withheld: "password fields changed while it was captured.", retry: true };
    }
    for (const value of [...firstValues, ...secondValues]) if (value) values.add(value);
    // A login page keeps its empty and dotted fields in the picture. Where a field may have
    // switched between dots and text while the picture was taken, all of them are painted over.
    const steady =
      first?.covered.length === second?.covered.length &&
      first?.covered.every((covered, index) => covered === second?.covered[index]) === true;
    for (const read of [first, second]) {
      if (read === undefined || (steady && read.covered.every(Boolean))) continue;
      if (read.rects === null) rectsComplete = false;
      else rects.push(...read.rects.filter((rect) => !steady || !rect.covered));
    }
  }
  if (values.size > HIDDEN_FIELD_LIMITS.fields) {
    return { withheld: TOO_MUCH_HIDDEN_TEXT, retry: false };
  }
  return { values: [...values], rects: rectsComplete ? rects : null };
};

/** How Playwright prints a field value: zero-width characters dropped, whitespace collapsed. */
const asPrinted = (value: string) =>
  value
    .replace(/[\u200b\u00ad]/g, "")
    .trim()
    .replace(/\s+/g, " ");

/** Playwright's double-quoted YAML escape. It maps characters one at a time. */
const yamlEscaped = (text: string) => {
  let escaped = "";
  for (const character of text) {
    const code = character.charCodeAt(0);
    escaped +=
      character === "\\" || character === '"'
        ? `\\${character}`
        : code < 0x20 || (code >= 0x7f && code <= 0x9f)
          ? // Printed values hold no other named escapes: whitespace is collapsed.
            character === "\b"
            ? "\\b"
            : `\\x${code.toString(16).padStart(2, "0")}`
          : character;
  }
  return escaped;
};

/**
 * Where a tree line holds page content. A line is `- key`, `- key:` or
 * `- key: value`; a key is a role, an optional JSON-quoted name and bracketed
 * attributes such as `[ref=e3]`, single-quoted as a whole when YAML needs it.
 * Names and values are content; roles and attributes stay intact for the ref
 * rewriting. An unrecognized shape counts as content throughout.
 */
const contentRanges = (line: string): ReadonlyArray<readonly [number, number]> => {
  const start = /^\s*- /.exec(line)?.[0].length;
  if (start === undefined) return [[0, line.length]];
  let keyStart = start;
  let keyEnd: number;
  let rest: number;
  if (line[start] === "'") {
    // YAML doubles a quote inside a single-quoted key.
    let close = line.indexOf("'", start + 1);
    while (close !== -1 && line[close + 1] === "'") close = line.indexOf("'", close + 2);
    if (close === -1) return [[start, line.length]];
    keyStart = start + 1;
    keyEnd = close;
    rest = close + 1;
  } else {
    // An unquoted key never contains `: `, so the first one ends it.
    const separator = line.indexOf(": ", start);
    keyEnd = separator !== -1 ? separator : line.endsWith(":") ? line.length - 1 : line.length;
    rest = keyEnd;
  }
  const ranges: Array<readonly [number, number]> = [];
  const roleEnd = line.indexOf(" ", keyStart);
  if (roleEnd !== -1 && roleEnd < keyEnd) {
    const attributes = /^(?: \[[^\]\s]*\])*$/;
    let nameEnd = -1;
    if (line.startsWith(' "', roleEnd)) {
      // The JSON string's closing quote is the first one no backslash escapes.
      for (let at = roleEnd + 2; at < keyEnd; at++) {
        if (line[at] === "\\") at++;
        else if (line[at] === '"') {
          nameEnd = at;
          break;
        }
      }
    }
    if (nameEnd !== -1 && attributes.test(line.slice(nameEnd + 1, keyEnd))) {
      ranges.push([roleEnd + 2, nameEnd]);
    } else if (!attributes.test(line.slice(roleEnd, keyEnd))) {
      ranges.push([roleEnd + 1, keyEnd]);
    }
  }
  if (line.startsWith(": ", rest)) ranges.push([rest + 2, line.length]);
  else if (rest < line.length && line.slice(rest) !== ":") ranges.push([rest, line.length]);
  return ranges;
};

interface FrameOffset {
  readonly x: number;
  readonly y: number;
  readonly scaleX: number;
  readonly scaleY: number;
}
const NO_OFFSET: FrameOffset = { x: 0, y: 0, scaleX: 1, scaleY: 1 };

/**
 * Where an iframe's own page starts inside the iframe's box, and how large it is drawn. Runs in the
 * page, so it uses nothing from here.
 */
const frameContentOffset = (element: unknown): FrameOffset => {
  const iframe = element as {
    readonly offsetWidth: number;
    readonly offsetHeight: number;
    readonly clientLeft: number;
    readonly clientTop: number;
    readonly getBoundingClientRect: () => { readonly width: number; readonly height: number };
  };
  const { getComputedStyle } = globalThis as unknown as {
    readonly getComputedStyle: (element: unknown) => {
      readonly paddingLeft: string;
      readonly paddingTop: string;
    };
  };
  const style = getComputedStyle(iframe);
  const rect = iframe.getBoundingClientRect();
  const scaleX = rect.width / iframe.offsetWidth || 1;
  const scaleY = rect.height / iframe.offsetHeight || 1;
  return {
    x: (iframe.clientLeft + Number.parseFloat(style.paddingLeft)) * scaleX,
    y: (iframe.clientTop + Number.parseFloat(style.paddingTop)) * scaleY,
    scaleX,
    scaleY,
  };
};

/** The box a line of the tree gives its element, never one that a name or value only spells out. */
const lineBox = (line: string) => {
  const content = contentRanges(line);
  for (const match of line.matchAll(/ \[box=(-?\d+),(-?\d+),(\d+),(\d+)\]/g)) {
    if (content.some(([from, to]) => match.index >= from && match.index < to)) continue;
    const [left, top, width, height] = match.slice(1).map(Number) as [
      number,
      number,
      number,
      number,
    ];
    return { from: match.index, to: match.index + match[0].length, left, top, width, height };
  }
  return null;
};

/**
 * Playwright measures the boxes in a frame from that frame's corner, while a click by coordinates
 * counts from the page's. Where a frame's place is unknown, what it holds loses its boxes.
 */
const withPageBoxes = async (page: Page, tree: string) => {
  if (page.frames().length === 1) return tree;
  const lines = tree.split("\n");
  const offsets = await Promise.all(
    lines.map((line) => {
      const ref = /^\s*- iframe .*\[ref=((?:f\d+)?e\d+)\].*:$/.exec(line)?.[1];
      if (ref === undefined) return undefined;
      const offset = page
        .locator(`aria-ref=${ref}`)
        .elementHandle({ timeout: HIDDEN_FIELDS_READ_TIMEOUT_MS })
        .then((element) => element!.evaluate(frameContentOffset));
      return withDeadline(
        offset,
        HIDDEN_FIELDS_READ_TIMEOUT_MS,
        () => new Error("Finding a frame's place timed out."),
      ).catch(() => null);
    }),
  );
  const inside: Array<{ readonly indent: number; readonly offset: FrameOffset | null }> = [];
  return lines
    .map((line, index) => {
      const indent = line.search(/\S/);
      while (inside.length > 0 && indent <= inside.at(-1)!.indent) inside.pop();
      const frame = inside.length === 0 ? NO_OFFSET : inside.at(-1)!.offset;
      const box = lineBox(line);
      const content = offsets[index];
      const x = frame && box && frame.x + box.left * frame.scaleX;
      const y = frame && box && frame.y + box.top * frame.scaleY;
      if (content !== undefined) {
        inside.push({
          indent,
          offset:
            frame === null || x === null || y === null || content === null
              ? null
              : {
                  x: x + content.x * frame.scaleX,
                  y: y + content.y * frame.scaleY,
                  scaleX: frame.scaleX * content.scaleX,
                  scaleY: frame.scaleY * content.scaleY,
                },
        });
      }
      if (box === null || frame === NO_OFFSET) return line;
      const shown =
        frame === null
          ? ""
          : ` [box=${[x!, y!, box.width * frame.scaleX, box.height * frame.scaleY].map(Math.round).join(",")}]`;
      return line.slice(0, box.from) + shown + line.slice(box.to);
    })
    .join("\n");
};

const standsAlone = (text: string, before: number, after: number) =>
  [text[before], text[after]].every(
    (character) => character === undefined || /[\s"]/.test(character),
  );

/**
 * The first `limit` characters of `tree` with every printed form of `values`
 * masked in its names and values. Plain text search, not a pattern built from
 * the values, so nothing about them can surface in an error. A form that
 * starts inside the limit is masked whole even where it crosses it.
 */
const maskTree = (tree: string, values: ReadonlyArray<string>, limit: number) => {
  // Each form, and whether it must stand alone.
  const forms = new Map<string, boolean>();
  for (const value of values) {
    const printed = asPrinted(value);
    if (!printed) continue;
    // Values print raw, YAML-escaped, or inside a JSON-quoted name whose key
    // YAML may single-quote.
    const json = JSON.stringify(printed).slice(1, -1);
    for (const form of [printed, yamlEscaped(printed), json, json.replaceAll("'", "''")]) {
      forms.set(form, printed.length < MIN_INFIX_MASK_LENGTH);
    }
  }
  let longest = 0;
  for (const form of forms.keys()) longest = Math.max(longest, form.length);
  const text = tree.slice(0, limit + longest);
  const end = Math.min(limit, text.length);
  const hits: Array<readonly [number, number]> = [];
  for (const [form, alone] of forms) {
    for (let at = text.indexOf(form); at !== -1 && at < end; at = text.indexOf(form, at + 1)) {
      if (!alone || standsAlone(text, at - 1, at + form.length)) hits.push([at, at + form.length]);
    }
  }
  // Keep the parts of each hit inside its line's names and values.
  const lineRanges = new Map<number, ReadonlyArray<readonly [number, number]>>();
  const masked: Array<[number, number]> = [];
  for (const [from, to] of hits) {
    const lineStart = text.lastIndexOf("\n", from) + 1;
    let ranges = lineRanges.get(lineStart);
    if (!ranges) {
      const lineEnd = text.indexOf("\n", lineStart);
      ranges = contentRanges(text.slice(lineStart, lineEnd === -1 ? text.length : lineEnd)).map(
        ([start, stop]) => [lineStart + start, lineStart + stop] as const,
      );
      lineRanges.set(lineStart, ranges);
    }
    for (const [start, stop] of ranges) {
      if (Math.max(start, from) < Math.min(stop, to)) {
        masked.push([Math.max(start, from), Math.min(stop, to)]);
      }
    }
  }
  const merged: Array<[number, number]> = [];
  for (const [from, to] of masked.sort((a, b) => a[0] - b[0])) {
    const last = merged.at(-1);
    if (last && from <= last[1]) last[1] = Math.max(last[1], to);
    else merged.push([from, to]);
  }
  let output = "";
  let cursor = 0;
  for (const [from, to] of merged) {
    if (from >= end) break;
    output += text.slice(cursor, from) + MASK;
    cursor = to;
  }
  return output + text.slice(Math.min(cursor, end), end);
};

interface SnapshotInput {
  readonly page: Page;
  readonly cdp: CDPSession;
  readonly captureScreenshot?: boolean;
  readonly screenshotTimeoutMs?: number;
  readonly compact?: boolean;
  readonly consoleEntries: ReadonlyArray<PreviewAutomationConsoleEntry>;
  readonly networkEntries: ReadonlyArray<PreviewAutomationNetworkEntry>;
  readonly actionTimeline: PreviewAutomationSnapshot["actionTimeline"];
}

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const SCREENSHOT_MASK_PAD_CSS_PX = 2;

const paethPredictor = (a: number, b: number, c: number) => {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
};

const pngChunk = (type: string, data: Buffer) => {
  const out = Buffer.allocUnsafe(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, 4, "ascii");
  data.copy(out, 8);
  out.writeUInt32BE(NodeZlib.crc32(out.subarray(4, 8 + data.length)) >>> 0, 8 + data.length);
  return out;
};

/**
 * Covers each CSS-pixel rectangle in a base64 PNG screenshot with a solid opaque mask.
 * Returns null if the image cannot be decoded safely, so callers can withhold it fail-closed.
 */
const maskPngRectangles = (
  base64Png: string,
  rects: ReadonlyArray<ViewportRect>,
  view: { readonly width: number; readonly height: number },
): string | null => {
  if (rects.length === 0) return base64Png;
  if (!(view.width > 0) || !(view.height > 0)) return null;
  try {
    const buf = Buffer.from(base64Png, "base64");
    if (buf.length < 33 || !buf.subarray(0, 8).equals(PNG_SIGNATURE)) return null;
    let width = 0;
    let height = 0;
    let colorType = -1;
    let ihdrData: Buffer | null = null;
    const idatParts: Array<Buffer> = [];
    let offset = 8;
    while (offset + 12 <= buf.length) {
      const length = buf.readUInt32BE(offset);
      const type = buf.subarray(offset + 4, offset + 8).toString("ascii");
      const dataStart = offset + 8;
      const dataEnd = dataStart + length;
      if (dataEnd + 4 > buf.length) return null;
      const data = buf.subarray(dataStart, dataEnd);
      if (type === "IHDR") {
        if (length !== 13) return null;
        width = data.readUInt32BE(0);
        height = data.readUInt32BE(4);
        const bitDepth = data[8];
        colorType = data[9]!;
        if (
          width <= 0 ||
          height <= 0 ||
          width > 16_384 ||
          height > 16_384 ||
          bitDepth !== 8 ||
          (colorType !== 2 && colorType !== 6) ||
          data[10] !== 0 ||
          data[11] !== 0 ||
          data[12] !== 0
        ) {
          return null;
        }
        ihdrData = data;
      } else if (type === "IDAT") {
        idatParts.push(data);
      } else if (type === "IEND") {
        break;
      }
      offset = dataEnd + 4;
    }
    if (ihdrData === null || idatParts.length === 0) return null;
    const bpp = colorType === 6 ? 4 : 3;
    const stride = width * bpp;
    const expectedRaw = height * (1 + stride);
    const inflated = NodeZlib.inflateSync(Buffer.concat(idatParts), {
      maxOutputLength: expectedRaw,
    });
    if (inflated.length !== expectedRaw) return null;
    const outRaw = Buffer.allocUnsafe(expectedRaw);
    for (let y = 0; y < height; y += 1) {
      const rowOffset = y * (1 + stride);
      const filter = inflated[rowOffset]!;
      outRaw[rowOffset] = 0;
      const curStart = rowOffset + 1;
      const prevStart = rowOffset - (1 + stride) + 1;
      for (let x = 0; x < stride; x += 1) {
        const rawByte = inflated[curStart + x]!;
        const left = x >= bpp ? outRaw[curStart + x - bpp]! : 0;
        const up = y > 0 ? outRaw[prevStart + x]! : 0;
        const upLeft = y > 0 && x >= bpp ? outRaw[prevStart + x - bpp]! : 0;
        let value: number;
        switch (filter) {
          case 0:
            value = rawByte;
            break;
          case 1:
            value = (rawByte + left) & 0xff;
            break;
          case 2:
            value = (rawByte + up) & 0xff;
            break;
          case 3:
            value = (rawByte + ((left + up) >> 1)) & 0xff;
            break;
          case 4:
            value = (rawByte + paethPredictor(left, up, upLeft)) & 0xff;
            break;
          default:
            return null;
        }
        outRaw[curStart + x] = value;
      }
    }
    const scaleX = width / view.width;
    const scaleY = height / view.height;
    // A picture of another shape shows another area, so the masks would land beside the fields.
    if (Math.abs(scaleX - scaleY) > 0.02 * Math.max(scaleX, scaleY) + 1 / view.height) return null;
    let painted = false;
    for (const rect of rects) {
      const x0 = Math.max(0, Math.floor((rect.left - SCREENSHOT_MASK_PAD_CSS_PX) * scaleX));
      const y0 = Math.max(0, Math.floor((rect.top - SCREENSHOT_MASK_PAD_CSS_PX) * scaleY));
      const x1 = Math.min(
        width,
        Math.ceil((rect.left + rect.width + SCREENSHOT_MASK_PAD_CSS_PX) * scaleX),
      );
      const y1 = Math.min(
        height,
        Math.ceil((rect.top + rect.height + SCREENSHOT_MASK_PAD_CSS_PX) * scaleY),
      );
      if (x1 <= x0 || y1 <= y0) continue;
      painted = true;
      for (let y = y0; y < y1; y += 1) {
        const rowPixels = y * (1 + stride) + 1;
        for (let x = x0; x < x1; x += 1) {
          const px = rowPixels + x * bpp;
          outRaw[px] = 24;
          outRaw[px + 1] = 24;
          outRaw[px + 2] = 27;
          if (bpp === 4) outRaw[px + 3] = 255;
        }
      }
    }
    if (!painted) return base64Png;
    const deflated = NodeZlib.deflateSync(outRaw, { level: 6 });
    return Buffer.concat([
      PNG_SIGNATURE,
      pngChunk("IHDR", ihdrData),
      pngChunk("IDAT", deflated),
      pngChunk("IEND", Buffer.alloc(0)),
    ]).toString("base64");
  } catch {
    return null;
  }
};

/** The page, tree and screenshot, with each frame's hidden fields read before and after them. */
const captureBetweenReads = async (
  input: SnapshotInput,
  scale: number,
  silent: ReadonlySet<Frame>,
  seenHidden: ReadonlyMap<Frame, JSHandle<WeakSet<object>>>,
) => {
  const wantScreenshot = input.captureScreenshot !== false;
  // Read before the tree too, so a field that stops hiding or disappears
  // while Playwright walks the page still has its value masked.
  const before = await readHiddenFields(input.page, silent, wantScreenshot, seenHidden);
  // A drawing or other XML opened by itself has no body, which Playwright would wait for.
  const bodiless =
    (await input.page.evaluate("document.body === null && document.readyState !== 'loading'")) ===
    true;
  const captures = [
    input.page.evaluate(SNAPSHOT_SCRIPT) as Promise<
      Pick<
        PreviewAutomationSnapshot,
        "url" | "title" | "loading" | "visibleText" | "interactiveElements"
      >
    >,
    (bodiless ? input.page.locator(":root") : input.page).ariaSnapshot({
      mode: "ai",
      boxes: input.compact !== true,
      timeout:
        silent.size === 0
          ? DEFAULT_TIMEOUT_MS
          : [...silent].every((frame) => frame.url() === "")
            ? PENDING_FRAMES_TREE_TIMEOUT_MS
            : SILENT_FRAMES_TREE_TIMEOUT_MS,
    }),
    !wantScreenshot
      ? Promise.resolve("")
      : withDeadline(
          captureViewport(input.page, input.cdp, { format: "png", scale }),
          input.screenshotTimeoutMs ?? SNAPSHOT_SCREENSHOT_TIMEOUT_MS,
          () =>
            new ServerBrowserOperationError(
              "PreviewAutomationExecutionError",
              `The page sent no frame for a screenshot within ${input.screenshotTimeoutMs ?? SNAPSHOT_SCREENSHOT_TIMEOUT_MS}ms. A snapshot without save or includeImage still works.`,
            ),
        ),
  ] as const;
  const [page, printed, data] = await Promise.all(captures).catch(async (cause: unknown) => {
    // A destroyed context can reject before the navigation finishes. Drain the
    // other reads before retrying so the old capture cannot overlap the new one.
    await Promise.allSettled(captures);
    throw cause;
  });
  const [after, tree, silentRects] = await Promise.all([
    readHiddenFields(input.page, silent, wantScreenshot, seenHidden),
    input.compact === true ? printed : withPageBoxes(input.page, printed),
    wantScreenshot && silent.size > 0
      ? Promise.all([...silent].map((frame) => frameViewportOuterRect(input.page, frame)))
      : Promise.resolve([] as Array<ViewportRect | null>),
  ]);
  const unchecked = silent.size > 0 && (await treeShows(input.page, tree, silent));
  return { before, page, tree, data, after, unchecked, silentRects };
};

const captureSnapshot = async (
  input: SnapshotInput,
  lastAttempt: boolean,
): Promise<PreviewAutomationSnapshot> => {
  const view = await shownView(input.page);
  const scale = Math.min(1, MAX_SCREENSHOT_WIDTH / (view.width * view.pixelRatio));
  const state = refsFor(input.page);
  const { generation, frameGeneration, navigation } = state;
  // The count runs from before the first read until after the second.
  const counting = await countHiddenFieldEdits(input.page, state);
  const { before, page, tree, data, after, unchecked, silentRects } = await captureBetweenReads(
    input,
    scale,
    counting.silent,
    state.seenHidden,
  ).catch(async (cause: unknown) => {
    await counting.stop();
    throw cause;
  });
  const edits = await counting.stop();
  if (state.generation !== generation || state.frameGeneration !== frameGeneration) {
    if (state.navigation === navigation) throw new BrowserControlInterrupted();
    throw new ServerBrowserOperationError(
      "PreviewAutomationExecutionError",
      "Navigation interrupted observation.",
      { navigationInterrupted: true },
    );
  }
  const hidden = unchecked
    ? { withheld: FRAME_UNCHECKED, retry: true }
    : hiddenValuesToMask(before, after, edits);
  if ("withheld" in hidden && hidden.retry && !lastAttempt) throw new HiddenFieldsUnsettled();
  let shown: string;
  try {
    shown =
      "withheld" in hidden
        ? withheldTree(hidden.withheld)
        : maskTree(tree, hidden.values, MAX_ACCESSIBILITY_TREE_LENGTH);
  } catch {
    // The error could quote the tree, so it is not passed on.
    shown = withheldTree("its password fields could not be masked.");
  }
  let screenshotData = "";
  if (data.length > 0 && !("withheld" in hidden)) {
    const silentUnknown = silentRects.some((rect) => rect === null);
    if (hidden.rects !== null && !silentUnknown) {
      const maskRects = [
        ...hidden.rects,
        ...silentRects.filter((rect): rect is ViewportRect => rect !== null),
      ];
      screenshotData = maskPngRectangles(data, maskRects, view) ?? "";
    }
  }
  // Playwright refs identify DOM nodes. Keep them across observations, but remove
  // absent refs so a later action cannot target an element no longer observed.
  const nextRefs = new Map<string, string>();
  const accessibilityTree = shown.replace(
    /\[ref=((?:f\d+)?e\d+)\]/g,
    (_match, nativeRef: string) => {
      const ref = state.numbers.get(nativeRef) ?? newRef();
      state.numbers.set(nativeRef, ref);
      nextRefs.set(ref, nativeRef);
      return `[ref=${ref}]`;
    },
  );
  state.refs = nextRefs;
  if (state.numbers.size > MAX_NUMBERED_REFS) {
    state.numbers.clear();
    for (const [ref, nativeRef] of nextRefs) state.numbers.set(nativeRef, ref);
  }
  return {
    ...page,
    accessibilityTree,
    ...("values" in hidden && tree.length > MAX_ACCESSIBILITY_TREE_LENGTH
      ? { truncated: true }
      : {}),
    consoleEntries: [...input.consoleEntries],
    networkEntries: [...input.networkEntries],
    actionTimeline: [...input.actionTimeline],
    screenshot: {
      mimeType: "image/png",
      data: screenshotData,
      width: Math.round(view.width * view.pixelRatio * scale),
      height: Math.round(view.height * view.pixelRatio * scale),
      pageWidth: view.width,
    },
  };
};

/**
 * Only an observation interrupted by navigation, or one whose hidden fields
 * the reads around it could not vouch for, is safe to repeat internally.
 */
export const snapshot = async (input: Parameters<typeof captureSnapshot>[0]) => {
  try {
    return await captureSnapshot(input, false);
  } catch (cause) {
    if (!navigationInterrupted(cause) && !(cause instanceof HiddenFieldsUnsettled)) throw cause;
    return captureSnapshot(input, true);
  }
};

/**
 * A click whose handler opens a dialog does not finish until the dialog is
 * resolved, so it returns as soon as the dialog opens; status then reports it.
 */
export const click = async (
  page: Page,
  input: PreviewAutomationClickInput,
  pointer: PointerReporter = noPointer,
): Promise<{ readonly x: number; readonly y: number }> => {
  const remaining = pointerDeadline(input.timeoutMs);
  const resolved = await resolveTarget(page, { ...input, timeoutMs: remaining() });
  const locator = resolved?.locator ?? null;
  return reclassifyHiddenTimeout([resolved?.raw], async () => {
    const point = await targetPoint(page, locator, input, remaining);
    await pointer(point, "click");
    const timeout = remaining();
    const options = { button: input.button ?? "left", clickCount: input.clickCount ?? 1 } as const;
    const clicked =
      locator === null
        ? page.mouse.click(point.x, point.y, options)
        : locator.click({ ...options, timeout });
    let onDialog = constVoid;
    const dialogOpened = new Promise<"dialog">((resolve) => {
      onDialog = () => resolve("dialog");
      page.once("dialog", onDialog);
    });
    try {
      if ((await Promise.race([clicked, dialogOpened])) === "dialog") void clicked.catch(constVoid);
    } finally {
      page.off("dialog", onDialog);
    }
    return point;
  });
};

const ACTIVE_ELEMENT = `(() => {
  let element = document.activeElement;
  while (element?.shadowRoot?.activeElement) element = element.shadowRoot.activeElement;
  return element;
})()`;

// Ghostty forwards the text and empties its IME textarea in the input handler.
// Read the trusted insertion in capture phase, before the terminal consumes it.
const typeTerminalInput = async (page: Page, element: ElementHandle, text: string) => {
  const receipt = await element.evaluateHandle((field) => {
    const root = field.getRootNode() as { readonly activeElement?: typeof field | null };
    const { matches } = field as unknown as { matches(selector: string): boolean };
    if (root.activeElement !== field || !matches.call(field, "textarea.t3-ghostty-input")) {
      throw new Error("Terminal input lost focus before typing. No text was sent.");
    }
    let received = "";
    const capture = (event: Event) => {
      if (event.isTrusted) received = (field as unknown as { value: string }).value;
    };
    field.addEventListener("input", capture, true);
    return () => {
      field.removeEventListener("input", capture, true);
      return received;
    };
  });
  let received: string;
  try {
    await page.keyboard.insertText(text);
  } finally {
    received = await receipt.evaluate((stop) => stop()).finally(() => receipt.dispose());
  }
  return received;
};

/** The element that has the keyboard, also inside a frame: `:focus` finds nothing in the page then. */
const focusedElement = async (page: Page): Promise<Locator> => {
  let scope = page.mainFrame();
  for (;;) {
    const active = (await scope.evaluateHandle(ACTIVE_ELEMENT)).asElement() as ElementHandle | null;
    const frame = await active?.contentFrame();
    // A shadow host also matches :focus; use its innermost focused descendant.
    if (!frame) return scope.locator("*:focus").last();
    scope = frame;
  }
};

export const type = async (page: Page, input: PreviewAutomationTypeInput) => {
  const remaining = pointerDeadline(input.timeoutMs);
  const resolved = await resolveTarget(page, { ...input, timeoutMs: remaining() });
  const locator = resolved?.locator ?? null;
  return reclassifyHiddenTimeout([resolved?.raw], async () => {
    // Older Chromium builds keep CRLF in the field. Use the same line endings for insertion and readback.
    const normalizeLineBreaks = (value: string) => value.replace(/\r\n?/g, "\n");
    const text = normalizeLineBreaks(input.text);
    const readValue = (element: unknown) => {
      const control = element as {
        value?: string;
        textContent: string | null;
        innerText?: string;
        isContentEditable?: boolean;
      };
      const value = control.value ?? control.innerText ?? control.textContent ?? "";
      const contentEditable = control.isContentEditable === true;
      // Empty rich editors keep a <br> for the caret. Chromium reports it as a newline.
      const placeholder = contentEditable && value === "\n" && control.textContent === "";
      // CSS can capitalize words or collapse spaces in innerText. textContent
      // preserves the typed characters but drops breaks between blocks.
      const literal =
        contentEditable &&
        value.length > 0 &&
        !value.includes("\n") &&
        value !== control.textContent
          ? control.textContent
          : null;
      return { value, contentEditable, placeholder, literal };
    };
    const target = locator ?? (await focusedElement(page));
    const hasTarget = locator !== null || (await target.count()) > 0;
    const terminal =
      hasTarget &&
      (await target.evaluate((field) => field.matches("textarea.t3-ghostty-input"), undefined, {
        timeout: remaining(),
      }));
    // Clearing the IME textarea cannot replace text already sent to the terminal.
    if (terminal && input.clear) {
      throw new ServerBrowserOperationError(
        "PreviewAutomationExecutionError",
        "Cannot clear a terminal's input line as a text field. No text was sent.",
      );
    }
    const verify = (after: ReturnType<typeof readValue>, expected: string | undefined) => {
      if (expected === "" && after.placeholder) return;
      // Chromium may preserve a rich-text space as NBSP while editing inline nodes,
      // and reads the gap between two paragraphs as two breaks.
      // Passwords and ordinary inputs still require the exact literal value.
      const normalize = (value: string) => {
        const lines = normalizeLineBreaks(value);
        return after.contentEditable ? lines.replace(/\u00a0/g, " ").replace(/\n+/g, "\n") : lines;
      };
      if (
        after.literal !== null &&
        (expected !== undefined
          ? normalize(after.literal) === normalize(expected)
          : text.length > 0 && normalize(after.literal).includes(normalize(text)))
      ) {
        return;
      }
      if (
        expected !== undefined
          ? normalize(after.value) !== normalize(expected)
          : text.length > 0 && !normalize(after.value).includes(normalize(text))
      ) {
        throw new ServerBrowserOperationError(
          "PreviewAutomationExecutionError",
          "Field did not retain text (formatted, changed or rejected). Check preview_snapshot before retyping.",
        );
      }
    };
    if (locator !== null && input.clear) {
      await locator.fill(text, { timeout: remaining() });
      const after = await locator
        .evaluate(readValue, undefined, { timeout: input.timeoutMs ?? DEFAULT_TIMEOUT_MS })
        .catch((cause) => {
          throw new ServerBrowserOperationError(
            "PreviewAutomationExecutionError",
            `The text was typed, but the field could not be read back: ${toOperationError(cause).message}`,
          );
        });
      verify(after, text);
      return;
    }
    const focused =
      hasTarget &&
      (await target.evaluate(
        (element) => {
          // Like the desktop host: an enabled text control or contenteditable
          // that actually takes focus. Anything else would swallow the text or
          // send it to whichever field had focus before.
          const control = element as unknown as {
            readonly type?: string;
            readonly disabled?: boolean;
            readonly readOnly?: boolean;
            readonly isContentEditable?: boolean;
            readonly focus?: () => void;
          };
          const nonText = [
            "button",
            "checkbox",
            "color",
            "file",
            "hidden",
            "image",
            "radio",
            "range",
            "reset",
            "submit",
          ];
          const textControl =
            element.tagName === "TEXTAREA" ||
            (element.tagName === "INPUT" && !nonText.includes(control.type ?? "text"));
          if (!(textControl || control.isContentEditable) || control.disabled || control.readOnly) {
            return false;
          }
          control.focus?.();
          const root = element.getRootNode() as { readonly activeElement?: typeof element | null };
          const active = root.activeElement;
          return active != null && (active === element || element.contains(active));
        },
        undefined,
        { timeout: remaining() },
      ));
    if (focused !== true) {
      throw new ServerBrowserOperationError(
        "PreviewAutomationTargetNotEditableError",
        "The target is not an enabled text field, so no text was typed.",
      );
    }
    const element = await target.elementHandle({ timeout: remaining() });
    if (element === null) {
      throw new ServerBrowserOperationError(
        "PreviewAutomationTargetNotEditableError",
        "The text field disappeared before typing.",
      );
    }
    try {
      if (terminal) {
        remaining();
        const received = await typeTerminalInput(page, element, input.text);
        verify(
          { value: received, contentEditable: false, placeholder: false, literal: null },
          input.text,
        );
        return;
      }
      if (input.clear) {
        remaining();
        await page.keyboard.press("ControlOrMeta+A");
        await page.keyboard.press("Delete");
      }
      const selection = await element.evaluate((element) => {
        const control = element as unknown as {
          value?: string;
          textContent: string | null;
          innerText?: string;
          isContentEditable?: boolean;
          selectionStart?: number | null;
          selectionEnd?: number | null;
        };
        const value = control.value ?? control.innerText ?? control.textContent ?? "";
        if (control.isContentEditable) {
          const selection = element.ownerDocument.getSelection();
          const range = selection?.rangeCount ? selection.getRangeAt(0) : undefined;
          if (
            value === control.textContent &&
            range &&
            element.contains(range.startContainer) &&
            element.contains(range.endContainer)
          ) {
            const prefix = range.cloneRange();
            prefix.selectNodeContents(element);
            prefix.setEnd(range.startContainer, range.startOffset);
            const start = prefix.toString().length;
            return { value, start, end: start + range.toString().length };
          }
        }
        return {
          value,
          start: control.selectionStart,
          end: control.selectionEnd,
        };
      });
      const stillFocused = await element.evaluate((element) => {
        const root = element.getRootNode() as { readonly activeElement?: typeof element | null };
        return (
          root.activeElement != null &&
          (root.activeElement === element || element.contains(root.activeElement))
        );
      });
      if (!stillFocused) {
        throw new ServerBrowserOperationError(
          "PreviewAutomationTargetNotEditableError",
          "The page moved focus before typing. Inspect the field and try again; no text was inserted.",
        );
      }
      remaining();
      await page.keyboard.insertText(text);
      // Pin readback to the original field: input handlers may move focus to the next field.
      const after = await element.evaluate(readValue);
      const expected = input.clear
        ? text
        : typeof selection.start === "number" && typeof selection.end === "number"
          ? selection.value.slice(0, selection.start) + text + selection.value.slice(selection.end)
          : undefined;
      verify(after, expected);
    } finally {
      await element.dispose();
    }
  });
};

/** Hovering by locator moves the real mouse, so CSS :hover and pointer events both apply. */
export const hover = async (
  page: Page,
  input: PreviewAutomationHoverInput,
  pointer: PointerReporter = noPointer,
) => {
  const remaining = pointerDeadline(input.timeoutMs);
  const resolved = await resolveTarget(page, { ...input, timeoutMs: remaining() });
  const locator = resolved?.locator ?? null;
  await reclassifyHiddenTimeout([resolved?.raw], async () => {
    await pointer(await targetPoint(page, locator, input, remaining), "move");
    const timeout = remaining();
    if (locator === null) {
      await page.mouse.move(input.x ?? 0, input.y ?? 0);
      return;
    }
    await locator.hover({ timeout });
  });
};

export const select = async (
  page: Page,
  input: PreviewAutomationSelectInput,
): Promise<PreviewAutomationSelectResult> => {
  const remaining = pointerDeadline(input.timeoutMs);
  const resolved = (await resolveTarget(page, { ...input, timeoutMs: remaining() }))!;
  const locator = resolved.locator;
  return reclassifyHiddenTimeout([resolved.raw], async () => {
    // Each entry matches an option by value first, then by its visible label.
    const options = await locator.evaluate(
      (element) =>
        element.tagName === "SELECT"
          ? Array.from(
              (element as unknown as { options: ArrayLike<{ value: string; label: string }> })
                .options,
              ({ value, label }) => ({ value, label: label.trim() }),
            )
          : null,
      undefined,
      { timeout: remaining() },
    );
    const values =
      options &&
      input.values.map(
        (entry) =>
          (
            options.find((option) => option.value === entry) ??
            options.find((option) => option.label === entry.trim())
          )?.value ?? entry,
      );
    if (values === null)
      throw new ServerBrowserOperationError(
        "PreviewAutomationTargetNotEditableError",
        "This element is not a <select>. Click a custom dropdown, then click its option.",
      );
    try {
      return { selected: await locator.selectOption(values, { timeout: remaining() }) };
    } catch (cause) {
      if (!(cause instanceof Error) || !/did not find some options/.test(cause.message))
        throw cause;
      throw new ServerBrowserOperationError("PreviewAutomationTimeoutError", cause.message, {
        unmet: `no option ${input.values.map((value) => JSON.stringify(value)).join(" or ")}`,
        notRun: true,
      });
    }
  });
};

export const drag = async (
  page: Page,
  input: PreviewAutomationDragInput,
  pointer: PointerReporter = noPointer,
) => {
  const remaining = pointerDeadline(input.timeoutMs);
  const [sourceResolved, targetResolved] = await Promise.all([
    resolveTarget(page, { locator: input.source, timeoutMs: remaining() }),
    resolveTarget(page, { locator: input.target, timeoutMs: remaining() }),
  ]);
  const source = sourceResolved?.locator;
  const target = targetResolved?.locator;
  if (!source || !target)
    throw new ServerBrowserOperationError(
      "PreviewAutomationInvalidSelectorError",
      "Missing drag target.",
    );
  await reclassifyHiddenTimeout([sourceResolved?.raw, targetResolved?.raw], async () => {
    await pointer(await targetPoint(page, source, {}, remaining), "move");
    const timeout = remaining();
    // The cursor travels with the drag; the page sees one continuous gesture. Observe the drag's
    // outcome as it starts: a rejection nobody handles while the cursor moves exits the server.
    // Sortable lists use the first motion to start dragging and later moves to
    // locate the drop target. A single jump to the destination can drop in place.
    const dragFailure = source.dragTo(target, { timeout, steps: 8 }).then(
      () => null,
      (error: unknown) => ({ error }),
    );
    const end = await target.boundingBox({ timeout }).catch(() => null);
    if (end) await pointer({ x: end.x + end.width / 2, y: end.y + end.height / 2 }, "move");
    const failure = await dragFailure;
    if (failure) throw failure.error;
  });
};

/** Sets files on one file input; false when no locator or selector names one. */
export const setInputFiles = async (page: Page, input: PreviewAutomationUploadInput) => {
  const locator = await targetLocator(page, input, "upload");
  if (locator === null) return false;
  await locator.setInputFiles([...input.paths], { timeout: input.timeoutMs ?? DEFAULT_TIMEOUT_MS });
  return true;
};

const KEY_NAMES =
  "Enter Escape Tab Backspace Delete Insert Space Home End PageUp PageDown ArrowUp ArrowDown ArrowLeft ArrowRight Alt Control Meta Shift";
/** What agents call a key, in lower case, and what Playwright calls it. */
const KEYS = new Map([
  ...KEY_NAMES.split(" ").map((name) => [name.toLowerCase(), name] as const),
  ["return", "Enter"],
  ["esc", "Escape"],
  ["del", "Delete"],
  ["up", "ArrowUp"],
  ["down", "ArrowDown"],
  ["left", "ArrowLeft"],
  ["right", "ArrowRight"],
  ["ctrl", "Control"],
  ["cmd", "Meta"],
  ["command", "Meta"],
  ["option", "Alt"],
]);

// Search the main document with Chromium's native selection and scrolling. A page
// may replace window.find, so keep the person's query in an isolated world.
export async function findInPage(cdp: CDPSession, text: string, backwards: boolean) {
  const { frameTree } = await cdp.send("Page.getFrameTree");
  const { executionContextId } = await cdp.send("Page.createIsolatedWorld", {
    frameId: frameTree.frame.id,
    worldName: "t3-preview-find",
  });
  const { result } = await cdp.send("Runtime.callFunctionOn", {
    executionContextId,
    functionDeclaration:
      "function(text, backwards) { return window.find(text, false, backwards, true); }",
    arguments: [{ value: text }, { value: backwards }],
    returnByValue: true,
  });
  return typeof result.value === "boolean" ? result.value : null;
}

// Chromium's injected key events skip the browser's own fullscreen shortcut.
// Consume that Escape so it doesn't also dismiss a dialog on the page.
export const exitFullscreen = (page: Page) =>
  withDeadline(
    page.evaluate<boolean>(
      "document.fullscreenElement ? document.exitFullscreen().then(() => true) : false",
    ),
    1_000,
    () => new Error("This page is busy."),
  ).catch(() => false);

export const press = async (page: Page, input: PreviewAutomationPressInput) => {
  // A "+" separates keys, except where it is the key itself.
  const named = Array.from(input.key.matchAll(/(\+|[^+]+)(?:\+|$)/g), (match) => match[1] ?? "");
  const keys = [...(input.modifiers ?? []), ...named].map(
    (key) => KEYS.get(key.toLowerCase()) ?? key,
  );
  if (keys.length === 1 && keys[0] === "Escape" && (await exitFullscreen(page))) return;
  try {
    await page.keyboard.press(keys.join("+"));
  } catch (cause) {
    const [key] = keys;
    // Letters such as ö have no key here, so they come as text.
    if (keys.length === 1 && [...key!].length === 1) return page.keyboard.insertText(key!);
    // A combination that fails halfway leaves its first keys held down for every later action.
    for (const key of keys) await page.keyboard.up(key).catch(constVoid);
    throw cause;
  }
};

export const scroll = async (page: Page, input: PreviewAutomationScrollInput) => {
  const delta = [input.deltaX ?? 0, input.deltaY ?? 0] as const;
  const resolved = await resolveTarget(page, input);
  if (resolved === null) {
    // Page-side code is passed as source: the server compiles without DOM types.
    await page.evaluate(`scrollBy(${delta[0]}, ${delta[1]})`);
    return;
  }
  await reclassifyHiddenTimeout([resolved.raw], () =>
    resolved.locator.evaluate((element, [x, y]) => element.scrollBy(x, y), delta),
  );
};

/** What a script failed with. Scripts also throw plain text and objects, which carry no message. */
const scriptError = async (
  cdp: CDPSession,
  {
    text,
    exception,
  }: {
    readonly text: string;
    readonly exception?: {
      readonly type: string;
      readonly className?: string;
      readonly value?: unknown;
      readonly description?: string;
      readonly objectId?: string;
    };
  },
) => {
  let reason = exception?.description;
  if (exception?.type === "string") reason = `${text}: ${String(exception.value)}`;
  else if (exception?.className === "Object" && exception.objectId !== undefined) {
    const { result } = await cdp.send("Runtime.callFunctionOn", {
      objectId: exception.objectId,
      functionDeclaration: "function () { return JSON.stringify(this); }",
    });
    if (typeof result.value === "string") reason = `${text}: ${result.value}`;
  }
  const missing =
    /^TypeError: Cannot read properties of (null|undefined) \(reading '([^'\r\n]+)'\)/.exec(
      reason ?? "",
    );
  if (missing) {
    const at = /at <anonymous>:(\d+:\d+)/.exec(reason ?? "")?.[1];
    reason = `TypeError${at ? ` at ${at}` : ""}: ${missing[1]} has no '${missing[2]}'. Check value or use preview_wait_for`;
  }
  return new ServerBrowserOperationError("PreviewAutomationExecutionError", reason ?? text);
};

const withoutWrapping = (source: string) => source.replace(/^[\s(]+|[\s;)]+$/g, "");

/**
 * Runs an agent's script as a browser console would: `await` works at its top
 * level, a later script may declare the same names again, and `{ a: 1 }` is an
 * object. One that returns from its top level runs as a function body, and one
 * that is only a function is called.
 */
const runScript = async (cdp: CDPSession, input: PreviewAutomationEvaluateInput) => {
  const run = (expression: string) =>
    cdp.send("Runtime.evaluate", { expression, awaitPromise: true, replMode: true });
  const object = /^\s*\{[^]*\}\s*$/.test(input.expression);
  let reply = await run(object ? `(${input.expression}\n)` : input.expression);
  // Without a call stack the script never started, so nothing can run twice.
  const refused = (problem: string) =>
    reply.exceptionDetails?.stackTrace === undefined &&
    reply.exceptionDetails?.exception?.description?.includes(problem);
  // A block of statements, not an object.
  if (object && refused("SyntaxError")) reply = await run(input.expression);
  if (refused("Illegal return statement"))
    reply = await run(`(async () => {\n${input.expression}\n})()`);
  if (reply.exceptionDetails) throw await scriptError(cdp, reply.exceptionDetails);
  const { result } = reply;
  const { objectId } = result;
  // The description is a function's source, an element's tag, and what JSON cannot hold.
  if (objectId === undefined)
    return "value" in result ? result.value : (result.description ?? null);
  const isScript =
    result.type === "function" &&
    withoutWrapping(result.description ?? "") === withoutWrapping(input.expression);
  try {
    if ((result.type === "function" && !isScript) || result.subtype === "node")
      return result.description ?? null;
    const { result: read, exceptionDetails } = await cdp.send("Runtime.callFunctionOn", {
      objectId,
      functionDeclaration: `function () { return this${isScript ? "()" : ""}; }`,
      awaitPromise: input.awaitPromise ?? true,
      returnByValue: input.returnByValue ?? true,
    });
    if (exceptionDetails) throw await scriptError(cdp, exceptionDetails);
    return "value" in read ? read.value : (read.description ?? null);
  } finally {
    void cdp.send("Runtime.releaseObject", { objectId }).catch(constVoid);
  }
};

/**
 * Runs an agent's expression, bounded by its request's deadline. Past it, the
 * page's script is terminated and the call fails, so the tab's control queue
 * frees for the next request instead of waiting on the script.
 */
export const evaluate = async (
  cdp: CDPSession,
  input: PreviewAutomationEvaluateInput,
  timeoutMs: number,
  loading?: { readonly page: Page; readonly signal: AbortSignal },
) => {
  let waiting = loading !== undefined;
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      // Stops a busy script; an awaited promise is abandoned and settles unread.
      stopped = true;
      if (!waiting) void cdp.send("Runtime.terminateExecution").catch(constVoid);
      reject(
        new ServerBrowserOperationError(
          "PreviewAutomationTimeoutError",
          `Evaluation did not finish within ${timeoutMs}ms.`,
        ),
      );
    }, timeoutMs);
  });
  const evaluation = (async () => {
    // A navigation can commit before the parser reaches the requested control.
    // Give it a moment before running the script once. Images need not load.
    if (loading) {
      await loading.page
        .waitForLoadState("domcontentloaded", {
          timeout: Math.min(500, Math.ceil(timeoutMs / 4)),
        })
        .catch((cause: unknown) => {
          if (!(cause instanceof Error && cause.name === "TimeoutError")) throw cause;
        });
      if (stopped) return;
      loading.signal.throwIfAborted();
      waiting = false;
    }
    return runScript(cdp, input);
  })();
  void evaluation.catch(constVoid);
  const value = await Promise.race([evaluation, expired])
    .catch((cause: unknown) => {
      if (navigationInterrupted(cause))
        throw new ServerBrowserOperationError(
          "PreviewAutomationExecutionError",
          "Navigated mid-script. Check preview_snapshot",
        );
      if (
        cause instanceof Error &&
        /reference chain is too long|couldn't be returned by value/.test(cause.message)
      )
        throw new ServerBrowserOperationError(
          "PreviewAutomationExecutionError",
          "The value cannot be returned as JSON; return only the fields you need",
        );
      throw cause;
    })
    .finally(() => clearTimeout(timer));
  const actualBytes = Buffer.byteLength(JSON.stringify(value ?? null), "utf8");
  if (actualBytes > MAX_EVALUATION_BYTES) {
    throw new ServerBrowserOperationError(
      "PreviewAutomationResultTooLargeError",
      `Evaluation result is ${actualBytes} bytes; the limit is ${MAX_EVALUATION_BYTES}.`,
      { maximumBytes: MAX_EVALUATION_BYTES },
    );
  }
  return value;
};

/** How long a frame may take to say what it shows, so that a silent one holds up no other check. */
const FRAME_TEXT_TIMEOUT_MS = 500;

const frameHasText = (frame: Frame, text: string, anyCase: boolean) => {
  const visible = `(document.body?.innerText ?? "")${anyCase ? ".toLowerCase()" : ""}`;
  return frame
    .evaluate(`${visible}.includes(${JSON.stringify(anyCase ? text.toLowerCase() : text)})`)
    .then((found) => found === true);
};

/** A page in a hidden iframe does not know that nobody sees it. */
const isFrameVisible = async (page: Page, frame: Frame) => {
  for (let at: Frame | null = frame; at && at !== page.mainFrame(); at = at.parentFrame()) {
    const element = await at.frameElement();
    const visible = await element.isVisible();
    void element.dispose().catch(constVoid);
    if (!visible) return false;
  }
  return true;
};

// Stay within the host's 500 ms response grace, even if a frame stops answering.
const ACTION_PAINT_MS = 350;
const ACTION_PAINT = `(async () => {
  const until = performance.now() + ${ACTION_PAINT_MS};
  const frame = () => new Promise(resolve => requestAnimationFrame(resolve));
  const short = animation => {
    if (animation.playState !== "running" || !animation.playbackRate) return false;
    const end = animation.effect?.getComputedTiming().endTime;
    return Number.isFinite(end) && end / Math.abs(animation.playbackRate) <= ${ACTION_PAINT_MS};
  };
  // The action may itself schedule the change on the next frame.
  await frame();
  do {
    await frame();
  } while (performance.now() < until && document.getAnimations().some(short));
})()`;

/** Let the action paint before the next observation, without waiting on spinners or silent frames. */
export const waitForActionPaint = async (page: Page) => {
  const paints = page.frames().map(async (frame) => {
    if (await awaitingDocument(page, frame)) return;
    if (frame === page.mainFrame() || (await isFrameVisible(page, frame))) {
      await frame.evaluate(ACTION_PAINT);
    }
  });
  await withDeadline(
    Promise.allSettled(paints),
    ACTION_PAINT_MS,
    () => new Error("No paint."),
  ).catch(constVoid);
};

/** Whether the page or a visible frame in it shows `text`. One that is navigating does not yet. */
const showsText = async (page: Page, text: string, anyCase = false) => {
  if (await frameHasText(page.mainFrame(), text, anyCase).catch(() => false)) return true;
  const found = await Promise.all(
    page
      .frames()
      .filter((frame) => frame !== page.mainFrame())
      .map(async (frame) => {
        if (await awaitingDocument(page, frame)) return false;
        return withDeadline(
          frameHasText(frame, text, anyCase).then((has) => has && isFrameVisible(page, frame)),
          FRAME_TEXT_TIMEOUT_MS,
          () => new Error("The frame did not answer."),
        ).catch(() => false);
      }),
  );
  return found.includes(true);
};

export const waitFor = async (
  page: Page,
  input: PreviewAutomationWaitForInput,
  stillAwaited: () => Promise<boolean> = async () => true,
) => {
  const timeoutMs = input.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const deadline = Date.now() + timeoutMs;
  const { text, urlIncludes } = input;
  const checks: Array<() => Promise<boolean>> = [];
  /** What each check, in the same order, says while it does not hold. */
  const missing: Array<() => string | Promise<string>> = [];
  // Like the desktop host: the selector must match an element, visible or not.
  if (input.locator !== undefined || input.selector !== undefined) {
    checks.push(async () => (await targetLocator(page, input, "wait")) !== null);
    missing.push(() => "no element matches the locator");
  }
  if (text !== undefined) {
    checks.push(() => showsText(page, text));
    // CSS can show "Save" as "SAVE", which is what the page's visible text then holds.
    missing.push(() =>
      withDeadline(
        showsText(page, text, true),
        WAIT_POLL_MS,
        () => new Error("The page did not answer."),
      ).then(
        (found) => (found ? PREVIEW_WAIT_TEXT_CASE_MISMATCH : "text not on the page"),
        () => "text not on the page",
      ),
    );
  }
  if (urlIncludes !== undefined) {
    checks.push(async () => page.url().includes(urlIncludes));
    missing.push(() => `the URL is ${page.url()}`);
  }
  for (;;) {
    const results = await Promise.all(checks.map((check) => check()));
    // Nobody reads the answer of a wait its caller left; ending it frees the tab for the next call.
    if (results.every(Boolean) || !(await stillAwaited())) return;
    if (Date.now() >= deadline) {
      const unmet = await Promise.all(
        missing.filter((_, index) => !results[index]).map((describe) => describe()),
      );
      throw new ServerBrowserOperationError(
        "PreviewAutomationTimeoutError",
        `Waited ${timeoutMs}ms without every condition holding.`,
        { unmet: unmet.join("; ") },
      );
    }
    await new Promise((resolve) => setTimeout(resolve, WAIT_POLL_MS));
  }
};

const NET_ERROR_CODES: Readonly<Record<string, number>> = {
  ERR_FAILED: -2,
  ERR_TIMED_OUT: -7,
  ERR_CONNECTION_CLOSED: -100,
  ERR_CONNECTION_RESET: -101,
  ERR_CONNECTION_REFUSED: -102,
  ERR_NAME_NOT_RESOLVED: -105,
  ERR_INTERNET_DISCONNECTED: -106,
  ERR_ADDRESS_UNREACHABLE: -109,
  ERR_CERT_AUTHORITY_INVALID: -202,
  ERR_EMPTY_RESPONSE: -324,
};

export const parseNetError = (errorText: string) => {
  const description = /ERR_[A-Z_]+/.exec(errorText)?.[0] ?? errorText;
  return { description, code: NET_ERROR_CODES[description] ?? -2 };
};

// Browser-side encoding avoids ffmpeg. Resizes are letterboxed into the first frame;
// the agent cursor is drawn here so it never changes the page under test.
export const recordingEncoderScript = (maxBytes = PROVIDER_SEND_TURN_MAX_FILE_BYTES) => `(() => {
  const canvas = document.createElement("canvas");
  const context = canvas.getContext("2d");
  const chunks = [];
  let recorder = null;
  let started = null;
  let stopped = null;
  let sizeBytes = 0;
  let largestChunk = 0;
  let startedAt = 0;
  // Set once the recording reached its size limit and ended there, keeping what it has.
  let fullAfterMs = null;
  let frame = null;
  let cursor = null;
  let ring = null;
  const AGENT_CURSOR_PATH = new Path2D("M4.037 4.688a.495.495 0 0 1 .651-.651l16 6.5a.5.5 0 0 1-.063.947l-6.124 1.58a2 2 0 0 0-1.438 1.435l-1.579 6.126a.5.5 0 0 1-.947.063z");
  let ringTimer = null;
  let scale = 1;
  let offsetX = 0;
  let offsetY = 0;
  const paint = () => {
    if (!frame) return;
    const fit = Math.min(canvas.width / frame.width, canvas.height / frame.height);
    const width = frame.width * fit;
    const height = frame.height * fit;
    offsetX = (canvas.width - width) / 2;
    offsetY = (canvas.height - height) / 2;
    if (width < canvas.width || height < canvas.height) {
      context.fillStyle = "#000";
      context.fillRect(0, 0, canvas.width, canvas.height);
    }
    context.drawImage(frame, offsetX, offsetY, width, height);
    scale = (width / frame.width) * frame.cssScale;
    if (ring) {
      const age = (performance.now() - ring.at) / 400;
      if (age < 1) {
        context.beginPath();
        context.arc(offsetX + ring.x * scale, offsetY + ring.y * scale, (8 + 18 * age) * scale, 0, Math.PI * 2);
        context.strokeStyle = "rgba(59,130,246," + (0.9 * (1 - age)) + ")";
        context.lineWidth = 3 * scale;
        context.stroke();
      }
    }
    if (cursor) {
      // The agent cursor (lucide MousePointer2, as in the live panel), never the human arrow.
      const s = 20 / 24 * scale;
      context.save();
      context.translate(offsetX + cursor.x * scale - 2 * scale, offsetY + cursor.y * scale - 2 * scale);
      context.scale(s, s);
      context.lineWidth = 2;
      context.lineJoin = "round";
      context.lineCap = "round";
      context.fillStyle = "#fff";
      context.strokeStyle = "#2563eb";
      context.shadowColor = "rgba(0,0,0,0.25)";
      context.shadowBlur = 2;
      context.fill(AGENT_CURSOR_PATH);
      context.shadowColor = "transparent";
      context.stroke(AGENT_CURSOR_PATH);
      context.restore();
    }
  };
  window.__t3Recorder = {
    async frame(base64, cssWidth) {
      if (fullAfterMs !== null) return false;
      const bytes = Uint8Array.from(atob(base64), (char) => char.charCodeAt(0));
      const bitmap = await createImageBitmap(new Blob([bytes], { type: "image/jpeg" }));
      if (fullAfterMs !== null) { bitmap.close(); return false; }
      if (!recorder) {
        canvas.width = bitmap.width;
        canvas.height = bitmap.height;
        const mimeType = ["video/mp4;codecs=avc1.640033", "video/webm;codecs=vp9", "video/webm"].find((type) => MediaRecorder.isTypeSupported(type));
        const bitsPerSecond = Math.min(50e6, Math.max(2.5e6, bitmap.width * bitmap.height * 30 * 0.05));
        recorder = new MediaRecorder(canvas.captureStream(30), { mimeType, videoBitsPerSecond: bitsPerSecond });
        started = new Promise((resolve, reject) => {
          recorder.onstart = resolve;
          recorder.onerror = (event) => reject(event.error);
        });
        stopped = new Promise((resolve) => { recorder.onstop = resolve; });
        recorder.ondataavailable = (event) => {
          if (event.data.size === 0) return;
          sizeBytes += event.data.size;
          largestChunk = Math.max(largestChunk, event.data.size, bitsPerSecond / 8);
          chunks.push(event.data);
          // Stopping hands over what the last second holds, so leave room for it.
          if (fullAfterMs !== null || sizeBytes + 2 * largestChunk < ${maxBytes}) return;
          fullAfterMs = Math.round(performance.now() - startedAt);
          clearInterval(ringTimer);
          frame?.close();
          frame = null;
          if (recorder.state !== "inactive") recorder.stop();
          for (const track of recorder.stream.getTracks()) track.stop();
        };
        startedAt = performance.now();
        recorder.start(1000);
      }
      // Frame px per page CSS px, before fitting into the canvas.
      bitmap.cssScale = bitmap.width / cssWidth;
      frame?.close();
      frame = bitmap;
      paint();
      await started;
      return true;
    },
    cursor(x, y, click) {
      if (fullAfterMs !== null) return;
      cursor = { x, y };
      if (click) {
        ring = { x, y, at: performance.now() };
        clearInterval(ringTimer);
        ringTimer = setInterval(() => {
          paint();
          if (performance.now() - ring.at > 400) { ring = null; clearInterval(ringTimer); paint(); }
        }, 33);
      }
      paint();
    },
    async stop() {
      if (!recorder) return { mimeType: null, count: 0, bytes: 0, fullAfterMs };
      if (recorder.state !== "inactive") {
        // Consume the cached frame, then wait for the final paint to reach the
        // capture stream. Animation ticks alone can stop before it is delivered.
        const video = document.createElement("video");
        video.muted = true;
        video.srcObject = recorder.stream;
        const nextFrame = () => Promise.race([
          new Promise(resolve => video.requestVideoFrameCallback(resolve)),
          stopped,
        ]);
        const initial = nextFrame();
        void video.play().catch(() => {});
        await initial;
        if (recorder.state !== "inactive") {
          const delivered = nextFrame();
          recorder.stream.getVideoTracks()[0].requestFrame();
          paint();
          await delivered;
        }
        video.pause();
        video.srcObject = null;
        if (recorder.state !== "inactive") recorder.stop();
      }
      await stopped;
      return { mimeType: recorder.mimeType, count: chunks.length, bytes: sizeBytes, fullAfterMs };
    },
    async chunk(index) {
      const bytes = new Uint8Array(await chunks[index].arrayBuffer());
      let binary = "";
      for (let offset = 0; offset < bytes.length; offset += 0x8000) {
        binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
      }
      return btoa(binary);
    },
  };
})()`;
