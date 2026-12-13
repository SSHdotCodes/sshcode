import { markLoad } from "@t3tools/client-runtime/load-marks";
import { useEnvironmentFile } from "../lib/useEnvironmentFile";
import { requireNativePresentationUri } from "../lib/nativePresentationUri";
import { usePreparedConnection } from "../state/session";
import { useNavigation } from "@react-navigation/native";
import {
  useCallback,
  useContext,
  useEffect,
  useEffectEvent,
  useRef,
  useState,
  useSyncExternalStore,
  useMemo,
} from "react";
import { Alert, Keyboard } from "react-native";

import { loadLocalAttachmentPreview } from "../lib/localAttachmentPreview";
import { useRefreshAssetUrl } from "../state/assets";
import {
  filePreviewGallery,
  filePreviewKey,
  filePreviewName,
  filePreviewResolutionWindow,
  isSvgPreview,
} from "../lib/filePreviewGallery";
import { FilePreviewGallery } from "./FilePreviewGallery";
import { FILE_PREVIEW_RESOLVES_LAZILY, FilePreview } from "./FilePreview";
import type {
  FilePreviewItem,
  FilePreviewSource,
  ResolvedFilePreviewSource,
} from "./FilePreviewModal.types";

export type {
  FilePreviewItem,
  FilePreviewSource,
  ResolvedFilePreviewSource,
} from "./FilePreviewModal.types";

function PreviewItemResolver(props: {
  readonly source: FilePreviewItem;
  readonly onResolved: (source: ResolvedFilePreviewSource) => void;
  readonly onRequestClose: () => void;
  readonly onOpenError?: (error: unknown) => void;
  /** Set for gallery neighbours: their failure marks the page instead of closing the viewer. */
  readonly onUnavailable?: () => void;
}) {
  const { source } = props;
  const hosted =
    "resource" in source
      ? source
      : source.actionsSource && "resource" in source.actionsSource
        ? source.actionsSource
        : null;
  const environmentId = hosted?.environmentId ?? null;
  const resource = hosted?.resource ?? null;
  const connection = usePreparedConnection(environmentId);
  const encrypted = connection._tag === "Some" && connection.value.e2e === true;
  const refreshAssetUrl = useRefreshAssetUrl(environmentId, resource);
  // Resolve once per presentation; background URL refreshes must not reopen the native viewer.
  const [uri, setUri] = useState<string | null>("uri" in source ? source.uri : null);
  const onRequestClose = useEffectEvent(props.onRequestClose);
  const onResolutionError = useEffectEvent((error: unknown, fallbackMessage: string) => {
    if (props.onUnavailable) return props.onUnavailable();
    if (props.onOpenError) props.onOpenError(error);
    else Alert.alert("Could not open preview", fallbackMessage);
    onRequestClose();
  });
  useEffect(() => Keyboard.dismiss(), []);
  const needsRefresh = "resource" in source && uri === null;
  useEffect(() => {
    if (!needsRefresh) return;
    let cancelled = false;
    // A cached URL may have expired while the app was suspended. Await reauthorization
    // before handing a URL to Quick Look or ACTION_VIEW, which retain that URL.
    void refreshAssetUrl()
      .then((url) => {
        if (cancelled) return;
        if (!url) throw new Error("Reconnect to this environment and try again.");
        setUri(url + (source.srcFragment ?? ""));
      })
      .catch((error: unknown) => {
        if (cancelled) return;
        onResolutionError(
          error,
          "Reconnect to this environment and try again. The file may have been moved or deleted.",
        );
      });
    return () => {
      cancelled = true;
    };
  }, [needsRefresh, refreshAssetUrl, source.srcFragment]);
  useEffect(() => {
    if (!("attachment" in source)) return;
    const controller = new AbortController();
    let release: (() => void) | undefined;
    void loadLocalAttachmentPreview(source.attachment, controller.signal)
      .then((file) => {
        if (!file) return;
        if (controller.signal.aborted) {
          file.dispose();
          return;
        }
        release = file.dispose;
        setUri(file.uri);
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return;
        onResolutionError(error, "Attach the file again and retry.");
      });
    return () => {
      controller.abort();
      release?.();
    };
  }, [source]);

  const local = useEnvironmentFile(uri, resource);
  const onResolved = useEffectEvent(props.onResolved);
  useEffect(() => {
    if (local.error !== null) onResolutionError(local.error, "The file could not be downloaded.");
    else if (local.uri !== null) {
      try {
        onResolved({
          ...source,
          name: filePreviewName(source),
          uri: requireNativePresentationUri(local.uri, encrypted),
          ...(encrypted ? { encrypted } : {}),
        });
      } catch (error) {
        onResolutionError(error, "The file could not be downloaded.");
      }
    }
  }, [local.uri, local.error, encrypted, source]);
  return null;
}

