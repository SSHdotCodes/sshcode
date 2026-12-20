/**
 * Whether `candidateUrl` is the autocorrect host page itself: the same origin and path, with no
 * embedded credentials. Compared as parsed addresses, so a look-alike that only shares a prefix
 * (`host:37731`, `host:3773@elsewhere`) does not pass.
 */
export function isAutocorrectHostPageUrl(
  candidateUrl: string | undefined,
  hostPageUrl: string,
): boolean {
  if (!candidateUrl) return false;
  try {
    const candidate = new URL(candidateUrl);
    const hostPage = new URL(hostPageUrl);
    return (
      (candidate.protocol === "http:" || candidate.protocol === "https:") &&
      candidate.origin === hostPage.origin &&
      candidate.pathname === hostPage.pathname &&
      candidate.username === "" &&
      candidate.password === ""
    );
  } catch {
    return false;
  }
}

export interface AutocorrectHostNavigationRequest {
  readonly url: string;
  readonly isTopFrame?: boolean;
}

/**
 * Props that keep the hidden host WebView on its one page, as the stream WebViews are kept on
 * theirs (see lib/streamWebViewSecurity).
 *
 * - `originWhitelist` stays `["*"]`: react-native-webview matches it as a prefix and hands any
 *   address outside it to another app, so every navigation is decided here instead and a
 *   refused one goes nowhere.
 * - The page keeps its storage (no `incognito`): the downloaded model lives there.
 */
export function buildAutocorrectHostWebViewSecurityProps(input: {
  readonly hostPageUrl: string;
  /** The page itself tried to leave, so it will not answer; frames inside it are just refused. */
  readonly onLeftHostPage: () => void;
}) {
  return {
    originWhitelist: ["*"] as string[],
    mixedContentMode: "never" as const,
    allowFileAccess: false,
    allowFileAccessFromFileURLs: false,
    allowUniversalAccessFromFileURLs: false,
    javaScriptCanOpenWindowsAutomatically: false,
    setSupportMultipleWindows: false,
    allowsLinkPreview: false,
    dataDetectorTypes: "none" as const,
    onOpenWindow: () => {},
    onShouldStartLoadWithRequest: (request: AutocorrectHostNavigationRequest) => {
      if (isAutocorrectHostPageUrl(request.url, input.hostPageUrl)) return true;
      if (request.isTopFrame !== false) input.onLeftHostPage();
      return false;
    },
  };
}
