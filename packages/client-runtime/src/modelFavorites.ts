import type {
  EnvironmentId,
  ProviderInstanceId,
  ModelFavorite as ModelFavoriteSchema,
  ServerConfig,
  ServerSettingsPatch,
} from "@t3tools/contracts";

type ModelFavorite = typeof ModelFavoriteSchema.Type;

type FavoriteConfig = Pick<ServerConfig, "providers" | "settings">;

export function favoriteIdentity(driver: string, model: string): string {
  return JSON.stringify([driver, model]);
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
  for (const [environmentId, { providers, settings }] of configs) {
    const drivers = new Map(providers.map((provider) => [provider.instanceId, provider.driver]));
    const favorites =
      settings.favorites ?? (environmentId === pickerEnvironmentId ? legacyFavorites : []);
    for (const favorite of favorites) {
      const driver =
        drivers.get(favorite.provider) ?? settings.providerInstances[favorite.provider]?.driver;
      // Older favorites used the driver's default instance id, which equals the driver slug.
      const key = favoriteIdentity(driver ?? favorite.provider, favorite.model);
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
  return options.filter((option) =>
    favorites.has(favoriteIdentity(option.providerDriver, option.selection.model)),
  );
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
    favoriteIdentity(option.providerDriver, model),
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
