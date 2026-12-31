const THREAD_LINKS_OPEN_EVENT = "t3:thread-links-open";

/** Opens the links of the chat in use. */
export function requestThreadLinksOpen(): void {
  window.dispatchEvent(new Event(THREAD_LINKS_OPEN_EVENT));
}

export function subscribeThreadLinksOpen(listener: () => void): () => void {
  window.addEventListener(THREAD_LINKS_OPEN_EVENT, listener);
  return () => window.removeEventListener(THREAD_LINKS_OPEN_EVENT, listener);
}
