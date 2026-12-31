import { setAtomWhileHidden } from "@t3tools/client-runtime/state/runtime";
import { Atom, AtomRegistry } from "effect/reactivity";
import { describe, expect, it } from "vite-plus/test";

import { createPaneRegistry } from "./KeptChatPane";

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

function fixture(options?: { preparing: boolean }) {
  const registry = AtomRegistry.make();
  const source = Atom.make(1).pipe(Atom.keepAlive);
  const derived = Atom.make((get) => ({ value: get(source) })).pipe(Atom.setIdleTTL(0));
  const pane = createPaneRegistry(registry, options?.preparing);
  const seen: number[] = [];
  const subscribe = () => pane.registry.subscribe(derived, (next) => seen.push(next.value));
  const mounted = () => registry.getNodes().has(derived);
  return { registry, source, derived, pane, seen, subscribe, mounted };
}

describe("kept chat pane registry", () => {
  it("keeps a stream read by a prepared chat through the first real subscription", async () => {
    const { registry, derived, pane, subscribe, mounted } = fixture({ preparing: true });
    pane.setHidden(true);
    const first = pane.registry.get(derived);
    await settle();
    expect(pane.registry.get(derived)).toBe(first);

    pane.setHidden(false);
    const release = subscribe();
    pane.releaseHeld();
    expect(pane.registry.get(derived)).toBe(first);
    release();
    await settle();
    expect(mounted()).toBe(false);

    // A chat that was already shown holds its actual subscriptions instead.
    pane.setHidden(true);
    pane.registry.get(derived);
    await settle();
    expect(mounted()).toBe(false);
    registry.dispose();
  });

  it("drops a prepared stream when the pointer leaves before the chat opens", async () => {
    const { registry, derived, pane, mounted } = fixture({ preparing: true });
    pane.setHidden(true);
    pane.registry.get(derived);
    await settle();
    expect(mounted()).toBe(true);
    pane.releaseHeld();
    await settle();
    expect(mounted()).toBe(false);
    registry.dispose();
  });

  it("does not keep reads alive in other panes that start hidden", async () => {
    const { registry, derived, pane, mounted } = fixture();
    pane.setHidden(true);
    pane.registry.get(derived);
    await settle();
    expect(mounted()).toBe(false);
    registry.dispose();
  });

  it("can read a dropped snapshot during render without notifying the returning chat", async () => {
    const { registry, source, derived, pane, mounted, subscribe, seen } = fixture();
    pane.registry.get(derived);
    // The view can leave between rendering and subscribing. Its snapshot expires.
    await settle();
    expect(mounted()).toBe(false);
    const release = subscribe();
    expect(pane.registry.get(derived)).toEqual({ value: 1 });
    expect(seen).toEqual([]);
    registry.set(source, 2);
    expect(seen).toEqual([2]);
    release();
    registry.dispose();
  });

  it("holds a hidden view's atoms, by identity and silently, until it is shown again", async () => {
    const { registry, source, derived, pane, seen, subscribe, mounted } = fixture();
    const release = subscribe();
    const shown = registry.get(derived);
    seen.length = 0;

    pane.setHidden(true);
    release();
    await settle();
    expect(mounted()).toBe(true);
    expect(registry.get(derived)).toBe(shown);

    registry.set(source, 2);
    expect(seen).toEqual([]);

    pane.setHidden(false);
    const releaseShown = subscribe();
    pane.releaseHeld();
    await settle();
    expect(registry.get(derived).value).toBe(2);
    registry.set(source, 3);
    expect(seen).toEqual([3]);

    releaseShown();
    await settle();
    expect(mounted()).toBe(false);
  });

  it("keeps telling a subscription its view still holds about changes while hidden", () => {
    const { registry, source, derived, pane, seen, subscribe } = fixture();
    const release = subscribe();
    registry.get(derived);
    seen.length = 0;

    pane.setHidden(true);
    registry.set(source, 2);
    expect(seen).toEqual([2]);

    release();
    registry.set(source, 3);
    expect(seen).toEqual([2]);
    pane.releaseHeld();
  });

  it("releases at once while shown, and everything held once the pane is dropped", async () => {
    const { pane, subscribe, mounted } = fixture();
    subscribe()();
    await settle();
    expect(mounted()).toBe(false);

    const release = subscribe();
    pane.setHidden(true);
    release();
    pane.releaseHeld();
    await settle();
    expect(mounted()).toBe(false);
  });

  it("holds the quieter atom of a hidden view, and the full one again once shown", async () => {
    const registry = AtomRegistry.make();
    let asksForAll = 0;
    let asksForLocal = 0;
    const value = Atom.make("main").pipe(Atom.setIdleTTL(0));
    const local = Atom.make((get) => {
      asksForLocal++;
      get.addFinalizer(() => asksForLocal--);
      return get(value);
    }).pipe(Atom.setIdleTTL(0));
    const full = setAtomWhileHidden(
      Atom.make((get) => {
        asksForAll++;
        get.addFinalizer(() => asksForAll--);
        return get(value);
      }).pipe(Atom.setIdleTTL(0)),
      local,
    );
    // Settings opens over the chat area: only the outer pane is told.
    const area = createPaneRegistry(registry);
    const chat = createPaneRegistry(area.registry);
    const releaseView = chat.registry.subscribe(full, () => {});
    chat.registry.get(full);
    registry.set(value, "feature");
    await settle();
    expect([asksForAll, asksForLocal]).toEqual([1, 0]);

    area.setHidden(true);
    releaseView();
    await settle();
    expect([asksForAll, asksForLocal]).toEqual([0, 1]);

    area.setHidden(false);
    const releaseShown = chat.registry.subscribe(full, () => {});
    expect(chat.registry.get(full)).toBe("feature");
    area.releaseHeld();
    await settle();
    expect([asksForAll, asksForLocal]).toEqual([1, 0]);

    releaseShown();
    await settle();
    expect([asksForAll, asksForLocal]).toEqual([0, 0]);
  });

  it("holds a shown chat's atoms while the area around it is hidden", async () => {
    const { registry, source, derived, mounted } = fixture();
    const area = createPaneRegistry(registry);
    const chat = createPaneRegistry(area.registry);
    const seen: number[] = [];
    const release = chat.registry.subscribe(derived, (next) => seen.push(next.value));
    registry.get(derived);
    seen.length = 0;

    // Settings opens over the chat: only the outer pane is told.
    area.setHidden(true);
    release();
    await settle();
    expect(mounted()).toBe(true);
    registry.set(source, 2);
    expect(seen).toEqual([]);

    area.setHidden(false);
    area.releaseHeld();
    await settle();
    expect(mounted()).toBe(false);
  });
});
