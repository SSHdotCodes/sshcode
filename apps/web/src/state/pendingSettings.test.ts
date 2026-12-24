import { DEFAULT_SERVER_SETTINGS, EnvironmentId, type ServerSettings } from "@t3tools/contracts";
import { Atom, AtomRegistry } from "effect/reactivity";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import { pendingSettingsAtom, saveShowingPending, withPendingSettings } from "./pendingSettings";

const environmentId = EnvironmentId.make("mac");
let registry: AtomRegistry.AtomRegistry;
let settingsAtom: Atom.Writable<ServerSettings | null>;
const shown = () =>
  withPendingSettings(registry.get(settingsAtom)!, registry.get(pendingSettingsAtom(environmentId)))
    .handoffBriefEnabled;
const save = (value: boolean, answer: Promise<{ readonly _tag: "Success" | "Failure" }>) =>
  saveShowingPending(registry, {
    environmentId,
    patch: { handoffBriefEnabled: value },
    settingsAtom,
    save: () => answer,
  });
const serverShows = (value: boolean) =>
  registry.set(settingsAtom, { ...DEFAULT_SERVER_SETTINGS, handoffBriefEnabled: value });

beforeEach(() => {
  vi.useFakeTimers();
  registry = AtomRegistry.make();
  settingsAtom = Atom.make<ServerSettings | null>(null).pipe(Atom.keepAlive);
  serverShows(false);
});
afterEach(() => {
  registry.dispose();
  vi.useRealTimers();
});

it("shows an edit at once, so a second click builds on it", async () => {
  const first = save(true, Promise.resolve({ _tag: "Success" }));
  expect(shown()).toBe(true);
  const second = save(!shown(), Promise.resolve({ _tag: "Success" }));
  expect(shown()).toBe(false);
  await Promise.all([first, second]);
  serverShows(true);
  expect(shown()).toBe(false);
  serverShows(false);
  expect(shown()).toBe(false);
  expect(registry.get(pendingSettingsAtom(environmentId))).toEqual([]);
});

it("keeps the edit until the server shows it, without a flash of the old value", async () => {
  await save(true, Promise.resolve({ _tag: "Success" }));
  expect(shown()).toBe(true);
  serverShows(true);
  expect(registry.get(pendingSettingsAtom(environmentId))).toEqual([]);
  expect(shown()).toBe(true);
});

it("goes back when the server refuses, and gives up on an answer that never shows", async () => {
  await save(true, Promise.resolve({ _tag: "Failure" }));
  expect(shown()).toBe(false);
  await save(true, Promise.resolve({ _tag: "Success" }));
  vi.advanceTimersByTime(5_000);
  expect(shown()).toBe(false);
});
