import type {
  EnvironmentId,
  ProviderInstanceId,
  ModelFavorite as ModelFavoriteSchema,
  ServerConfig,
  ServerSettingsPatch,
} from "@t3tools/contracts";
import { Atom, type AtomRegistry } from "effect/reactivity";

type ModelFavorite = typeof ModelFavoriteSchema.Type;

type FavoriteConfig = Pick<ServerConfig, "providers" | "settings">;

export function favoriteIdentity(driver: string, model: string, instanceId?: string): string {
  // ACP registry agents are separate harnesses (e.g. Devin vs Goose), not plans of one provider.
  const scope = driver === "acpRegistry" && instanceId ? instanceId : driver;
  return JSON.stringify([scope, model]);
}

/** The identity of each star one computer keeps. */
function savedFavoriteIdentity({ providers, settings }: FavoriteConfig) {
  const drivers = new Map(providers.map((provider) => [provider.instanceId, provider.driver]));
  return ({ provider, model }: ModelFavorite) => {
    const driver = drivers.get(provider) ?? settings.providerInstances[provider]?.driver;
    // Older favorites used the driver's default instance id, which equals the driver slug.
    return favoriteIdentity(driver ?? provider, model, provider);
  };
}

export function favoritesByIdentity(
  configs: ReadonlyMap<EnvironmentId, FavoriteConfig>,
  pickerEnvironmentId: EnvironmentId | null,
  legacyFavorites: ReadonlyArray<ModelFavorite>,
) {
  const byIdentity = new Map<
    string,
    Array<{ readonly environmentId: EnvironmentId; readonly favorite: ModelFavorite }>
  >();
  // The picker's own computer goes first, so its saved order leads and other computers' extra
  // stars follow in theirs.
  const pickerFirst = [...configs].sort(
    ([left], [right]) =>
      Number(right === pickerEnvironmentId) - Number(left === pickerEnvironmentId),
  );
  for (const [environmentId, config] of pickerFirst) {
    const favorites =
      config.settings.favorites ?? (environmentId === pickerEnvironmentId ? legacyFavorites : []);
    const identityOf = savedFavoriteIdentity(config);
    for (const favorite of favorites) {
      const key = identityOf(favorite);
      const source = { environmentId, favorite };
      const matches = byIdentity.get(key);
      if (matches) matches.push(source);
      else byIdentity.set(key, [source]);
    }
  }
  return byIdentity;
}

/**
 * The computers whose stars a picker counts: its own and the connected ones, or all while none is
 * connected. One that is away cannot save an unstar, and its last known list would undo it.
 */
export function createFavoriteConfigsAtomFamily<C extends FavoriteConfig>(input: {
  readonly configsAtom: Atom.Atom<ReadonlyMap<EnvironmentId, C>>;
  readonly connectedEnvironmentIdsAtom: Atom.Atom<ReadonlyArray<EnvironmentId>>;
}) {
  return Atom.family((pickerEnvironmentId: EnvironmentId | null) =>
    Atom.make((get): ReadonlyMap<EnvironmentId, C> => {
      const configs = get(input.configsAtom);
      const connected = get(input.connectedEnvironmentIdsAtom);
      const counted = [...configs].filter(
        ([id]) => id === pickerEnvironmentId || connected.includes(id),
      );
      return connected.length === 0 || counted.length === configs.size ? configs : new Map(counted);
    }),
  );
}

type FavoriteOption = {
  readonly providerDriver: string;
  readonly selection: { readonly instanceId: ProviderInstanceId; readonly model: string };
};

