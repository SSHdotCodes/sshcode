/**
 * E17 ("Public build choice"): strict owner build vs explicit per-server plaintext escape
 * for the public open-source build (§13.3, A-E17).
 *
 * Dark by default: `DEFAULT_E2E_BUILD_POLICY` is `"strict"` (owner build).
 */
import { normalizeHostname } from "../../hostClassification.ts";
import { resolveOwnerE2eRoute } from "./protocol.ts";
import type { E2eOutcome } from "./socket.ts";
import type { ClientTrustStore, PlaintextChoice } from "./trustStore.ts";

/** Selects strict (owner) vs explicit per-server plaintext choice (public OSS build, §13.3). */
export type E2eClientBuildPolicy = "strict" | "public";

/** Build constant selecting strict owner behavior by default. */
export const DEFAULT_E2E_BUILD_POLICY: E2eClientBuildPolicy = "strict";

export type ClientRouteKind = "direct" | "relay" | "ssh";

export interface PlaintextOffer {
  readonly kind: "older-server" | "insecure-same-origin";
  readonly host: string;
  readonly hostPort: string;
  readonly message: string;
  readonly actionLabel: "Connect without encryption";
}

export interface PlaintextConnectionLabels {
  readonly header: "Not encrypted";
  readonly details: "Not encrypted";
  readonly environmentList: "Not encrypted";
  readonly stopAction: "Stop connecting without encryption";
}

export type ClientTransportPolicyDecision =
  | { readonly kind: "loopback" }
  | { readonly kind: "encrypted" }
  | {
      readonly kind: "plaintext-chosen";
      readonly hostPort: string;
      readonly chosenAt: string;
      readonly labels: PlaintextConnectionLabels;
    }
  | {
      readonly kind: "offer-plaintext";
      readonly offer: PlaintextOffer;
    };

function effectivePort(url: URL): string {
  if (url.port) return url.port;
  return url.protocol === "https:" || url.protocol === "wss:" ? "443" : "80";
}

/**
 * Canonical `hostname:port` for host-binding a stored plaintext choice (A-E17.2).
 * Rejects non-HTTP(S)/WS(S) URLs and credentials in URLs.
 */
export function canonicalHostPort(address: string): string {
  const url = new URL(address);
  if (!["http:", "https:", "ws:", "wss:"].includes(url.protocol) || url.username || url.password) {
    throw new Error("Invalid E2E route");
  }
  const hostname = normalizeHostname(url.hostname);
  const formattedHost = hostname.includes(":") ? `[${hostname}]` : hostname;
  return `${formattedHost}:${effectivePort(url)}`;
}

/**
 * Whether `address` targets the exact same HTTP(S) origin (scheme, host, and port) as the
 * running page (A-E17.1: LAN plain-HTTP page connecting to its own same-origin server).
 */
export function isSameOriginAddress(address: string, pageOrigin: string): boolean {
  try {
    const target = new URL(address);
    const origin = new URL(pageOrigin);
    if (
      !["http:", "https:"].includes(target.protocol) ||
      !["http:", "https:"].includes(origin.protocol) ||
      target.username ||
      target.password ||
      origin.username ||
      origin.password
    ) {
      return false;
    }
    return (
      target.protocol === origin.protocol &&
      normalizeHostname(target.hostname) === normalizeHostname(origin.hostname) &&
      effectivePort(target) === effectivePort(origin)
    );
  } catch {
    return false;
  }
}

const ACTIVE_PLAINTEXT_LABELS: PlaintextConnectionLabels = {
  header: "Not encrypted",
  details: "Not encrypted",
  environmentList: "Not encrypted",
  stopAction: "Stop connecting without encryption",
};

/** Labels shown in the header, connection details, and environment list while plaintext is chosen (§13.3). */
export function plaintextConnectionLabels(active: boolean): PlaintextConnectionLabels | null {
  return active ? ACTIVE_PLAINTEXT_LABELS : null;
}

/**
 * Whether a stored plaintext choice applies to the current route (A-E17.2).
 * Never applies in the strict owner build, never applies when pinned, never applies to a
 * T3 Connect relay route, and requires an exact host+port match.
 */
export function matchesPlaintextChoice(input: {
  readonly buildPolicy: E2eClientBuildPolicy;
  readonly routeKind: ClientRouteKind;
  readonly address: string;
  readonly hasPin: boolean;
  readonly choice: PlaintextChoice | undefined;
}): boolean {
  if (
    input.buildPolicy !== "public" ||
    input.hasPin ||
    input.routeKind !== "direct" ||
    !input.choice
  ) {
    return false;
  }
  try {
    if (resolveOwnerE2eRoute(input.address).kind !== "encrypted") return false;
    return canonicalHostPort(input.address) === input.choice.hostPort;
  } catch {
    return false;
  }
}

/**
 * Evaluates whether the client may show the explicit per-server plaintext offer (§13.3, A-E17).
 * Returns null in the owner build, for any pinned environment, for T3 Connect routes, or for
 * any failure other than unreachable `/api/e2e/ws` or same-origin insecure HTTP context.
 */
