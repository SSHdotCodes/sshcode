/**
 * Mistral Vibe advertises each `models` entry of its `config.toml` by alias,
 * so a picker sees `glm-5-3` while Vibe runs `zai-glm-5-3`. This reads only
 * those alias-to-name pairs so a Vibe snapshot can say which model an alias
 * runs; nothing else in the config is read or kept.
 */
import type { ServerProviderModel } from "@t3tools/contracts";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { parse } from "smol-toml";

/** A hand-edited Vibe config is a few KiB; a larger file is not one we parse. */
const MAX_CONFIG_BYTES = 64 * 1024;
const SAFE_MODEL_ID = /^[A-Za-z0-9][\w.:/@+-]{0,127}$/;
const NO_ALIASES: ReadonlyMap<string, string> = new Map();

/**
 * The aliases a Vibe `config.toml` defines in its top-level `models` list,
 * mapped to the model name each one runs. An alias that names itself, is
 * defined twice with different names, or is not a plain model id is skipped.
 */
export function parseVibeConfiguredAliases(toml: string): ReadonlyMap<string, string> {
  let models: unknown;
  try {
    models = parse(toml).models;
  } catch {
    return NO_ALIASES;
  }
  if (!Array.isArray(models)) return NO_ALIASES;
  const names = new Map<string, Set<string>>();
  for (const entry of models) {
    if (typeof entry !== "object" || entry === null || !("alias" in entry) || !("name" in entry))
      continue;
    const { alias, name } = entry;
    if (typeof alias !== "string" || typeof name !== "string") continue;
    const existing = names.get(alias);
    if (existing === undefined) names.set(alias, new Set([name]));
    else existing.add(name);
  }
  const aliases = new Map<string, string>();
  for (const [alias, targets] of names) {
    const [name] = targets;
    if (
      targets.size === 1 &&
      name !== undefined &&
      name !== alias &&
      SAFE_MODEL_ID.test(alias) &&
      SAFE_MODEL_ID.test(name)
    ) {
      aliases.set(alias, name);
    }
  }
  return aliases;
}

/**
 * Reads the aliases from `config.toml` in `VIBE_HOME`, else `~/.vibe`, the home
 * Vibe and its usage reader use. A missing, linked, oversized, or invalid
 * config yields no aliases.
 */
export const readVibeConfiguredAliases = (environment: NodeJS.ProcessEnv) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const home = yield* HostProcess.HomeDirectory;
    const vibeHome = environment.VIBE_HOME?.trim();
    const configPath = path.join(
      vibeHome ? path.resolve(expandHomePath(vibeHome, home)) : path.join(home, ".vibe"),
      "config.toml",
    );
    const isLink = yield* fileSystem.readLink(configPath).pipe(
      Effect.as(true),
      Effect.orElseSucceed(() => false),
    );
    if (isLink) return NO_ALIASES;
    const info = yield* fileSystem.stat(configPath);
    if (info.type !== "File" || Number(info.size) > MAX_CONFIG_BYTES) return NO_ALIASES;
    return parseVibeConfiguredAliases(yield* fileSystem.readFileString(configPath));
  }).pipe(Effect.orElseSucceed(() => NO_ALIASES));

/**
 * Marks each model whose slug is a configured alias with the model it runs,
 * and clears a mark the current config no longer backs.
 */
export function withVibeConfiguredAliases(
  models: ReadonlyArray<ServerProviderModel>,
  aliases: ReadonlyMap<string, string>,
): ReadonlyArray<ServerProviderModel & { readonly aliasFor?: string }> {
  return models.map((model) => {
    const { aliasFor: _previous, ...rest }: ServerProviderModel & { readonly aliasFor?: string } =
      model;
    const aliasFor = aliases.get(model.slug);
    return aliasFor === undefined ? rest : { ...rest, aliasFor };
  });
}
