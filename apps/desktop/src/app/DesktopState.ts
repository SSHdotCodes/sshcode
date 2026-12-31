import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";

export interface WorkflowQuestion {
  readonly leaving: "quit" | "restart" | "reload";
  readonly dismiss: () => void;
}

/** A window a held quit shortcut has concealed. */
export interface PendingQuitWindow {
  readonly show: () => void;
  readonly restoreFullScreen: () => void;
}

export class DesktopState extends Context.Service<
  DesktopState,
  {
    readonly backendReady: Ref.Ref<boolean>;
    readonly workflowQuestion: Ref.Ref<WorkflowQuestion | null>;
    readonly quitting: Ref.Ref<boolean>;
    /** An update is stopping the servers and has yet to check the windows one last time. */
    readonly preparingUpdate: Ref.Ref<boolean>;
    /** How often the owner chose "Keep working". It also ends a quit asked for before that. */
    readonly keptWorking: Ref.Ref<number>;
    readonly pendingQuitWindows: Set<PendingQuitWindow>;
    /** Someone opened the app while it was still quitting, so it comes back once it has. */
    readonly openedWhileQuitting: Ref.Ref<boolean>;
    /** Done once a window can load its page and the page can reach the app; before, it stays empty. */
    readonly windowsCanOpen: Deferred.Deferred<void>;
  }
>()("@t3tools/desktop/app/DesktopState") {}

const make = Effect.all({
  backendReady: Ref.make(false),
  workflowQuestion: Ref.make<WorkflowQuestion | null>(null),
  quitting: Ref.make(false),
  preparingUpdate: Ref.make(false),
  keptWorking: Ref.make(0),
  pendingQuitWindows: Effect.sync(() => new Set<PendingQuitWindow>()),
  openedWhileQuitting: Ref.make(false),
  windowsCanOpen: Deferred.make<void>(),
});

export const layer = Layer.effect(DesktopState, make);

function forPendingQuitWindows(
  state: DesktopState["Service"],
  step: (window: PendingQuitWindow) => void,
) {
  for (const window of state.pendingQuitWindows) {
    try {
      step(window);
    } catch {
      // A window closing during the hold must not leave the others transparent.
    }
  }
}

/** Before a question. Going back to full screen now could take the screen away from it. */
export function showPendingQuitWindows(state: DesktopState["Service"]) {
  forPendingQuitWindows(state, (window) => window.show());
}

/** The app stays open, so its windows are as they were before the held shortcut. */
export function restorePendingQuitWindows(state: DesktopState["Service"]) {
  showPendingQuitWindows(state);
  forPendingQuitWindows(state, (window) => window.restoreFullScreen());
  state.pendingQuitWindows.clear();
}
