import {
  isLocalLoopbackHost,
  isPrivateNetworkHost,
  isSharedAddressSpaceHost,
  isTailnetHost,
  normalizeHostname,
} from "@t3tools/shared/hostClassification";
import type { DesktopSshEnvironmentTarget } from "@t3tools/contracts";
import * as Option from "effect/Option";

import {
  BearerConnectionProfile,
  type ConnectionCatalogEntry,
  type ConnectionRoute,
} from "./catalog.ts";
import { BearerConnectionTarget, type ConnectionTarget } from "./model.ts";

/**
 * A saved environment can hold several routes: T3 Connect, direct URLs (LAN,
 * tailnet, other VPNs, public), and SSH. The client connects over the first route in
 * preference order that answers as the expected environment, and moves back
 * to a better one when it becomes reachable again.
 */

export type ConnectionRouteKind =
  | "relay"
  | "loopback"
  | "lan"
  | "tailnet"
  | "vpn"
  | "public"
  | "ssh";

/** An environment has at most one T3 Connect route, so it needs no per-route id. */
export const RELAY_ROUTE_ID = "relay";

export function connectionRouteId(target: ConnectionTarget): string {
  switch (target._tag) {
    case "PrimaryConnectionTarget":
      return "primary";
    case "RelayConnectionTarget":
      return RELAY_ROUTE_ID;
    case "BearerConnectionTarget":
    case "SshConnectionTarget":
      return target.connectionId;
  }
}

/** Every route of an entry, preferred first. */
export function connectionRoutes(entry: ConnectionCatalogEntry): ReadonlyArray<ConnectionRoute> {
  return [{ target: entry.target, profile: entry.profile }, ...(entry.alternateRoutes ?? [])];
}

/** Builds an entry whose preferred route is the first of `routes`, which must not be empty. */
export function entryWithRoutes(
  entry: ConnectionCatalogEntry,
  routes: ReadonlyArray<ConnectionRoute>,
): ConnectionCatalogEntry {
  const [first, ...rest] = routes;
  if (first === undefined) {
    throw new Error("A saved environment needs at least one route.");
  }
  const { alternateRoutes: _previous, ...base } = entry;
  return {
    ...base,
    target: first.target,
    profile: first.profile,
    ...(rest.length === 0 ? {} : { alternateRoutes: rest }),
  };
}

/** The entry a single route connects with. */
export function routeEntry(
  entry: ConnectionCatalogEntry,
  route: ConnectionRoute,
): ConnectionCatalogEntry {
  return entryWithRoutes(entry, [route]);
}

/** The base URL of a direct route, or null for T3 Connect and SSH. */
export function routeHttpBaseUrl(route: ConnectionRoute): string | null {
  if (route.target._tag === "PrimaryConnectionTarget") return route.target.httpBaseUrl;
  const profile = Option.getOrNull(route.profile);
  return profile?._tag === "BearerConnectionProfile" ? profile.httpBaseUrl : null;
}

/**
 * Whether an address proves its host across network changes (TLS or loopback),
 * so sending credentials on an upgrade before reading `/.well-known/t3/environment`
 * is safe. Plain non-loopback `http:`/`ws:` must always verify the descriptor first.
 */
export function addressKeepsItsHost(httpOrWsUrl: string): boolean {
  try {
    const url = new URL(httpOrWsUrl);
    if (url.protocol === "https:" || url.protocol === "wss:") return true;
    if (url.protocol === "http:" || url.protocol === "ws:") {
      return isLocalLoopbackHost(url.hostname);
    }
    return false;
  } catch {
    return false;
  }
}

/** Whether a route starts on this computer itself, like an SSH tunnel's: asking it costs no network. */
export function routeIsOnThisComputer(route: ConnectionRoute): boolean {
  const host = normalizeHostname(routeHostname(route) ?? "");
  return isLocalLoopbackHost(host) || host.endsWith(".localhost");
}

/** Whether a route identifies its host across network changes (TLS, loopback, relay, or SSH). */
export function routeKeepsItsHost(route: ConnectionRoute): boolean {
  if (
    route.target._tag === "RelayConnectionTarget" ||
    route.target._tag === "SshConnectionTarget"
  ) {
    return true;
  }
  const httpBaseUrl = routeHttpBaseUrl(route);
  return httpBaseUrl !== null && addressKeepsItsHost(httpBaseUrl);
}

