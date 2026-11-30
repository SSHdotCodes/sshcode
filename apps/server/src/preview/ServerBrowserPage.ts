// @effect-diagnostics nodeBuiltinImport:off globalDate:off globalTimers:off - Playwright callbacks run outside the Effect runtime.

import {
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
import type { CDPSession, Locator, Page } from "playwright-core";
import * as NodeCrypto from "node:crypto";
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
    return new ServerBrowserOperationError(
      "PreviewAutomationTimeoutError",
      firstLine,
      timeoutReason === undefined
        ? /waiting for locator|locator\./i.test(message)
          ? { reason: "absent" }
          : {}
        : { reason: timeoutReason },
    );
  }
  if (
    /while parsing selector|Unknown engine|Unexpected token|strict mode violation|not a valid selector/i.test(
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

const pageRefs = new WeakMap<
  Page,
  { generation: string; navigation: number; refs: Map<string, string> }
>();
// Refs appear on every control, so they stay short. Generations start at a
// random four-character point, so refs from before a server restart don't
// alias new ones.
let refGeneration = NodeCrypto.randomInt(36 ** 3, 36 ** 4 - 1_000_000);
const nextRefGeneration = () => (++refGeneration).toString(36);

/** A takeover revokes previously issued refs even when the document stays unchanged. */
export const invalidateRefs = (page: Page) => {
  const state = pageRefs.get(page);
  if (state) {
    state.generation = nextRefGeneration();
    state.refs.clear();
  }
};

const refsFor = (page: Page) => {
  let state = pageRefs.get(page);
  if (!state) {
    state = { generation: nextRefGeneration(), navigation: 0, refs: new Map<string, string>() };
    pageRefs.set(page, state);
    const current = state;
    const navigated = () => {
      current.navigation++;
      invalidateRefs(page);
    };
    page.on("framenavigated", navigated);
    page.on("framedetached", navigated);
  }
  return state;
};

const targetLocator = (
  page: Page,
  input: { readonly locator?: string | undefined; readonly selector?: string | undefined },
): Locator | null => {
  const selector = input.locator ?? input.selector;
  if (selector === undefined) return null;
  // Ignore quoted/escaped CSS values when looking for a selector-engine boundary.
  const engines = selector.replace(
    /\\.|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`/g,
    " ",
  );
  if (/(?:^|>>)\s*\*?aria-ref\s*=/.test(engines)) {
    const ref = /^\s*aria-ref\s*=\s*(\S+)\s*$/.exec(selector)?.[1];
    const nativeRef = ref === undefined ? undefined : pageRefs.get(page)?.refs.get(ref);
    if (nativeRef === undefined) {
      throw new ServerBrowserOperationError(
        "PreviewAutomationInvalidSelectorError",
        "This element ref is stale or belongs to another tab. Take a fresh snapshot and use its locator.",
        { staleRef: true },
      );
    }
    return page.locator(`aria-ref=${nativeRef}`);
  }
  // Playwright's strict locators reject ambiguous controls rather than acting on row one.
  return page.locator(selector);
};

/** Shows the agent's pointer to viewers before an action lands at that point. */
export type PointerReporter = (
  point: { readonly x: number; readonly y: number },
  phase: "move" | "click",
) => Promise<void>;
const noPointer: PointerReporter = async () => {};

/** The viewport point an action will hit: the target's center after scrolling it into view. */
const targetPoint = async (
  page: Page,
  locator: Locator | null,
  input: { readonly x?: number | undefined; readonly y?: number | undefined },
  timeout: number,
) => {
  if (locator === null) return { x: input.x ?? 0, y: input.y ?? 0 };
  await locator.scrollIntoViewIfNeeded({ timeout });
  const box = await locator.boundingBox({ timeout });
  if (box) return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
  const viewport = page.viewportSize();
  return { x: (viewport?.width ?? 0) / 2, y: (viewport?.height ?? 0) / 2 };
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

// Scaled captures repaint live screencasts, so callers pause them. Clips use document offsets.
export const captureViewport = async (
  page: Page,
  cdp: CDPSession,
  options: { readonly format: "png" | "jpeg"; readonly quality?: number; readonly scale: number },
) => {
  let clip;
  if (options.scale < 1) {
    const viewport = page.viewportSize() ?? { width: 1280, height: 800 };
    const { cssVisualViewport } = await cdp.send("Page.getLayoutMetrics");
    clip = {
      x: cssVisualViewport.pageX,
      y: cssVisualViewport.pageY,
      ...viewport,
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

const captureSnapshot = async (input: {
  readonly page: Page;
  readonly cdp: CDPSession;
  readonly renderScale: number;
  readonly captureScreenshot?: boolean;
  readonly screenshotTimeoutMs?: number;
  readonly compact?: boolean;
  readonly consoleEntries: ReadonlyArray<PreviewAutomationConsoleEntry>;
  readonly networkEntries: ReadonlyArray<PreviewAutomationNetworkEntry>;
  readonly actionTimeline: PreviewAutomationSnapshot["actionTimeline"];
}): Promise<PreviewAutomationSnapshot> => {
  const viewport = input.page.viewportSize() ?? { width: 1280, height: 800 };
  const scale = Math.min(1, MAX_SCREENSHOT_WIDTH / (viewport.width * input.renderScale));
  const state = refsFor(input.page);
  const generation = state.generation;
  const navigation = state.navigation;
  const captures = [
    input.page.evaluate(SNAPSHOT_SCRIPT) as Promise<
      Pick<
        PreviewAutomationSnapshot,
        "url" | "title" | "loading" | "visibleText" | "interactiveElements"
      >
    >,
    input.page.ariaSnapshot({
      mode: "ai",
      boxes: input.compact !== true,
      timeout: DEFAULT_TIMEOUT_MS,
    }),
    input.captureScreenshot === false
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
  const [page, tree, data] = await Promise.all(captures).catch(async (cause: unknown) => {
    // A destroyed context can reject before the navigation finishes. Drain the
    // other reads before retrying so the old capture cannot overlap the new one.
    await Promise.allSettled(captures);
    throw cause;
  });
  if (state.generation !== generation) {
    if (state.navigation === navigation) throw new BrowserControlInterrupted();
    throw new ServerBrowserOperationError(
      "PreviewAutomationExecutionError",
      "Navigation interrupted observation.",
      { navigationInterrupted: true },
    );
  }
  // Playwright refs identify DOM nodes. Keep them across observations, but remove
  // absent refs so a later action cannot target an element no longer observed.
  const nextRefs = new Map<string, string>();
  const accessibilityTree = tree
    .slice(0, MAX_ACCESSIBILITY_TREE_LENGTH)
    .replace(/\[ref=((?:f\d+)?e\d+)\]/g, (_match, nativeRef: string) => {
      const ref = `${generation}-${nativeRef}`;
      nextRefs.set(ref, nativeRef);
      return `[ref=${ref}]`;
    });
  state.refs = nextRefs;
  return {
    ...page,
    accessibilityTree,
    ...(tree.length > MAX_ACCESSIBILITY_TREE_LENGTH ? { truncated: true } : {}),
    consoleEntries: [...input.consoleEntries],
    networkEntries: [...input.networkEntries],
    actionTimeline: [...input.actionTimeline],
    screenshot: {
      mimeType: "image/png",
      data,
      width: Math.round(viewport.width * input.renderScale * scale),
      height: Math.round(viewport.height * input.renderScale * scale),
    },
  };
};

/** Only an observation interrupted by navigation is safe to repeat internally. */
export const snapshot = async (input: Parameters<typeof captureSnapshot>[0]) => {
  try {
    return await captureSnapshot(input);
  } catch (cause) {
    if (!navigationInterrupted(cause)) throw cause;
    return captureSnapshot(input);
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
  const timeout = input.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const locator = targetLocator(page, input);
  const point = await targetPoint(page, locator, input, timeout);
  await pointer(point, "click");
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
};

export const type = async (page: Page, input: PreviewAutomationTypeInput) => {
  const timeout = input.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const locator = targetLocator(page, input);
  const readValue = (target: Locator) =>
    target.evaluate(
      (element) => {
        const control = element as unknown as {
          value?: string;
          textContent: string | null;
          innerText?: string;
          isContentEditable?: boolean;
        };
        return {
          value: control.value ?? control.innerText ?? control.textContent ?? "",
          contentEditable: control.isContentEditable === true,
        };
      },
      undefined,
      { timeout },
    );
  if (locator !== null && input.clear) {
    await locator.fill(input.text, { timeout });
    const retained = await readValue(locator);
    const normalize = (value: string) =>
      retained.contentEditable ? value.replace(/\u00a0/g, " ") : value;
    if (normalize(retained.value) !== normalize(input.text)) {
      throw new ServerBrowserOperationError(
        "PreviewAutomationExecutionError",
        "The field did not retain the exact requested text. Its input handler may have formatted, changed or rejected it. Inspect the page before retrying.",
      );
    }
    return;
  }
  // A shadow host also matches :focus; use its innermost focused descendant.
  const target = locator ?? page.locator("*:focus").last();
  const focused =
    (locator !== null || (await target.count()) > 0) &&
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
      { timeout },
    ));
  if (focused !== true) {
    throw new ServerBrowserOperationError(
      "PreviewAutomationTargetNotEditableError",
      "The target is not an enabled text field, so no text was typed.",
    );
  }
  const element = await target.elementHandle({ timeout });
  if (element === null) {
    throw new ServerBrowserOperationError(
      "PreviewAutomationTargetNotEditableError",
      "The text field disappeared before typing.",
    );
  }
  try {
    if (input.clear) {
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
          return { value, contentEditable: true, start, end: start + range.toString().length };
        }
      }
      return {
        value,
        contentEditable: control.isContentEditable === true,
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
    await page.keyboard.insertText(input.text);
    // Pin readback to the original field: input handlers may move focus to the next field.
    const after = await element.evaluate((element) => {
      const control = element as unknown as {
        value?: string;
        innerText?: string;
        textContent: string | null;
      };
      return control.value ?? control.innerText ?? control.textContent ?? "";
    });
    const expected = input.clear
      ? input.text
      : typeof selection.start === "number" && typeof selection.end === "number"
        ? selection.value.slice(0, selection.start) +
          input.text +
          selection.value.slice(selection.end)
        : undefined;
    // Chromium may preserve a rich-text space as NBSP while editing inline nodes.
    // Passwords and ordinary inputs still require the exact literal value.
    const normalize = (value: string) =>
      selection.contentEditable ? value.replace(/\u00a0/g, " ") : value;
    if (
      expected !== undefined
        ? normalize(after) !== normalize(expected)
        : input.text.length > 0 && !normalize(after).includes(normalize(input.text))
    ) {
      throw new ServerBrowserOperationError(
        "PreviewAutomationExecutionError",
        "The field did not retain the exact requested text. Its input handler may have formatted, changed or rejected it. Inspect the page before retrying.",
      );
    }
  } finally {
    await element.dispose();
  }
};

/** Hovering by locator moves the real mouse, so CSS :hover and pointer events both apply. */
export const hover = async (
  page: Page,
  input: PreviewAutomationHoverInput,
  pointer: PointerReporter = noPointer,
) => {
  const timeout = input.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const locator = targetLocator(page, input);
  await pointer(await targetPoint(page, locator, input, timeout), "move");
  if (locator === null) {
    await page.mouse.move(input.x ?? 0, input.y ?? 0);
    return;
  }
  await locator.hover({ timeout });
};

export const select = async (
  page: Page,
  input: PreviewAutomationSelectInput,
): Promise<PreviewAutomationSelectResult> => {
  const locator = targetLocator(page, input)!;
  const timeout = input.timeoutMs ?? DEFAULT_TIMEOUT_MS;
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
    { timeout },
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
  return { selected: await locator.selectOption(values, { timeout }) };
};

export const drag = async (
  page: Page,
  input: PreviewAutomationDragInput,
  pointer: PointerReporter = noPointer,
) => {
  const timeout = input.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const source = targetLocator(page, { locator: input.source })!;
  const target = targetLocator(page, { locator: input.target })!;
  await pointer(await targetPoint(page, source, {}, timeout), "move");
  // The cursor travels with the drag; the page sees one continuous gesture. Observe the drag's
  // outcome as it starts: a rejection nobody handles while the cursor moves exits the server.
  const dragFailure = source.dragTo(target, { timeout }).then(
    () => null,
    (error: unknown) => ({ error }),
  );
  const end = await target.boundingBox({ timeout }).catch(() => null);
  if (end) await pointer({ x: end.x + end.width / 2, y: end.y + end.height / 2 }, "move");
  const failure = await dragFailure;
  if (failure) throw failure.error;
};

/** Sets files on one file input; false when no locator or selector names one. */
export const setInputFiles = async (page: Page, input: PreviewAutomationUploadInput) => {
  const locator = targetLocator(page, input);
  if (locator === null) return false;
  await locator.setInputFiles([...input.paths], { timeout: input.timeoutMs ?? DEFAULT_TIMEOUT_MS });
  return true;
};

export const press = async (page: Page, input: PreviewAutomationPressInput) => {
  await page.keyboard.press([...(input.modifiers ?? []), input.key].join("+"));
};

export const scroll = async (page: Page, input: PreviewAutomationScrollInput) => {
  const delta = [input.deltaX ?? 0, input.deltaY ?? 0] as const;
  const locator = targetLocator(page, input);
  if (locator === null) {
    // Page-side code is passed as source: the server compiles without DOM types.
    await page.evaluate(`scrollBy(${delta[0]}, ${delta[1]})`);
    return;
  }
  await locator.evaluate((element, [x, y]) => element.scrollBy(x, y), delta);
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
) => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      // Stops a busy script; an awaited promise is abandoned and settles unread.
      void cdp.send("Runtime.terminateExecution").catch(constVoid);
      reject(
        new ServerBrowserOperationError(
          "PreviewAutomationTimeoutError",
          `Evaluation did not finish within ${timeoutMs}ms and was stopped.`,
        ),
      );
    }, timeoutMs);
  });
  const evaluation = cdp.send("Runtime.evaluate", {
    expression: input.expression,
    awaitPromise: input.awaitPromise ?? true,
    returnByValue: input.returnByValue ?? true,
  });
  void evaluation.catch(constVoid);
  const result = await Promise.race([evaluation, expired]).finally(() => clearTimeout(timer));
  if (result.exceptionDetails) {
    throw new ServerBrowserOperationError(
      "PreviewAutomationExecutionError",
      result.exceptionDetails.exception?.description ?? result.exceptionDetails.text,
    );
  }
  const value =
    "value" in result.result ? result.result.value : (result.result.description ?? null);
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

export const waitFor = async (page: Page, input: PreviewAutomationWaitForInput) => {
  const timeoutMs = input.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const deadline = Date.now() + timeoutMs;
  const locator = targetLocator(page, input);
  const { text, urlIncludes } = input;
  const checks: Array<() => Promise<boolean>> = [];
  // Like the desktop host: the selector must match an element, visible or not.
  if (locator !== null) checks.push(async () => (await locator.count()) > 0);
  if (text !== undefined) {
    // A navigation can destroy the context mid-check; that counts as not yet.
    checks.push(() =>
      page
        .evaluate(`(document.body?.innerText ?? "").includes(${JSON.stringify(text)})`)
        .then((found) => found === true)
        .catch(() => false),
    );
  }
  if (urlIncludes !== undefined) checks.push(async () => page.url().includes(urlIncludes));
  for (;;) {
    const results = await Promise.all(checks.map((check) => check()));
    if (results.every(Boolean)) return;
    if (Date.now() >= deadline) {
      throw new ServerBrowserOperationError(
        "PreviewAutomationTimeoutError",
        `Waited ${timeoutMs}ms without every condition holding.`,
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
export const RECORDING_ENCODER_SCRIPT = `(() => {
  const canvas = document.createElement("canvas");
  const context = canvas.getContext("2d");
  const chunks = [];
  let recorder = null;
  let started = null;
  let stopped = null;
  let sizeBytes = 0;
  let tooLarge = false;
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
      if (tooLarge) return false;
      const bytes = Uint8Array.from(atob(base64), (char) => char.charCodeAt(0));
      const bitmap = await createImageBitmap(new Blob([bytes], { type: "image/jpeg" }));
      if (tooLarge) { bitmap.close(); return false; }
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
          if (tooLarge || event.data.size === 0) return;
          sizeBytes += event.data.size;
          if (sizeBytes > ${PROVIDER_SEND_TURN_MAX_FILE_BYTES}) {
            tooLarge = true;
            chunks.length = 0;
            clearInterval(ringTimer);
            frame?.close();
            frame = null;
            if (recorder.state !== "inactive") recorder.stop();
            for (const track of recorder.stream.getTracks()) track.stop();
            return;
          }
          chunks.push(event.data);
        };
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
      if (tooLarge) return;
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
      if (!recorder) return { mimeType: null, count: 0, bytes: 0 };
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
      return { mimeType: recorder.mimeType, count: chunks.length, bytes: sizeBytes };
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