export function favoriteModelOptions<T extends FavoriteOption>(
  options: ReadonlyArray<T>,
  configs: ReadonlyMap<EnvironmentId, FavoriteConfig>,
  pickerEnvironmentId: EnvironmentId | null,
  legacyFavorites: ReadonlyArray<ModelFavorite>,
): ReadonlyArray<T> {
  const favorites = favoritesByIdentity(configs, pickerEnvironmentId, legacyFavorites);
  // In the order the user saved them (the one dragged on the Mac), not the catalog's. Accounts
  // that share a star stay together, in catalog order.
  const rank = new Map([...favorites.keys()].map((key, index) => [key, index]));
  return options
    .flatMap((option, index) => {
      const saved = rank.get(
        favoriteIdentity(
          option.providerDriver,
          option.selection.model,
          option.selection.instanceId,
        ),
      );
      return saved === undefined ? [] : [{ option, saved, index }];
    })
    .sort((left, right) => left.saved - right.saved || left.index - right.index)
    .map(({ option }) => option);
}

/** A displayed model may combine several plans. Move its original saved
 * account, even when the picker currently proposes a different one. */
export function favoriteToFirst(
  options: readonly FavoriteOption[],
  config: FavoriteConfig | undefined,
  legacyFavorites: readonly ModelFavorite[],
): ServerSettingsPatch | undefined {
  if (!config || !options.length) return;
  const { settings, providers } = config;
  const favorites = settings.favorites ?? legacyFavorites;
  const to = favorites[0];
  if (!to) return;
  const selected = new Set(
    options.map(({ providerDriver, selection }) =>
      favoriteIdentity(providerDriver, selection.model, selection.instanceId),
    ),
  );
  const from = favorites.find(({ provider, model }) => {
    const driver =
      providers.find((p) => p.instanceId === provider)?.driver ??
      settings.providerInstances[provider]?.driver ??
      provider;
    return selected.has(favoriteIdentity(driver, model, provider));
  });
  if (!from || from === to) return;
  return {
    moveModelFavorite: { from, to, shown: favorites },
    ...(settings.favorites === null ? { migrateModelPreferences: { favorites } } : {}),
  };
}

export function planModelFavoriteToggle(input: {
  readonly option: FavoriteOption;
  readonly configs: ReadonlyMap<EnvironmentId, FavoriteConfig>;
  readonly pickerEnvironmentId: EnvironmentId;
  readonly connectedEnvironmentIds: ReadonlySet<EnvironmentId>;
  readonly legacyFavorites: ReadonlyArray<ModelFavorite>;
  readonly favorite?: boolean;
}) {
  const { configs, pickerEnvironmentId, legacyFavorites, option } = input;
  const currentSettings = configs.get(pickerEnvironmentId)?.settings;
  const patches = new Map<EnvironmentId, ServerSettingsPatch>();
  if (!currentSettings) return patches;
  const { instanceId: provider, model } = option.selection;
  const matches = favoritesByIdentity(configs, pickerEnvironmentId, legacyFavorites).get(
    favoriteIdentity(option.providerDriver, model, provider),
  );
  const changes = new Map<EnvironmentId, Array<ModelFavorite & { favorite: boolean }>>();
  const favorite = input.favorite ?? matches === undefined;
  if (!favorite) {
    for (const { environmentId, favorite } of matches ?? []) {
      if (!input.connectedEnvironmentIds.has(environmentId)) continue;
      const change = { ...favorite, favorite: false };
      const previous = changes.get(environmentId);
      if (previous) previous.push(change);
      else changes.set(environmentId, [change]);
    }
  } else if (!matches && input.connectedEnvironmentIds.has(pickerEnvironmentId)) {
    changes.set(pickerEnvironmentId, [{ provider, model, favorite: true }]);
  }
  for (const [environmentId, setModelFavorites] of changes) {
    patches.set(environmentId, {
      setModelFavorites,
      ...(environmentId === pickerEnvironmentId && currentSettings.favorites === null
        ? { migrateModelPreferences: { favorites: legacyFavorites } }
        : {}),
    });
  }
  return patches;
}

/** Star clicks still being saved, by `favoriteIdentity`. */
export type PendingFavorites = ReadonlyMap<
  string,
  { readonly favorite: boolean; readonly ref: ModelFavorite }
>;

/** Shared by every picker, so one opened again during a save shows the click too. */
export const pendingFavoritesAtom = Atom.make<PendingFavorites>(new Map()).pipe(Atom.keepAlive);

