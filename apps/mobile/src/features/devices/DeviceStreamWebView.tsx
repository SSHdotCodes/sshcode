import deviceStreamScript from "@t3tools/mobile-device-stream";
import {
  useEffect,
  useEffectEvent,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type Ref,
} from "react";
import { Platform, Pressable, View } from "react-native";
import { WebView } from "react-native-webview";
import {
  createDeviceAccessRetry,
  DEVICE_ACCESS_SIGNED_OUT,
} from "@t3tools/client-runtime/device/hub-access";
import type { DeviceStreamStatus } from "@t3tools/client-runtime/device/stream";

import { AppActivityIndicator } from "../../components/AppActivityIndicator";
import { AppText } from "../../components/AppText";
import {
  buildStreamWebViewSecurityProps,
  isAllowedStreamBridgeSourceUrl,
  parseStreamAccessOrigins,
  streamWebViewBaseUrl,
} from "../../lib/streamWebViewSecurity";

import {
  deviceStreamDocument,
  deviceStreamMessage,
  type DeviceStreamConfiguration,
} from "./device-stream-document";

export interface DeviceStreamRef {
  home: () => void;
  back: () => void;
  appSwitcher: () => void;
  rotate: () => void;
}

type NativeStreamBridge = {
  readonly ref?: Ref<DeviceStreamRef>;
  readonly onUnauthorized: () => Promise<void>;
  readonly onInputConnected: (connected: boolean) => Promise<void>;
};

export function DeviceStreamWebView({
  ref,
  ...props
}: DeviceStreamConfiguration & NativeStreamBridge) {
  const [attempt, setAttempt] = useState(0);
  const processRetried = useRef(false);
  // Outlives the document remounts a refreshed ticket causes.
  const [accessRetry] = useState(createDeviceAccessRetry);
  const refreshTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(refreshTimer.current), []);
  const configuration = JSON.stringify({
    access: props.access,
    platform: props.platform,
    deviceId: props.deviceId,
    colors: props.colors,
  });
  return (
    <DeviceStreamDocumentView
      key={`${attempt}:${configuration}`}
      ref={ref}
      access={props.access}
      configuration={configuration}
      background={props.colors.background}
      onRejected={() => {
        const delay = accessRetry.rejected();
        if (delay === null) return false;
        clearTimeout(refreshTimer.current);
        refreshTimer.current = setTimeout(() => void props.onUnauthorized(), delay);
        return true;
      }}
      onInputConnected={props.onInputConnected}
      onRetry={() => {
        processRetried.current = false;
        accessRetry.reset();
        setAttempt((attempt) => attempt + 1);
        void props.onUnauthorized();
      }}
      onStreaming={() => {
        processRetried.current = false;
        accessRetry.reset();
      }}
      onRecoverProcess={() => {
        if (processRetried.current) return false;
        processRetried.current = true;
        setAttempt((attempt) => attempt + 1);
        void props.onUnauthorized();
        return true;
      }}
    />
  );
}

