import type { EnvironmentId } from "@t3tools/contracts";
import { useState } from "react";
import { View } from "react-native";
import { WebView } from "react-native-webview";

import { AppActivityIndicator } from "../../components/AppActivityIndicator";
import { AppText as Text } from "../../components/AppText";
import { LINKED_FILES_NOTICE, allowsPreviewNavigation } from "./encryptedWebPreview";
import { useEncryptedWebPreview } from "./useEncryptedWebPreview";
import { FilePreviewLoading } from "./FilePreviewFeedback";
import { LoadingStrip } from "../../components/LoadingStrip";

export function WorkspaceFileWebPreview(props: {
  readonly environmentId?: EnvironmentId | null;
  readonly uri: string | null;
  readonly scriptsAllowed?: boolean;
  readonly restrictNavigation?: boolean;
}) {
  const [loadProgress, setLoadProgress] = useState(0);
  const [loadError, setLoadError] = useState<string | null>(null);

  const preview = useEncryptedWebPreview(props.uri, "file", props.environmentId ?? null);
  if (preview.kind === "error") {
    return <Text className="p-4 text-sm text-foreground-muted">{preview.message}</Text>;
  }
  const file = preview.kind === "file" ? preview.file : null;
  const viewUri = preview.kind === "plain" ? props.uri : file?.uri;
  if (!viewUri) {
    return <FilePreviewLoading message="Preparing preview..." background="card" />;
  }

  return (
    <View className="relative flex-1 bg-card">
      {file?.html ? (
        <Text className="px-4 py-2 text-xs text-foreground-muted">{LINKED_FILES_NOTICE}</Text>
      ) : null}
      {loadProgress > 0 && loadProgress < 1 ? <LoadingStrip progress={loadProgress} /> : null}
      {loadError ? (
        <View className="border-b border-border bg-card px-4 py-2">
          <Text className="text-xs font-t3-bold text-foreground">Preview failed</Text>
          <Text className="mt-0.5 text-xs leading-snug text-foreground-muted">{loadError}</Text>
        </View>
      ) : null}
      <WebView
        source={{ uri: viewUri }}
        {...(file && {
          allowingReadAccessToURL: file.directory,
          allowFileAccessFromFileURLs: false,
          allowUniversalAccessFromFileURLs: false,
          incognito: true,
          onOpenWindow: () => {},
        })}
        javaScriptEnabled={props.scriptsAllowed ?? false}
        onShouldStartLoadWithRequest={(request) =>
          file
            ? allowsPreviewNavigation(request, file)
            : !props.restrictNavigation ||
              request.isTopFrame === false ||
              request.url.split("#", 1)[0] === props.uri?.split("#", 1)[0]
        }
        originWhitelist={["*"]}
        allowsBackForwardNavigationGestures
        allowsFullscreenVideo
        setSupportMultipleWindows={false}
        startInLoadingState
        onLoadProgress={(event) => {
          setLoadProgress(event.nativeEvent.progress);
        }}
        onLoadStart={() => {
          setLoadProgress(0.05);
          setLoadError(null);
        }}
        onLoadEnd={() => {
          setLoadProgress(0);
        }}
        onError={(event) => {
          setLoadProgress(0);
          setLoadError(event.nativeEvent.description || "The file could not be rendered.");
        }}
        renderLoading={() => (
          <View className="absolute inset-0 items-center justify-center bg-card">
            <AppActivityIndicator />
          </View>
        )}
        style={{ flex: 1, backgroundColor: "transparent" }}
      />
    </View>
  );
}
