import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
} from "@t3tools/contracts";
import { Atom, AtomRegistry } from "effect/reactivity";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import {
  createFavoriteConfigsAtomFamily,
  favoriteIdentity,
  favoritesByIdentity,
  pendingFavoritesAtom,
  setModelFavorite,
  withPendingFavorites,
} from "./modelFavorites.ts";

const mac = EnvironmentId.make("mac");
const tower = EnvironmentId.make("tower");
const first = ProviderInstanceId.make("claudeAgent");
const second = ProviderInstanceId.make("claudeAgent_second");
const claude = ProviderDriverKind.make("claudeAgent");
const opus = { provider: first, model: "claude-opus-5-5" };
const opusSecond = { provider: second, model: "claude-opus-5-5" };
const fable = { provider: first, model: "claude-fable-5-2" };
const key = favoriteIdentity("claudeAgent", opus.model, first);

type Star = typeof opus;

function config(favorites: ReadonlyArray<Star>) {
  return {
    providers: [],
    settings: {
      ...DEFAULT_SERVER_SETTINGS,
      providerInstances: {
        [first]: { driver: claude, enabled: true, config: {} },
        [second]: { driver: claude, enabled: true, config: {} },
      },
      favorites,
    },
  };
}

function setup(macStars: ReadonlyArray<Star>, towerStars: ReadonlyArray<Star>) {
  const registry = AtomRegistry.make();
  const configsAtom = Atom.make(
    new Map([
      [mac, config(macStars)],
      [tower, config(towerStars)],
    ]),
  ).pipe(Atom.keepAlive);
  const starred = () => {
    const configs = registry.get(configsAtom);
    const shown = withPendingFavorites(
      configs,
      tower,
      configs.get(tower)!.settings.favorites,
      registry.get(pendingFavoritesAtom),
    );
    return favoritesByIdentity(shown.configs, tower, shown.favorites).has(key);
  };
  const arrive = (stars: ReadonlyArray<Star>) =>
    registry.set(
      configsAtom,
      new Map([
        [mac, config(stars)],
        [tower, config(stars)],
      ]),
    );
  return { registry, configsAtom, starred, arrive };
}

afterEach(() => vi.useRealTimers());

describe("a star click", () => {
  it("shows at once on every computer's stars, before anything is saved", async () => {
    const { registry, configsAtom, starred, arrive } = setup([fable, opus], [opusSecond]);
    let finish: (saved: boolean) => void = () => {};
    const done = setModelFavorite(registry, {
      key,
      ref: opus,
      favorite: false,
      configsAtom,
      save: () => new Promise((resolve) => (finish = resolve)),
    });
    expect(starred()).toBe(false);
    finish(true);
    // Saved, but the settings still list it: the star must not flash back.
    await Promise.resolve();
    expect(starred()).toBe(false);
    arrive([fable]);
    expect(await done).toBe(true);
    expect(registry.get(pendingFavoritesAtom).size).toBe(0);
    expect(starred()).toBe(false);
  });

  it("removes a model starred for two accounts with one click", async () => {
    const { registry, configsAtom, starred, arrive } = setup([opus], [opus]);
    const saved: boolean[] = [];
    // The picker sends one request per account of the row; both are the same star.
    const results = await Promise.all(
      [opus, opusSecond].map((ref) =>
        setModelFavorite(registry, {
          key,
          ref,
          favorite: false,
          configsAtom,
          save: async (favorite) => {
            saved.push(favorite);
            arrive(favorite ? [opus] : []);
            return true;
          },
        }),
      ),
    );
    expect(results).toEqual([true, true]);
    expect(saved).toEqual([false]);
    expect(starred()).toBe(false);
  });

  it("saves the last of several quick clicks", async () => {
    const { registry, configsAtom, starred, arrive } = setup([opus], [opus]);
    const saved: boolean[] = [];
    const click = (favorite: boolean) =>
      setModelFavorite(registry, {
        key,
        ref: opus,
        favorite,
        configsAtom,
        save: async (next) => {
          saved.push(next);
          await Promise.resolve();
          arrive(next ? [opus] : []);
          return true;
        },
      });
    await Promise.all([click(false), click(true)]);
    expect(saved.at(-1)).toBe(true);
    expect(starred()).toBe(true);
  });

  it("adds a new star last and shows the saved one again when saving fails", async () => {
    const { registry, configsAtom, starred } = setup([], [fable]);
    let finish: (saved: boolean) => void = () => {};
    const done = setModelFavorite(registry, {
      key,
      ref: opus,
      favorite: true,
      configsAtom,
      save: () => new Promise((resolve) => (finish = resolve)),
    });
    const configs = registry.get(configsAtom);
    expect(
      withPendingFavorites(configs, tower, [fable], registry.get(pendingFavoritesAtom)).favorites,
    ).toEqual([fable, opus]);
    finish(false);
    expect(await done).toBe(false);
    expect(starred()).toBe(false);
  });

  it("stops waiting for a computer that never reports the save", async () => {
    vi.useFakeTimers();
    const { registry, configsAtom } = setup([opus], []);
    const done = setModelFavorite(registry, {
      key,
      ref: opus,
      favorite: false,
      configsAtom,
      save: async () => true,
    });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(await done).toBe(true);
    expect(registry.get(pendingFavoritesAtom).size).toBe(0);
  });

  it("stays removed while a computer that is away still lists the star", async () => {
    vi.useFakeTimers();
    const { registry, configsAtom } = setup([opus], [opus]);
    const counted = createFavoriteConfigsAtomFamily({
      configsAtom,
      connectedEnvironmentIdsAtom: Atom.make([mac]),
    })(mac);
    const starred = () => {
      const shown = withPendingFavorites(
        registry.get(counted),
        mac,
        registry.get(configsAtom).get(mac)!.settings.favorites,
        registry.get(pendingFavoritesAtom),
      );
      return favoritesByIdentity(shown.configs, mac, shown.favorites).has(key);
    };
    expect(starred()).toBe(true);
    const click = setModelFavorite(registry, {
      key,
      ref: opus,
      favorite: false,
      configsAtom: counted,
      save: async () => {
        // Only the connected Mac can save it.
        registry.set(
          configsAtom,
          new Map([
            [mac, config([])],
            [tower, config([opus])],
          ]),
        );
        return true;
      },
    });
    await vi.runAllTimersAsync();
    expect(await click).toBe(true);
    expect(starred()).toBe(false);
  });

  it("keeps the same objects when nothing is pending", () => {
    const configs = new Map([[mac, config([opus])]]);
    const stars = [opus];
    const shown = withPendingFavorites(configs, mac, stars, new Map());
    expect(shown.configs).toBe(configs);
    expect(shown.favorites).toBe(stars);
  });
});
