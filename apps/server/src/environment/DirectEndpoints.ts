/**
 * DirectEndpoints - the LAN and tailnet addresses this server listens on now.
 *
 * Clients connected one way (often T3 Connect) save these as extra routes so
 * they can move to a faster path when one is reachable, and replace a saved
 * LAN address when DHCP or a new Wi-Fi network changes it. Only addresses the
 * server is actually bound to are listed: a loopback-only server lists none,
 * because its loopback address means a different machine to every client.
 * A server behind a forwarded port cannot see the address clients use, so
 * `T3CODE_DIRECT_ENDPOINTS` names its addresses instead.
 */
import type { ServerDirectEndpoint } from "@t3tools/contracts";
import {
  buildTailscaleHttpsBaseUrl,
  probeTailscaleHttpsEndpoint,
  readTailscaleStatus,
} from "@t3tools/tailscale";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";
import { HttpClient } from "effect/http";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";

import { isPrivateNetworkHost, isTailnetHost } from "@t3tools/shared/hostClassification";

import * as ServerConfig from "../config.ts";
import { formatHostForUrl, isLoopbackHost, isWildcardHost } from "../startupAccess.ts";

type NetworkInterfacesMap = ReturnType<typeof NodeOS.networkInterfaces>;

/**
 * Stays under the config read's own discovery timeout, so a slow `tailscale`
 * CLI drops only the tailnet name and never the LAN addresses. An empty list
 * would make clients forget the routes they learned.
 */
const TAILSCALE_ENDPOINT_TIMEOUT = Duration.seconds(3);

/**
 * Every client connect reads these endpoints for its config snapshot. Finding
 * the Serve name spawns the `tailscale` CLI and probes the name over HTTPS, so
 * connects share one answer for a while and refresh stale values in the
 * background instead of blocking reconnects. A missing name is retried sooner:
 * Serve may still be starting.
 */
const SERVED_URL_CACHE_TTL_NANOS = 60_000_000_000n;
const MISSING_SERVED_URL_CACHE_TTL_NANOS = 5_000_000_000n;

interface ServedUrlCacheEntry {
  readonly scan: Deferred.Deferred<Option.Option<string>>;
  /** Undefined while a refresh is still running. */
  readonly expiresAtNanos: bigint | undefined;
  /** Last resolved result for stale-while-revalidate reconnects. */
  readonly value: Option.Option<string> | undefined;
}

export class DirectEndpoints extends Context.Service<
  DirectEndpoints,
  {
    readonly resolve: () => Effect.Effect<ReadonlyArray<ServerDirectEndpoint>>;
  }
>()("t3/environment/DirectEndpoints") {}

/**
 * Only numeric private-network IPv4 addresses, including VPN ranges such as
 * 100.64.0.0/10, are reported. These routes are plain HTTP and carry the
 * client's credential, so a public address would send it across the internet
 * unencrypted, and a name (`server.local`) can resolve to a different machine
 * on each client's network.
 */
const isAdvertisableAddress = (address: string): boolean =>
  NodeNet.isIPv4(address) &&
  !address.startsWith("127.") &&
  !address.startsWith("169.254.") &&
  isPrivateNetworkHost(address);

/**
 * Container and VM networks (Docker, libvirt, VMware, VirtualBox, Hyper-V, and
 * macOS's `bridge100`+) have private addresses only this machine reaches. A
 * host bridge such as `br0` or Proxmox's `vmbr0` carries the LAN address, so
 * it stays listed.
 */
const VIRTUAL_INTERFACE =
  /^(docker|br-|veth|virbr|vmnet|vboxnet|vEthernet|podman|cni|flannel|cali|lxcbr|lxdbr|bridge1\d\d)/;

/**
 * Tailscale's own interface: `tailscale0` on Linux, "Tailscale" on Windows.
 * macOS names every tunnel `utunN`, so there it is the one that also carries
 * an address in Tailscale's IPv6 range. Cloudflare WARP and other VPNs assign
 * from the same IPv4 range, so the IPv4 address alone proves nothing.
 */
const isTailscaleInterface = (
  name: string,
  entries: ReadonlyArray<NodeOS.NetworkInterfaceInfo>,
): boolean =>
  /^tailscale/i.test(name) ||
  entries.some((entry) => entry.family === "IPv6" && isTailnetHost(entry.address));

/**
 * Plain HTTP endpoints for the private addresses a server bound to `host`
 * accepts. IPv4 only: link-local and temporary IPv6 addresses change too
 * often to be worth saving.
 */
