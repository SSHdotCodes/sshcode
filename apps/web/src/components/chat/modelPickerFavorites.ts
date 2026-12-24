import { favoriteIdentity, favoritesByIdentity } from "@t3tools/client-runtime/model-favorites";
import type { ModelRouteRef, ModelRouteSource } from "@t3tools/client-runtime/model-makers";
import type { EnvironmentId } from "@t3tools/contracts";

type Favorite = { readonly provider: string; readonly model: string };

export function pickerFavoriteRefs(
  sources: ReadonlyArray<Pick<ModelRouteSource, "driver" | "instanceId" | "slug">>,
  favorites: ReturnType<typeof favoritesByIdentity>,
  localFavorites: ReadonlyArray<Favorite>,
  environmentId: EnvironmentId | null,
) {
  const routeKeys = new Map<string, ModelRouteRef>();
  const exactKeys = new Set<string>();
  const allRefs: ModelRouteRef[] = [];
  for (const source of sources) {
    const key = favoriteIdentity(source.driver, source.slug, source.instanceId);
    if (!favorites.has(key)) continue;
    const ref = { instanceId: source.instanceId, slug: source.slug };
    if (!routeKeys.has(key)) routeKeys.set(key, ref);
    exactKeys.add(JSON.stringify([source.instanceId, source.slug]));
    allRefs.push(ref);
  }

  // Local order still drives shortcuts and dragging. Other computers' stars follow it.
  const ordered = localFavorites.map(({ provider, model }) => ({
    instanceId: provider,
    slug: model,
  }));
  for (const [key, matches] of favorites) {
    if (
      matches.some(
        ({ environmentId: id, favorite }) =>
          id === environmentId &&
          exactKeys.has(JSON.stringify([favorite.provider, favorite.model])),
      )
    )
      continue;
    const ref = routeKeys.get(key);
    if (ref) ordered.push(ref);
  }
  return { ordered, allRefs: [...ordered, ...allRefs] };
}

/** A drag can be delivered immediately to the other computer when both had
 * the same order. Divergent or offline lists go through the server merge. */
export function favoriteMovePeer(
  picker: EnvironmentId | null,
  primary: EnvironmentId | null,
  peer: EnvironmentId | null,
  original: readonly Favorite[],
  configs: ReadonlyMap<
    EnvironmentId,
    { readonly settings: { readonly favorites: readonly Favorite[] | null } }
  >,
) {
  if (!primary || !peer || primary === peer) return null;
  const id = picker === primary ? peer : picker === peer ? primary : null;
  if (!id) return null;
  const saved = configs.get(id)?.settings.favorites;
  if (!saved || saved.length !== original.length) return null;
  return saved.every(
    (row, i) => row.provider === original[i]?.provider && row.model === original[i]?.model,
  )
    ? id
    : null;
}
