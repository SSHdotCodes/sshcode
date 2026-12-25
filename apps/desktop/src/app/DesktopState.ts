import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";

export class DesktopState extends Context.Service<
  DesktopState,
  {
    readonly backendReady: Ref.Ref<boolean>;
    readonly quitting: Ref.Ref<boolean>;
    /** Someone opened the app while it was still quitting, so it comes back once it has. */
    readonly openedWhileQuitting: Ref.Ref<boolean>;
    /** Done once a window can load its page and the page can reach the app; before, it stays empty. */
    readonly windowsCanOpen: Deferred.Deferred<void>;
  }
>()("@t3tools/desktop/app/DesktopState") {}

const make = Effect.all({
  backendReady: Ref.make(false),
  quitting: Ref.make(false),
  openedWhileQuitting: Ref.make(false),
  windowsCanOpen: Deferred.make<void>(),
});

export const layer = Layer.effect(DesktopState, make);
