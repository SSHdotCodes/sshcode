import { usePrivacyLabel } from "~/hooks/usePrivacyMode";
import type { AssetResource, EnvironmentId, UserInputImage } from "@t3tools/contracts";
import { CheckIcon, ImageIcon, Maximize2Icon } from "lucide-react";
import type { ReactNode } from "react";

import { cn } from "~/lib/utils";
import type { ExpandedImagePreview } from "./ExpandedImagePreview";

/** Card pictures load and download like the chat's own image attachments. */
export function questionImageResource(image: UserInputImage): AssetResource {
  return {
    _tag: "attachment",
    attachmentId: image.attachmentId,
    fileName: image.name,
    mimeType: image.mimeType,
  };
}

/** Every loaded picture of a question in card order, so the viewer can page between options. */
export function buildQuestionImagePreview(
  images: ReadonlyArray<{ readonly image: UserInputImage; readonly url: string | null }>,
  selected: UserInputImage,
  environmentId: EnvironmentId,
): ExpandedImagePreview | null {
  const loaded = images.flatMap(({ image, url }) => (url === null ? [] : [{ image, url }]));
  const index = loaded.findIndex(({ image }) => image === selected);
  if (index < 0) return null;
  return {
    index,
    images: loaded.map(({ image, url }) => ({
      src: url,
      name: image.name,
      actionsSource: {
        kind: "image",
        name: image.name,
        src: url,
        asset: { environmentId, resource: questionImageResource(image) },
      },
    })),
  };
}

function ImageFrameContent({ image, url }: { image: UserInputImage; url: string | null }) {
  return url === null ? (
    <ImageIcon aria-hidden className="size-5 text-muted-foreground/60" />
  ) : (
    <img
      src={url}
      alt=""
      draggable={false}
      className="size-full object-contain"
      {...(image.width && image.height ? { width: image.width, height: image.height } : {})}
    />
  );
}

/**
 * An option shown as a picture. The whole tile picks the option; the corner button only
 * enlarges the picture, so it sits beside the tile's button rather than inside it.
 */
export function QuestionImageTile({
  image,
  url,
  selected,
  disabled,
  label,
  description,
  shortcutKey,
  frameAspectRatio,
  onSelect,
  onExpand,
}: {
  /** Shared by the card's tiles (questionTileAspectRatio), capped so the card fits the window. */
  frameAspectRatio: number;
  /** Absent for an option without a picture, such as "Neither", on a card that has some. */
  image: UserInputImage | undefined;
  url: string | null;
  selected: boolean;
  disabled: boolean;
  label: ReactNode;
  description: string | null;
  shortcutKey: number | null;
  onSelect: () => void;
  onExpand: () => void;
}) {
  const privateLabel = usePrivacyLabel();
  return (
    <div className="group/tile relative min-w-0" data-question-image-tile>
      <button
        type="button"
        aria-pressed={selected}
        data-question-option
        disabled={disabled}
        onClick={onSelect}
        className={cn(
          // Outlines paint over the picture and inside the tile, where the scroll area cannot clip them.
          "flex h-full w-full flex-col overflow-hidden rounded-xl border bg-background/45 text-left text-foreground outline-none transition-[border-color] duration-120 ease-out motion-reduce:transition-none focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring",
          selected
            ? "border-primary outline-2 -outline-offset-2 outline-primary"
            : "border-border/60 hover:border-border/95",
          disabled ? "cursor-not-allowed opacity-50" : "cursor-pointer",
        )}
      >
        <span
          className={cn(
            // min-h-0 holds the shared ratio: a tall picture would otherwise stretch its own
            // frame, and the titles in a row would no longer line up.
            "flex min-h-0 w-full items-center justify-center overflow-hidden border-b border-border/50 bg-muted/40",
            QUESTION_TILE_FRAME_MAX_HEIGHT,
          )}
          style={{ aspectRatio: frameAspectRatio }}
        >
          {image ? (
            <ImageFrameContent image={image} url={url} />
          ) : (
            <span className="text-3xs text-muted-foreground">No picture</span>
          )}
        </span>
        <span className="flex w-full items-start gap-2 px-2.5 py-2">
          <span className="flex min-w-0 flex-1 flex-col gap-0.5">
            <span className="flex flex-wrap items-center gap-1.5 text-sm font-medium leading-snug">
              {label}
            </span>
            {description ? (
              <span className="line-clamp-2 text-secondary-label text-2xs leading-snug">
                {description}
              </span>
            ) : null}
          </span>
          {shortcutKey !== null ? (
            <kbd className="mt-px flex size-5 shrink-0 items-center justify-center rounded-md border border-border/60 bg-muted/45 text-3xs font-medium text-muted-foreground tabular-nums">
              {shortcutKey}
            </kbd>
          ) : null}
        </span>
      </button>
      {/* Laid over the picture's frame so the corner controls line up with it. */}
      <div
        className={cn(
          "pointer-events-none absolute inset-x-px top-px",
          QUESTION_TILE_FRAME_MAX_HEIGHT,
        )}
        style={{ aspectRatio: frameAspectRatio }}
      >
        {selected ? (
          <span
            aria-hidden
            data-question-image-check
            className="absolute top-2 right-2 flex size-5 items-center justify-center rounded-full bg-primary text-primary-foreground shadow-xs"
          >
            <CheckIcon className="size-3" strokeWidth={3} />
          </span>
        ) : null}
        {image === undefined || url === null ? null : (
          <button
            type="button"
            aria-label={`Enlarge ${privateLabel("File", image.name, image.name)}`}
            data-question-image-expand
            onClick={onExpand}
            className="pointer-events-auto absolute right-1.5 bottom-1.5 flex size-7 items-center justify-center rounded-lg border border-border/60 bg-background/90 text-muted-foreground opacity-0 shadow-xs outline-none transition-opacity duration-100 group-hover/tile:opacity-100 hover:text-foreground focus-visible:opacity-100 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring motion-reduce:transition-none"
          >
            <Maximize2Icon className="size-3.5" />
          </button>
        )}
      </div>
    </div>
  );
}

