import { ServerConfig, type ServerProvider, type EnvironmentId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

const encodeProviders = Schema.encodeEffect(ServerConfig.fields.providers);

/** Status updates preserve provider objects for unchanged catalogs. Reuse
 * their validated encodings while still writing the complete current config. */
export function makeStoredServerConfigEncoder<
  Id extends typeof Schema.String | typeof EnvironmentId,
>(
  stored: Schema.Struct<{
    schemaVersion: Schema.Literal<1>;
    environmentId: Id;
    config: typeof ServerConfig;
  }>,
) {
  const cached = new WeakMap<ServerProvider, unknown>();
  const encodeAll = Schema.encodeEffect(Schema.fromJsonString(stored));
  const encodeEnvelope = Schema.encodeEffect(
    Schema.fromJsonString(
      stored.mapFields((fields) => ({
        ...fields,
        config: ServerConfig.mapFields((config) => ({
          ...config,
          providers: Schema.Array(Schema.Unknown),
        })),
      })),
    ),
  );
  return Effect.fnUntraced(function* (
    input: typeof stored.Type & { readonly config: ServerConfig },
  ) {
    if (!Array.isArray(input.config?.providers)) return yield* encodeAll(input);
    const { providers } = input.config;
    const misses: ServerProvider[] = [];
    let shared = false;
    for (const provider of providers) {
      // A hole or a non-object must go through the full array's own checks.
      if (!provider || typeof provider !== "object") return yield* encodeAll(input);
      if (cached.has(provider)) shared = true;
      if (cached.get(provider) === undefined) misses.push(provider);
    }
    // Use the normal encoder on first contact or a wholesale replacement.
    // An undefined entry marks a candidate for reuse on the next update.
    if (!shared) {
      const raw = yield* encodeAll(input);
      for (const provider of providers) cached.set(provider, undefined);
      return raw;
    }
    if (misses.length) {
      const rows = yield* encodeProviders(misses);
      // ForwardCompatibleArray can filter an unsupported provider. Never
      // attach shifted rows to the wrong providers.
      if (rows.length !== misses.length) return yield* encodeAll(input);
      misses.forEach((provider, index) => cached.set(provider, rows[index]));
    }
    return yield* encodeEnvelope({
      ...input,
      config: { ...input.config, providers: providers.map((provider) => cached.get(provider)) },
    });
  });
}