/**
 * Whether a URL uses TLS (`https:`/`wss:`) with a non-loopback DNS hostname
 * (never an IP literal, never loopback, never plain `http:`/`ws:`).
 * Only such addresses authenticate the host by TLS certificate name before
 * reading `/.well-known/t3/environment`; loopback ports can be reused by SSH
 * tunnels or sandboxes, and IP literals/plain HTTP must verify the descriptor first.
 */
export function addressAuthenticatesByTlsDnsName(httpOrWsUrl: string): boolean {
  try {
    const url = new URL(httpOrWsUrl);
    if (url.protocol !== "https:" && url.protocol !== "wss:") return false;
    const host = normalizeHostname(url.hostname);
    if (!host || isLocalLoopbackHost(host) || host.endsWith(".localhost")) return false;
    // Reject IPv6 literals (contain ":") and IPv4 / numeric literals (URL canonicalizes
    // legacy decimal/hex/octal IPv4 forms to dotted-quad decimal).
    if (host.includes(":") || /^\d+(?:\.\d+)*$/u.test(host)) return false;
    return true;
  } catch {
    return false;
  }
}

/** Whether a direct route authenticates its host by TLS DNS name. */
export function routeAuthenticatesByTlsDnsName(route: ConnectionRoute): boolean {
  const httpBaseUrl = routeHttpBaseUrl(route);
  return httpBaseUrl !== null && addressAuthenticatesByTlsDnsName(httpBaseUrl);
}

function routeHostname(route: ConnectionRoute): string | null {
  const httpBaseUrl = routeHttpBaseUrl(route);
  if (httpBaseUrl === null) return null;
  try {
    return new URL(httpBaseUrl).hostname;
  } catch {
    return null;
  }
}

export function connectionRouteKind(route: ConnectionRoute): ConnectionRouteKind {
  switch (route.target._tag) {
    case "RelayConnectionTarget":
      return "relay";
    case "SshConnectionTarget":
      return "ssh";
    case "PrimaryConnectionTarget":
    case "BearerConnectionTarget": {
      const hostname = routeHostname(route);
      if (hostname === null) return "public";
      if (isLocalLoopbackHost(hostname)) return "loopback";
      if (isTailnetHost(hostname)) return "tailnet";
      if (isSharedAddressSpaceHost(hostname)) return "vpn";
      return isPrivateNetworkHost(hostname) ? "lan" : "public";
    }
  }
}

const ROUTE_KIND_RANK: Record<ConnectionRouteKind, number> = {
  loopback: 0,
  lan: 1,
  tailnet: 2,
  vpn: 2,
  public: 3,
  ssh: 4,
  relay: 5,
};

/**
 * Where a newly added route goes: after every saved route of the same or a
 * faster kind, so LAN lands ahead of tailnet and both ahead of T3 Connect.
 * Pairing can put a route ahead of its own kind to use the fresh credential.
 * Users can reorder afterwards; this only picks a sensible starting point.
 */
export function insertRoute(
  routes: ReadonlyArray<ConnectionRoute>,
  route: ConnectionRoute,
  { aheadOfSameKind = false }: { readonly aheadOfSameKind?: boolean } = {},
): ReadonlyArray<ConnectionRoute> {
  const kind = connectionRouteKind(route);
  const rank = ROUTE_KIND_RANK[kind];
  const index = routes.findIndex((existing) => {
    const existingKind = connectionRouteKind(existing);
    return ROUTE_KIND_RANK[existingKind] > rank || (aheadOfSameKind && existingKind === kind);
  });
  return index === -1
    ? [...routes, route]
    : [...routes.slice(0, index), route, ...routes.slice(index)];
}

/**
 * Replaces the route with the same id in place, or inserts it by kind. A route saved again may
 * carry a new name for the computer, which learned routes, often listed first, take over.
 */
export function upsertRoute(
  routes: ReadonlyArray<ConnectionRoute>,
  route: ConnectionRoute,
): ReadonlyArray<ConnectionRoute> {
  const id = connectionRouteId(route.target);
  return routes.some((existing) => connectionRouteId(existing.target) === id)
    ? routes.map((existing) => {
        if (connectionRouteId(existing.target) === id) return route;
        return isLearned(existing) && existing.target._tag === "BearerConnectionTarget"
          ? {
              ...existing,
              target: new BearerConnectionTarget({
                ...existing.target,
                label: route.target.label,
              }),
            }
          : existing;
      })
    : // Prefer a newly paired address over saved routes of its kind so the
      // next connection uses its fresh credential.
      insertRoute(routes, route, { aheadOfSameKind: true });
}

