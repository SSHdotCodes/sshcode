const privateModelLook = /^\s*[[{]|[@:\\]|\/\/|\.(?:ts\.net|local|lan)\b/iu;

/** An id or name that reads like one of the owner's own endpoints rather than a model. */
export const peerModelLooksPrivate = (text: string) => privateModelLook.test(text);

/**
 * The names a peer or guest may see models by: every model a connected provider lists, unless its
 * name reads like a private endpoint. Keys are the lowercased id and name; the value is the name
 * to show.
 */
export function peerModelNames(
  providers: ReadonlyArray<{
    readonly models: ReadonlyArray<{ readonly slug: string; readonly name: string }>;
  }>,
): ReadonlyMap<string, string> {
  const names = new Map<string, string>();
  for (const provider of providers)
    for (const model of provider.models) {
      const name = model.name.trim() || model.slug;
      if (peerModelLooksPrivate(name)) continue;
      if (!names.has(model.slug.toLowerCase())) names.set(model.slug.toLowerCase(), name);
      if (!names.has(name.toLowerCase())) names.set(name.toLowerCase(), name);
    }
  return names;
}