function DeviceStreamDocumentView({
  ref,
  access,
  configuration,
  background,
  onRejected,
  onInputConnected,
  onRetry,
  onStreaming,
  onRecoverProcess,
}: Omit<NativeStreamBridge, "onUnauthorized"> & {
  readonly access: DeviceStreamConfiguration["access"];
  /** False once the hub has rejected too many refreshed credentials in a row. */
  readonly onRejected: () => boolean;
  readonly configuration: string;
  readonly background: string;
  readonly onRetry: () => void;
  readonly onStreaming: () => void;
  readonly onRecoverProcess: () => boolean;
}) {
  const validatedOrigins = useMemo(() => parseStreamAccessOrigins(access), [access]);
  const webView = useRef<WebView<object>>(null);
  const active = useRef(true);
  const failed = useRef(false);
  const [status, setStatus] = useState<DeviceStreamStatus>(() =>
    validatedOrigins ? "connecting" : "error",
  );
  const [error, setError] = useState<string | null>(() =>
    validatedOrigins ? null : "Invalid device stream endpoint.",
  );
  const [started, setStarted] = useState(false);
  const fail = (message: string) => {
    if (!active.current || failed.current) return;
    failed.current = true;
    void onInputConnected(false);
    webView.current?.injectJavaScript("window.T3DeviceStream?.stop(); true;");
    setError(message);
    setStatus("error");
  };
  // The shared transport owns video timeouts once the document acknowledges startup.
  const bootstrapTimedOut = useEffectEvent(() =>
    fail("Device viewer could not start. Reconnect to try again."),
  );
  useEffect(() => {
    if (started || !validatedOrigins) return;
    const timer = setTimeout(bootstrapTimedOut, 15_000);
    return () => clearTimeout(timer);
  }, [started, validatedOrigins]);
  const source = useMemo(
    () => ({
      html: deviceStreamDocument(configuration, deviceStreamScript),
      // Android WebCodecs needs a secure document; streams still use the environment's URLs.
      baseUrl: streamWebViewBaseUrl(Platform.OS),
    }),
    [configuration],
  );
  const webViewSecurityProps = useMemo(
    () =>
      validatedOrigins
        ? buildStreamWebViewSecurityProps({
            platform: Platform.OS,
            baseUrl: source.baseUrl,
            origins: validatedOrigins,
            credentials: Boolean(access.credentials),
          })
        : null,
    [validatedOrigins, source.baseUrl, access.credentials],
  );
  const command = (button: keyof DeviceStreamRef) => {
    webView.current?.injectJavaScript(
      `window.T3DeviceStream?.command(${JSON.stringify(button)}); true;`,
    );
  };
  useImperativeHandle(ref, () => ({
    home: () => command("home"),
    back: () => command("back"),
    appSwitcher: () => command("appSwitcher"),
    rotate: () => command("rotate"),
  }));
  const resetInput = useEffectEvent(() => void onInputConnected(false));
  useLayoutEffect(() => {
    active.current = true;
    resetInput();
    const view = webView.current;
    return () => {
      active.current = false;
      view?.injectJavaScript("window.T3DeviceStream?.stop(); true;");
    };
  }, []);
  const processTerminated = () => {
    if (!active.current || failed.current) return;
    void onInputConnected(false);
    if (!onRecoverProcess()) fail("Device viewer stopped. Reconnect to try again.");
  };
  return (
    <View className="flex-1" style={{ backgroundColor: background }}>
      {webViewSecurityProps ? (
        <WebView<object>
          ref={webView}
          source={source}
          {...webViewSecurityProps}
          scrollEnabled={false}
          bounces={false}
          onOpenWindow={() => {}}
          contentInsetAdjustmentBehavior="never"
          style={{ flex: 1, backgroundColor: background }}
          onError={() => fail("Device viewer could not load. Reconnect to try again.")}
          onHttpError={() => fail("Device viewer could not load. Reconnect to try again.")}
          onContentProcessDidTerminate={processTerminated}
          onRenderProcessGone={processTerminated}
          onMessage={(event) => {
            if (!active.current || failed.current) return;
            if (!isAllowedStreamBridgeSourceUrl(event.nativeEvent.url, source.baseUrl)) return;
            const message = deviceStreamMessage(event.nativeEvent.data);
            if (message?.type === "unauthorized") {
              if (!onRejected()) fail(DEVICE_ACCESS_SIGNED_OUT);
            } else if (message?.type === "input") void onInputConnected(message.connected);
            else if (message?.type === "retry") onRetry();
            else if (message?.type === "status") {
              setStarted(true);
              if (message.status === "error") fail(message.detail ?? "Device stream failed.");
              else {
                setStatus(message.status);
                if (message.status === "streaming") onStreaming();
              }
            }
          }}
        />
      ) : null}
      {status !== "streaming" ? (
        <View
          className="absolute inset-0 items-center justify-center gap-4 px-6"
          style={{ backgroundColor: background }}
        >
          {status === "connecting" ? <AppActivityIndicator colorClassName="accent-icon" /> : null}
          <AppText
            accessibilityLiveRegion="polite"
            className="text-center text-sm text-foreground-muted"
          >
            {status === "error" ? error : "Connecting to device…"}
          </AppText>
          {status === "error" ? (
            <Pressable
              accessibilityRole="button"
              className="rounded-full border border-secondary-border bg-secondary px-6 py-3"
              onPress={onRetry}
            >
              <AppText className="text-secondary-foreground">Reconnect</AppText>
            </Pressable>
          ) : null}
        </View>
      ) : null}
    </View>
  );
}
