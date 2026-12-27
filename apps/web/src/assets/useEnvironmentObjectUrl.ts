import { useEffect, useInsertionEffect, useLayoutEffect, useMemo, useRef, useState } from "react";

import { environmentFetch, isEncryptedEnvironmentUrl } from "~/lib/environmentFetch";

async function readObjectUrl(source: string, signal: AbortSignal, mimeType?: string) {
  const response = await environmentFetch(source, { signal });
  if (!response.ok) throw new Error(`The file could not be loaded (HTTP ${response.status}).`);
  const bytes = await response.blob();
  if (signal.aborted) return null;
  return URL.createObjectURL(mimeType ? bytes.slice(0, bytes.size, mimeType) : bytes);
}

/**
 * Keeps what was downloaded for `request` until that changes or the component goes away. A chat
 * that is only hidden keeps it: React ends ordinary effects then, but not this one.
 */
function useOwnedObjectUrls(request: unknown) {
  const owned = useRef<{ request: unknown; urls: Set<string>; complete: boolean } | null>(null);
  useInsertionEffect(() => {
    const urls = new Set<string>();
    owned.current = { request, urls, complete: false };
    return () => {
      for (const url of urls) URL.revokeObjectURL(url);
      owned.current = null;
    };
  }, [request]);
  return owned;
}

/** Lets native media elements and sandboxed frames display bytes read over the session. */
export function useEnvironmentObjectUrl(source: string | null, mimeType?: string, attempt = 0) {
  const encrypted = source !== null && isEncryptedEnvironmentUrl(source);
  // Retrying a media download can return the very same link.
  const request = useMemo(
    () => ({ source, encrypted, mimeType, attempt }),
    [source, encrypted, mimeType, attempt],
  );
  const [result, setResult] = useState<{
    request: typeof request;
    url: string | null;
    error: Error | null;
  } | null>(null);
  const owned = useOwnedObjectUrls(request);

  useEffect(() => {
    const { source, encrypted, mimeType } = request;
    if (!encrypted || source === null || owned.current?.complete) return;
    const controller = new AbortController();
    void readObjectUrl(source, controller.signal, mimeType).then(
      (url) => {
        if (url === null) return;
        if (controller.signal.aborted || owned.current?.request !== request) {
          URL.revokeObjectURL(url);
          return;
        }
        owned.current.urls.add(url);
        owned.current.complete = true;
        setResult({ request, url: url + new URL(source).hash, error: null });
      },
      (cause: unknown) => {
        if (!controller.signal.aborted) {
          const error = cause instanceof Error ? cause : new Error("The file could not be loaded.");
          setResult({ request, url: null, error });
        }
      },
    );
    return () => controller.abort();
  }, [request, owned]);

  if (!encrypted) return { url: source, error: null, encrypted };
  const current = result?.request === request ? result : null;
  return { url: current?.url ?? null, error: current?.error ?? null, encrypted };
}

/**
 * A strip gets its links a few at a time. Keep each download for as long as its
 * exact link is present, even when another picture arrives or changes position.
 */
export function useEnvironmentObjectUrls(
  sources: ReadonlyArray<string | null>,
  encrypted: boolean,
) {
  const owned = useRef(new Map<string, string>());
  const pending = useRef(new Map<string, AbortController>());
  const [ready, setReady] = useState<ReadonlyMap<string, string>>(() => new Map());

  useInsertionEffect(() => {
    const urls = owned.current;
    return () => {
      for (const url of urls.values()) URL.revokeObjectURL(url);
      urls.clear();
    };
  }, []);

  // Hiding a chat cancels unfinished downloads but keeps the pictures already there.
  useLayoutEffect(() => {
    const downloads = pending.current;
    return () => {
      for (const controller of downloads.values()) controller.abort();
      downloads.clear();
    };
  }, []);

  useEffect(() => {
    const urls = owned.current;
    const downloads = pending.current;
    if ((!encrypted || !sources.length) && !urls.size && !downloads.size) return;
    const wanted = new Set(encrypted ? sources : []);
    for (const [source, controller] of downloads) {
      if (wanted.has(source)) continue;
      controller.abort();
      downloads.delete(source);
    }
    const before = urls.size;
    for (const [source, url] of urls) {
      if (wanted.has(source)) continue;
      URL.revokeObjectURL(url);
      urls.delete(source);
    }
    if (urls.size !== before) setReady(new Map(urls));
    for (const source of wanted) {
      if (
        source === null ||
        urls.has(source) ||
        downloads.has(source) ||
        !isEncryptedEnvironmentUrl(source)
      )
        continue;
      const controller = new AbortController();
      downloads.set(source, controller);
      void readObjectUrl(source, controller.signal).then(
        (url) => {
          if (url === null) return;
          if (controller.signal.aborted) {
            URL.revokeObjectURL(url);
            return;
          }
          downloads.delete(source);
          urls.set(source, url);
          setReady(new Map(urls));
        },
        // Keep the failed request until the next return to the chat.
        () => undefined,
      );
    }
  }, [encrypted, sources]);

  return useMemo(
    () =>
      encrypted
        ? sources.map((source) => (source === null ? null : (ready.get(source) ?? null)))
        : sources,
    [encrypted, sources, ready],
  );
}