export function resolveBoundEndpoints(input: {
  readonly host: string | undefined;
  readonly port: number;
  readonly interfaces: NetworkInterfacesMap;
}): ReadonlyArray<ServerDirectEndpoint> {
  if (isLoopbackHost(input.host)) return [];
  const tailscaleAddresses = new Set(
    Object.entries(input.interfaces).flatMap(([name, entries = []]) =>
      isTailscaleInterface(name, entries) ? entries.map((entry) => entry.address) : [],
    ),
  );
  const addresses = isWildcardHost(input.host)
    ? Object.entries(input.interfaces)
        .flatMap(([name, entries]) => (VIRTUAL_INTERFACE.test(name) ? [] : (entries ?? [])))
        .filter(
          (entry) =>
            !entry.internal && entry.family === "IPv4" && isAdvertisableAddress(entry.address),
        )
        .map((entry) => entry.address)
    : [input.host!].filter(isAdvertisableAddress);
  return [...new Set(addresses)].map((address) => ({
    kind: tailscaleAddresses.has(address) ? "tailnet" : "lan",
    httpBaseUrl: `http://${formatHostForUrl(address)}:${input.port}/`,
  }));
}

/**
 * The endpoints `T3CODE_DIRECT_ENDPOINTS` names, as a JSON array of
 * `{ kind, httpBaseUrl }`, held to the same rules as the addresses this server
 * finds itself. `rejected` counts entries that broke them. Null when the value
 * is not such an array, so the server reports what it finds instead.
 */
export function parseConfiguredEndpoints(raw: string): {
  readonly endpoints: ReadonlyArray<ServerDirectEndpoint>;
  readonly rejected: number;
} | null {
  let entries: unknown;
  try {
    entries = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!Array.isArray(entries)) return null;
  const endpoints = new Map<string, ServerDirectEndpoint>();
  let rejected = 0;
  for (const entry of entries as ReadonlyArray<unknown>) {
    const endpoint = configuredEndpoint(entry);
    if (endpoint === null) rejected += 1;
    else endpoints.set(endpoint.httpBaseUrl, endpoint);
  }
  return { endpoints: [...endpoints.values()], rejected };
}

function configuredEndpoint(entry: unknown): ServerDirectEndpoint | null {
  if (typeof entry !== "object" || entry === null) return null;
  const { kind, httpBaseUrl } = entry as {
    readonly kind?: unknown;
    readonly httpBaseUrl?: unknown;
  };
  if ((kind !== "lan" && kind !== "tailnet") || typeof httpBaseUrl !== "string") return null;
  if (!URL.canParse(httpBaseUrl)) return null;
  const url = new URL(httpBaseUrl);
  const plainOrigin =
    (url.protocol === "http:" || url.protocol === "https:") &&
    url.username === "" &&
    url.password === "" &&
    url.pathname === "/" &&
    url.search === "" &&
    url.hash === "";
  return plainOrigin && isAdvertisableAddress(url.hostname)
    ? { kind, httpBaseUrl: `${url.origin}/` }
    : null;
}