/** The question's own picture, full width above its options. */
export function QuestionReferenceImage({
  image,
  url,
  compact,
  onExpand,
}: {
  image: UserInputImage;
  url: string | null;
  /** Smaller when the options carry pictures too: those are what he compares. */
  compact: boolean;
  onExpand: () => void;
}) {
  const privateLabel = usePrivacyLabel();
  return (
    <button
      type="button"
      aria-label={`Enlarge ${privateLabel("File", image.name, image.name)}`}
      disabled={url === null}
      onClick={onExpand}
      data-question-reference-image
      className={cn(
        "mt-2 flex min-h-20 w-full cursor-zoom-in items-center justify-center overflow-hidden rounded-xl border border-border/60 bg-muted/40 outline-none focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring disabled:cursor-default",
        compact ? "max-h-40" : "max-h-60",
      )}
    >
      {url === null ? (
        <ImageIcon aria-hidden className="size-5 text-muted-foreground/60" />
      ) : (
        <img
          src={url}
          alt=""
          draggable={false}
          className={cn(
            "h-auto w-auto max-w-full object-contain",
            compact ? "max-h-40" : "max-h-60",
          )}
          {...(image.width && image.height ? { width: image.width, height: image.height } : {})}
        />
      )}
    </button>
  );
}

/**
 * A card picture shown small, as on Overview's rows; clicking it opens the viewer and
 * never the row or option it sits in.
 */
export function QuestionImageThumbnail({
  image,
  url,
  onExpand,
}: {
  image: UserInputImage;
  url: string | null;
  onExpand: () => void;
}) {
  const privateLabel = usePrivacyLabel();
  return (
    <button
      type="button"
      aria-label={`Enlarge ${privateLabel("File", image.name, image.name)}`}
      data-question-image-thumbnail
      onClick={(event) => {
        event.stopPropagation();
        onExpand();
      }}
      className="flex h-14 w-full cursor-zoom-in items-center justify-center overflow-hidden rounded-lg border border-border/60 bg-muted/40 outline-none hover:border-border/95 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring"
    >
      <ImageFrameContent image={image} url={url} />
    </button>
  );
}

/**
 * Columns for option tiles from the card's measured width: one on a narrow panel, three for
 * exactly three options when they fit, otherwise two.
 */
// A third of the window at most, so a card with pictures fits without scrolling.
const QUESTION_TILE_FRAME_MAX_HEIGHT = "max-h-[min(34dvh,22rem)]";

export const QUESTION_TILE_GRID_CLASS_NAME = "grid grid-cols-1 gap-2 @[420px]:grid-cols-2";
export const QUESTION_TILE_GRID_THREE_CLASS_NAME = "@[600px]:grid-cols-3";
