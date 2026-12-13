// Unmounting an image can leave its request open. Wait until React has
// reattached any ref it is reusing in the same commit.
export function cancelDetachedImage(image: HTMLImageElement | null) {
  if (!image) return;
  return () => {
    if (image.complete) return;
    queueMicrotask(() => {
      if (image.isConnected || image.complete) return;
      image.removeAttribute("srcset");
      image.removeAttribute("src");
    });
  };
}
