import { isLoopbackHostname } from "~/environments/primary";
import { buildHostedPairingUrl } from "../../hostedPairing";
import { setPairingTokenOnUrl } from "../../pairingUrl";

// `serverKey`: the server's end-to-end key from the credential's creation, which the pairing
// device checks its first encrypted connection against (`sk`).

export function resolveDesktopPairingUrl(
  endpointUrl: string,
  credential: string,
  serverKey?: string,
): string {
  const url = new URL(endpointUrl);
  url.pathname = "/pair";
  return setPairingTokenOnUrl(url, credential, serverKey).toString();
}

export function resolveHostedPairingUrl(
  endpointUrl: string,
  credential: string,
  serverKey?: string,
): string | null {
  const url = new URL(endpointUrl);
  if (url.protocol !== "https:") {
    return null;
  }

  return buildHostedPairingUrl({
    host: endpointUrl,
    token: credential,
    ...(serverKey === undefined ? {} : { serverKey }),
  });
}

export function resolveCurrentOriginPairingUrl(
  credential: string,
  serverKey?: string,
  currentHref: string = window.location.href,
): string | null {
  const url = new URL("/pair", currentHref);
  // The packaged desktop window loads from t3code://app, which no other device can open.
  if ((url.protocol !== "http:" && url.protocol !== "https:") || isLoopbackHostname(url.hostname)) {
    return null;
  }
  return setPairingTokenOnUrl(url, credential, serverKey).toString();
}
