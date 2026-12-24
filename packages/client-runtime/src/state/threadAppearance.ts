import {
  CommandId,
  THREAD_PICTURE_MAX_BYTES,
  type ThreadAppearance,
  type ThreadAppearanceCommand,
  type DetectedThreadPicture,
  type ThreadBackground,
  type EnvironmentId,
  type ThreadId,
  type ScopedThreadRef,
  type AssetResource,
} from "@t3tools/contracts";
import { titleLook } from "@t3tools/shared/titleLook";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import { Atom } from "effect/reactivity";
import * as Base64 from "effect/encoding/Base64";

type AppearanceFields = {
  readonly appearance?: ThreadAppearance | undefined;
  readonly detectedPicture?: DetectedThreadPicture | null | undefined;
};

/** Resolve the two Auto switches independently, without turning a suggestion into an edit. */
export function chosenThreadBackground(appearance: ThreadAppearance | undefined) {
  const suggested = titleLook(appearance?.titleLook);
  const background = appearance?.background;
  const color =
    background?.color && background.color !== "auto" ? background.color : suggested?.color;
  const effect =
    background?.effect && background.effect !== "auto" ? background.effect : suggested?.effect;
  // A manual field keeps its owner's hue and timing. Turn the richer
  // suggestions back on only when both fields are on Auto.
  const tuning =
    suggested?.detail &&
    (!background || (background.color === "auto" && background.effect === "auto"))
      ? appearance?.titleLook
      : undefined;
  return { color, effect, suggested, ...(tuning ? { tuning } : {}) };
}

type AttachmentResource = Extract<AssetResource, { _tag: "attachment" }>;
type PictureSource = NonNullable<Extract<ThreadAppearanceCommand, { type: "picture" }>["picture"]>;
export type ThreadPictureInput =
  | PictureSource
  | {
      readonly kind: "upload";
      readonly file: { readonly size: number; arrayBuffer(): Promise<ArrayBuffer> };
    };

type ColorSource = { readonly assetId: string; readonly url: string; readonly mimeType: string };
class PictureColorKey extends Data.Class<ColorSource> {}
const emptyColor = Atom.make<string | null>(null);

/** Signed URLs rotate and revisions can differ across chats. The same image needs only one sample. */
export function createPictureColorAtom(sample: (source: ColorSource) => Promise<string | null>) {
  const cache = new Map<string, Promise<string | null>>();
  const family = Atom.family((source: ColorSource) => {
    const query = Atom.make(
      Effect.promise(() => {
        const key = /^picture~([0-9a-f]{64})~/.exec(source.assetId)?.[1] ?? source.assetId;
        const hit = cache.get(key);
        if (hit) return hit;
        if (cache.size >= 256) cache.delete(cache.keys().next().value!);
        const pending = sample(source).catch(() => {
          if (cache.get(key) === pending) cache.delete(key);
          return null;
        });
        cache.set(key, pending);
        return pending;
      }),
    );
    return Atom.make((get) => {
      const result = get(query);
      return result._tag === "Success" ? result.value : null;
    });
  });
  return (source: ColorSource | null) =>
    source ? family(new PictureColorKey(source)) : emptyColor;
}

/** The native image decoder resized this thumbnail before exporting it as PNG. */
export async function thumbnailPictureColor(bytes: Uint8Array) {
  const { pngPictureColor } = await import("@t3tools/shared/picturePng");
  const { unzlibSync } = await import("fflate");
  return pngPictureColor(bytes, async (compressed, size) => {
    if (size > 32 * (32 * 8 + 1)) return null;
    return unzlibSync(compressed, { out: new Uint8Array(size) });
  });
}

function displayPicture(thread: AppearanceFields) {
  const selected = thread.appearance?.picture;
  if (selected && selected.kind !== "auto") return selected;
  return thread.detectedPicture
    ? { kind: "image" as const, ...thread.detectedPicture }
    : { kind: "topic" as const };
}

export type ResolvedThreadPicture =
  | { readonly kind: "topic" | "none" }
  | {
      readonly kind: "image";
      readonly assetId: string;
      readonly mimeType: DetectedThreadPicture["mimeType"];
      readonly url?: string;
      readonly color?: string | null;
    };

