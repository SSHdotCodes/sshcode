import {
  ProviderOptionDescriptor,
  type ProviderInstanceId,
  type ServerProviderModel,
} from "@t3tools/contracts";
import { createModelCapabilities } from "@t3tools/shared/model";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";

/** How many models' options the file keeps; agents list a few dozen. */
const MAX_SAVED_MODELS = 256;
/** Agents with a hosted catalog can change a model's levels without a new version or list. */
const MAX_READ_AGE_MS = 24 * 60 * 60 * 1_000;

const SavedModel = Schema.Struct({
  slug: Schema.String,
  read: Schema.optionalKey(Schema.Literal(true)),
  /** The version, model list and sign-in (hashed) the options were read under, and when. */
  readFor: Schema.optionalKey(Schema.String),
  readAt: Schema.optionalKey(Schema.Number),
  optionDescriptors: Schema.Array(ProviderOptionDescriptor),
});
type SavedModel = typeof SavedModel.Type;
const SavedModels = Schema.fromJsonString(Schema.Array(SavedModel));
const decodeSaved = Schema.decodeUnknownEffect(SavedModels);
const encodeSaved = Schema.encodeEffect(SavedModels);

const descriptorsOf = (model: ServerProviderModel) => model.capabilities?.optionDescriptors ?? [];

/**
 * The given models with what was saved for each: a saved entry fills in a model that knows
 * fewer options, and saved models the list lacks come after it, so a check run right after a
 * restart still finds every model's levels.
 */
export function withSavedModelOptions(
  models: ReadonlyArray<ServerProviderModel>,
  saved: ReadonlyArray<SavedModel>,
): ReadonlyArray<ServerProviderModel> {
  const bySlug = new Map(saved.map((entry) => [entry.slug, entry]));
  const listed = new Set(models.map((model) => model.slug));
  return [
    ...models.map((model) => {
      const entry = bySlug.get(model.slug);
      return model.isCustom ||
        entry === undefined ||
        (!entry.read && entry.optionDescriptors.length <= descriptorsOf(model).length)
        ? model
        : {
            ...model,
            capabilities: createModelCapabilities({ optionDescriptors: entry.optionDescriptors }),
          };
    }),
    ...saved
      .filter((entry) => !listed.has(entry.slug))
      .map((entry): ServerProviderModel => ({
        slug: entry.slug,
        name: entry.slug,
        isCustom: false,
        capabilities: createModelCapabilities({ optionDescriptors: entry.optionDescriptors }),
      })),
  ];
}

/**
 * The saved entries after a check: models that report options replace theirs, others stay.
 * `reading` names what the check read them under; a chat's own report has none and leaves it.
 */
export function rememberModelOptions(
  saved: ReadonlyArray<SavedModel>,
  models: ReadonlyArray<ServerProviderModel>,
  readModelIds: ReadonlySet<string> = new Set(),
  reading?: { readonly readFor: string; readonly readAt: number },
): ReadonlyArray<SavedModel> {
  const previous = new Map(saved.map((entry) => [entry.slug, entry]));
  const reported = models
    .filter((model) => !model.isCustom)
    .flatMap((model) => {
      const entry = previous.get(model.slug);
      const verified = readModelIds.has(model.slug);
      const options = descriptorsOf(model);
      if (!verified && options.length === 0) return [];
      if (!verified && entry && (entry.read || entry.optionDescriptors.length > options.length))
        return [entry];
      return [
        {
          slug: model.slug,
          optionDescriptors: options,
          ...(verified || entry?.read ? { read: true as const } : {}),
          ...(verified && reading !== undefined
            ? reading
            : entry?.readFor !== undefined && entry.readAt !== undefined
              ? { readFor: entry.readFor, readAt: entry.readAt }
              : {}),
        },
      ];
    });
  const replaced = new Set(reported.map((entry) => entry.slug));
  return [...reported, ...saved.filter((entry) => !replaced.has(entry.slug))].slice(
    0,
    MAX_SAVED_MODELS,
  );
}

/**
 * Per-model options (effort levels, speeds) the probe learns by switching an agent's model,
 * saved beside the provider status cache. A restart used to drop them: the agent reports only
 * its current model's options, and a probe under startup load reads few of the others.
 */
export const makeAcpRegistryLearnedModelOptions = Effect.fn("makeAcpRegistryLearnedModelOptions")(
  function* (input: { readonly cacheDir: string; readonly instanceId: ProviderInstanceId }) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const filePath = path.join(input.cacheDir, `acp-model-options-${input.instanceId}.json`);
    const saved = yield* Ref.make(
      yield* fs.readFileString(filePath).pipe(
        Effect.flatMap(decodeSaved),
        Effect.orElseSucceed((): ReadonlyArray<SavedModel> => []),
      ),
    );
    let persisted = yield* encodeSaved(yield* Ref.get(saved)).pipe(Effect.orDie);
    const lock = yield* Semaphore.make(1);
    const save = Effect.fnUntraced(function* (next: ReadonlyArray<SavedModel>) {
      const contents = yield* encodeSaved(next);
      yield* Ref.set(saved, next);
      if (contents === persisted) return;
      yield* writeFileStringAtomically({ filePath, contents }).pipe(
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.provideService(Path.Path, path),
      );
      persisted = contents;
    });
    return {
      readModelIds: Ref.get(saved).pipe(
        Effect.map(
          (entries) => new Set(entries.filter((entry) => entry.read).map((entry) => entry.slug)),
        ),
      ),
      /** The models read under this same `readFor` within the last day. */
      readModelIdsFor: (readFor: string) =>
        Effect.gen(function* () {
          const now = yield* Clock.currentTimeMillis;
          return new Set(
            (yield* Ref.get(saved))
              .filter(
                (entry) =>
                  entry.readFor === readFor &&
                  entry.readAt !== undefined &&
                  entry.readAt <= now &&
                  now - entry.readAt < MAX_READ_AGE_MS,
              )
              .map((entry) => entry.slug),
          );
        }),
      withSaved: (models: ReadonlyArray<ServerProviderModel>) =>
        Ref.get(saved).pipe(Effect.map((entries) => withSavedModelOptions(models, entries))),
      remember: (
        models: ReadonlyArray<ServerProviderModel>,
        readModelIds?: ReadonlySet<string>,
        readFor?: string,
      ) =>
        lock.withPermit(
          Effect.gen(function* () {
            const current = yield* Ref.get(saved);
            const next = rememberModelOptions(
              current,
              models,
              readModelIds,
              readFor === undefined
                ? undefined
                : { readFor, readAt: yield* Clock.currentTimeMillis },
            );
            yield* save(next);
          }).pipe(
            Effect.tapError(() => Effect.logWarning("Could not save ACP model options.")),
            Effect.ignore,
          ),
        ),
      /** After a sign-in or account change: the options stay, and the next check reads them again. */
      expireReads: lock.withPermit(
        Ref.get(saved).pipe(
          Effect.map((entries) =>
            entries.map(({ readFor: _readFor, readAt: _readAt, ...entry }) => entry),
          ),
          Effect.flatMap(save),
          Effect.tapError(() => Effect.logWarning("Could not save ACP model options.")),
          Effect.ignore,
        ),
      ),
    };
  },
);
