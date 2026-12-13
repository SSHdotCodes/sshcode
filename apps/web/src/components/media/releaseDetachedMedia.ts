// Pausing leaves the download open. A React cleanup can also run while the
// element is being reused, so wait until the commit has finished.
export function releaseDetachedMedia(element: HTMLMediaElement) {
  queueMicrotask(() => {
    if (element.isConnected || !element.hasAttribute("src")) return;
    element.removeAttribute("src");
    element.load();
  });
}

export function mediaDownloadRef(element: HTMLMediaElement | null) {
  if (element) return () => releaseDetachedMedia(element);
}