export function resolveThreadAppearance(
  thread: AppearanceFields,
  url: string | null,
): {
  picture: ResolvedThreadPicture;
  background: ThreadBackground;
} {
  const selected = displayPicture(thread);
  return {
    picture: selected.kind === "image" ? { ...selected, ...(url ? { url } : {}) } : selected,
    background: thread.appearance?.background ?? { effect: "auto" as const, color: "auto" },
  };
}

type AppearanceAction = ThreadAppearanceCommand extends infer T
  ? T extends ThreadAppearanceCommand
    ? Omit<T, "threadId" | "commandId">
    : never
  : never;

/** Bind the platform's session-aware attachment URL and command hooks once, alongside its state. */
export function createUseThreadAppearance(bindings: {
  useShell(ref: ScopedThreadRef): AppearanceFields | null;
  usePictureUrl(environmentId: EnvironmentId, resource: AttachmentResource | null): string | null;
  usePictureColor(source: ColorSource | null): string | null;
  useCanEdit(environmentId: EnvironmentId): boolean;
  useCommand(): (target: {
    environmentId: EnvironmentId;
    input: ThreadAppearanceCommand;
  }) => Promise<void>;
  newId(): string;
}) {
  return function useThreadAppearance(
    environmentId: EnvironmentId,
    threadId: ThreadId,
    surface: "list" | "header" = "list",
    /** The chat's own fields when it is outside the live shell, such as an archived chat. */
    fallback?: AppearanceFields | null,
  ) {
    const shell = bindings.useShell({ environmentId, threadId }) ?? fallback ?? null;
    const thread = shell ?? {};
    const selected = displayPicture(thread);
    const url = bindings.usePictureUrl(
      environmentId,
      selected.kind === "image"
        ? {
            _tag: "attachment",
            attachmentId: selected.assetId,
            mimeType: selected.mimeType,
          }
        : null,
    );
    const canEdit = bindings.useCanEdit(environmentId);
    const command = bindings.useCommand();
    const send = async (action: AppearanceAction) => {
      return command({
        environmentId,
        input: { ...action, threadId, commandId: CommandId.make(bindings.newId()) },
      });
    };
    const resolved = resolveThreadAppearance(thread, url);
    // A saved row suggestion must not suppress sampling the original picture in the header.
    const choice = chosenThreadBackground(surface === "header" ? undefined : thread.appearance);
    const sampled = bindings.usePictureColor(
      !choice.suggested && selected.kind === "image" && !("color" in selected) && url
        ? { assetId: selected.assetId, url, mimeType: selected.mimeType }
        : null,
    );
    const pictureColor =
      selected.kind === "image" && "color" in selected ? selected.color : sampled;
    return {
      ...resolved,
      suggestedBackground: choice.suggested,
      picture:
        resolved.picture.kind === "image"
          ? { ...resolved.picture, color: pictureColor }
          : resolved.picture,
      rowAuraProps: {
        effectSetting: choice.effect ?? "auto",
        ...(choice.tuning ? { tuning: choice.tuning } : {}),
        color: choice.color ?? pictureColor,
        picture: url,
      },
      pictureSetting: thread.appearance?.picture ?? { kind: "auto" as const },
      canEdit,
      async setThreadPicture(input: ThreadPictureInput) {
        if (input.kind === "upload" && "file" in input) {
          if (input.file.size > THREAD_PICTURE_MAX_BYTES)
            throw new Error("Choose an image up to 1 MB.");
          const bytes = new Uint8Array(await input.file.arrayBuffer());
          return send({
            type: "picture",
            picture: { kind: "upload", base64: Base64.encode(bytes) },
          });
        }
        return send({ type: "picture", picture: input });
      },
      clearThreadPicture: () => send({ type: "picture", picture: null }),
      setThreadBackground: (background: ThreadBackground | null) =>
        send({ type: "background", background }),
      rescanThreadPicture: () => send({ type: "rescan" }),
    };
  };
}
