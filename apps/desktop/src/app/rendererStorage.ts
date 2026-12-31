import type * as Electron from "electron";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";

import type * as ElectronDialog from "../electron/ElectronDialog.ts";
import * as DesktopState from "./DesktopState.ts";

const CHECK_WORKFLOWS =
  '!window.dispatchEvent(new Event("t3code:check-unsaved-workflows", { cancelable: true }))';

/** Has a page save everything it still holds; ends once what it hands to `waitUntil` is saved. */
const FLUSH_PAGE = `(async () => {
  const saves = [];
  const detail = { quitting: true, waitUntil: (save) => saves.push(save) };
  window.dispatchEvent(new CustomEvent("t3code:flush-pending-storage", { detail }));
  await Promise.allSettled(saves);
  return detail.hasUnsavedWorkflows?.() === true;
})()`;

/** Without waiting for the saves: what changed while another window was still saving. */
const FLUSH_PAGE_NOW = `(() => {
  const detail = { quitting: true, waitUntil: (save) => Promise.resolve(save).catch(() => {}) };
  window.dispatchEvent(new CustomEvent("t3code:flush-pending-storage", { detail }));
  return detail.hasUnsavedWorkflows?.() === true;
})()`;

/**
 * Ask an app window's page to flush its debounced stores before its window is destroyed. What the
 * page stored goes to disk also when a file it still saves, on a computer that is away, does not.
 */
export const flushRendererStorage = (
  window: Electron.BrowserWindow,
  automatic = false,
  /** What a page that doesn't answer counts as. */
  unanswered = automatic,
) => {
  const attempt = onPage(window);
  // An automatic update can wait for the editor's normal retry without starting another.
  const script = automatic ? `${CHECK_WORKFLOWS} || ${FLUSH_PAGE}` : FLUSH_PAGE;
  return attempt((page) => page.executeJavaScript(script)).pipe(
    // Chromium throttles timers in hidden windows. Use the main clock, then ask once more
    // without waiting on any save (which may be a file on another computer).
    Effect.timeoutOption(Duration.millis(650)),
    Effect.flatMap((answer) =>
      Option.isSome(answer)
        ? Effect.succeed(answer.value)
        : attempt((page) => page.executeJavaScript(CHECK_WORKFLOWS)),
    ),
    Effect.timeoutOption(Duration.millis(750)),
    Effect.tap(() => attempt((page) => page.session.flushStorageData())),
    Effect.map((answer) => (Option.isNone(answer) ? unanswered : answer.value === true)),
  );
};

// A crashed or closing renderer must not prevent the app from quitting.
const onPage =
  (window: Electron.BrowserWindow) => (step: (page: Electron.WebContents) => unknown) =>
    Effect.promise(async () => {
      try {
        if (window.isDestroyed() || window.webContents.isDestroyed()) return;
        return await step(window.webContents);
      } catch {}
    });

/** The last look at a page that has saved already. Says whether a drawing changed since. */
export const flushRendererStorageNow = (window: Electron.BrowserWindow, automatic = false) =>
  onPage(window)((page) =>
    page.executeJavaScript(automatic ? `${CHECK_WORKFLOWS} || ${FLUSH_PAGE_NOW}` : FLUSH_PAGE_NOW),
  ).pipe(
    Effect.timeoutOption(Duration.millis(250)),
    Effect.tap(() => onPage(window)((page) => page.session.flushStorageData())),
    Effect.map((answer) => (Option.isNone(answer) ? automatic : answer.value === true)),
  );

const LEAVING = {
  quit: ["If you quit now", "SSHCode quits in 30 seconds", "Quit anyway"],
  restart: ["If you restart now", "SSHCode restarts in 30 seconds", "Restart anyway"],
  reload: ["If you reload now", "the window stays as it is", "Reload anyway"],
} as const;

/** Only one question at a time, attached so an unattended restart still has a working clock. */
export const confirmWorkflowLoss = Effect.fn("desktop.confirmWorkflowLoss")(function* (
  owner: Electron.BrowserWindow,
  dialog: ElectronDialog.ElectronDialog["Service"],
  state: DesktopState.DesktopState["Service"],
  leaving: keyof typeof LEAVING,
  signal?: Deferred.Deferred<void>,
) {
  const [now, otherwise, anyway] = LEAVING[leaving];
  const controller = new AbortController();
  const dismissed = Deferred.makeUnsafe<void>();
  const current = {
    leaving,
    dismiss: () => {
      // A sheet whose window closes may never answer.
      Deferred.doneUnsafe(dismissed, Effect.void);
      controller.abort();
    },
  };
  const { admitted, previous } = yield* Ref.modify(state.workflowQuestion, (previous) => {
    // Only the one quit in progress asks to quit, so no other question may keep it from asking.
    const admitted =
      !previous || leaving === "quit" || (previous.leaving === "reload" && leaving !== "reload");
    return [{ admitted, previous }, admitted ? current : previous] as const;
  });
  if (!admitted) return false;
  previous?.dismiss();
  DesktopState.showPendingQuitWindows(state);
  const question = dialog
    .showMessageBox(
      {
        type: "warning",
        message: "A workflow may not be saved.",
        detail: `${now}, you could lose your changes. Open Workflows to check. Without an answer, ${otherwise}.`,
        buttons: ["Keep working", anyway],
        defaultId: 0,
        cancelId: 0,
        signal: controller.signal,
      },
      owner,
    )
    .pipe(
      Effect.map((answer) => answer.response !== 0),
      // Read by a quit that waits for an update, or for its keys to be let go.
      Effect.tap((leave) =>
        leave || leaving === "reload" || Deferred.isDoneUnsafe(dismissed)
          ? Effect.void
          : Ref.update(state.keptWorking, (count) => count + 1),
      ),
      Effect.option,
      Effect.timeoutOption("30 seconds"),
      // A quit or restart has to end; a reload nobody confirms keeps the drawing.
      Effect.map((answer) => Option.getOrElse(Option.flatten(answer), () => leaving !== "reload")),
    );
  const result = signal
    ? Effect.raceFirst(question, Deferred.await(signal).pipe(Effect.as(true)))
    : Effect.raceFirst(question, Deferred.await(dismissed).pipe(Effect.as(false)));
  return yield* result.pipe(
    Effect.ensuring(
      Effect.sync(() => controller.abort()).pipe(
        Effect.andThen(
          Ref.update(state.workflowQuestion, (open) => (open === current ? null : open)),
        ),
      ),
    ),
  );
});
