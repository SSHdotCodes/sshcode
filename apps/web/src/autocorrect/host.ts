import { getAutocorrectEngine } from "./index.ts";
import { startAutocorrectHost } from "./hostBridge.ts";

/** Entry of autocorrect-host.html, which the phone runs in a hidden WebView. */

interface ReactNativeWebViewBridge {
  readonly postMessage: (message: string) => void;
}

const bridge = (window as { ReactNativeWebView?: ReactNativeWebViewBridge }).ReactNativeWebView;

// Persistent storage keeps the ~200 MB model out of WebKit's eviction under disk pressure.
void navigator.storage?.persist?.().catch(() => false);

startAutocorrectHost(
  {
    // oxlint-disable-next-line unicorn/require-post-message-target-origin -- react-native-webview's bridge takes only the message.
    post: (message) => bridge?.postMessage(JSON.stringify(message)),
    listen: (handler) => window.addEventListener("message", (event) => handler(event.data)),
  },
  getAutocorrectEngine,
);
