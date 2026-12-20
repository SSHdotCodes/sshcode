import type {
  EnvironmentId,
  ProviderInstanceId,
  ModelFavorite as ModelFavoriteSchema,
  ServerConfig,
  ServerSettingsPatch,
} from "@t3tools/contracts";

type ModelFavorite = typeof ModelFavoriteSchema.Type;

type FavoriteConfig = Pick<ServerConfig, "providers" | "settings">;

export function favoriteIdentity(driver: string, model: string, instanceId?: string): string {
  // ACP registry agents are separate harnesses (e.g. Devin vs Goose), not plans of one provider.
  const scope = driver === "acpRegistry" && instanceId ? instanceId : driver;
  return JSON.stringify([scope, model]);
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
  for (const [environmentId, { providers, settings }] of pickerFirst) {
    const drivers = new Map(providers.map((provider) => [provider.instanceId, provider.driver]));
    const favorites =
      settings.favorites ?? (environmentId === pickerEnvironmentId ? legacyFavorites : []);
    for (const favorite of favorites) {
      const driver =
        drivers.get(favorite.provider) ?? settings.providerInstances[favorite.provider]?.driver;
      // Older favorites used the driver's default instance id, which equals the driver slug.
      const key = favoriteIdentity(driver ?? favorite.provider, favorite.model, favorite.provider);
      const source = { environmentId, favorite };
      const matches = byIdentity.get(key);
      if (matches) matches.push(source);
      else byIdentity.set(key, [source]);
    }
  }
  return byIdentity;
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
