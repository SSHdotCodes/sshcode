/**
 * Whether this computer reaches the internet, asked only after an agent's check failed.
 *
 * An agent program that cannot reach its maker often answers as if its account were signed
 * out. The status checks ask here first, so an outage is not shown as a lost login. The test
 * opens a connection to hosts the agents use anyway and closes it without sending anything.
 *
 * @module provider/internetReach
 */
import * as NodeDns from "node:dns";
import * as NodeNet from "node:net";
import * as NodeTls from "node:tls";

import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Layer from "effect/Layer";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { hasUplink } from "../net/networkPath.ts";
import { createPinnedLookup } from "../net/publicAddresses.ts";

const HOSTS: ReadonlyArray<string> = ["api.anthropic.com", "api.openai.com"];
const CONNECT_TIMEOUT = "3 seconds";
/** All providers are checked together; they share one answer for this long. */
const SHARED_FOR_MS = 5_000;

type Lookup = (host: string) => Promise<ReadonlyArray<NodeDns.LookupAddress>>;

const PROXY_VARIABLES = ["HTTPS_PROXY", "https_proxy", "ALL_PROXY", "all_proxy"];
const PROXY_PORTS: Record<string, number> = { "https:": 443, "http:": 80 };

/** Match the same exceptions for a provider's normal address and a configured gateway. */
export const bypassesProxy = (target: string, noProxy: string | undefined) => {
  if (!noProxy) return false;
  const url = URL.parse(target.includes("://") ? target : `https://${target}`);
  if (!url) return false;
  const port = url.port || String(PROXY_PORTS[url.protocol] ?? 1080);
  return noProxy
    .toLowerCase()
    .split(/[,\s]+/u)
    .some((entry) => {
      if (entry === "*") return true;
      // A port on an IPv6 literal must follow the closing bracket.
      const bare = NodeNet.isIPv6(entry);
      const match = bare ? undefined : /:(\d+)$/u.exec(entry);
      if (match && match[1] !== port) return false;
      const host = match ? entry.slice(0, match.index) : entry;
      if (bare || host.startsWith("[")) {
        const literal = bare ? `[${host}]` : host;
        return URL.parse(`http://${literal}`)?.hostname === url.hostname;
      }
      const suffix = host.replace(/^\*?\./u, "");
      return url.hostname === suffix || url.hostname.endsWith(`.${suffix}`);
    });
};

/**
 * Behind a proxy a direct connection says nothing about the internet, so only the way to the
 * proxy itself can be checked. One whose address makes no sense here counts as reachable.
 */
const viaProxy = (environment: NodeJS.ProcessEnv, lookup: Lookup) => {
  const address = PROXY_VARIABLES.map((name) => environment[name]?.trim()).find(Boolean);
  if (address === undefined) return undefined;
  const url = URL.parse(address.includes("://") ? address : `http://${address}`);
  if (!url?.hostname) return Effect.succeed(true);
  const host = url.hostname.replace(/^\[|\]$/gu, "");
  return canConnect(host, Number(url.port) || (PROXY_PORTS[url.protocol] ?? 1080), lookup);
};

/**
 * A name lookup holds one of Node's few file-system threads until it gives up, and cannot be
 * cancelled. Without a network that takes a while, so a host is never looked up twice at once.
 */
const makeSharedLookup = (): Lookup => {
  const running = new Map<string, Promise<ReadonlyArray<NodeDns.LookupAddress>>>();
  return (host) => {
    const current = running.get(host);
    if (current) return current;
    const lookup = NodeDns.promises.lookup(host, { all: true }).finally(() => running.delete(host));
    running.set(host, lookup);
    return lookup;
  };
};

/**
 * With `secure`, the other side also has to show a certificate for this name. A hotel's sign-in
 * page answers every address, but not as the host that was asked for. Who issued the certificate
 * does not matter, since nothing is sent: a company's own inspection still counts as a way out.
 */
export const canConnect = (
  host: string,
  port: number,
  lookup: Lookup,
  secure = false,
): Effect.Effect<boolean> =>
  Effect.callback<boolean>((resume) => {
    let socket: NodeNet.Socket | undefined;
    let ended = false;
    const finish = (connected: boolean) => {
      if (ended) return;
      ended = true;
      socket?.destroy();
      resume(Effect.succeed(connected));
    };
    lookup(host).then(
      (addresses) => {
        if (ended || addresses.length === 0) return finish(false);
        const options: NodeNet.TcpNetConnectOpts = {
          host,
          port,
          lookup: createPinnedLookup(addresses),
        };
        socket = secure
          ? NodeTls.connect({ ...options, servername: host, rejectUnauthorized: false })
          : NodeNet.connect(options);
        const connected = socket;
        socket.once(secure ? "secureConnect" : "connect", () =>
          finish(
            !(connected instanceof NodeTls.TLSSocket) ||
              NodeTls.checkServerIdentity(host, connected.getPeerCertificate()) === undefined,
          ),
        );
        socket.once("close", () => finish(false));
        // Stays attached: a late error on a destroyed socket must not end the server.
        socket.on("error", () => finish(false));
      },
      () => finish(false),
    );
    return Effect.sync(() => {
      ended = true;
      socket?.destroy();
    });
  }).pipe(Effect.timeoutOption(CONNECT_TIMEOUT), Effect.map(Option.getOrElse(() => false)));

