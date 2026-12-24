import { DEFAULT_HOSTED_APP_URL } from "@t3tools/shared/connectAuth";

import { getPairingServerKeyFromUrl, normalizeHostedPairingHost } from "@t3tools/shared/remote";

import { getPairingTokenFromUrl, setPairingTokenOnUrl } from "./pairingUrl";

export type HostedPairingHostError = "credentials" | "insecure" | "invalid";

export interface HostedPairingRequest {
  /** Normalized origin (`scheme://host[:port]`), or empty when `hostError` is set. */
  readonly host: string;
  readonly token: string;
  readonly label: string;
  /** The link's host was refused (userinfo, non-HTTPS public address, or malformed). */
  readonly hostError?: HostedPairingHostError;
  /** The server's end-to-end key the link carries (`sk`). */
  readonly serverKey?: string;
  /** The link carries a key that is not usable: it must fail, never pair without the key. */
  readonly serverKeyDamaged?: true;
}

export type HostedAppChannel = "latest" | "nightly";

/** The hosted app origin shared links point at. */
export function configuredHostedAppUrl(): string {
  return import.meta.env.VITE_HOSTED_APP_URL?.trim() || DEFAULT_HOSTED_APP_URL;
}

function configuredBackendUrl(): string {
  return import.meta.env.VITE_HTTP_URL?.trim() || import.meta.env.VITE_WS_URL?.trim() || "";
}

function configuredHostedAppChannel(): HostedAppChannel | null {
  const channel = import.meta.env.VITE_HOSTED_APP_CHANNEL?.trim().toLowerCase();
  return channel === "latest" || channel === "nightly" ? channel : null;
}

function originFromUrl(value: string): string | null {
  try {
    return new URL(value).origin;
  } catch {
    return null;
  }
}

export function isHostedStaticApp(url?: URL): boolean {
  if (configuredBackendUrl()) {
    return false;
  }

  if (configuredHostedAppChannel()) {
    return true;
  }

  // No window, or a window without a location (tests, static render), means
  // no origin to be hosted at.
  if (url === undefined && (typeof window === "undefined" || window.location === undefined)) {
    return false;
  }

  const hostedOrigin = originFromUrl(configuredHostedAppUrl());
  return hostedOrigin !== null && (url ?? new URL(window.location.href)).origin === hostedOrigin;
}

export function readHostedPairingRequest(
  url: URL = new URL(window.location.href),
): HostedPairingRequest | null {
  const rawHost = url.searchParams.get("host")?.trim() ?? "";
  const token = getPairingTokenFromUrl(url)?.trim() ?? "";
  const label = url.searchParams.get("label")?.trim() ?? "";
  let serverKey: string | undefined;
  let serverKeyDamaged = false;
  try {
    serverKey = getPairingServerKeyFromUrl(url);
  } catch {
    serverKeyDamaged = true;
  }

  if (!rawHost || !token) {
    return null;
  }

  const normalized = normalizeHostedPairingHost(rawHost);
  if (!normalized.ok) {
    return {
      host: "",
      token,
      label,
      hostError: normalized.reason,
      ...(serverKeyDamaged ? { serverKeyDamaged: true as const } : {}),
    } satisfies HostedPairingRequest;
  }

  return {
    host: normalized.origin,
    token,
    label,
    ...(serverKey === undefined ? {} : { serverKey }),
    ...(serverKeyDamaged ? { serverKeyDamaged: true as const } : {}),
  } satisfies HostedPairingRequest;
}

let openedRequest: HostedPairingRequest | null = null;

/**
 * The pairing link this page was opened with. Its token leaves the address at once, which makes
 * the router look again while the page still asks, so the link is remembered here until used,
 * refused, or cancelled.
 */
export function openedHostedPairingRequest(
  url: URL = new URL(window.location.href),
): HostedPairingRequest | null {
  openedRequest = readHostedPairingRequest(url) ?? openedRequest;
  return openedRequest;
}

/** Clears the kept hosted pairing request once it has been used, refused, or cancelled. */
export function clearOpenedHostedPairingRequest(): void {
  openedRequest = null;
}

export function buildHostedPairingUrl(input: {
  readonly host: string;
  readonly token: string;
  readonly label?: string | null;
  readonly serverKey?: string;
}): string {
  const url = new URL("/pair", configuredHostedAppUrl());
  url.searchParams.set("host", input.host);

  const label = input.label?.trim();
  if (label) {
    url.searchParams.set("label", label);
  }

  return setPairingTokenOnUrl(url, input.token, input.serverKey).toString();
}

export function buildHostedChannelSelectionUrl(input: {
  readonly channel: HostedAppChannel;
}): string {
  const url = new URL("/__t3code/channel", configuredHostedAppUrl());
  url.searchParams.set("channel", input.channel);
  return url.toString();
}
