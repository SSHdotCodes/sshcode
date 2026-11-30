import { useEffect, useMemo, useState } from "react";

import { environmentFetch, isEncryptedEnvironmentUrl } from "~/lib/environmentFetch";

async function readObjectUrl(source: string, signal: AbortSignal, mimeType?: string) {
  const response = await environmentFetch(source, { signal });
  if (!response.ok) throw new Error(`The file could not be loaded (HTTP ${response.status}).`);
  const bytes = await response.blob();
  if (signal.aborted) return null;
  return URL.createObjectURL(mimeType ? bytes.slice(0, bytes.size, mimeType) : bytes);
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

  useEffect(() => {
    const { source, encrypted, mimeType } = request;
    if (!encrypted || source === null) return;
    const controller = new AbortController();
    let objectUrl: string | null = null;
    void readObjectUrl(source, controller.signal, mimeType).then(
      (url) => {
        if (url === null) return;
        if (controller.signal.aborted) {
          URL.revokeObjectURL(url);
          return;
        }
        objectUrl = url;
        setResult({ request, url: url + new URL(source).hash, error: null });
      },
      (cause: unknown) => {
        if (!controller.signal.aborted) {
          const error = cause instanceof Error ? cause : new Error("The file could not be loaded.");
          setResult({ request, url: null, error });
        }
      },
    );
    return () => {
      controller.abort();
      if (objectUrl !== null) URL.revokeObjectURL(objectUrl);
    };
  }, [request]);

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
  useEffect(() => {
    if (!encrypted) return;
    const controller = new AbortController();
    const owned = new Set<string>();
    const load = async (source: string | null) => {
      if (source === null || !isEncryptedEnvironmentUrl(source)) return null;
      const url = await readObjectUrl(source, controller.signal).catch(() => null);
      if (url === null) return null;
      if (controller.signal.aborted) {
        URL.revokeObjectURL(url);
        return null;
      }
      owned.add(url);
      return url;
    };
    void Promise.all(sources.map(load)).then((urls) => {
      if (!controller.signal.aborted) setResult({ sources, urls });
    });
    return () => {
      controller.abort();
      for (const url of owned) URL.revokeObjectURL(url);
    };
  }, [encrypted, sources]);
  if (!encrypted) return sources;
  return result?.sources === sources ? result.urls : unavailable;
}
