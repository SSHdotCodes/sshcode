// @effect-diagnostics nodeBuiltinImport:off globalTimers:off globalDateInEffect:off globalConsole:off preferSchemaOverJson:off - standalone Node connectivity benchmark harness.
/**
 * Rerunnable connectivity benchmark driving the real `@t3tools/client-runtime`
 * connection stack (ConnectionDriver, ConnectionResolver, EnvironmentSupervisor,
 * RpcSession, EnvironmentShellState) in Node against a `qa_sandbox` server
 * through latency + loss + blackhole TCP proxies.
 *
 * Usage:
 *   node scripts/benchmark-connectivity.ts \
 *     --server-port <qa_sandbox_port> \
 *     --base-dir <qa_sandbox_base_dir> \
 *     [--rtts 0,60,150] \
 *     [--runs 10] \
 *     [--loss 0.03] \
 *     [--scenarios cold-connect,resume-30s-alive,resume-30s-dead,resume-5m-dead,route-switch,relay-fallback] \
 *     [--json /path/to/out.json]
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeNet from "node:net";
import * as NodePath from "node:path";
import {
  EnvironmentId,
  type OrchestrationV2ShellSnapshot,
  type ServerConfig,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Socket from "effect/socket/Socket";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as FetchHttpClient from "effect/http/FetchHttpClient";

import { bootstrapRemoteBearerSession } from "../src/authorization/remote.ts";
import * as TokenStore from "../src/authorization/tokenStore.ts";
import {
  BearerConnectionCredential,
  BearerConnectionProfile,
  Connection,
  ConnectionTimings,
  Connectivity,
  type NetworkStatus,
  RelayConnectionTarget,
  BearerConnectionTarget,
  Wakeups,
} from "../src/connection/index.ts";
import { ConnectionCredentialStore } from "../src/connection/credentialStore.ts";
import { ConnectionProfileStore } from "../src/connection/profileStore.ts";
import { EnvironmentRegistry } from "../src/connection/registry.ts";
import { EnvironmentSupervisor } from "../src/connection/supervisor.ts";
import { NetworkTiming, makeNetworkTiming } from "../src/connection/networkTiming.ts";
import * as ClientCapabilities from "../src/platform/capabilities.ts";
import * as Persistence from "../src/platform/persistence.ts";
import { PlatformConnectionSource } from "../src/platform/source.ts";
import * as ManagedRelay from "../src/relay/managedRelay.ts";
import { ServerConfigDigestCache, WebSocketUpgradeHeaders } from "../src/rpc/session.ts";
import { makeEnvironmentShellState } from "../src/state/shell.ts";
import * as ShellSnapshotLoader from "../src/state/shellSnapshotHttp.ts";

// Matches apps/mobile/src/connection/server-config-options.ts & app-state-wakeups.ts.
const MOBILE_SERVER_CONFIG_SUBSCRIPTION_OPTIONS = {
  chatTabs: true,
  usageLimitSources: true,
  usageLimitsCommand: true,
  compactProviders: true,
} as const;

const MOBILE_BACKGROUND_RECONNECT_AFTER_MS = 10_000;
function mobileApplicationActiveWakeup(
  backgroundedAtMs: number | null,
  activeAtMs: number,
): Wakeups.ConnectionWakeup {
  if (backgroundedAtMs === null) return "application-focus";
  return activeAtMs - backgroundedAtMs >= MOBILE_BACKGROUND_RECONNECT_AFTER_MS
    ? "application-active-reconnect"
    : "application-active-probe";
}

type ScenarioName =
  | "cold-connect"
  | "resume-30s-alive"
  | "resume-30s-dead"
  | "resume-5m-dead"
  | "route-switch"
  | "relay-fallback";

const ALL_SCENARIOS: ReadonlyArray<ScenarioName> = [
  "cold-connect",
  "resume-30s-alive",
  "resume-30s-dead",
  "resume-5m-dead",
  "route-switch",
  "relay-fallback",
];

interface CliOptions {
  readonly serverPort: number;
  readonly baseDir: string;
  readonly rtts: ReadonlyArray<number>;
  readonly runs: number;
  readonly loss: number;
  readonly scenarios: ReadonlyArray<ScenarioName>;
  readonly jsonOut?: string;
  readonly debug: boolean;
}

function parseArgs(argv: ReadonlyArray<string>): CliOptions {
  const get = (flag: string): string | undefined => {
    const idx = argv.indexOf(flag);
    return idx >= 0 ? argv[idx + 1] : undefined;
  };
  const serverPort = Number(get("--server-port") ?? "0");
  const baseDir = get("--base-dir") ?? "";
  if (!serverPort || !baseDir) {
    throw new Error("--server-port and --base-dir are required.");
  }
  const rtts = (get("--rtts") ?? "0,60,150")
    .split(",")
    .map((v) => Number(v.trim()))
    .filter((n) => Number.isFinite(n) && n >= 0);
  const runs = Math.max(1, Number(get("--runs") ?? "10"));
  const loss = Math.max(0, Math.min(0.5, Number(get("--loss") ?? "0.03")));
  const scenariosRaw = get("--scenarios");
  const scenarios: ReadonlyArray<ScenarioName> = scenariosRaw
    ? (scenariosRaw.split(",").map((s) => s.trim()) as Array<ScenarioName>)
    : ALL_SCENARIOS;
  const jsonOut = get("--json");
  const debug = argv.includes("--debug");
  return {
    serverPort,
    baseDir,
    rtts,
    runs,
    loss,
    scenarios,
    ...(jsonOut ? { jsonOut } : {}),
    debug,
  };
}

// Deterministic xorshift32 PRNG so loss injection is reproducible across before/after runs.
function makeSeededRng(seed: number): () => number {
  let state = seed >>> 0 || 1;
  return () => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return (state >>> 0) / 0x100000000;
  };
}

interface ProxyStats {
  descriptorProbes: number;
  wsUpgrades: number;
  httpRequests: number;
  serverProbes: number;
}

interface RouteProxy {
  readonly port: number;
  readonly stats: ProxyStats;
  readonly resetStats: () => void;
  readonly blackholeExisting: () => number;
  readonly setBlackholeAll: (enabled: boolean) => void;
  readonly close: () => Promise<void>;
}

/**
 * Starts a local HTTP+WS bridge on `127.0.0.1` that optionally translates DPoP
 * auth to the sandbox's bearer token (for the simulated relay route) and tracks
 * exact descriptor probe / WebSocket upgrade counts.
 */
