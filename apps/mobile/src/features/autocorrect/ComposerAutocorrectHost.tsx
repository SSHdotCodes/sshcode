import { useAtomValue } from "@effect/atom-react";
import {
  displayBaseUrl,
  plainConnection,
  type PreparedConnection,
} from "@t3tools/client-runtime/connection";
import type { EnvironmentId } from "@t3tools/contracts";
import {
  AUTOCORRECT_HOST_PAGE_MARKER,
  AUTOCORRECT_HOST_PAGE_PATH,
  type AutocorrectHostEvent,
} from "@t3tools/shared/autocorrect";
import { AsyncResult } from "effect/reactivity";
import * as Option from "effect/Option";
import Storage from "expo-sqlite/kv-store";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { Platform, StyleSheet, View } from "react-native";
import { WebView } from "react-native-webview";

import { composerAutocorrectHost } from "../../lib/composerAutocorrectHost";
import {
  buildAutocorrectHostWebViewSecurityProps,
  isAutocorrectHostPageUrl,
} from "./hostWebViewSecurity";
import { mobilePreferencesAtom } from "../../state/preferences";
import { usePreparedConnection } from "../../state/session";

/**
 * Runs the web app's autocorrect engine in a hidden WebView, so the phone fixes
 * typos with the Mac's model and thresholds. The page comes from a connected
 * environment's server; the model it downloads from Hugging Face stays in that
 * origin's WebKit storage, so the host sticks to the environment it first
 * loaded from.
 */

const HOST_ENVIRONMENT_STORAGE_KEY = "sshcode:autocorrect-host-environment:v1";
/** How long a relaunch waits for the environment whose origin holds the model. */
const REMEMBERED_GRACE_MS = 10_000;
const RETRY_FAILED_AFTER_MS = 5 * 60_000;

function readRememberedEnvironment(): EnvironmentId | null {
  try {
    return (Storage.getItemSync(HOST_ENVIRONMENT_STORAGE_KEY) as EnvironmentId | null) ?? null;
  } catch {
    return null;
  }
}

function rememberEnvironment(environmentId: EnvironmentId): void {
  try {
    Storage.setItemSync(HOST_ENVIRONMENT_STORAGE_KEY, environmentId);
  } catch {
    // Forgetting it only means a relaunch may pick another environment's origin.
  }
}

/**
 * The host page on the environment's own web address. An encrypted route's
 * request origin is a stand-in a WebView cannot open, and the web bundle is
 * served outside the encrypted session anyway.
 */
