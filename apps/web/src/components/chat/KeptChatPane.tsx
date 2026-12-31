import { RegistryContext } from "@effect/atom-react";
import { atomWhileHidden } from "@t3tools/client-runtime/state/runtime";
import type { Atom, AtomRegistry } from "effect/reactivity";
import { Activity, use, useEffect, useLayoutEffect, useState, type ReactNode } from "react";

import { KeptViewHiddenContext, useKeptViewHidden } from "../../lib/keptViewHidden";

export const useKeptChatPaneHidden = useKeptViewHidden;

/**
 * A chat view that stays mounted after it leaves the screen. <Activity> hides it:
 * its DOM and state stay and its effects stop. Stopping an effect releases its atom
 * subscriptions, and most thread atoms are disposed as soon as nobody reads them, so
 * a revealed view would read rebuilt values and render again, or fall back to
 * loading. The pane holds those subscriptions while hidden, dropping their
 * notifications, so a revealed view re-renders only for data that really changed.
 * Where an atom has a quieter one for hidden views, it holds that instead.
 */
export function KeptChatPane(props: { hidden: boolean; preparing?: boolean; children: ReactNode }) {
  // The chat area around a shown chat can itself be hidden, behind Settings for example.
  const hiddenWithin = useKeptChatPaneHidden();
  const appRegistry = use(RegistryContext);
  const [pane] = useState(() => createPaneRegistry(appRegistry, props.preparing));
  // Layout effects run before the passive cleanups that release subscriptions.
  useLayoutEffect(() => pane.setHidden(props.hidden), [pane, props.hidden]);
  // Parent effects run after the children's, so a revealed view has subscribed
  // again before the held subscriptions go.
  useEffect(() => {
    if (!props.hidden) pane.releaseHeld();
  }, [pane, props.hidden]);
  useEffect(() => pane.releaseHeld, [pane]);
  return (
    <RegistryContext value={pane.registry}>
      <KeptViewHiddenContext value={props.hidden || hiddenWithin}>
        <Activity mode={props.hidden ? "hidden" : "visible"}>{props.children}</Activity>
      </KeptViewHiddenContext>
    </RegistryContext>
  );
}

/**
 * The registry a kept pane gives its view; exported for tests. A subscription its view
 * released while hidden stays held and hears nothing more. One still open keeps hearing
 * every change, hidden or not: commands from this view await their results through it,
 * and a muted one would never settle and would block that chat's later commands.
 */
export function createPaneRegistry(base: AtomRegistry.AtomRegistry, initiallyPreparing = false) {
  let hidden = false;
  const held = new Set<() => void>();
  // A chat prepared on hover renders inside a hidden Activity before it ever
  // subscribes. Hold short-lived reads there too, or each render opens the same
  // streams again. After the first reveal the real subscriptions take over.
  let prepared = initiallyPreparing ? new Set<Atom.Atom<unknown>>() : null;
  const readPrepared: AtomRegistry.AtomRegistry["get"] = (atom) => {
    if (prepared && atom.idleTTL === 0 && !prepared.has(atom) && atomWhileHidden(atom) === atom) {
      prepared.add(atom);
      held.add(base.mount(atom));
    }
    return base.get(atom);
  };
  const hold = (atom: Atom.Atom<unknown>, release: () => void) => () => {
    if (!hidden) return release();
    const quiet = atomWhileHidden(atom);
    if (quiet === atom) {
      held.add(release);
      return;
    }
    // Before the release, so that what both share stays.
    held.add(base.mount(quiet));
    release();
  };
  const subscribe: AtomRegistry.AtomRegistry["subscribe"] = (atom, f, options) => {
    // A snapshot can expire between render and the effect that subscribes.
    // Build it before listening, or the next render's read notifies React.
    if (!options?.immediate) base.get(atom);
    let open = true;
    const release = hold(
      atom,
      base.subscribe(
        atom,
        (value) => {
          if (open) f(value);
        },
        options,
      ),
    );
    return () => {
      open = false;
      release();
    };
  };
  const mount: AtomRegistry.AtomRegistry["mount"] = (atom) => hold(atom, base.mount(atom));
  const registry = new Proxy(base, {
    get(target, key) {
      if (key === "subscribe") return subscribe;
      if (key === "mount") return mount;
      if (key === "get" && hidden && prepared) return readPrepared;
      const value: unknown = Reflect.get(target, key, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  return {
    registry,
    setHidden(next: boolean) {
      hidden = next;
    },
    releaseHeld() {
      for (const release of held) release();
      held.clear();
      prepared = null;
    },
  };
}
