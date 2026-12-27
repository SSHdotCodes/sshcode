import { create } from "zustand";

export interface PreparingComposerImage {
  readonly id: string;
  readonly name: string;
  /** The uncompressed source, thumbnailed so the placeholder shows the image itself. */
  readonly file: File;
  readonly onFinish: () => void;
}

const NO_PREPARING_IMAGES: ReadonlyArray<PreparingComposerImage> = [];

/**
 * Images accepted into a draft but still being compressed, keyed by attachment target. Large
 * screenshots take a noticeable moment to re-encode, so the strip shows these right away and
 * they hold their attachment slots until the real image joins the draft.
 */
const usePreparingComposerImageStore = create<{
  readonly byTargetKey: Readonly<Record<string, ReadonlyArray<PreparingComposerImage>>>;
}>(() => ({ byTargetKey: {} }));

export function usePreparingComposerImages(targetKey: string) {
  return usePreparingComposerImageStore(
    (state) => state.byTargetKey[targetKey] ?? NO_PREPARING_IMAGES,
  );
}

export function countPreparingComposerImages(targetKey: string): number {
  return usePreparingComposerImageStore.getState().byTargetKey[targetKey]?.length ?? 0;
}

export function addPreparingComposerImages(
  targetKey: string,
  images: ReadonlyArray<PreparingComposerImage>,
  clipboardPreviewId?: string,
): void {
  const current =
    usePreparingComposerImageStore.getState().byTargetKey[targetKey] ?? NO_PREPARING_IMAGES;
  // Finder first gives us a preview, then the actual files. Removing the preview and
  // appending the files would let a later drop through while they change places.
  const index = clipboardPreviewId
    ? current.findIndex((image) => image.id === clipboardPreviewId)
    : -1;
  if (index >= 0) current[index]!.onFinish();
  usePreparingComposerImageStore.setState((state) => ({
    byTargetKey: {
      ...state.byTargetKey,
      [targetKey]:
        index < 0
          ? [...current, ...images]
          : [...current.slice(0, index), ...images, ...current.slice(index + 1)],
    },
  }));
}

export function isPreparingComposerImage(targetKey: string, imageId: string): boolean {
  return (
    usePreparingComposerImageStore
      .getState()
      .byTargetKey[targetKey]?.some((image) => image.id === imageId) ?? false
  );
}

/** Returns the ids that were still preparing; any other id was cancelled from the strip. */
export function removePreparingComposerImages(
  targetKey: string,
  imageIds: ReadonlySet<string>,
): ReadonlySet<string> {
  const current =
    usePreparingComposerImageStore.getState().byTargetKey[targetKey] ?? NO_PREPARING_IMAGES;
  const removed = new Set(
    current.filter((image) => imageIds.has(image.id)).map((image) => image.id),
  );
  if (removed.size === 0) return removed;
  for (const image of current) {
    if (removed.has(image.id)) image.onFinish();
  }
  usePreparingComposerImageStore.setState((state) => {
    const remaining = (state.byTargetKey[targetKey] ?? NO_PREPARING_IMAGES).filter(
      (image) => !removed.has(image.id),
    );
    const byTargetKey = { ...state.byTargetKey };
    if (remaining.length > 0) {
      byTargetKey[targetKey] = remaining;
    } else {
      delete byTargetKey[targetKey];
    }
    return { byTargetKey };
  });
  return removed;
}

/** Drops every image still preparing for the target, so its compression result is discarded. */
export function cancelPreparingComposerImages(targetKey: string): void {
  const current = usePreparingComposerImageStore.getState().byTargetKey[targetKey];
  if (!current) return;
  for (const image of current) image.onFinish();
  usePreparingComposerImageStore.setState((state) => {
    const byTargetKey = { ...state.byTargetKey };
    delete byTargetKey[targetKey];
    return { byTargetKey };
  });
}

/**
 * Resolves once every image attached before these has joined the draft or was cancelled. A small
 * picture is ready sooner than a large one, and would take its place in the message.
 */
export function earlierImagesJoined(
  targetKey: string,
  images: ReadonlyArray<PreparingComposerImage>,
): Promise<void> {
  const own = new Set(images.map((image) => image.id));
  const joined = () => {
    const preparing = usePreparingComposerImageStore.getState().byTargetKey[targetKey];
    return !preparing?.some((image) => own.has(image.id)) || own.has(preparing[0]!.id);
  };
  return new Promise((resolve) => {
    if (joined()) return resolve();
    const unsubscribe = usePreparingComposerImageStore.subscribe(() => {
      if (!joined()) return;
      unsubscribe();
      resolve();
    });
  });
}

/** Ignore an image canceled before or during asynchronous preparation. */
export async function prepareImageWhileActive<T>(
  targetKey: string,
  image: PreparingComposerImage,
  prepare: (file: File) => Promise<T>,
): Promise<T | undefined> {
  if (!isPreparingComposerImage(targetKey, image.id)) return undefined;
  const result = await prepare(image.file);
  return isPreparingComposerImage(targetKey, image.id) ? result : undefined;
}