/** @public Service construction is part of the canonical Effect module API. */
export const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const named = config.directEndpoints?.trim() ?? "";
  if (named !== "") {
    const configured = parseConfiguredEndpoints(named);
    if (configured === null) {
      yield* Effect.logWarning(
        "T3CODE_DIRECT_ENDPOINTS is not a JSON array of endpoints, so it is ignored.",
      );
    } else {
      if (configured.rejected > 0) {
        yield* Effect.logWarning(
          "T3CODE_DIRECT_ENDPOINTS has entries that are not http(s) origins on a private IPv4 address. They are left out.",
          { rejected: configured.rejected },
        );
      }
      return DirectEndpoints.of({ resolve: () => Effect.succeed(configured.endpoints) });
    }
  }
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const httpClient = yield* HttpClient.HttpClient;
  const scope = yield* Scope.Scope;

  // Tailscale Serve terminates HTTPS on the tailnet name and forwards to
  // loopback, so it works even for a loopback-only server. The name is only
  // listed once it answers as this server: Serve setup can fail without
  // stopping startup. Anything slower than the probe leaves it out rather
  // than holding back the addresses already found.
  const probeServedUrl = readTailscaleStatus.pipe(
    Effect.map((status) => status.magicDnsName),
    Effect.flatMap((magicDnsName) => {
      if (magicDnsName === null) return Effect.succeed(null);
      const httpBaseUrl = buildTailscaleHttpsBaseUrl({
        magicDnsName,
        servePort: config.tailscaleServePort,
      });
      return probeTailscaleHttpsEndpoint({ baseUrl: httpBaseUrl }).pipe(
        Effect.map((reachable) => (reachable ? httpBaseUrl : null)),
      );
    }),
    Effect.timeoutOption(TAILSCALE_ENDPOINT_TIMEOUT),
    Effect.map(Option.flatMap(Option.fromNullishOr)),
    Effect.orElseSucceed(() => Option.none<string>()),
    Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
    Effect.provideService(HttpClient.HttpClient, httpClient),
  );

  const servedUrlCache = yield* Ref.make<Option.Option<ServedUrlCacheEntry>>(Option.none());
  const runServedUrlProbe = (scan: Deferred.Deferred<Option.Option<string>>) =>
    probeServedUrl.pipe(
      Effect.onExit((exit) =>
        Effect.gen(function* () {
          const ttlNanos =
            Exit.isSuccess(exit) && Option.isSome(exit.value)
              ? SERVED_URL_CACHE_TTL_NANOS
              : MISSING_SERVED_URL_CACHE_TTL_NANOS;
          const expiresAtNanos = (yield* Clock.monotonicTimeNanos) + ttlNanos;
          yield* Ref.update(servedUrlCache, (current) =>
            Option.isNone(current) || current.value.scan !== scan
              ? current
              : Exit.isSuccess(exit)
                ? Option.some({ scan, expiresAtNanos, value: exit.value })
                : Option.none(),
          );
          yield* Deferred.done(scan, exit);
        }),
      ),
      Effect.interruptible,
      Effect.forkIn(scope, { startImmediately: true }),
    );

  // One shared read per window. Once a probe has completed, expired reconnects
  // return the last known Serve endpoint immediately and refresh in the
  // background so `subscribeServerConfig` never stalls on `tailscale status`.
  const servedUrl = Effect.gen(function* () {
    const nowNanos = yield* Clock.monotonicTimeNanos;
    const action = yield* Ref.modify(
      servedUrlCache,
      (
        current,
      ): [
        (
          | {
              readonly _tag: "return";
              readonly value: Option.Option<string>;
              readonly start?: Deferred.Deferred<Option.Option<string>>;
            }
          | {
              readonly _tag: "await";
              readonly scan: Deferred.Deferred<Option.Option<string>>;
              readonly start?: Deferred.Deferred<Option.Option<string>>;
            }
        ),
        Option.Option<ServedUrlCacheEntry>,
      ] => {
        if (Option.isSome(current)) {
          const entry = current.value;
          if (entry.expiresAtNanos === undefined || entry.expiresAtNanos > nowNanos) {
            return [
              entry.value !== undefined
                ? { _tag: "return", value: entry.value }
                : { _tag: "await", scan: entry.scan },
              current,
            ];
          }
          if (entry.value !== undefined) {
            const scan = Deferred.makeUnsafe<Option.Option<string>>();
            return [
              { _tag: "return", value: entry.value, start: scan },
              Option.some({ scan, expiresAtNanos: undefined, value: entry.value }),
            ];
          }
        }
        const scan = Deferred.makeUnsafe<Option.Option<string>>();
        return [
          { _tag: "await", scan, start: scan },
          Option.some({ scan, expiresAtNanos: undefined, value: undefined }),
        ];
      },
    );
    if (action.start !== undefined) {
      yield* runServedUrlProbe(action.start);
    }
    return action;
  }).pipe(
    Effect.uninterruptible,
    Effect.flatMap((action) =>
      action._tag === "return" ? Effect.succeed(action.value) : Deferred.await(action.scan),
    ),
  );

  const resolve = Effect.gen(function* () {
    // Interface addresses are cheap to read and change with the network, so never cached.
    const endpoints = [
      ...resolveBoundEndpoints({
        host: config.host,
        port: config.port,
        interfaces: NodeOS.networkInterfaces(),
      }),
    ];
    if (config.tailscaleServeEnabled) {
      const served = yield* servedUrl;
      if (Option.isSome(served)) {
        endpoints.push({ kind: "tailnet", httpBaseUrl: served.value });
      }
    }
    return endpoints;
  });

  return DirectEndpoints.of({ resolve: () => resolve });
});

export const layer = Layer.effect(DirectEndpoints, make);
