import {
  isProviderSendTurnSupportedImageMimeType,
  PROVIDER_SEND_TURN_MAX_IMAGE_BYTES,
} from "@t3tools/contracts";
import { base64BodyEnd } from "@t3tools/shared/base64Body";
import { MAX_TOOL_OUTPUT_IMAGES } from "@t3tools/shared/toolOutput";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import type { MuseItem } from "./protocol.ts";
import type { MuseSdkHost } from "./sdk.ts";

const image = Schema.Struct({
  type: Schema.Literal("image"),
  mediaType: Schema.String.check(Schema.makeFilter(isProviderSendTurnSupportedImageMimeType)),
  outputRef: Schema.optional(
    Schema.Struct({
      id: Schema.NonEmptyString,
      kind: Schema.Literal("tool_image"),
      availability: Schema.String,
      byteLen: Schema.Int,
    }),
  ),
});
const decodeImage = Schema.decodeUnknownOption(image);
const decodePage = Schema.decodeUnknownOption(
  Schema.Struct({
    content: Schema.String,
    encoding: Schema.Literal("base64"),
    eof: Schema.Boolean,
    offsetBytes: Schema.Int,
    byteLen: Schema.Int,
    mediaType: Schema.String,
  }),
);

/** MSP serves at most 6 MiB per page. Each page has its own base64 padding. */
const readImage = Effect.fnUntraced(function* (
  connection: MuseSdkHost["connection"],
  sessionId: string,
  itemId: string,
  entry: typeof image.Type,
) {
  const ref = entry.outputRef;
  if (
    ref?.availability !== "available" ||
    ref.byteLen <= 0 ||
    ref.byteLen > PROVIDER_SEND_TURN_MAX_IMAGE_BYTES
  )
    return undefined;
  const chunks: Buffer[] = [];
  let offsetBytes = 0;
  while (offsetBytes < ref.byteLen) {
    const page = Option.getOrUndefined(
      decodePage(
        yield* Effect.tryPromise(() =>
          connection.request("item/readOutput", {
            sessionId,
            itemId,
            outputRef: ref.id,
            offsetBytes,
            lengthBytes: Math.min(6 * 1024 * 1024, ref.byteLen - offsetBytes),
          }),
        ),
      ),
    );
    if (
      !page ||
      page.mediaType !== entry.mediaType ||
      page.offsetBytes !== offsetBytes ||
      page.byteLen <= 0 ||
      page.byteLen > ref.byteLen - offsetBytes ||
      page.eof !== (offsetBytes + page.byteLen === ref.byteLen) ||
      page.content.length > Math.ceil(page.byteLen / 3) * 4 ||
      base64BodyEnd(page.content) !== page.content.length
    )
      return undefined;
    const bytes = Buffer.from(page.content, "base64");
    if (bytes.length !== page.byteLen) return undefined;
    if (offsetBytes === 0 && page.eof) return page.content;
    chunks.push(bytes);
    offsetBytes += bytes.length;
  }
  return Buffer.concat(chunks).toString("base64");
});

/** Only read the host's stored output, never a path supplied by a tool. */
export const museToolOutput = Effect.fnUntraced(function* (
  connection: MuseSdkHost["connection"],
  sessionId: string,
  item: MuseItem,
  output: string,
) {
  const images = (item.modelVisibleContent ?? [])
    .flatMap((entry) => Option.getOrUndefined(decodeImage(entry)) ?? [])
    .slice(0, MAX_TOOL_OUTPUT_IMAGES);
  if (!images.length) return output;
  // Keep the event stream moving even when a preview disappears or its host stalls.
  const data: string[] = [];
  yield* Effect.forEach(
    images,
    (entry, index) =>
      readImage(connection, sessionId, item.itemId, entry).pipe(
        Effect.orElseSucceed(() => undefined),
        Effect.map((value) => {
          if (value) data[index] = value;
        }),
      ),
    { discard: true },
  ).pipe(Effect.timeoutOption("2 seconds"));
  return [
    ...(output ? [{ type: "text", text: output }] : []),
    ...images.map(({ mediaType }, index) => ({
      type: "image",
      mimeType: mediaType,
      ...(data[index] ? { data: data[index] } : { imageUnavailable: true }),
    })),
  ];
});
