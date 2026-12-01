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
import { pickerFavoriteRefs } from "./modelPickerFavorites";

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
