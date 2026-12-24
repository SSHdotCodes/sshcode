import {
  ServerConfig,
  ServerProvider,
  ServerProviderModel,
  ServerProviderSkill,
  ServerProviderSlashCommand,
  ServerProviderWorkspaceSnapshot,
  type EnvironmentId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SchemaAST from "effect/SchemaAST";

import { makeCheckpoint, makeRowsToJson, stringifyWith } from "./cacheJson.ts";

const encodeModels = Schema.encodeEffect(Schema.Array(ServerProviderModel));
const encodeSkills = Schema.encodeEffect(Schema.Array(ServerProviderSkill));
const encodeCommands = Schema.encodeEffect(Schema.Array(ServerProviderSlashCommand));
// The catalogs are nearly all of a provider. Their JSON text joins the rest of it at the end.
const JsonText = Schema.String;
const encodeProvider = Schema.encodeEffect(
  ServerProvider.mapFields((fields) => ({
    ...fields,
    models: JsonText,
    skills: JsonText,
    slashCommands: JsonText,
    workspaceSnapshots: Schema.optionalKey(JsonText),
  })),
);
const encodeWorkspace = Schema.encodeEffect(
  ServerProviderWorkspaceSnapshot.mapFields((fields) => ({
    ...fields,
    skills: JsonText,
    slashCommands: JsonText,
  })),
);
const configFields = Object.entries(ServerConfig.fields).map(([key, field]) => ({
  key,
  optional: SchemaAST.isOptional(field.ast),
  // Fields are encoded one at a time, so a codec for any value stands in for theirs.
  encode: Schema.encodeUnknownEffect(field as Schema.Codec<unknown, unknown>),
}));

/**
 * Updates replace only what changed, so everything else keeps its JSON text from the last save.
 * Writes exactly what the full codec would, which also takes over for a config it would repair or
 * refuse. `yieldToHost` defaults to a zero-delay timer.
 */
export function makeStoredServerConfigEncoder<
  Id extends typeof Schema.String | typeof EnvironmentId,
>(
  stored: Schema.Struct<{
    schemaVersion: Schema.Literal<1>;
    environmentId: Id;
    config: typeof ServerConfig;
  }>,
  options: { readonly yieldToHost?: Effect.Effect<void> } = {},
) {
  const texts = new WeakMap<object, string>();
  const rowsToJson = makeRowsToJson();
  const encodeAll = Schema.encodeEffect(Schema.fromJsonString(stored));
  const encodeId = Schema.encodeUnknownEffect(
    stored.fields.environmentId as Schema.Codec<unknown, unknown>,
  );

  /** The JSON text of an immutable value, made once. */
  const textOf = <Value, E>(value: Value, make: (value: Value) => Effect.Effect<string, E>) =>
    Effect.suspend(() => {
      if (typeof value !== "object" || value === null) return make(value);
      const known = texts.get(value);
      if (known !== undefined) return Effect.succeed(known);
      return Effect.tap(make(value), (text) => Effect.sync(() => texts.set(value, text)));
    });
  const listText = <Row extends object>(
    rows: ReadonlyArray<Row>,
    encode: (rows: ReadonlyArray<Row>) => Effect.Effect<unknown, Schema.SchemaError>,
    checkpoint: Effect.Effect<void>,
  ) =>
    // A dropped row leaves the whole config to the full codec.
    textOf(rows, () =>
      rowsToJson(rows, encode, checkpoint).pipe(
        Effect.flatMap((text) => Effect.fromNullishOr(text)),
      ),
    );

  const workspaceText = (
    workspace: typeof ServerProviderWorkspaceSnapshot.Type,
    checkpoint: Effect.Effect<void>,
  ) =>
    textOf(
      workspace,
      Effect.fnUntraced(function* () {
        const skills = yield* listText(workspace.skills, encodeSkills, checkpoint);
        const slashCommands = yield* listText(workspace.slashCommands, encodeCommands, checkpoint);
        const rest = yield* encodeWorkspace({ ...workspace, skills, slashCommands });
        return stringifyWith(rest, { skills, slashCommands });
      }),
    );
  const providerText = (provider: ServerProvider, checkpoint: Effect.Effect<void>) =>
    textOf(
      provider,
      Effect.fnUntraced(function* () {
        const models = yield* listText(provider.models, encodeModels, checkpoint);
        const skills = yield* listText(provider.skills, encodeSkills, checkpoint);
        const slashCommands = yield* listText(provider.slashCommands, encodeCommands, checkpoint);
        const { workspaceSnapshots, ...rest } = provider;
        const lists: { workspaceSnapshots?: string } = {};
        if (workspaceSnapshots !== undefined) {
          const workspaces: string[] = [];
          for (const workspace of workspaceSnapshots)
            workspaces.push(yield* workspaceText(workspace, checkpoint));
          lists.workspaceSnapshots = `[${workspaces.join(",")}]`;
        }
        yield* checkpoint;
        const encoded = yield* encodeProvider({ ...rest, ...lists, models, skills, slashCommands });
        return stringifyWith(encoded, { ...lists, models, skills, slashCommands });
      }),
    );

  // The compiler can't see through `Id` to the fields on its own.
  type Input = typeof stored.Type & {
    readonly schemaVersion: 1;
    readonly environmentId: string;
    readonly config: ServerConfig;
  };
  const encodeParts = Effect.fnUntraced(function* (input: Input) {
    const checkpoint = makeCheckpoint(options.yieldToHost);
    const values: Readonly<Record<string, unknown>> = input.config;
    const fields: Record<string, string> = {};
    for (const { key, optional, encode } of configFields) {
      yield* checkpoint;
      if (key === "providers") {
        const providers: string[] = [];
        for (const provider of input.config.providers) {
          yield* checkpoint;
          providers.push(yield* providerText(provider, checkpoint));
        }
        fields[key] = `[${providers.join(",")}]`;
      } else if (!optional || key in values) {
        fields[key] = yield* textOf(values[key], (value) =>
          encode(value).pipe(Effect.map((encoded) => JSON.stringify(encoded))),
        );
      }
    }
    const environmentId = yield* encodeId(input.environmentId);
    return stringifyWith(
      { schemaVersion: input.schemaVersion, environmentId },
      { config: stringifyWith({}, fields) },
    );
  });
  return (input: Input) =>
    encodeParts(input).pipe(
      Effect.catch(() => encodeAll(input)),
      Effect.catchDefect(() => encodeAll(input)),
    );
}