const parseProbeTarget = (target: string) => {
  if (!target.includes("://")) return { host: target, port: 443, secure: true };
  const url = URL.parse(target);
  if (!url?.hostname) return undefined;
  const secure = url.protocol === "https:";
  const defaultPort = secure ? 443 : (PROXY_PORTS[url.protocol] ?? 1080);
  return {
    host: url.hostname.replace(/^\[|\]$/gu, ""),
    port: Number(url.port) || defaultPort,
    secure,
  };
};

/** Agents losing their streams together share the handshake, never a stale result. */
export const makeProviderProbe = (environment: NodeJS.ProcessEnv = {}) => {
  const lookup = makeSharedLookup();
  const proxy = viaProxy(environment, lookup);
  const exceptions = environment.NO_PROXY ?? environment.no_proxy;
  const checking = new Map<string, Effect.Effect<boolean>>();
  // Even with no route, a gateway can be local. Ask once, then check only the
  // interfaces until a link returns. Recheck missed names once a minute as a fallback.
  const missed = new Set<string>();
  let lastCheck = 0;
  return (target: string) =>
    Effect.suspend(() => {
      const via =
        !proxy || target.includes("://") || bypassesProxy(target, exceptions) ? undefined : proxy;
      const key = via ? "" : target;
      const pending = checking.get(key);
      if (pending) return pending;
      const check = Effect.gen(function* () {
        const parsed = parseProbeTarget(target);
        if (parsed === undefined) return true;
        const connect = via ?? canConnect(parsed.host, parsed.port, lookup, parsed.secure);
        if (yield* hasUplink) {
          missed.clear();
          return yield* connect;
        }
        const now = yield* Clock.currentTimeMillis;
        if (now < lastCheck || now - lastCheck >= 60_000) {
          missed.clear();
          lastCheck = now;
        }
        if (missed.has(key)) return false;
        const up = yield* connect;
        if (!up) missed.add(key);
        return up;
      });
      const shared = shareAnswer(
        check.pipe(Effect.ensuring(Effect.sync(() => checking.delete(key)))),
      );
      checking.set(key, shared);
      return shared;
    });
};

/** One answer shared by everyone asking at about the same time. */
export const shareAnswer = (probe: Effect.Effect<boolean>): Effect.Effect<boolean> => {
  let latest: { readonly answer: Deferred.Deferred<boolean>; until: number } | undefined;
  return Effect.gen(function* () {
    const answer = yield* Effect.uninterruptible(
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        if (
          latest &&
          (latest.until === Number.POSITIVE_INFINITY ||
            (now < latest.until && latest.until - now <= SHARED_FOR_MS))
        )
          return latest.answer;
        const next = { answer: Deferred.makeUnsafe<boolean>(), until: Number.POSITIVE_INFINITY };
        latest = next;
        // Its own fiber: whoever asked first may be stopped while others still wait.
        yield* probe.pipe(
          Effect.interruptible,
          Effect.onExit((exit) =>
            Clock.currentTimeMillis.pipe(
              Effect.tap((endedAt) =>
                Effect.sync(() => {
                  next.until = endedAt + SHARED_FOR_MS;
                }),
              ),
              Effect.andThen(Deferred.done(next.answer, exit)),
            ),
          ),
          Effect.forkDetach,
        );
        return next.answer;
      }),
    );
    return yield* Deferred.await(answer);
  });
};

export const makeInternetReachable = (environment: NodeJS.ProcessEnv): Effect.Effect<boolean> => {
  const probe = makeProviderProbe(environment);
  return shareAnswer(
    Effect.forEach(HOSTS, probe, { concurrency: "unbounded" }).pipe(
      Effect.map((answers) => answers.includes(true)),
    ),
  );
};

/** The host's independent check when a provider reports trouble reaching its service. */
export class InternetReach extends Context.Service<InternetReach, Effect.Effect<boolean>>()(
  "t3/provider/internetReach",
) {}

/** Whether one provider's own host answers, for networks that let only some of them through. */
export class ProviderReach extends Context.Service<
  ProviderReach,
  (host: string) => Effect.Effect<boolean>
>()("t3/provider/internetReach/ProviderReach") {}

/** A test's network in place of the real one. Without a host it answers for the internet. */
export class PlayedNetwork extends Context.Reference<
  ((host: string | undefined) => Effect.Effect<boolean>) | undefined
>("t3/provider/internetReach/PlayedNetwork", { defaultValue: () => undefined }) {}

const fromNetwork = <A>(
  real: (environment: NodeJS.ProcessEnv) => A,
  played: (network: (host: string | undefined) => Effect.Effect<boolean>) => A,
) =>
  Effect.gen(function* () {
    const network = yield* PlayedNetwork;
    return network === undefined ? real(yield* HostProcess.Environment) : played(network);
  });

export const layer = Layer.merge(
  Layer.effect(
    InternetReach,
    fromNetwork(makeInternetReachable, (network) => shareAnswer(network(undefined))),
  ),
  Layer.effect(
    ProviderReach,
    fromNetwork(makeProviderProbe, (network) => network),
  ),
);
