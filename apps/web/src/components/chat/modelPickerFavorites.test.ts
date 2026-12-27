import { describe, expect, it } from "vite-plus/test";

import {
  favoritesByIdentity,
  planModelFavoriteToggle,
} from "@t3tools/client-runtime/model-favorites";
import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
} from "@t3tools/contracts";
import { DEFAULT_RESOLVED_KEYBINDINGS } from "@t3tools/shared/keybindings";
import { applyServerSettingsPatch } from "@t3tools/shared/serverSettings";
import { modelPickerJumpIndexFromCommand, resolveShortcutCommand } from "../../keybindings";
import { providerModelKey, sortProviderModelItems } from "../../modelOrdering";
import {
  favoriteMoveAnswered,
  favoriteMovePeer,
  favoriteMoveStarted,
  pickerFavoriteRefs,
  shownFavoriteOrder,
  type PendingFavoriteOrder,
} from "./modelPickerFavorites";

const mac = EnvironmentId.make("mac");
const tower = EnvironmentId.make("tower");
const offline = EnvironmentId.make("offline");
const macClaude = ProviderInstanceId.make("claudeAgent");
const towerClaude = ProviderInstanceId.make("claude-second");
const model = "claude-opus";
const macStar = { provider: macClaude, model };
const towerStar = { provider: towerClaude, model };
const sources = [
  {
    instanceId: towerClaude,
    driver: "claudeAgent",
    instanceName: "Work",
    slug: model,
    name: "Opus",
  },
  { instanceId: "other", driver: "acpRegistry", instanceName: "Other", slug: model, name: "Opus" },
];

function config(favorites: ReadonlyArray<typeof macStar>) {
  return {
    providers: [],
    settings: {
      ...DEFAULT_SERVER_SETTINGS,
      providerInstances: {
        [macClaude]: { driver: ProviderDriverKind.make("claudeAgent"), enabled: true, config: {} },
        [towerClaude]: {
          driver: ProviderDriverKind.make("claudeAgent"),
          enabled: true,
          config: {},
        },
      },
      favorites,
    },
  };
}

const toggle = {
  pickerEnvironmentId: tower,
  connectedEnvironmentIds: new Set([mac, tower]),
  legacyFavorites: [],
  option: { providerDriver: "claudeAgent", selection: { instanceId: towerClaude, model } },
};

describe("remote picker favorites", () => {
  it("lists and stars the same driver and model in the remote catalog across accounts", () => {
    const configs = new Map([
      [mac, config([macStar])],
      [tower, config([])],
    ]);
    const refs = pickerFavoriteRefs(sources, favoritesByIdentity(configs, tower, []), [], tower);
    expect(refs.ordered).toEqual([{ instanceId: towerClaude, slug: model }]);
    expect(refs.allRefs.every(({ instanceId }) => instanceId === towerClaude)).toBe(true);
  });

  it("adds a star only in the picker environment", () => {
    const configs = new Map([
      [mac, config([])],
      [tower, config([])],
    ]);
    expect([...planModelFavoriteToggle({ ...toggle, configs })]).toEqual([
      [tower, { setModelFavorites: [{ ...towerStar, favorite: true }] }],
    ]);
  });

  it("removes all matching connected stars without writing to an offline environment", () => {
    const configs = new Map([
      [mac, config([macStar, towerStar])],
      [tower, config([towerStar])],
      [offline, config([macStar])],
    ]);
    expect([...planModelFavoriteToggle({ ...toggle, configs })]).toEqual([
      [tower, { setModelFavorites: [{ ...towerStar, favorite: false }] }],
      [
        mac,
        {
          setModelFavorites: [
            { ...macStar, favorite: false },
            { ...towerStar, favorite: false },
          ],
        },
      ],
    ]);
  });
  it("removes a connected star even when the open picker's own computer disconnected", () => {
    const configs = new Map([
      [mac, config([macStar])],
      [tower, config([towerStar])],
    ]);
    expect([
      ...planModelFavoriteToggle({ ...toggle, configs, connectedEnvironmentIds: new Set([mac]) }),
    ]).toEqual([[mac, { setModelFavorites: [{ ...macStar, favorite: false }] }]]);
  });
});