function ResolvedFilePreview(props: {
  readonly source: FilePreviewSource;
  readonly onRequestClose: () => void;
  readonly onOpenError?: (error: unknown) => void;
  readonly onRequestOlder?: (() => Promise<unknown>) | undefined;
  readonly historyStatus?: string | null | undefined;
}) {
  const group = useContext(FilePreviewGallery);
  // Only the explicit chat collection grows while open. Other preview groups remain frozen.
  const [opening] = useState(() => ({
    source: props.source,
    group,
    atMs: Math.round(performance.now()),
  }));
  const source = props.source.occurrenceId ? props.source : opening.source;
  const collection = props.source.occurrenceId ? group : opening.group;
  const items = useMemo(() => {
    const pages = isSvgPreview(source)
      ? [source]
      : filePreviewGallery(source, collection).filter(
          (item) => item === source || !isSvgPreview(item),
        );
    // Resolving one neighbour changes the gallery repeatedly. Keep the keys and
    // loading metadata for all other pages until the collection itself changes.
    return pages.map((item) => {
      const { gallery: _gallery, ...metadata } = item as FilePreviewSource;
      return {
        item,
        key: filePreviewKey(item),
        placeholder: { ...metadata, name: filePreviewName(item), uri: "" },
      };
    });
  }, [source, collection]);
  const selectedKey = filePreviewKey(props.source);
  const selectedIndex = Math.max(
    0,
    items.findIndex(({ key }) => key === selectedKey),
  );
  // A thread-wide gallery can hold many images: resolve the visible one and its
  // neighbours, then widen as the viewer pages. Resolved items stay mounted because
  // their resolvers own local preview files. Quick Look galleries need every file first.
  const [requestedKeys, setRequestedKeys] = useState(
    () =>
      new Set(
        (FILE_PREVIEW_RESOLVES_LAZILY
          ? filePreviewResolutionWindow(selectedIndex, items.length).map((index) => items[index]!)
          : items
        ).map(({ key }) => key),
      ),
  );
  const onIndexChange = useCallback(
    (index: number) => {
      setRequestedKeys((current) => {
        const window = filePreviewResolutionWindow(index, items.length).map(
          (position) => items[position]!.key,
        );
        return window.every((key) => current.has(key)) ? current : new Set([...current, ...window]);
      });
    },
    [items],
  );
  const [resolved, setResolved] = useState<Record<string, ResolvedFilePreviewSource>>({});
  const onResolved = useCallback((item: ResolvedFilePreviewSource, key: string) => {
    setResolved((current) => ({ ...current, [key]: item }));
  }, []);
  const [unavailableKeys, setUnavailableKeys] = useState<ReadonlySet<string>>(() => new Set());
  const onUnavailable = useCallback((key: string) => {
    setUnavailableKeys((current) => (current.has(key) ? current : new Set([...current, key])));
  }, []);
  const selected = resolved[selectedKey];
  const gallery = useMemo(
    () =>
      items.map(
        ({ key, placeholder }) =>
          resolved[key] ??
          (unavailableKeys.has(key) ? { ...placeholder, unavailable: true } : placeholder),
      ),
    [items, resolved, unavailableKeys],
  );
  const requested = useMemo(() => {
    const pages = items.filter(({ key }) => requestedKeys.has(key));
    // Resolver effects start in mount order. Give the tapped page the first
    // available request slot while leaving the displayed gallery in order.
    if (FILE_PREVIEW_RESOLVES_LAZILY) {
      const index = pages.findIndex(({ key }) => key === selectedKey);
      if (index > 0) pages.unshift(...pages.splice(index, 1));
    }
    return pages;
  }, [items, requestedKeys, selectedKey]);
  const ready =
    selected &&
    (FILE_PREVIEW_RESOLVES_LAZILY ||
      gallery.every((item) => item.uri !== "" || "unavailable" in item));
  const recorded = useRef(false);
  useEffect(() => {
    if (!ready || recorded.current || (selected.kind !== "image" && selected.kind !== "video"))
      return;
    recorded.current = true;
    markLoad("media.preview.prepared", {
      kind: selected.kind,
      encrypted: selected.encrypted === true,
      startMs: opening.atMs,
    });
  }, [ready, selected, opening.atMs]);
  return (
    <>
      {requested.map(({ item, key }) => (
        <PreviewItemResolver
          key={key}
          source={item}
          onResolved={(value) => onResolved(value, key)}
          onRequestClose={props.onRequestClose}
          onOpenError={props.onOpenError}
          {...(key === selectedKey ? {} : { onUnavailable: () => onUnavailable(key) })}
        />
      ))}
      {ready ? (
        <FilePreview
          source={{
            ...selected,
            gallery,
            galleryIndex: selectedIndex,
            previewStartedAtMs: opening.atMs,
          }}
          onIndexChange={onIndexChange}
          onRequestOlder={props.onRequestOlder}
          historyStatus={props.historyStatus}
          onRequestClose={props.onRequestClose}
          onOpenError={props.onOpenError}
        />
      ) : null}
    </>
  );
}

export function FilePreviewModal(props: {
  readonly source: FilePreviewSource | null;
  readonly onRequestClose: () => void;
  readonly onRequestOlder?: (() => Promise<unknown>) | undefined;
  readonly historyStatus?: string | null | undefined;
  /** Replaces the default alert when the platform cannot open the document. */
  readonly onOpenError?: (error: unknown) => void;
}) {
  const source = props.source;
  const navigation = useNavigation();
  const subscribeToFocus = useCallback(
    (listener: () => void) => {
      const offFocus = navigation.addListener("focus", listener);
      const offBlur = navigation.addListener("blur", listener);
      return () => {
        offFocus();
        offBlur();
      };
    },
    [navigation],
  );
  // The v5 card host sits inside a legacy presentation envelope whose focus context
  // can describe a different route. The preview belongs to this navigation route.
  const isFocused = useSyncExternalStore(
    subscribeToFocus,
    navigation.isFocused,
    navigation.isFocused,
  );
  const hasSource = props.source !== null;
  const onRequestClose = useEffectEvent(props.onRequestClose);
  useEffect(() => {
    if (!isFocused && hasSource) onRequestClose();
  }, [isFocused, hasSource]);

  if (!source || !isFocused) return null;
  return (
    <ResolvedFilePreview
      key={filePreviewKey(source)}
      source={source}
      onRequestClose={props.onRequestClose}
      onRequestOlder={props.onRequestOlder}
      historyStatus={props.historyStatus}
      {...(props.onOpenError ? { onOpenError: props.onOpenError } : {})}
    />
  );
}