async function startAuthBridge(input: {
  readonly upstreamPort: number;
  readonly bearerToken: string;
  readonly translateDpop: boolean;
  readonly stats: ProxyStats;
}): Promise<{ readonly port: number; readonly close: () => Promise<void> }> {
  const { upstreamPort, bearerToken, translateDpop, stats } = input;
  const server = NodeHttp.createServer((req, res) => {
    const url = req.url ?? "/";
    stats.httpRequests += 1;
    if (url.startsWith("/.well-known/t3/environment")) {
      stats.descriptorProbes += 1;
    }
    if (translateDpop && req.method === "POST" && url.startsWith("/oauth/token")) {
      req.resume();
      req.on("end", () => {
        res.writeHead(200, { "content-type": "application/json", connection: "close" });
        res.end(
          JSON.stringify({
            access_token: "bench-dpop-access-token",
            token_type: "DPoP",
            expires_in: 3600,
          }),
        );
      });
      return;
    }
    const headers: Record<string, string | string[] | undefined> = { ...req.headers };
    headers.host = `127.0.0.1:${upstreamPort}`;
    if (
      translateDpop &&
      typeof headers.authorization === "string" &&
      headers.authorization.startsWith("DPoP ")
    ) {
      headers.authorization = `Bearer ${bearerToken}`;
      delete headers.dpop;
    }
    const proxyReq = NodeHttp.request(
      {
        host: "127.0.0.1",
        port: upstreamPort,
        method: req.method,
        path: url,
        headers,
      },
      (proxyRes) => {
        res.writeHead(proxyRes.statusCode ?? 502, {
          ...proxyRes.headers,
          connection: "close",
        });
        proxyRes.pipe(res);
      },
    );
    proxyReq.on("error", () => {
      if (!res.headersSent) res.writeHead(502);
      res.end();
    });
    req.pipe(proxyReq);
  });

  const activeSockets = new Set<NodeNet.Socket>();
  server.on("connection", (sock) => {
    activeSockets.add(sock);
    sock.once("close", () => activeSockets.delete(sock));
  });

  server.on("upgrade", (req, clientSocket, head) => {
    stats.wsUpgrades += 1;
    const upstream = NodeNet.connect({ port: upstreamPort, host: "127.0.0.1", noDelay: true });
    activeSockets.add(upstream);
    upstream.once("close", () => activeSockets.delete(upstream));
    upstream.on("connect", () => {
      const headerLines: string[] = [`${req.method ?? "GET"} ${req.url ?? "/ws"} HTTP/1.1`];
      const raw = req.rawHeaders;
      let sawAuth = false;
      for (let i = 0; i < raw.length; i += 2) {
        const k = raw[i]!;
        const v = raw[i + 1]!;
        const kl = k.toLowerCase();
        if (kl === "host") {
          headerLines.push(`Host: 127.0.0.1:${upstreamPort}`);
        } else if (translateDpop && kl === "dpop") {
          continue;
        } else if (translateDpop && kl === "authorization" && v.startsWith("DPoP ")) {
          sawAuth = true;
          headerLines.push(`Authorization: Bearer ${bearerToken}`);
        } else {
          headerLines.push(`${k}: ${v}`);
        }
      }
      if (translateDpop && !sawAuth) {
        headerLines.push(`Authorization: Bearer ${bearerToken}`);
      }
      upstream.write(`${headerLines.join("\r\n")}\r\n\r\n`);
      if (head.length > 0) upstream.write(head);
      clientSocket.pipe(upstream);
      upstream.pipe(clientSocket);
    });
    const cleanup = () => {
      if (!upstream.destroyed) upstream.destroy();
      if (!clientSocket.destroyed) clientSocket.destroy();
    };
    clientSocket.on("error", cleanup);
    upstream.on("error", cleanup);
    clientSocket.on("close", () => {
      if (!upstream.destroyed) upstream.destroy();
    });
    upstream.on("close", () => {
      if (!clientSocket.destroyed) clientSocket.destroy();
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = server.address();
  const port = typeof addr === "object" && addr !== null ? addr.port : 0;
  return {
    port,
    close: () =>
      new Promise<void>((resolve) => {
        for (const s of activeSockets) s.destroy();
        activeSockets.clear();
        server.close(() => resolve());
      }),
  };
}

interface DelayedChunk {
  readonly kind: "data" | "end";
  readonly chunk?: Buffer;
  readonly dueAt: number;
}

/**
 * TCP latency + loss + blackhole proxy in front of an upstream port.
 * - Adds `oneWayMs` in each direction (total RTT = `2 * oneWayMs`)
 * - Adds `handshakeRtts * 2 * oneWayMs` on the first client packet of a new TCP socket
 *   (1 RTT for plain TCP SYN/ACK, 2 RTTs for TCP + TLS 1.3 1-RTT)
 * - Injects deterministic retransmit stalls (`+2 * oneWayMs`) with probability `lossRate`
 * - Supports `blackholeExisting()` (silently drops traffic on existing sockets while new ones work)
 * - Supports `setBlackholeAll(true)` (accepts TCP SYN and silently drops all bytes, simulating a disappeared route)
 */
async function startRouteProxy(input: {
  readonly targetPort: number;
  readonly bearerToken: string;
  readonly rttMs: number;
  readonly handshakeRtts: number;
  readonly lossRate: number;
  readonly seed: number;
  readonly translateDpop: boolean;
}): Promise<RouteProxy> {
  const stats: ProxyStats = {
    descriptorProbes: 0,
    wsUpgrades: 0,
    httpRequests: 0,
    serverProbes: 0,
  };
  const bridge = await startAuthBridge({
    upstreamPort: input.targetPort,
    bearerToken: input.bearerToken,
    translateDpop: input.translateDpop,
    stats,
  });

  const rng = makeSeededRng(input.seed);
  const oneWayMs = input.rttMs / 2;
  let blackholeAll = false;
  const allSockets = new Set<NodeNet.Socket>();
  const blackholeAllSockets = new Set<NodeNet.Socket>();
  const blackholeHandlers = new Set<() => void>();
  const cleanups = new Set<() => void>();

  const pipeWithDelay = (
    from: NodeNet.Socket,
    to: NodeNet.Socket,
    handshakeUntil: number,
  ): (() => void) => {
    const queue: DelayedChunk[] = [];
    let timer: ReturnType<typeof setTimeout> | null = null;
    let lastDueAt = 0;
    let cancelled = false;

    const cancel = () => {
      if (cancelled) return;
      cancelled = true;
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      queue.length = 0;
      cleanups.delete(cancel);
    };

    const flush = () => {
      timer = null;
      if (cancelled || to.destroyed) return;
      const now = performance.now();
      while (queue.length > 0 && queue[0]!.dueAt <= now) {
        const item = queue.shift()!;
        if (item.kind === "data" && item.chunk) to.write(item.chunk);
        else if (item.kind === "end") to.end();
      }
      if (queue.length > 0) {
        timer = setTimeout(flush, Math.max(0, queue[0]!.dueAt - performance.now()));
      }
    };

    const nextDueAt = () => {
      const now = performance.now();
      const handshake = handshakeUntil > 0 ? Math.max(0, handshakeUntil - now) : 0;
      const retransmit =
        oneWayMs > 0 && input.lossRate > 0 && rng() < input.lossRate ? input.rttMs : 0;
      const dueAt = Math.max(lastDueAt, now + oneWayMs + handshake + retransmit);
      lastDueAt = dueAt;
      return dueAt;
    };

    const enqueue = (item: DelayedChunk) => {
      if (cancelled) return;
      queue.push(item);
      if (timer === null) {
        timer = setTimeout(flush, Math.max(0, item.dueAt - performance.now()));
      }
    };

    from.on("data", (chunk: Buffer) => enqueue({ kind: "data", chunk, dueAt: nextDueAt() }));
    from.on("end", () => enqueue({ kind: "end", dueAt: nextDueAt() }));
    from.on("error", () => {
      cancel();
      if (!to.destroyed) to.destroy();
    });
    to.on("close", cancel);
    cleanups.add(cancel);
    return cancel;
  };

  const server = NodeNet.createServer({ noDelay: true, allowHalfOpen: true }, (client) => {
    allSockets.add(client);
    client.once("close", () => allSockets.delete(client));
    if (blackholeAll) {
      // Accept TCP SYN and drop all bytes silently (blackholed interface).
      blackholeAllSockets.add(client);
      client.once("close", () => blackholeAllSockets.delete(client));
      client.resume();
      return;
    }
    const upstream = NodeNet.connect({
      port: bridge.port,
      host: "127.0.0.1",
      noDelay: true,
      allowHalfOpen: true,
    });
    allSockets.add(upstream);
    upstream.once("close", () => allSockets.delete(upstream));
    let blackholed = false;

    if (oneWayMs <= 0) {
      client.pipe(upstream);
      upstream.pipe(client);
      const killUpstream = () => {
        if (!upstream.destroyed) upstream.destroy();
      };
      const killClient = () => {
        if (!blackholed && !client.destroyed) client.destroy();
      };
      client.on("error", killUpstream);
      client.on("close", killUpstream);
      upstream.on("error", killClient);
      upstream.on("close", killClient);
      const blackhole = () => {
        blackholeHandlers.delete(blackhole);
        if (blackholed || client.destroyed) return;
        blackholed = true;
        client.unpipe(upstream);
        upstream.unpipe(client);
        client.resume();
        if (!upstream.destroyed) upstream.destroy();
      };
      blackholeHandlers.add(blackhole);
      client.once("close", () => blackholeHandlers.delete(blackhole));
      return;
    }

    const opened = performance.now();
    const cancelC2U = pipeWithDelay(client, upstream, opened + input.handshakeRtts * input.rttMs);
    const cancelU2C = pipeWithDelay(upstream, client, 0);
    const blackhole = () => {
      blackholeHandlers.delete(blackhole);
      if (blackholed || client.destroyed) return;
      blackholed = true;
      cancelC2U();
      cancelU2C();
      client.removeAllListeners("data");
      client.removeAllListeners("end");
      client.resume();
      if (!upstream.destroyed) upstream.destroy();
    };
    blackholeHandlers.add(blackhole);
    client.once("close", () => blackholeHandlers.delete(blackhole));
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = server.address();
  const port = typeof addr === "object" && addr !== null ? addr.port : 0;

  return {
    port,
    stats,
    resetStats: () => {
      stats.descriptorProbes = 0;
      stats.wsUpgrades = 0;
      stats.httpRequests = 0;
      stats.serverProbes = 0;
    },
    blackholeExisting: () => {
      const fns = [...blackholeHandlers];
      blackholeHandlers.clear();
      for (const fn of fns) fn();
      return fns.length;
    },
    setBlackholeAll: (enabled) => {
      blackholeAll = enabled;
      if (!enabled) {
        for (const s of Array.from(blackholeAllSockets)) s.destroy();
        blackholeAllSockets.clear();
      }
    },
    close: async () => {
      blackholeHandlers.clear();
      for (const cancel of Array.from(cleanups)) cancel();
      for (const s of Array.from(allSockets)) s.destroy();
      allSockets.clear();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await bridge.close();
    },
  };
}

/** Mint a one-time pairing token from the isolated qa_sandbox base dir and exchange it for a bearer token in memory (never logged). */
async function bootstrapSandboxAuth(
  serverPort: number,
  baseDir: string,
): Promise<{
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly bearerToken: string;
}> {
  const descResp = await fetch(`http://127.0.0.1:${serverPort}/.well-known/t3/environment`);
  if (!descResp.ok) {
    throw new Error(`Sandbox descriptor failed (${descResp.status})`);
  }
  const desc = (await descResp.json()) as { environmentId: string; label: string };
  const repoRoot = NodePath.resolve(import.meta.dirname, "../../..");
  const stdout = NodeChildProcess.execFileSync(
    "node",
    [NodePath.join(repoRoot, "apps/server/src/bin.ts"), "pair", "--base-dir", baseDir],
    { cwd: repoRoot, encoding: "utf8", timeout: 20_000, stdio: ["ignore", "pipe", "pipe"] },
  );
  const match = /^Token:\s*(\S+)/m.exec(stdout);
  if (!match?.[1]) throw new Error("Pairing output missing token");
  const exchanged = await Effect.runPromise(
    bootstrapRemoteBearerSession({
      httpBaseUrl: `http://127.0.0.1:${serverPort}/`,
      credential: match[1],
      clientMetadata: { surface: "mobile", appVersion: "0.0.45" },
    }).pipe(Effect.provide(FetchHttpClient.layer)),
  );
  return {
    environmentId: EnvironmentId.make(desc.environmentId),
    label: desc.label,
    bearerToken: exchanged.access_token,
  };
}

/**
 * Rewrites synthetic benchmark hostnames (LAN 10.255.0.1, Tailscale *.ts.net, Relay *.t3coderelay.com)
 * to `127.0.0.1:<same-port>` at the network edge while preserving exact scheme/hostname classification
 * inside `client-runtime`.
 */
function makeBenchTransport(routePortMap: ReadonlyMap<string, number>, debug = false) {
  const rewriteUrl = (rawUrl: string): string => {
    const parsed = new URL(rawUrl);
    const localPort = routePortMap.get(parsed.hostname);
    if (localPort === undefined) return rawUrl;
    const nextProtocol =
      parsed.protocol === "https:" ? "http:" : parsed.protocol === "wss:" ? "ws:" : parsed.protocol;
    return `${nextProtocol}//127.0.0.1:${localPort}${parsed.pathname}${parsed.search}`;
  };

  const benchFetch: typeof globalThis.fetch = (input, init) => {
    const raw =
      typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (debug) console.log(`  [fetch +${performance.now().toFixed(1)}] ${raw}`);
    if (typeof input === "string") {
      return globalThis.fetch(rewriteUrl(input), init);
    }
    if (input instanceof URL) {
      return globalThis.fetch(rewriteUrl(input.toString()), init);
    }
    const rewritten = rewriteUrl(input.url);
    return globalThis.fetch(new Request(rewritten, input), init);
  };

  const benchWebSocketConstructor: Socket.WebSocketConstructor["Service"] = (url, options) => {
    if (debug) console.log(`  [ws    +${performance.now().toFixed(1)}] ${url}`);
    const rewritten = rewriteUrl(url);
    const headers = options?.headers;
    const WsCtor = globalThis.WebSocket as unknown as new (
      url: string,
      opts?: { readonly headers?: Readonly<Record<string, string>> },
    ) => Socket.WebSocketLike;
    const ws = headers ? new WsCtor(rewritten, { headers }) : new WsCtor(rewritten);
    if (debug) {
      const wsAny = ws as unknown as EventTarget;
      wsAny.addEventListener("open", () =>
        console.log(`  [ws-ok +${performance.now().toFixed(1)}] ${url}`),
      );
      wsAny.addEventListener("error", (ev) =>
        console.log(
          `  [ws-er +${performance.now().toFixed(1)}] ${url} ${String((ev as { message?: string }).message ?? "")}`,
        ),
      );
      wsAny.addEventListener("close", (ev) =>
        console.log(
          `  [ws-cl +${performance.now().toFixed(1)}] ${url} code=${(ev as { code?: number }).code}`,
        ),
      );
    }
    return ws;
  };

  return { benchFetch, benchWebSocketConstructor };
}

interface RunResult {
  readonly elapsedMs: number;
  readonly descriptorProbes: number;
  readonly wsOpens: number;
  readonly winningRoute: string | null;
}

function percentile(values: ReadonlyArray<number>, p: number): number {
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * p) - 1));
  return sorted[idx] ?? 0;
}

async function runScenarioOnce(input: {
  readonly scenario: ScenarioName;
  readonly rttMs: number;
  readonly lossRate: number;
  readonly runIndex: number;
  readonly serverPort: number;
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly bearerToken: string;
  readonly debug?: boolean;
}): Promise<RunResult> {
  const {
    scenario,
    rttMs,
    lossRate,
    runIndex,
    serverPort,
    environmentId,
    label,
    bearerToken,
    debug,
  } = input;
  const seedBase = (runIndex + 1) * 7919 + rttMs * 31;

  // Start the 3 route proxies for this run (fresh TCP state, clean PRNG).
  const lanProxy = await startRouteProxy({
    targetPort: serverPort,
    bearerToken,
    rttMs,
    handshakeRtts: 1, // plain HTTP/WS = 1 TCP RTT
    lossRate,
    seed: seedBase + 1,
    translateDpop: false,
  });
  const tsProxy = await startRouteProxy({
    targetPort: serverPort,
    bearerToken,
    rttMs,
    handshakeRtts: 2, // HTTPS/WSS = TCP + TLS 1.3 (2 RTTs)
    lossRate,
    seed: seedBase + 2,
    translateDpop: false,
  });
  const relayProxy = await startRouteProxy({
    targetPort: serverPort,
    bearerToken,
    rttMs: rttMs > 0 ? rttMs + 15 : 0, // Relay adds slight extra hop when non-local
    handshakeRtts: 2,
    lossRate,
    seed: seedBase + 3,
    translateDpop: true,
  });

  const LAN_HOST = "10.255.0.1";
  const TS_HOST = "bench.tail0000.ts.net";
  const RELAY_HOST = "bench-relay.t3coderelay.com";

  const lanUrl = `http://${LAN_HOST}:${lanProxy.port}/`;
  const lanWs = `ws://${LAN_HOST}:${lanProxy.port}/`;
  const tsUrl = `https://${TS_HOST}:${tsProxy.port}/`;
  const tsWs = `wss://${TS_HOST}:${tsProxy.port}/`;
  const relayUrl = `https://${RELAY_HOST}:${relayProxy.port}/`;
  const relayWs = `wss://${RELAY_HOST}:${relayProxy.port}/`;

  const routePortMap = new Map<string, number>([
    [LAN_HOST, lanProxy.port],
    [TS_HOST, tsProxy.port],
    [RELAY_HOST, relayProxy.port],
  ]);
  const { benchFetch, benchWebSocketConstructor } = makeBenchTransport(
    routePortMap,
    debug === true,
  );

  const lanTarget = new BearerConnectionTarget({
    environmentId,
    label,
    connectionId: "lan",
  });
  const tsTarget = new BearerConnectionTarget({
    environmentId,
    label,
    connectionId: "tailscale",
  });
  const relayTarget = new RelayConnectionTarget({
    environmentId,
    label,
  });

  const lanProfile = new BearerConnectionProfile({
    connectionId: "lan",
    environmentId,
    label,
    httpBaseUrl: lanUrl,
    wsBaseUrl: lanWs,
  });
  const tsProfile = new BearerConnectionProfile({
    connectionId: "tailscale",
    environmentId,
    label,
    httpBaseUrl: tsUrl,
    wsBaseUrl: tsWs,
  });

  // Scenario route availability & initial lastGoodRoute
  let initialLastRoute: string | undefined;
  if (scenario === "cold-connect") {
    // Away from home Wi-Fi: LAN is unreachable, Tailscale is lastGoodRoute (primary real route).
    lanProxy.setBlackholeAll(true);
    initialLastRoute = "tailscale";
  } else if (
    scenario === "resume-30s-alive" ||
    scenario === "resume-30s-dead" ||
    scenario === "resume-5m-dead"
  ) {
    lanProxy.setBlackholeAll(true);
    initialLastRoute = "tailscale";
  } else if (scenario === "route-switch") {
    // Connected on LAN first (blackhole Tailscale/Relay during initial setup so LAN always wins
    // even at 150ms RTT), then Wi-Fi drops and Tailscale + Relay become available.
    tsProxy.setBlackholeAll(true);
    relayProxy.setBlackholeAll(true);
    initialLastRoute = "lan";
  } else if (scenario === "relay-fallback") {
    lanProxy.setBlackholeAll(true);
    tsProxy.setBlackholeAll(true);
    initialLastRoute = "tailscale";
  }

  const allStats = () => ({
    descriptorProbes:
      lanProxy.stats.descriptorProbes +
      tsProxy.stats.descriptorProbes +
      relayProxy.stats.descriptorProbes,
    wsOpens: lanProxy.stats.wsUpgrades + tsProxy.stats.wsUpgrades + relayProxy.stats.wsUpgrades,
  });
  const resetAllStats = () => {
    lanProxy.resetStats();
    tsProxy.resetStats();
    relayProxy.resetStats();
  };

  try {
    return await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          let networkStatus: NetworkStatus = "online";
          const networkPubSub = yield* PubSub.sliding<NetworkStatus>({ capacity: 16, replay: 1 });
          const wakeupPubSub = yield* PubSub.sliding<Wakeups.ConnectionWakeup>(16);

          let savedLastRoute = initialLastRoute;
          let cachedShell: OrchestrationV2ShellSnapshot | undefined;
          let cachedConfig: ServerConfig | undefined;
          let bootCursor: Persistence.BootSyncCursor | undefined;
          let configDigest: string | undefined;

          const targets = [lanTarget, tsTarget, relayTarget];
          const profiles = new Map<string, BearerConnectionProfile>([
            ["lan", lanProfile],
            ["tailscale", tsProfile],
          ]);
          const credentials = new Map<string, BearerConnectionCredential>([
            [
              "lan",
              new BearerConnectionCredential({
                connectionId: "lan",
                token: bearerToken,
              }),
            ],
            [
              "tailscale",
              new BearerConnectionCredential({
                connectionId: "tailscale",
                token: bearerToken,
              }),
            ],
          ]);

          // Pre-seed a cached DPoP token (as real phones hold for 24h after login) so relay
          // tests measure real cached-token relay fallback + socket open without Clerk network I/O.
          let cachedDpopToken: TokenStore.RemoteDpopAccessToken | undefined =
            new TokenStore.RemoteDpopAccessToken({
              environmentId,
              accountId: "bench-account",
              label,
              endpoint: { httpBaseUrl: relayUrl, wsBaseUrl: relayWs, providerKind: "t3_relay" },
              accessToken: "bench-dpop-access-token",
              expiresAtEpochMs: Date.now() + 3_600_000,
              dpopThumbprint: "bench-thumbprint",
            });

          const layerBase = Layer.mergeAll(
            Layer.succeed(FetchHttpClient.Fetch, benchFetch),
            Layer.succeed(Socket.WebSocketConstructor, benchWebSocketConstructor),
            Layer.succeed(WebSocketUpgradeHeaders, true),
            Layer.succeed(NetworkTiming, makeNetworkTiming()),
            Layer.succeed(ServerConfigDigestCache, {
              getSync: () => configDigest,
              set: (_id, d) => {
                configDigest = d;
              },
            }),
            Layer.succeed(Persistence.BootSyncCursorStore, {
              readSync: () => bootCursor,
              save: (_id, patch) =>
                Effect.sync(() => {
                  bootCursor = { ...bootCursor, ...patch };
                }),
            }),
            Layer.succeed(Connectivity.Connectivity, {
              status: Effect.sync(() => networkStatus),
              changes: Stream.fromPubSub(networkPubSub),
            }),
            Layer.succeed(Wakeups.ConnectionWakeups, {
              changes: Stream.fromPubSub(wakeupPubSub),
            }),
            Layer.succeed(PlatformConnectionSource, {
              registrations: Stream.empty,
            }),
            Layer.succeed(Persistence.ConnectionTargetStore, {
              list: Effect.succeed(targets),
              listDisabled: Effect.succeed([]),
            }),
            Layer.succeed(Persistence.ConnectionRegistrationStore, {
              register: () => Effect.void,
              setRoutes: () => Effect.void,
              remove: () => Effect.void,
              setEnabled: () => Effect.void,
            }),
            Layer.succeed(ConnectionProfileStore, {
              get: (id) => Effect.succeed(Option.fromNullishOr(profiles.get(id))),
              put: () => Effect.void,
              remove: () => Effect.void,
            }),
            Layer.succeed(ConnectionCredentialStore, {
              get: (id) => Effect.succeed(Option.fromNullishOr(credentials.get(id))),
              put: () => Effect.void,
              remove: () => Effect.void,
            }),
            Layer.succeed(Persistence.EnvironmentCacheStore, {
              loadShell: () => Effect.succeed(Option.fromNullishOr(cachedShell)),
              saveShell: (_id, snap) =>
                Effect.sync(() => {
                  cachedShell = snap;
                }),
              loadThread: () => Effect.succeed(Option.none()),
              saveThread: () => Effect.void,
              removeThread: () => Effect.void,
              loadServerConfig: () => Effect.succeed(Option.fromNullishOr(cachedConfig)),
              saveServerConfig: (_id, cfg) =>
                Effect.sync(() => {
                  cachedConfig = cfg;
                }),
              loadVcsRefs: () => Effect.succeed(Option.none()),
              saveVcsRefs: () => Effect.void,
              removeVcsRefs: () => Effect.void,
              clearVcsRefs: () => Effect.void,
              loadLastRoute: () => Effect.succeed(Option.fromNullishOr(savedLastRoute)),
              saveLastRoute: (_id, routeId) =>
                Effect.sync(() => {
                  savedLastRoute = routeId;
                }),
              clear: () => Effect.void,
            }),
            Layer.succeed(TokenStore.RemoteDpopAccessTokenStore, {
              get: () => Effect.succeed(Option.fromNullishOr(cachedDpopToken)),
              put: (t) =>
                Effect.sync(() => {
                  cachedDpopToken = t;
                }),
              remove: () =>
                Effect.sync(() => {
                  cachedDpopToken = undefined;
                }),
              clear: () =>
                Effect.sync(() => {
                  cachedDpopToken = undefined;
                }),
            }),
            Layer.succeed(ManagedRelay.ManagedRelayDpopSigner, {
              thumbprint: Effect.succeed("bench-thumbprint"),
              createProof: () => Effect.succeed("bench-dpop-proof"),
            }),
            Layer.succeed(ManagedRelay.ManagedRelayClient, {
              relayUrl: `https://${RELAY_HOST}:${relayProxy.port}`,
              exchangeAccessToken: () =>
                Effect.succeed({
                  accessToken: "bench-relay-access",
                  expiresAtEpochMs: Date.now() + 3_600_000,
                }),
              listEnvironments: () => Effect.succeed([]),
              getEnvironmentStatus: () => Effect.fail({ _tag: "ManagedRelayError" } as never),
              connectEnvironment: () =>
                Effect.sleep(rttMs).pipe(
                  Effect.as({
                    environmentId,
                    endpoint: {
                      httpBaseUrl: relayUrl,
                      wsBaseUrl: relayWs,
                      providerKind: "t3_relay",
                    },
                    credential: { _tag: "Bearer", token: "bench-bootstrap" } as never,
                  }),
                ),
            } as unknown as ManagedRelay.ManagedRelayClient["Service"]),
            Layer.succeed(ClientCapabilities.CloudSession, {
              identity: Effect.succeed(
                Option.some({
                  accountId: "bench-account",
                  email: "bench@example.test",
                }),
              ),
              clerkToken: Effect.succeed("bench-clerk-token"),
            }),
            Layer.succeed(ClientCapabilities.PrimaryEnvironmentAuth, {
              bearerToken: Effect.succeed(Option.none()),
            }),
            Layer.succeed(ClientCapabilities.RelayDeviceIdentity, {
              deviceId: Effect.succeed(Option.some("bench-device")),
            }),
            Layer.succeed(ClientCapabilities.ClientPresentation, {
              metadata: {
                surface: "mobile",
                appVersion: "0.0.45",
              },
            }),
            Layer.succeed(ClientCapabilities.SshEnvironmentGateway, {
              provision: () => Effect.die("unused"),
              prepare: () => Effect.die("unused"),
              disconnect: () => Effect.void,
            }),
          );

          const layerHttp = FetchHttpClient.layer.pipe(Layer.provide(layerBase));
          const layerFull = ShellSnapshotLoader.layerWithOptions({
            resumeCachedSnapshot: true,
          }).pipe(
            Layer.provideMerge(
              Connection.layerWithOptions({
                ...MOBILE_SERVER_CONFIG_SUBSCRIPTION_OPTIONS,
                heldCatalogs: true,
                messageCompression: true,
                timings: ConnectionTimings.MOBILE_CONNECTION_TIMINGS,
              }),
            ),
            Layer.provideMerge(layerHttp),
            Layer.provideMerge(layerBase),
          );

          const ctx = yield* Layer.build(layerFull);
          const registry = yield* EnvironmentRegistry.pipe(Effect.provide(ctx));

          // Helper to await shell live (optionally waiting for generation > minGeneration).
          const waitShellLive = (
            shellRef: SubscriptionRef.SubscriptionRef<{ readonly status: string }>,
            minGeneration?: number,
          ) =>
            Effect.gen(function* () {
              const checkReady = Effect.gen(function* () {
                const shell = yield* SubscriptionRef.get(shellRef);
                const conn = yield* registry.state(environmentId);
                return (
                  shell.status === "live" &&
                  conn.phase === "connected" &&
                  (minGeneration === undefined || conn.generation > minGeneration)
                );
              });
              if (yield* checkReady) return;
              yield* Stream.merge(
                SubscriptionRef.changes(shellRef),
                registry.stateChanges(environmentId),
              ).pipe(
                Stream.filterEffect(() => checkReady),
                Stream.runHead,
              );
            });

          const startAndMountShell = Effect.gen(function* () {
            const shellRef = yield* registry.run(
              environmentId,
              makeEnvironmentShellState().pipe(Effect.provide(ctx)),
            );
            return shellRef;
          });

          if (scenario === "cold-connect" || scenario === "relay-fallback") {
            resetAllStats();
            const t0 = performance.now();
            const shellRef = yield* startAndMountShell;
            yield* waitShellLive(shellRef);
            const elapsedMs = performance.now() - t0;
            const conn = yield* registry.state(environmentId);
            const counts = allStats();
            return {
              elapsedMs,
              descriptorProbes: counts.descriptorProbes,
              wsOpens: counts.wsOpens,
              winningRoute: conn.activeRouteId,
            };
          }

          // Scenarios that start from an already-connected live session:
          const shellRef = yield* startAndMountShell;
          yield* waitShellLive(shellRef);
          const beforeState = yield* registry.state(environmentId);
          // Let initial cache save settle cleanly before measuring resume / route-switch.
          yield* Effect.sleep("50 millis");
          resetAllStats();

          if (scenario === "resume-30s-alive") {
            const now = Date.now();
            const wakeup = mobileApplicationActiveWakeup(now - 30_000, now);
            const t0 = performance.now();
            yield* PubSub.publish(wakeupPubSub, wakeup);
            // Wait until the live probe finishes (leaseVerified or replacement generation) and
            // wait 300ms for any in-flight speculative dial to manifest in stats.
            const verifiedFiber = yield* registry
              .run(
                environmentId,
                Effect.gen(function* () {
                  const sup = yield* EnvironmentSupervisor;
                  if (sup.leaseVerified) {
                    yield* sup.leaseVerified.pipe(Stream.runHead);
                  }
                }),
              )
              .pipe(Effect.forkScoped);
            yield* Effect.raceFirst(
              Fiber.join(verifiedFiber),
              waitShellLive(shellRef, beforeState.generation),
            );
            const elapsedMs = performance.now() - t0;
            // Brief settle window so any speculative socket opened concurrently is counted in wsOpens.
            yield* Effect.sleep(Math.max(100, rttMs * 3));
            const conn = yield* registry.state(environmentId);
            const counts = allStats();
            return {
              elapsedMs,
              descriptorProbes: counts.descriptorProbes,
              wsOpens: counts.wsOpens,
              winningRoute: conn.activeRouteId,
            };
          }

          if (scenario === "resume-30s-dead" || scenario === "resume-5m-dead") {
            const awayMs = scenario === "resume-30s-dead" ? 30_000 : 300_000;
            // Simulate OS silently killing the suspended TCP socket.
            tsProxy.blackholeExisting();
            const now = Date.now();
            const wakeup = mobileApplicationActiveWakeup(now - awayMs, now);
            const t0 = performance.now();
            yield* PubSub.publish(wakeupPubSub, wakeup);
            yield* waitShellLive(shellRef, beforeState.generation);
            const elapsedMs = performance.now() - t0;
            const conn = yield* registry.state(environmentId);
            const counts = allStats();
            return {
              elapsedMs,
              descriptorProbes: counts.descriptorProbes,
              wsOpens: counts.wsOpens,
              winningRoute: conn.activeRouteId,
            };
          }

          // scenario === "route-switch" (Wi-Fi -> cellular: LAN disappears)
          tsProxy.setBlackholeAll(false);
          relayProxy.setBlackholeAll(false);
          lanProxy.setBlackholeAll(true);
          lanProxy.blackholeExisting();
          const t0 = performance.now();
          yield* PubSub.publish(wakeupPubSub, "network-changed");
          yield* waitShellLive(shellRef, beforeState.generation);
          const elapsedMs = performance.now() - t0;
          const conn = yield* registry.state(environmentId);
          const counts = allStats();
          return {
            elapsedMs,
            descriptorProbes: counts.descriptorProbes,
            wsOpens: counts.wsOpens,
            winningRoute: conn.activeRouteId,
          };
        }).pipe(Effect.provide(Logger.layer([]))),
      ),
    );
  } finally {
    await Promise.all([lanProxy.close(), tsProxy.close(), relayProxy.close()]);
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const auth = await bootstrapSandboxAuth(opts.serverPort, opts.baseDir);
  const summary: Record<
    string,
    Record<
      string,
      {
        readonly runs: number;
        readonly p50Ms: number;
        readonly p90Ms: number;
        readonly minMs: number;
        readonly maxMs: number;
        readonly avgDescriptorProbes: number;
        readonly avgWsOpens: number;
        readonly routes: Record<string, number>;
      }
    >
  > = {};

  console.log(
    `Connectivity Benchmark | runs=${opts.runs} | loss=${(opts.loss * 100).toFixed(1)}% | rtts=${opts.rtts.join(",")}ms`,
  );
  console.log(
    `${"Scenario".padEnd(18)} ${"RTT".padStart(5)} ${"p50".padStart(8)} ${"p90".padStart(8)} ${"min".padStart(8)} ${"max".padStart(8)} ${"desc".padStart(5)} ${"ws".padStart(5)}  routes`,
  );
  console.log("-".repeat(82));

  for (const scenario of opts.scenarios) {
    summary[scenario] = {};
    for (const rttMs of opts.rtts) {
      const results: RunResult[] = [];
      const lossRate = rttMs === 0 ? 0 : opts.loss;
      for (let i = 0; i < opts.runs; i++) {
        const res = await runScenarioOnce({
          scenario,
          rttMs,
          lossRate,
          runIndex: i,
          serverPort: opts.serverPort,
          environmentId: auth.environmentId,
          label: auth.label,
          bearerToken: auth.bearerToken,
          debug: opts.debug,
        });
        results.push(res);
      }
      const times = results.map((r) => r.elapsedMs);
      const p50 = percentile(times, 0.5);
      const p90 = percentile(times, 0.9);
      const min = Math.min(...times);
      const max = Math.max(...times);
      const avgDesc = results.reduce((s, r) => s + r.descriptorProbes, 0) / results.length;
      const avgWs = results.reduce((s, r) => s + r.wsOpens, 0) / results.length;
      const routes: Record<string, number> = {};
      for (const r of results) {
        const k = r.winningRoute ?? "none";
        routes[k] = (routes[k] ?? 0) + 1;
      }
      summary[scenario]![`${rttMs}ms`] = {
        runs: results.length,
        p50Ms: Number(p50.toFixed(1)),
        p90Ms: Number(p90.toFixed(1)),
        minMs: Number(min.toFixed(1)),
        maxMs: Number(max.toFixed(1)),
        avgDescriptorProbes: Number(avgDesc.toFixed(2)),
        avgWsOpens: Number(avgWs.toFixed(2)),
        routes,
      };
      console.log(
        `${scenario.padEnd(18)} ${(rttMs + "ms").padStart(5)} ${(p50.toFixed(1) + "ms").padStart(8)} ${(p90.toFixed(1) + "ms").padStart(8)} ${(min.toFixed(1) + "ms").padStart(8)} ${(max.toFixed(1) + "ms").padStart(8)} ${avgDesc.toFixed(1).padStart(5)} ${avgWs.toFixed(1).padStart(5)}  ${JSON.stringify(routes)}`,
      );
    }
  }

  if (opts.jsonOut) {
    NodeFS.writeFileSync(opts.jsonOut, `${JSON.stringify(summary, null, 2)}\n`, "utf8");
    console.log(`\nSaved JSON to ${opts.jsonOut}`);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