/**
 * A saved route that reaches the same address as `route`: the same bearer
 * URL, or the same SSH target (alias, host, user, and port, as desktop keys
 * its tunnels). Registering it again replaces that route, even when it was
 * saved under another id.
 */
export function findRouteToSameAddress(
  routes: ReadonlyArray<ConnectionRoute>,
  route: ConnectionRoute,
): ConnectionRoute | undefined {
  const key = routeAddressKey(route);
  return key === null ? undefined : routes.find((existing) => routeAddressKey(existing) === key);
}

function routeAddressKey(route: ConnectionRoute): string | null {
  const profile = Option.getOrNull(route.profile);
  switch (profile?._tag) {
    case "BearerConnectionProfile":
      return `bearer:${profile.httpBaseUrl.replace(/\/+$/, "")}`;
    case "SshConnectionProfile":
      return `ssh:${sshTargetKey(profile.target)}`;
    default:
      return null;
  }
}

/** Short user-facing route description: "LAN", "Tailscale", "VPN", "T3 Connect", a URL, or an SSH host. */
export function connectionRouteLabel(route: ConnectionRoute): string {
  switch (connectionRouteKind(route)) {
    case "relay":
      return "T3 Connect";
    case "loopback":
      return "This device";
    case "lan":
      return "LAN";
    case "tailnet":
      return "Tailscale";
    case "vpn": {
      // A shared address the server found on its Tailscale interface. Only the label says so.
      const profile = Option.getOrNull(route.profile);
      return profile?._tag === "BearerConnectionProfile" && profile.network === "tailscale"
        ? "Tailscale"
        : "VPN";
    }
    case "ssh": {
      const profile = Option.getOrNull(route.profile);
      return profile?._tag === "SshConnectionProfile"
        ? `SSH ${profile.target.username ? `${profile.target.username}@` : ""}${profile.target.hostname}`
        : "SSH";
    }
    case "public":
      return routeHostname(route) ?? "Remote link";
  }
}

/** The address shown under a route, or null for T3 Connect. */
export function connectionRouteAddress(route: ConnectionRoute): string | null {
  if (route.target._tag === "SshConnectionTarget") {
    const profile = Option.getOrNull(route.profile);
    return profile?._tag === "SshConnectionProfile" ? profile.target.alias : null;
  }
  return routeHttpBaseUrl(route);
}

/** The direct route a computer's form shows and edits: one the user saved, never a learned one. */
export function editableRoute(entry: ConnectionCatalogEntry): ConnectionRoute | undefined {
  return connectionRoutes(entry).find(
    (route) => route.target._tag === "BearerConnectionTarget" && !isLearned(route),
  );
}

/** Whether the environment can be reached through T3 Connect. */
/** Learned routes alone must not make relay environments manually retryable. */
export const hasSavedBearerRoute = (entry: ConnectionCatalogEntry) =>
  connectionRoutes(entry).some(
    (route) => !isLearned(route) && route.target._tag === "BearerConnectionTarget",
  );

export function hasRelayRoute(
  entry: Pick<ConnectionCatalogEntry, "target" | "alternateRoutes">,
): boolean {
  return [entry.target, ...(entry.alternateRoutes ?? []).map((route) => route.target)].some(
    (target) => target._tag === "RelayConnectionTarget",
  );
}

/**
 * The routes after the server reports where it listens. Each newly reported
 * address becomes a learned route that authenticates the same way as the route
 * in use: the paired token for a bearer route, the T3 Connect credential for
 * relay. A learned route the server still reports keeps its place, so the
 * user's order holds; one it no longer reports is dropped, so a changed LAN
 * address replaces the old one. Routes the user saved are never removed or
 * moved, and an address already saved is not learned twice. Only addresses a
 * server advertises are learned (`isAdvertisedDirectHost`), and a route's kind
 * comes from its address, never from the kind the config claims. A `.ts.net`
 * name is learned only on a session the LAN cannot change (`secure`); other
 * sessions leave learned `.ts.net` routes as they are.
 */
