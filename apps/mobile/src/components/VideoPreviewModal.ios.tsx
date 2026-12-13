import { markLoad } from "@t3tools/client-runtime/load-marks";
import { useNavigation } from "@react-navigation/native";
import { requireNativeModule } from "expo";
import {
  useCallback,
  useEffect,
  useEffectEvent,
  useId,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { Alert, Keyboard, Pressable, View } from "react-native";
import { FullWindowOverlay } from "react-native-screens";

import { AppText } from "./AppText";
import { NativeSheetContent } from "../native/NativeSheetContent";
import { EnvironmentFileError } from "../lib/environmentFileCache";
import { useEnvironmentFile } from "../lib/useEnvironmentFile";
import { requireNativePresentationUri } from "../lib/nativePresentationUri";
import { loadLocalAttachmentPreview } from "../lib/localAttachmentPreview";
import { fullscreenVideoClosed, fullscreenVideoOpened } from "../lib/videoAudioSession";
import { mediaVideoPreviewUri, type VideoPreviewSource } from "../lib/videoPreviewSource";
import { useAssetUrlState, useRefreshAssetUrl } from "../state/assets";
import { usePreparedConnection } from "../state/session";

export type { VideoPreviewSource } from "../lib/videoPreviewSource";

const NativeControls = requireNativeModule<{
  presentVideo(
    uri: string,
    title: string,
    sourceIdentifier: string,
    identifier: string,
  ): Promise<void>;
  dismissVideo(identifier: string): Promise<void>;
}>("T3NativeControls");

const STALL_MS = 30_000;
const CONNECTION_LOST = "Connection lost while downloading the video. Reconnect and try again.";

function VideoDownloadCard(props: {
  readonly name: string;
  readonly written: number;
  readonly total: number | undefined;
  readonly onCancel: () => void;
}) {
  const { written, total } = props;
  const percent = total ? (100 * written) / total : 0;
  const mb = 1024 ** 2;
  // Keep this out of UIKit's presentation stack so AVKit can open as soon as the file is ready.
  return (
    <FullWindowOverlay unstable_accessibilityContainerViewIsModal>
      <View className="flex-1 bg-backdrop">
        <NativeSheetContent>
          <View className="flex-1 items-center justify-center px-6">
            <View className="w-full max-w-sm rounded-2xl bg-card px-5 pt-5 pb-2">
              <AppText
                className="font-t3-medium text-base"
                numberOfLines={1}
                ellipsizeMode="middle"
              >
                {props.name}
              </AppText>
              <View
                accessibilityRole="progressbar"
                accessibilityLabel="Video download"
                accessibilityValue={
                  total ? { min: 0, max: 100, now: Math.floor(percent) } : { text: "Downloading…" }
                }
                className="mt-4 h-1 overflow-hidden rounded-full bg-border"
              >
                <View
                  className="h-full rounded-full bg-foreground"
                  style={{ width: `${percent}%` }}
                />
              </View>
              <AppText className="mt-2 text-sm text-foreground-secondary">
                {total
                  ? `${written === total ? Math.ceil(total / mb) : Math.floor(written / mb)} of ${Math.ceil(total / mb)} MB`
                  : "Downloading…"}
              </AppText>
              <Pressable
                accessibilityRole="button"
                onPress={props.onCancel}
                className="min-h-12 items-center justify-center rounded-xl active:bg-subtle"
              >
                <AppText className="font-t3-medium text-base">Cancel</AppText>
              </Pressable>
            </View>
          </View>
        </NativeSheetContent>
      </View>
    </FullWindowOverlay>
  );
}

function NativeVideoPreview(props: {
  readonly source: VideoPreviewSource;
  readonly onRequestClose: () => void;
}) {
  const { source } = props;
  const [startMs] = useState(() => Math.round(performance.now()));
  const recorded = useRef(false);
  const localAttachment = source.type === "local" ? source.attachment : null;
  const identifier = useId();
  const onRequestClose = useEffectEvent(props.onRequestClose);
  const actions = source.type === "media" ? source.actionsSource : undefined;
  const hosted =
    source.type === "media" && "resource" in source
      ? source
      : actions && "resource" in actions
        ? actions
        : null;
  const environmentId = hosted?.environmentId ?? null;
  const resource = hosted?.resource ?? null;
  const preparedConnection = usePreparedConnection(environmentId);
  const encrypted = preparedConnection._tag === "Some" && preparedConnection.value.e2e === true;
  const assetUrl = useAssetUrlState(
    environmentId,
    source.type === "media" && "resource" in source ? resource : null,
  );
  const refreshAssetUrl = useEffectEvent(useRefreshAssetUrl(environmentId, resource));
  const name = source.type === "media" ? source.name : source.attachment.name;
  // Pin the first signed URL so a background refresh cannot restart a long download or playback.
  const resolvedUrl =
    source.type === "media"
      ? mediaVideoPreviewUri(source, assetUrl._tag === "Success" ? assetUrl.url : null)
      : null;
  const [downloadUrl, setDownloadUrl] = useState(resolvedUrl);
  if (downloadUrl === null && resolvedUrl !== null) setDownloadUrl(resolvedUrl);
  const [showCard, setShowCard] = useState(false);
  const [progress, setProgress] = useState<{ written: number; total: number | undefined }>({
    written: 0,
    total: undefined,
  });
  const lastProgress = useRef(0);
  const lastRender = useRef(0);
  const { uri: playbackUrl, error } = useEnvironmentFile(
    downloadUrl,
    resource,
    (written, total) => {
      const now = Date.now();
      lastProgress.current = now;
      // Keep tracking activity on every chunk, but limit progress renders to ten per second.
      if (total === undefined) return;
      if (written > 0 && written !== total && now - lastRender.current < 100) return;
      if (written > 0) lastRender.current = now;
      setProgress({ written, total });
    },
  );
  let loadError: string | null = null;
  if (error !== null) {
    loadError = error instanceof EnvironmentFileError ? error.message : CONNECTION_LOST;
  } else if (resource !== null && playbackUrl === null) {
    if (preparedConnection._tag === "None") loadError = CONNECTION_LOST;
    else if (assetUrl._tag === "Failure") {
      loadError =
        assetUrl.reason === "disconnected"
          ? CONNECTION_LOST
          : "The server refused the video request. Check file access and try again.";
    }
  }

  useEffect(() => Keyboard.dismiss(), []);
  const waiting = source.type === "media" && playbackUrl === null && !loadError;
  useEffect(() => {
    if (!waiting) return;
    const reveal = setTimeout(() => setShowCard(true), 300);
    lastProgress.current = Date.now();
    function checkProgress() {
      const remaining = lastProgress.current + STALL_MS - Date.now();
      if (remaining > 0) {
        timeout = setTimeout(checkProgress, remaining);
        return;
      }
      Alert.alert(
        "Could not open video",
        "The video download stalled. Check the connection and try again.",
      );
      onRequestClose();
    }
    let timeout = setTimeout(checkProgress, STALL_MS);
    return () => {
      clearTimeout(reveal);
      clearTimeout(timeout);
    };
  }, [waiting]);
  useEffect(() => {
    fullscreenVideoOpened();
    return () => fullscreenVideoClosed();
  }, []);
  useEffect(() => {
    if (!loadError) return;
    Alert.alert("Could not open video", loadError);
    onRequestClose();
  }, [loadError]);

  useEffect(() => {
    if (localAttachment === null && playbackUrl === null) return;
    const controller = new AbortController();
    let ready = false;
    void (async () => {
      const file =
        localAttachment !== null
          ? await loadLocalAttachmentPreview(localAttachment, controller.signal)
          : null;
      if (localAttachment !== null && !file) throw new Error("The local video is unavailable.");
      try {
        if (controller.signal.aborted) return;
        ready = true;
        const dismissal = NativeControls.presentVideo(
          requireNativePresentationUri(file?.uri ?? playbackUrl!, encrypted),
          name,
          source.sourceIdentifier ?? "",
          identifier,
        );
        if (!recorded.current) {
          recorded.current = true;
          markLoad("media.video.handoff", { startMs, encrypted });
        }
        await dismissal;
        if (!controller.signal.aborted) onRequestClose();
      } finally {
        // Native completion follows dismissal, so local playback keeps its file lease.
        file?.dispose();
      }
    })().catch((cause: unknown) => {
      if (controller.signal.aborted) return;
      // AVKit gives no retry, so re-mint now; the cached URL may simply have expired.
      if (ready) void refreshAssetUrl();
      Alert.alert(
        "Could not open video",
        ready
          ? "This video couldn't be loaded or played. Check the connection, or touch and hold the video to save or share the original."
          : cause instanceof Error
            ? cause.message
            : "Could not load this video.",
      );
      onRequestClose();
    });
    return () => {
      controller.abort();
      void NativeControls.dismissVideo(identifier).catch(() => undefined);
    };
  }, [localAttachment, name, source.sourceIdentifier, playbackUrl, identifier, encrypted, startMs]);

  return waiting && (showCard || source.showDownloadImmediately) ? (
    <VideoDownloadCard name={name} {...progress} onCancel={props.onRequestClose} />
  ) : null;
}

export function VideoPreviewModal(props: {
  readonly source: VideoPreviewSource | null;
  readonly onRequestClose: () => void;
}) {
  // As in FilePreviewModal, the v5 card can have different focus from the enclosing sheet.
  const navigation = useNavigation();
  const subscribe = useCallback(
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
  const isFocused = useSyncExternalStore(subscribe, navigation.isFocused, navigation.isFocused);
  const hasSource = props.source !== null;
  const onRequestClose = useEffectEvent(props.onRequestClose);
  useEffect(() => {
    if (!isFocused && hasSource) onRequestClose();
  }, [isFocused, hasSource]);

  if (!props.source || !isFocused) return null;
  return <NativeVideoPreview source={props.source} onRequestClose={props.onRequestClose} />;
}