/** The saved stars as they will be once the pending clicks are saved. */
export function withPendingFavorites<C extends FavoriteConfig>(
  configs: ReadonlyMap<EnvironmentId, C>,
  pickerEnvironmentId: EnvironmentId | null,
  /** The picker's own stars, in the order it shows them. */
  favorites: ReadonlyArray<ModelFavorite>,
  pending: PendingFavorites,
): {
  readonly configs: ReadonlyMap<EnvironmentId, FavoriteConfig>;
  readonly favorites: ReadonlyArray<ModelFavorite>;
} {
  if (pending.size === 0) return { configs, favorites };
  const saved = favoritesByIdentity(configs, pickerEnvironmentId, favorites);
  const added = [...pending].flatMap(([key, { favorite, ref }]) =>
    favorite && !saved.has(key) ? [ref] : [],
  );
  const keep = (config: FavoriteConfig, stars: ReadonlyArray<ModelFavorite>) => {
    const identityOf = savedFavoriteIdentity(config);
    return stars.filter((star) => pending.get(identityOf(star))?.favorite !== false);
  };
  const own = pickerEnvironmentId === null ? undefined : configs.get(pickerEnvironmentId);
  const shown = [...(own ? keep(own, favorites) : favorites), ...added];
  return {
    favorites: shown,
    configs: new Map(
      [...configs].map(([environmentId, config]) => [
        environmentId,
        {
          providers: config.providers,
          settings: {
            ...config.settings,
            favorites:
              environmentId === pickerEnvironmentId
                ? shown
                : config.settings.favorites && keep(config, config.settings.favorites),
          },
        },
      ]),
    ),
  };
}

/** How long a saved star may take to come back in a computer's settings. */
const FAVORITE_ARRIVAL_MS = 5_000;

function favoriteArrived(
  registry: AtomRegistry.AtomRegistry,
  configsAtom: Atom.Atom<ReadonlyMap<EnvironmentId, FavoriteConfig>>,
  key: string,
  favorite: boolean,
) {
  const arrived = () =>
    favoritesByIdentity(registry.get(configsAtom), null, []).has(key) === favorite;
  if (arrived()) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const done = () => {
      clearTimeout(timer);
      unsubscribe();
      resolve();
    };
    // @effect-diagnostics-next-line globalTimers:off - a UI wait outside an Effect runtime.
    const timer = setTimeout(done, FAVORITE_ARRIVAL_MS);
    const unsubscribe = registry.subscribe(configsAtom, () => {
      if (arrived()) done();
    });
  });
}

/**
 * Show a star click at once and save it. The click states what the star becomes, so two accounts
 * of one row (the same identity) ask for one thing instead of undoing each other. A click during
 * a save is saved after it. False when the save failed, and the star shows what is saved again.
 */
export async function setModelFavorite(
  registry: AtomRegistry.AtomRegistry,
  input: {
    readonly key: string;
    readonly ref: ModelFavorite;
    readonly favorite: boolean;
    readonly configsAtom: Atom.Atom<ReadonlyMap<EnvironmentId, FavoriteConfig>>;
    readonly save: (favorite: boolean) => Promise<boolean>;
  },
): Promise<boolean> {
  const { key, ref } = input;
  const saving = registry.get(pendingFavoritesAtom).has(key);
  registry.update(pendingFavoritesAtom, (pending) =>
    new Map(pending).set(key, { favorite: input.favorite, ref }),
  );
  if (saving) return true;
  try {
    for (;;) {
      const wanted = registry.get(pendingFavoritesAtom).get(key)?.favorite ?? input.favorite;
      if (!(await input.save(wanted))) return false;
      await favoriteArrived(registry, input.configsAtom, key, wanted);
      if ((registry.get(pendingFavoritesAtom).get(key)?.favorite ?? wanted) === wanted) return true;
    }
  } finally {
    registry.update(pendingFavoritesAtom, (pending) => {
      const next = new Map(pending);
      next.delete(key);
      return next;
    });
  }
}