export function mergeLearnedRoutes(input: {
  readonly entry: ConnectionCatalogEntry;
  readonly activeRoute: ConnectionRoute;
  readonly reported: ReadonlyArray<ReportedEndpoint>;
  /** Plain HTTP routes are unusable from an HTTPS page (mixed content). */
  readonly allowInsecure: boolean;
  /** Whether the session is end-to-end encrypted. */
  readonly encrypted?: boolean;
}): ReadonlyArray<ConnectionRoute> | null {
  const { entry } = input;
  const active = input.activeRoute.target;
  // A config another host on the LAN could not have changed: encrypted, or over HTTPS or
  // loopback. Only such a config may name a `.ts.net` host, which Tailscale Funnel can make
  // reachable from the internet with a valid certificate.
  const activeUrl = routeHttpBaseUrl(input.activeRoute);
  const secure = input.encrypted === true || (activeUrl !== null && addressKeepsItsHost(activeUrl));
  const saved = connectionRoutes(entry);
  // The primary and SSH routes have no credential a learned route could reuse.
  if (active._tag !== "RelayConnectionTarget" && active._tag !== "BearerConnectionTarget") {
    return null;
  }
  // A route learned over another learned route inherits what that one uses:
  // the T3 Connect credential, or the paired token it borrows.
  const activeProfile = Option.getOrNull(input.activeRoute.profile);
  const authorization =
    active._tag === "RelayConnectionTarget" ||
    (activeProfile?._tag === "BearerConnectionProfile" &&
      activeProfile.authorization === "t3-connect")
      ? ("t3-connect" as const)
      : undefined;
  const sharedCredential =
    authorization === undefined && active._tag === "BearerConnectionTarget"
      ? credentialConnectionId(active.connectionId)
      : undefined;

  // Usable reported addresses, by origin.
  const reported = new Map<string, URL>();
  const tailscaleOrigins = new Set<string>();
  for (const endpoint of input.reported) {
    let url: URL;
    try {
      url = new URL(endpoint.httpBaseUrl);
    } catch {
      continue;
    }
    if (url.protocol !== "http:" && url.protocol !== "https:") continue;
    if (url.protocol === "http:" && !input.allowInsecure) continue;
    if (url.username !== "" || url.password !== "") continue;
    // Loopback names whichever device opens it, and a public host is never advertised. The host
    // as written is checked too: URL parsing reads `012.0.0.1` as 10.0.0.1.
    const writtenHost = /^[a-z][a-z\d+.-]*:\/\/([^/?#:]*)/iu.exec(endpoint.httpBaseUrl)?.[1];
    if (writtenHost === undefined || !isAdvertisedDirectHost(writtenHost)) continue;
    if (!isAdvertisedDirectHost(url.hostname)) continue;
    if (!secure && isTailscaleName(url.hostname)) continue;
    // Off the tailnet, a hostile network can answer the name's DNS and speak plain HTTP.
    if (isTailscaleName(url.hostname) && url.protocol !== "https:") continue;
    reported.set(url.origin, url);
    if (endpoint.kind === "tailnet" && isSharedAddressSpaceHost(url.hostname)) {
      tailscaleOrigins.add(url.origin);
    }
  }
  const normalized = (url: string) => url.replace(/\/+$/, "");
  const known = new Set(
    saved.flatMap((route) => {
      const url = routeHttpBaseUrl(route);
      return url === null || isLearned(route) ? [] : [normalized(url)];
    }),
  );
  const kept = saved.flatMap((route): ReadonlyArray<ConnectionRoute> => {
    const url = routeHttpBaseUrl(route);
    if (!isLearned(route)) {
      return [
        url === null || !reported.has(normalized(url))
          ? route
          : withNetwork(route, tailscaleOrigins.has(normalized(url))),
      ];
    }
    // A session that may not name a `.ts.net` host cannot withdraw one either.
    const hostname = routeHostname(route);
    if (!secure && hostname !== null && isTailscaleName(hostname)) return [route];
    if (url === null || !reported.has(normalized(url)) || known.has(normalized(url))) return [];
    known.add(normalized(url));
    // Only a trusted session's config gets here, so it now vouches for the address.
    return [
      withNetwork(
        route,
        tailscaleOrigins.has(normalized(url)),
        secure ? "secure-session" : "trusted-session",
      ),
    ];
  });
  let next: ReadonlyArray<ConnectionRoute> = kept;
  for (const url of reported.values()) {
    if (known.has(url.origin)) continue;
    const httpBaseUrl = `${url.origin}/`;
    const connectionId = learnedConnectionId(
      entry.target.environmentId,
      url.origin,
      sharedCredential,
    );
    next = insertRoute(next, {
      target: new BearerConnectionTarget({
        environmentId: entry.target.environmentId,
        label: entry.target.label,
        connectionId,
      }),
      profile: Option.some(
        new BearerConnectionProfile({
          connectionId,
          environmentId: entry.target.environmentId,
          label: entry.target.label,
          httpBaseUrl,
          wsBaseUrl: `${url.protocol === "https:" ? "wss:" : "ws:"}//${url.host}/`,
          learned: true,
          learnedOn: secure ? "secure-session" : "trusted-session",
          ...(authorization === undefined ? {} : { authorization }),
          ...(tailscaleOrigins.has(url.origin) ? { network: "tailscale" as const } : {}),
        }),
      ),
    });
  }
  // Compare addresses too: a scheme or port change keeps no id stable.
  const signature = (routes: ReadonlyArray<ConnectionRoute>) =>
    routes
      .map(
        (route) =>
          `${connectionRouteId(route.target)} ${routeHttpBaseUrl(route) ?? ""} ${connectionRouteKind(route)} ${networkOf(route) ?? ""} ${learnedOnOf(route) ?? ""}`,
      )
      .join("\n");
  return signature(saved) === signature(next) ? null : next;
}

/**
 * Whether a reported address is one a server ever advertises (`DirectEndpoints.ts` on the
 * server): a numeric private IPv4 address in canonical form other than loopback, link-local,
 * 0.0.0.0/8 and 198.18.0.0/15, or a Tailscale MagicDNS name with valid labels. A plain-HTTP LAN
 * session carries its config in the clear, so anything else in it, such as a public host, is not
 * learned.
 */
function isAdvertisedDirectHost(hostname: string): boolean {
  // One trailing dot is an absolute name; more are malformed.
  if (hostname.endsWith("..")) return false;
  const host = normalizeHostname(hostname);
  if (isTailscaleName(host)) {
    return /^(?:[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?\.)+ts\.net$/u.test(host);
  }
  // Four decimal octets without leading zeros, which some parsers read as octal.
  return (
    /^(?:0|[1-9]\d{0,2})(?:\.(?:0|[1-9]\d{0,2})){3}$/u.test(host) &&
    !host.startsWith("0.") &&
    !host.startsWith("127.") &&
    !host.startsWith("169.254.") &&
    !/^198\.1[89]\./u.test(host) &&
    isPrivateNetworkHost(host)
  );
}

/**
 * A Tailscale MagicDNS name. For route learning and session trust it is not a private-network
 * host: Tailscale Funnel can serve it to the internet. (`isPrivateNetworkHost` still counts it as
 * private for its other callers.)
 */
function isTailscaleName(hostname: string): boolean {
  return normalizeHostname(hostname).endsWith(".ts.net");
}

/**
 * A direct address the server reports, as `ServerDirectEndpoint`. Its `kind` only labels a
 * 100.64.0.0/10 address "Tailscale".
 */
export interface ReportedEndpoint {
  readonly httpBaseUrl: string;
  readonly kind?: string;
}

/**
 * The direct route with its Tailscale mark set or cleared, and a learned route marked with the
 * session `reportedOn` reported it on, never weakening a "secure-session" mark; the same route
 * when unchanged.
 */
function withNetwork(
  route: ConnectionRoute,
  tailscale: boolean,
  reportedOn?: "trusted-session" | "secure-session",
): ConnectionRoute {
  const profile = Option.getOrNull(route.profile);
  if (profile?._tag !== "BearerConnectionProfile") return route;
  const learnedOn =
    reportedOn === undefined || profile.learned !== true || profile.learnedOn === "secure-session"
      ? profile.learnedOn
      : reportedOn;
  if ((profile.network === "tailscale") === tailscale && learnedOn === profile.learnedOn) {
    return route;
  }
  return {
    target: route.target,
    profile: Option.some(
      new BearerConnectionProfile({
        connectionId: profile.connectionId,
        environmentId: profile.environmentId,
        label: profile.label,
        httpBaseUrl: profile.httpBaseUrl,
        wsBaseUrl: profile.wsBaseUrl,
        ...(profile.learned === undefined ? {} : { learned: profile.learned }),
        ...(learnedOn === undefined ? {} : { learnedOn }),
        ...(profile.authorization === undefined ? {} : { authorization: profile.authorization }),
        ...(tailscale ? { network: "tailscale" as const } : {}),
      }),
    ),
  };
}

/**
 * Whether a config that arrived on this session is the server's own word: the session is
 * encrypted, or it runs over a direct route the user paired or typed, or one learned on such
 * a session. T3 Connect without encryption is the relay's to change, and so is a learned route
 * with no recorded origin (an older build learned routes from any config). A learned route, or
 * one that uses the T3 Connect credential, on a public host is trusted only when encrypted: an
 * older build could learn such an address from a config a LAN host changed. A `.ts.net` name
 * counts as public here, except a learned one recorded as learned on a secure session. Only a
 * trusted session teaches routes or introductions.
 */
export function sessionTrusted(
  prepared: { readonly e2e?: boolean; readonly target: ConnectionTarget },
  route: ConnectionRoute | undefined,
): boolean {
  if (prepared.e2e === true) return true;
  if (prepared.target._tag === "RelayConnectionTarget") return false;
  if (route === undefined) {
    return !(
      prepared.target._tag === "BearerConnectionTarget" &&
      prepared.target.connectionId.startsWith("learned:")
    );
  }
  const profile = Option.getOrNull(route.profile);
  if (profile?._tag !== "BearerConnectionProfile") return true;
  if (profile.learned === true && profile.learnedOn === undefined) return false;
  if (profile.learned === true || profile.authorization === "t3-connect") {
    const hostname = routeHostname(route);
    if (hostname === null) return false;
    if (isTailscaleName(hostname)) {
      return (
        profile.learned === true &&
        profile.learnedOn === "secure-session" &&
        routeKeepsItsHost(route)
      );
    }
    return isPrivateNetworkHost(hostname);
  }
  return true;
}

/**
 * A learned bearer route borrows the credential of the route it was learned
 * from, so its id points back at that credential's owner.
 */
function learnedConnectionId(
  environmentId: string,
  origin: string,
  sharedCredential: string | undefined,
): string {
  return sharedCredential === undefined
    ? `learned:${environmentId}:${origin}`
    : `learned:${environmentId}:${origin}@${sharedCredential}`;
}

/** The connection id whose stored credential a bearer route uses. */
export function credentialConnectionId(connectionId: string): string {
  // The borrowed id follows the first "@"; neither an environment id nor an
  // origin contains one.
  const at = connectionId.indexOf("@");
  return connectionId.startsWith("learned:") && at !== -1
    ? connectionId.slice(at + 1)
    : connectionId;
}

function networkOf(route: ConnectionRoute) {
  const profile = Option.getOrNull(route.profile);
  return profile?._tag === "BearerConnectionProfile" ? profile.network : undefined;
}

function learnedOnOf(route: ConnectionRoute) {
  const profile = Option.getOrNull(route.profile);
  return profile?._tag === "BearerConnectionProfile" ? profile.learnedOn : undefined;
}

export function isLearned(route: ConnectionRoute): boolean {
  const profile = Option.getOrNull(route.profile);
  return profile?._tag === "BearerConnectionProfile" && profile.learned === true;
}

/**
 * Routes left after the user removes one. A learned route borrows the
 * credential of the route it was learned over, so it cannot outlive that
 * route: removing T3 Connect also removes routes learned through it, and
 * removing a paired address removes routes that borrow its token.
 */
export function routesAfterRemoving(
  routes: ReadonlyArray<ConnectionRoute>,
  removedId: string,
): ReadonlyArray<ConnectionRoute> {
  const removed = routes.find((route) => connectionRouteId(route.target) === removedId);
  if (removed === undefined) return routes;
  return routes.filter((route) => {
    if (route === removed) return false;
    if (!isLearned(route)) return true;
    const profile = Option.getOrNull(route.profile);
    if (profile?._tag === "BearerConnectionProfile" && profile.authorization === "t3-connect") {
      return removed.target._tag !== "RelayConnectionTarget";
    }
    return credentialConnectionId(connectionRouteId(route.target)) !== removedId;
  });
}

/**
 * Whether removing T3 Connect leaves the environment no route, so signing out
 * removes it entirely. Routes learned through T3 Connect go with it.
 */
export function removedWithRelay(entry: ConnectionCatalogEntry): boolean {
  return routesAfterRemoving(connectionRoutes(entry), RELAY_ROUTE_ID).length === 0;
}

/** One SSH target, as desktop keys its tunnels: alias, host, user, and port. */
export function sshTargetKey(target: DesktopSshEnvironmentTarget): string {
  return JSON.stringify([target.alias, target.hostname, target.username, target.port]);
}
