/**
 * Makes the JSON of a live list or chat update once, however many clients get it.
 *
 * RpcServer runs every chunk through its schema and then JSON.stringify, for each connection.
 * With many agents working, most chunks hold the same rows for every client, so that repeated
 * the same work per window, phone and browser. Here the text belongs to the update: whoever
 * sends it first makes it, and it goes away with the update.
 *
 * The bytes are the ones `RpcSerialization.json` makes. Only the server's own live updates are
 * remembered: they are never changed once made, and an update redacted for a guest is another
 * object with its own text.
 *
 * @module wsSharedEncoding
 */
import { makeFastBatchEncoder } from "@t3tools/client-runtime/rpc/fast-codec";
import {
  OrchestrationV2ShellStreamItem,
  OrchestrationV2ThreadStreamItem,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Predicate from "effect/Predicate";
import { RpcSerialization } from "effect/rpc";
import * as Schema from "effect/Schema";
import * as SchemaTransformation from "effect/SchemaTransformation";

import { snapshotJson } from "./orchestration-v2/snapshotJson.ts";

type StreamItem = OrchestrationV2ShellStreamItem | OrchestrationV2ThreadStreamItem;

/** The values of one chunk, already text. Anything that treats it as plain data still can. */
class EncodedValues {
  readonly json: string;
  constructor(json: string) {
    this.json = json;
  }
  toJSON(): unknown {
    // Undoes JSON.stringify below.
    return JSON.parse(this.json);
  }
}

class LargeSnapshotValues extends EncodedValues {}

export const isLargeSnapshotChunk = (response: unknown) =>
  Predicate.hasProperty(response, "values") && response.values instanceof LargeSnapshotValues;

const updateJson = new WeakMap<StreamItem, string>();

/** A snapshot is one client's, and megabytes: nobody else will send it. */
const isSharedUpdate = (item: StreamItem) =>
  item.kind !== "snapshot" && item.kind !== "synchronized";

// A compact snapshot has one ID table for the whole window. Only full histories and
// chat lists can grow without bound, and their records encode independently.
function largeSnapshot(item: StreamItem) {
  // Anything else is for the schema to refuse.
  if (!Predicate.isObject(item) || item.kind !== "snapshot") return;
  if ("idTable" in item && item.idTable === true) return;
  const snapshot =
    "snapshot" in item
      ? { field: "snapshot", record: item.snapshot }
      : { field: "projection", record: item.projection };
  if (
    snapshot.record &&
    Object.values(snapshot.record).some((rows) => Array.isArray(rows) && rows.length >= 128)
  )
    return snapshot;
}

const sharedChunkCodec = <S extends Schema.Codec<StreamItem, unknown>>(itemSchema: S) => {
  const codecFor = RpcSerialization.json.codecFor;
  const codec = codecFor(itemSchema);
  const encodeItem = Schema.encodeUnknownExit(codec);
  const encodeList =
    itemSchema.ast === OrchestrationV2ShellStreamItem.ast ? makeFastBatchEncoder(codec) : undefined;
  const encodeChunk = Schema.encodeUnknownEffect(codecFor(Schema.NonEmptyArray(itemSchema)));
  const decodeChunk = Schema.decodeUnknownEffect(codecFor(Schema.NonEmptyArray(itemSchema)));
  const textOf = (item: StreamItem): string | undefined => {
    const known = updateJson.get(item);
    if (known !== undefined) return known;
    const encoded = encodeItem(item);
    if (Exit.isFailure(encoded)) return undefined;
    // As RpcSerialization.json does.
    const text = JSON.stringify(encoded.value);
    if (isSharedUpdate(item)) updateJson.set(item, text);
    return text;
  };
  return Schema.Unknown.pipe(
    Schema.decodeTo(
      Schema.Unknown,
      SchemaTransformation.transformEffect({
        decode: (raw, options) =>
          decodeChunk(raw, options).pipe(
            Effect.map((values): unknown => values),
            Effect.mapError((error) => error.issue),
          ),
        encode: (values, options) => {
          const items = values as ReadonlyArray<StreamItem>;
          if (items.some(largeSnapshot)) {
            return Effect.gen(function* () {
              let json = "";
              for (const item of items) {
                const snapshot = largeSnapshot(item);
                const text =
                  snapshot === undefined
                    ? textOf(item)
                    : yield* snapshotJson(snapshot.record, snapshot.field, (record) => {
                        const batch = { ...item, [snapshot.field]: record };
                        if (encodeList) {
                          const result = encodeList(batch);
                          if (result !== undefined) return result;
                        }
                        const result = encodeItem(batch);
                        return Exit.isSuccess(result) ? result.value : undefined;
                      });
                if (text === undefined)
                  return yield* encodeChunk(values, options).pipe(
                    Effect.mapError((error) => error.issue),
                  );
                json += json === "" ? text : `,${text}`;
              }
              return new LargeSnapshotValues(`[${json}]`);
            });
          }
          let json = "";
          for (const item of items) {
            const text = textOf(item);
            // The whole chunk's own encoder reports what is wrong, as it did before.
            if (text === undefined)
              return encodeChunk(values, options).pipe(Effect.mapError((error) => error.issue));
            json += json === "" ? text : `,${text}`;
          }
          return Effect.succeed(new EncodedValues(`[${json}]`));
        },
      }),
    ),
  );
};

const sharedCodecs = [
  [OrchestrationV2ShellStreamItem.ast, sharedChunkCodec(OrchestrationV2ShellStreamItem)],
  [OrchestrationV2ThreadStreamItem.ast, sharedChunkCodec(OrchestrationV2ThreadStreamItem)],
] as const;

const codecFor: RpcSerialization.CodecFor = ((schema: Schema.Top) => {
  const { ast } = schema;
  if (ast._tag === "Arrays" && ast.elements.length === 1 && ast.rest.length === 1) {
    for (const [item, codec] of sharedCodecs)
      if (ast.elements[0] === item && ast.rest[0] === item) return codec;
  }
  return RpcSerialization.json.codecFor(schema);
}) as RpcSerialization.CodecFor;

/** {@link RpcSerialization.json}, with one text per live update for all of its clients. */
export const sharedUpdatesJson = RpcSerialization.RpcSerialization.of({
  ...RpcSerialization.json,
  codecFor,
  makeUnsafe: () => {
    const parser = RpcSerialization.json.makeUnsafe();
    return {
      decode: parser.decode,
      encode: (response) => {
        const { _tag, requestId, values } = response as {
          readonly _tag?: unknown;
          readonly requestId?: unknown;
          readonly values?: unknown;
        };
        return _tag === "Chunk" && values instanceof EncodedValues
          ? // The envelope around ready text.
            `{"_tag":"Chunk","requestId":${JSON.stringify(requestId)},"values":${values.json}}`
          : parser.encode(response);
      },
    };
  },
});

export const layerSharedUpdatesJson = Layer.succeed(
  RpcSerialization.RpcSerialization,
  sharedUpdatesJson,
);
