import * as NodeURL from "node:url";
import { InvalidRequestError } from "@opencode/protocol/errors";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

const isInvalidRequestError = Schema.is(InvalidRequestError);

export interface PromptImage {
  readonly path: string;
  readonly name: string;
}

// OpenCode names the refused image only in this message.
const UNDECODABLE = "Image could not be decoded: ";

/** The attached images as OpenCode takes them, for a prompt. */
export const promptImageFiles = (images: ReadonlyArray<PromptImage>) =>
  images.length === 0
    ? {}
    : { files: images.map(({ path, name }) => ({ uri: NodeURL.pathToFileURL(path).href, name })) };

/** Tells the agent which images it does not get to see. */
export const withLeftOutImages = (text: string, leftOut: ReadonlyArray<PromptImage>) =>
  [
    text,
    ...leftOut.map(({ path }) => `[The image at ${path} is damaged and could not be attached.]`),
  ]
    .filter((part) => part.length > 0)
    .join("\n\n");

/**
 * OpenCode refuses a whole prompt over one image it cannot read. `send` runs again without each
 * refused image, as long as `mayResend` allows it.
 */
export const promptWithoutDamagedImages = Effect.fnUntraced(function* <E, R>(
  images: ReadonlyArray<PromptImage>,
  mayResend: () => boolean,
  send: (
    images: ReadonlyArray<PromptImage>,
    leftOut: ReadonlyArray<PromptImage>,
  ) => Effect.Effect<unknown, E | InvalidRequestError, R>,
) {
  let remaining = images;
  const leftOut: Array<PromptImage> = [];
  while (true) {
    const result = yield* send(remaining, leftOut).pipe(Effect.result);
    if (result._tag === "Success") return;
    const error = result.failure;
    if (!isInvalidRequestError(error)) return yield* Effect.fail(error);
    const refused = remaining.filter(({ name }) => error.message === UNDECODABLE + name);
    if (refused.length === 0 || !mayResend()) return yield* Effect.fail(error);
    if (refused.length > 1) {
      // Pasted images share a name. Under their paths the next refusal names one of them.
      remaining = remaining.map((image) =>
        refused.includes(image) ? { ...image, name: image.path } : image,
      );
      continue;
    }
    remaining = remaining.filter((image) => !refused.includes(image));
    leftOut.push(...refused);
  }
});