it("only mirrors a drag to the paired computer when its base still matches", () => {
  const stars = [macStar, towerStar];
  const configs = new Map([
    [mac, config(stars)],
    [tower, config(stars)],
    [offline, config(stars)],
  ]);
  expect(favoriteMovePeer(mac, mac, tower, stars, configs)).toBe(tower);
  expect(favoriteMovePeer(tower, mac, tower, stars, configs)).toBe(mac);
  expect(favoriteMovePeer(offline, mac, tower, stars, configs)).toBeNull();
  expect(favoriteMovePeer(mac, mac, null, stars, configs)).toBeNull();
  expect(favoriteMovePeer(mac, mac, tower, stars.toReversed(), configs)).toBeNull();
  expect(favoriteMovePeer(tower, mac, tower, [macStar], configs)).toBeNull();
  configs.delete(tower);
  expect(favoriteMovePeer(mac, mac, tower, stars, configs)).toBeNull();
});

it("keeps Command-1 on the moved favorite after a refresh with older rows hidden", () => {
  const work = ProviderInstanceId.make("codex_work");
  const saved = [macStar, { provider: work, model: "retired" }, { provider: work, model: "astra" }];
  const astra = saved[2]!;
  const settings = applyServerSettingsPatch(
    { ...DEFAULT_SERVER_SETTINGS, favorites: saved },
    {
      moveModelFavorite: { from: astra, to: macStar, shown: [macStar, astra] },
    },
  );
  const refresh = sortProviderModelItems(
    [macStar, astra].map(({ provider, model }) => ({ instanceId: provider, slug: model })),
    {
      favoriteOrder: settings.favorites!.map((f) => providerModelKey(f.provider, f.model)),
    },
  );
  const command = resolveShortcutCommand(
    { key: "1", metaKey: true, ctrlKey: false, altKey: false, shiftKey: false },
    DEFAULT_RESOLVED_KEYBINDINGS,
    {
      platform: "MacIntel",
      context: { isDesktop: true, modelPickerOpen: true },
    },
  );
  expect(refresh[modelPickerJumpIndexFromCommand(command ?? "")!]).toEqual({
    instanceId: work,
    slug: "astra",
  });
  expect(settings.favorites?.[1]?.model).toBe("retired");
});

describe("two moves of a favorite in a row", () => {
  const start = ["a", "b", "c"];
  const first = ["b", "a", "c"];
  const both = ["c", "b", "a"];

  it("shows the last place all the time, whichever of answer and settings comes first", () => {
    for (const steps of [
      ["settings 1", "answer 1", "settings 2", "answer 2"],
      ["answer 1", "settings 1", "answer 2", "settings 2"],
      ["answer 1", "answer 2", "settings 2"],
    ]) {
      let saved: ReadonlyArray<string> = start;
      let pending: PendingFavoriteOrder<string> | null = null;
      pending = favoriteMoveStarted(pending, saved, first);
      expect(shownFavoriteOrder(pending, saved)).toEqual(first);
      pending = favoriteMoveStarted(pending, saved, both);
      for (const step of steps) {
        const order = step.endsWith("1") ? [...first] : [...both];
        if (step.startsWith("settings")) saved = order;
        else pending = favoriteMoveAnswered(pending, saved, order);
        expect(shownFavoriteOrder(pending, saved), step).toEqual(both);
      }
      // A change made elsewhere afterwards shows.
      const elsewhere = ["b", "c", "a"];
      expect(shownFavoriteOrder(pending, elsewhere)).toEqual(elsewhere);
    }
  });

  it("goes back to the saved order when a move was not saved", () => {
    const pending = favoriteMoveStarted(null, start, first);
    expect(shownFavoriteOrder(favoriteMoveAnswered(pending, start, null), start)).toEqual(start);
  });
});