export function evaluatePlaintextOffer(input: {
  readonly buildPolicy: E2eClientBuildPolicy;
  readonly routeKind: ClientRouteKind;
  readonly address: string;
  readonly hasPin: boolean;
  readonly outcome: E2eOutcome;
  readonly pageOrigin?: string | undefined;
}): PlaintextOffer | null {
  if (input.buildPolicy !== "public" || input.hasPin || input.routeKind !== "direct") {
    return null;
  }
  let host: string;
  let hostPort: string;
  try {
    if (resolveOwnerE2eRoute(input.address).kind !== "encrypted") return null;
    const url = new URL(input.address);
    host = url.host;
    hostPort = canonicalHostPort(input.address);
  } catch {
    return null;
  }

  if (input.outcome.state === "transient" && input.outcome.reason === "unreachable") {
    return {
      kind: "older-server",
      host,
      hostPort,
      message: `${host} can't make an encrypted connection. It may be an older server.`,
      actionLabel: "Connect without encryption",
    };
  }

  if (
    input.outcome.state === "blocked" &&
    input.outcome.reason === "insecure-context" &&
    input.pageOrigin !== undefined &&
    isSameOriginAddress(input.address, input.pageOrigin)
  ) {
    return {
      kind: "insecure-same-origin",
      host,
      hostPort,
      message: `${host} can't make an encrypted connection from this page. Connect without encryption?`,
      actionLabel: "Connect without encryption",
    };
  }

  return null;
}

/**
 * Decides the transport policy for an environment route from the E2E trust store alone
 * (never from catalog, server descriptors, or relay input).
 */
export async function resolveClientTransportPolicy(input: {
  readonly buildPolicy: E2eClientBuildPolicy;
  readonly trust: ClientTrustStore;
  readonly environmentId: string;
  readonly routeKind: ClientRouteKind;
  readonly address: string;
  readonly hasSecureCrypto: boolean;
  readonly pageOrigin?: string | undefined;
}): Promise<ClientTransportPolicyDecision> {
  if (input.routeKind === "ssh") return { kind: "loopback" };
  let route: ReturnType<typeof resolveOwnerE2eRoute>;
  try {
    route = resolveOwnerE2eRoute(input.address);
  } catch {
    return { kind: "encrypted" };
  }
  if (route.kind === "loopback") return { kind: "loopback" };

  const pin = await input.trust.readPin(input.environmentId);
  if (pin !== undefined) return { kind: "encrypted" };

  if (input.buildPolicy === "public" && input.routeKind === "direct") {
    const choice = await input.trust.readPlaintextChoice(input.environmentId);
    if (
      matchesPlaintextChoice({
        buildPolicy: input.buildPolicy,
        routeKind: input.routeKind,
        address: input.address,
        hasPin: false,
        choice,
      }) &&
      choice
    ) {
      return {
        kind: "plaintext-chosen",
        hostPort: choice.hostPort,
        chosenAt: choice.chosenAt,
        labels: ACTIVE_PLAINTEXT_LABELS,
      };
    }

    if (!input.hasSecureCrypto) {
      const offer = evaluatePlaintextOffer({
        buildPolicy: input.buildPolicy,
        routeKind: input.routeKind,
        address: input.address,
        hasPin: false,
        outcome: { state: "blocked", reason: "insecure-context" },
        pageOrigin: input.pageOrigin,
      });
      if (offer) return { kind: "offer-plaintext", offer };
    }
  }

  return { kind: "encrypted" };
}

/**
 * Persists an explicit user plaintext choice in the E2E trust store (`t3code.e2e.plain.<id>`).
 * Refuses strict builds, non-user triggers, T3 Connect routes, loopback routes, and pinned environments.
 */
export async function acceptPlaintextChoice(input: {
  readonly buildPolicy: E2eClientBuildPolicy;
  readonly trust: ClientTrustStore;
  readonly environmentId: string;
  readonly routeKind: ClientRouteKind;
  readonly address: string;
  readonly chosenAt: string;
  readonly trigger: "user-tap";
}): Promise<PlaintextChoice> {
  if (input.buildPolicy !== "public") {
    throw new Error("Plaintext connections are disabled in this build.");
  }
  if (input.trigger !== "user-tap") {
    throw new Error("Plaintext connection choice requires explicit user confirmation.");
  }
  if (input.routeKind !== "direct") {
    throw new Error("Plaintext connection choice cannot apply to a relay or SSH route.");
  }
  if (resolveOwnerE2eRoute(input.address).kind !== "encrypted") {
    throw new Error("Plaintext connection choice applies only to non-loopback routes.");
  }
  const choice: PlaintextChoice = {
    v: 1,
    hostPort: canonicalHostPort(input.address),
    chosenAt: input.chosenAt,
  };
  await input.trust.setPlaintextChoice(input.environmentId, choice);
  return choice;
}

/** Reverse state ("Stop connecting without encryption", §13.3): removes the stored plaintext choice. */
export async function stopPlaintextChoice(input: {
  readonly trust: ClientTrustStore;
  readonly environmentId: string;
}): Promise<void> {
  await input.trust.clearPlaintextChoice(input.environmentId);
}
