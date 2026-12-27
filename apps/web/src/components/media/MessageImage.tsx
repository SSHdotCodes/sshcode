import { mergeProps } from "@base-ui/react/merge-props";
import { useRender } from "@base-ui/react/use-render";
import type { ReactElement } from "react";

import { MediaActions, mediaFileName, type MediaActionSource } from "./MediaActions";
import { desktopMediaEnabled, useDesktopMedia } from "./useDesktopMedia";

/** Keep the tooltip, click and context menu on the same element as the native drag. */
function ImageDragTarget({
  source,
  render,
  ...props
}: useRender.ComponentProps<"span"> & { source: MediaActionSource }) {
  // Preparing an asset renews its display URL. That must not cancel this same drag.
  const desktop = useDesktopMedia({
    ...source,
    name: mediaFileName(source),
    src: source.asset ? null : source.src,
  });
  return useRender({
    render,
    props: mergeProps<"span">(props, {
      draggable: true,
      onMouseEnter: () => void desktop.prepare(),
      onMouseLeave: desktop.cancelPreparation,
      onDragStart: desktop.onDragStart,
    }),
  });
}

export function imageDragTarget(source: MediaActionSource, element: ReactElement) {
  return desktopMediaEnabled() ? <ImageDragTarget source={source} render={element} /> : element;
}

export function MessageImageActions({
  source,
  children,
}: {
  source: MediaActionSource;
  children: ReactElement;
}) {
  return <MediaActions source={source}>{imageDragTarget(source, children)}</MediaActions>;
}