export function autocorrectHostPageUrl(
  connection: Option.Option<PreparedConnection>,
): string | null {
  if (Option.isNone(connection)) return null;
  const base = displayBaseUrl(plainConnection(connection.value));
  if (!/^https?:\/\//i.test(base) || /\.invalid(?::\d+)?(?:\/|$)/i.test(base)) return null;
  return `${base.replace(/\/+$/, "")}/${AUTOCORRECT_HOST_PAGE_PATH}`;
}

/** A server too old for the page answers with the app itself, which must not boot hidden. */
async function servesHostPage(url: string, signal: AbortSignal): Promise<boolean> {
  try {
    // oxlint-disable-next-line t3code/no-plaintext-environment-io -- Unauthenticated static web-bundle page, the same file the WebView loads next.
    const response = await fetch(url, { signal });
    return response.ok && (await response.text()).includes(AUTOCORRECT_HOST_PAGE_MARKER);
  } catch {
    return false;
  }
}

export function ComposerAutocorrectHost() {
  const preferences = useAtomValue(mobilePreferencesAtom);
  const enabled =
    Platform.OS === "ios" &&
    AsyncResult.isSuccess(preferences) &&
    preferences.value.composerAutocorrectEnabled !== false;
  const wanted = useSyncExternalStore(
    composerAutocorrectHost.subscribe,
    composerAutocorrectHost.getWanted,
  );
  if (!enabled || wanted === null) return null;
  return <HostChooser wanted={wanted as EnvironmentId} />;
}

interface HostChoice {
  readonly environmentId: EnvironmentId;
  readonly url: string;
}

function HostChooser(props: { readonly wanted: EnvironmentId }) {
  const [remembered] = useState(readRememberedEnvironment);
  const rememberedUrl = autocorrectHostPageUrl(usePreparedConnection(remembered));
  const wantedUrl = autocorrectHostPageUrl(usePreparedConnection(props.wanted));
  const [graceOver, setGraceOver] = useState(remembered === null || remembered === props.wanted);
  const [failed, setFailed] = useState<ReadonlySet<string>>(() => new Set());
  const [host, setHost] = useState<HostChoice | null>(null);

  useEffect(() => {
    if (graceOver) return;
    const timer = setTimeout(() => setGraceOver(true), REMEMBERED_GRACE_MS);
    return () => clearTimeout(timer);
  }, [graceOver]);

  // A failed origin gets another try later: its server may have been asleep or mid-update.
  useEffect(() => {
    if (failed.size === 0) return;
    const timer = setTimeout(() => setFailed(new Set()), RETRY_FAILED_AFTER_MS);
    return () => clearTimeout(timer);
  }, [failed]);

  const candidate: HostChoice | null =
    host !== null
      ? null
      : remembered !== null && rememberedUrl !== null && !failed.has(rememberedUrl)
        ? { environmentId: remembered, url: rememberedUrl }
        : graceOver && wantedUrl !== null && !failed.has(wantedUrl)
          ? { environmentId: props.wanted, url: wantedUrl }
          : null;
  const candidateUrl = candidate?.url ?? null;
  const candidateEnvironment = candidate?.environmentId ?? null;

  useEffect(() => {
    if (candidateUrl === null || candidateEnvironment === null) return;
    const controller = new AbortController();
    void servesHostPage(candidateUrl, controller.signal).then((served) => {
      if (controller.signal.aborted) return;
      if (served) setHost({ environmentId: candidateEnvironment, url: candidateUrl });
      else setFailed((previous) => new Set(previous).add(candidateUrl));
    });
    return () => controller.abort();
  }, [candidateUrl, candidateEnvironment]);

  if (host === null) return null;
  return (
    <HostWebView
      key={host.url}
      url={host.url}
      onReady={() => rememberEnvironment(host.environmentId)}
      onFailed={() => {
        setFailed((previous) => new Set(previous).add(host.url));
        setHost(null);
      }}
    />
  );
}

function HostWebView(props: {
  readonly url: string;
  readonly onReady: () => void;
  readonly onFailed: () => void;
}) {
  const webView = useRef<WebView<object>>(null);
  const restarts = useRef(0);
  useEffect(() => () => composerAutocorrectHost.detach(), []);

  const fail = () => {
    composerAutocorrectHost.detach();
    props.onFailed();
  };

  return (
    <View
      pointerEvents="none"
      style={styles.hidden}
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
    >
      <WebView<object>
        ref={webView}
        source={{ uri: props.url }}
        {...buildAutocorrectHostWebViewSecurityProps({
          hostPageUrl: props.url,
          onLeftHostPage: fail,
        })}
        style={styles.page}
        webviewDebuggingEnabled={__DEV__}
        onMessage={(event) => {
          // Only the host page's own document may answer; a frame from elsewhere is ignored.
          if (!isAutocorrectHostPageUrl(event.nativeEvent.url, props.url)) return;
          const data = event.nativeEvent.data;
          let message: AutocorrectHostEvent;
          try {
            message = JSON.parse(data) as AutocorrectHostEvent;
          } catch {
            return;
          }
          if (message.type === "ready") {
            composerAutocorrectHost.attach((request) => webView.current?.postMessage(request));
            props.onReady();
          } else if (message.type === "failed") {
            fail();
          } else {
            composerAutocorrectHost.receive(data);
          }
        }}
        // iOS reclaims a background page's process under memory pressure; the model reloads
        // from its cache.
        onContentProcessDidTerminate={() => {
          composerAutocorrectHost.detach();
          if (restarts.current++ < 2) webView.current?.reload();
          else fail();
        }}
        onError={fail}
        onHttpError={fail}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  hidden: { position: "absolute", top: 0, left: 0, width: 1, height: 1, opacity: 0 },
  page: { width: 1, height: 1, backgroundColor: "transparent" },
});
