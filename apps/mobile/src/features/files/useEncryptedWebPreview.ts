import { pseudoOrigin } from "@t3tools/shared/e2e/client/pseudoOrigin";
import type { EnvironmentId } from "@t3tools/contracts";
import { usePreparedConnection } from "../../state/session";
import { useEffect, useMemo, useState } from "react";
import { Platform } from "react-native";
import {
  ANDROID_PREVIEW_NOTICE,
  fetchPreviewAsset,
  isEncryptedPreviewUrl,
  prepareFilePreview,
  previewHtml,
  type PreviewDirectory,
} from "./encryptedWebPreview";

export const MCP_LOAD_NOTICE =
  "Some parts of this app don't load over an encrypted remote connection";

// Only these short-lived directories contain complete, grouped WebView presentations.
// A killed phone process cannot run the hook's release callback.
let clearedPreviousViews = false;

async function fileDirectoryFactory() {
  const [{ Directory, File, Paths }, { randomUUID }] = await Promise.all([
    import("expo-file-system"),
    import("expo-crypto"),
  ]);
  return (): PreviewDirectory => {
    const root = new Directory(Paths.cache, "e2e-files", "webviews");
    root.create({ intermediates: true, idempotent: true });
    if (!clearedPreviousViews) {
      for (const old of root.list()) {
        if (old instanceof Directory && /^[a-f\d-]{36}$/i.test(old.name)) old.delete();
      }
      clearedPreviousViews = true;
    }
    const dir = new Directory(root, randomUUID());
    dir.create();
    const fileAt = (path: string) => {
      const file = new File(dir, path);
      file.parentDirectory.create({ intermediates: true, idempotent: true });
      return file;
    };
    return {
      uri: dir.uri.replace(/\/?$/, "/"),
      async readBase64(path, maxBytes) {
        const file = new File(dir, path);
        return file.size !== null && file.size <= maxBytes ? file.base64() : null;
      },
      writeText(path, text) {
        return fileAt(path).write(text);
      },
      async writeBody(path, body, signal) {
        // Release this session stream even if creating the native destination fails.
        try {
          const file = fileAt(path);
          file.create();
          try {
            await body.pipeTo(file.writableStream(), { signal });
          } catch (error) {
            if (file.exists) file.delete();
            throw error;
          }
        } finally {
          if (!body.locked) await body.cancel();
        }
      },
      dispose() {
        if (dir.exists) dir.delete();
      },
    };
  };
}

type EncryptedPreview =
  | { kind: "error"; message: string }
  | { kind: "file"; file: Awaited<ReturnType<typeof prepareFilePreview>> }
  | { kind: "mcp"; html: string };

async function load(
  uri: string,
  mode: "file" | "mcp",
  signal: AbortSignal,
  fragment: string,
): Promise<EncryptedPreview> {
  const { environmentFetch } = await import("../../lib/environmentFetch");
  if (mode === "file") {
    return {
      kind: "file",
      file: await prepareFilePreview(
        uri,
        signal,
        environmentFetch,
        await fileDirectoryFactory(),
        fragment,
      ),
    };
  }
  const response = await fetchPreviewAsset(uri, signal, environmentFetch);
  if (
    response.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase() !== "text/html"
  ) {
    await response.body?.cancel();
    throw new Error(MCP_LOAD_NOTICE);
  }
  return { kind: "mcp", html: await previewHtml(response.body) };
}

/** The render that first sees an encrypted URL must already withhold the native source. */
export function useEncryptedWebPreview(
  uri: string | null,
  mode: "file" | "mcp",
  environmentId: EnvironmentId | null,
  fragment = "",
) {
  const connection = usePreparedConnection(environmentId);
  const [lastRoute, setLastRoute] = useState({ environmentId, origin: null as string | null });
  // A reconnect can temporarily withdraw PreparedConnection while a mounted view still has its old URL.
  const origin =
    connection._tag === "Some"
      ? connection.value.e2e
        ? connection.value.httpBaseUrl
        : null
      : lastRoute.environmentId === environmentId
        ? lastRoute.origin
        : null;
  if (lastRoute.environmentId !== environmentId || lastRoute.origin !== origin)
    setLastRoute({ environmentId, origin });
  const request = useMemo(() => {
    if (!uri || (!origin && !isEncryptedPreviewUrl(uri))) return null;
    // A retained plaintext URL, or an absolute asset URL for a different host, may not select a transport.
    const expected = origin ?? (environmentId && pseudoOrigin(environmentId));
    return { uri, mode, fragment, wrongOrigin: !!expected && !uri.startsWith(expected + "/") };
  }, [uri, mode, fragment, origin, environmentId]);
  const unsupported = request && mode === "file" && Platform.OS !== "ios";
  const [result, setResult] = useState<{ request: typeof request; value: EncryptedPreview } | null>(
    null,
  );
  useEffect(() => {
    if (!request || request.wrongOrigin || unsupported) return;
    const controller = new AbortController();
    let dispose: (() => void) | undefined;
    void load(request.uri, request.mode, controller.signal, request.fragment).then(
      (value) => {
        if (value.kind === "file") dispose = value.file.dispose;
        if (controller.signal.aborted) dispose?.();
        else setResult({ request, value });
      },
      () => {
        if (!controller.signal.aborted)
          setResult({
            request,
            value: {
              kind: "error",
              message:
                request.mode === "mcp"
                  ? MCP_LOAD_NOTICE
                  : "Could not load this file over the encrypted connection.",
            },
          });
      },
    );
    return () => {
      controller.abort();
      dispose?.();
    };
  }, [request, unsupported]);
  if (!request) return { kind: "plain" } as const;
  if (unsupported) return { kind: "error", message: ANDROID_PREVIEW_NOTICE } as const;
  if (request.wrongOrigin)
    return {
      kind: "error",
      message:
        mode === "mcp"
          ? MCP_LOAD_NOTICE
          : "The preview URL does not belong to this encrypted connection.",
    } as const;
  return result?.request === request ? result.value : ({ kind: "loading" } as const);
}
