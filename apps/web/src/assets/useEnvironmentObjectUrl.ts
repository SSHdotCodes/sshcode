import { useEffect, useInsertionEffect, useMemo, useRef, useState } from "react";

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
export function useEnvironmentObjectUrl(source: string | null, mimeType?: string) {
  const encrypted = source !== null && isEncryptedEnvironmentUrl(source);
  const request = useMemo(() => ({ source, encrypted, mimeType }), [source, encrypted, mimeType]);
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

/** Downloads the signed URLs of a mounted attachment strip and releases them with the strip. */
export function useEnvironmentObjectUrls(
  sources: ReadonlyArray<string | null>,
  encrypted: boolean,
) {
  const unavailable = useMemo(
    () => (encrypted ? sources.map(() => null) : sources),
    [encrypted, sources],
  );
  const [result, setResult] = useState<{
    sources: ReadonlyArray<string | null>;
    urls: ReadonlyArray<string | null>;
  } | null>(null);
  const owned = useOwnedObjectUrls(sources);
  useEffect(() => {
    if (!encrypted || owned.current?.complete) return;
    const controller = new AbortController();
    const load = async (source: string | null) => {
      if (source === null || !isEncryptedEnvironmentUrl(source)) return null;
      const url = await readObjectUrl(source, controller.signal).catch(() => null);
      if (url === null) return null;
      if (controller.signal.aborted || owned.current?.request !== sources) {
        URL.revokeObjectURL(url);
        return null;
      }
      owned.current.urls.add(url);
      return url;
    };
    void Promise.all(sources.map(load)).then((urls) => {
      if (controller.signal.aborted || owned.current?.request !== sources) return;
      // One that failed is tried again on the next return to the chat.
      owned.current.complete = urls.every((url, index) => url !== null || sources[index] === null);
      setResult({ sources, urls });
    });
    return () => controller.abort();
  }, [encrypted, sources, owned]);
  if (!encrypted) return sources;
  return result?.sources === sources ? result.urls : unavailable;
}
