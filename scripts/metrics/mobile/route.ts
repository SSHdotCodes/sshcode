// @effect-diagnostics nodeBuiltinImport:off globalTimers:off - local TCP/TLS proxy and openssl helper for mobile reopen benchmarks.
/**
 * Local latency, TLS 1.3, and half-open blackhole proxy for mobile reopen benchmarks.
 * Ported from upstream T3 Code PR #47395 (`scripts/mobile-behavior/route.ts`).
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeHttps from "node:https";
import * as NodeNet from "node:net";
import * as NodePath from "node:path";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

export class RouteError extends Schema.TaggedError<RouteError>()("RouteError", {
  message: Schema.String,
}) {}

export interface ProxyHandle {
  readonly port: number;
  readonly dropConnections: () => number;
  readonly blackholeConnections: () => number;
  readonly setPaused: (paused: boolean) => void;
}

export const freePort = (): Effect.Effect<number, RouteError> =>
  Effect.callback<number, RouteError>((resume) => {
    const server = NodeNet.createServer();
    server.once("error", (error) =>
      resume(
        Effect.fail(new RouteError({ message: `Could not bind free port: ${error.message}` })),
      ),
    );
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address !== null ? address.port : 0;
      server.close(() =>
        port > 0
          ? resume(Effect.succeed(port))
          : resume(Effect.fail(new RouteError({ message: "Could not read bound port." }))),
      );
    });
  });

interface DelayedItem {
  readonly kind: "data" | "end";
  readonly chunk?: Buffer;
  readonly dueAt: number;
}

function pipeDelayed(input: {
  readonly from: NodeNet.Socket;
  readonly to: NodeNet.Socket;
  readonly latencyMs: number;
  readonly handshakeUntil: number;
  readonly onCancel: () => void;
}): () => void {
  const { from, to, latencyMs, handshakeUntil, onCancel } = input;
  const queue: DelayedItem[] = [];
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
    onCancel();
  };

  const flush = () => {
    timer = null;
    if (cancelled || to.destroyed) return;
    const now = performance.now();
    while (queue.length > 0 && queue[0]!.dueAt <= now) {
      const item = queue.shift()!;
      if (item.kind === "data" && item.chunk) {
        to.write(item.chunk);
      } else if (item.kind === "end") {
        to.end();
      }
    }
    if (queue.length > 0) {
      const waitMs = Math.max(0, queue[0]!.dueAt - performance.now());
      timer = setTimeout(flush, waitMs);
    }
  };

  const enqueue = (item: DelayedItem) => {
    if (cancelled) return;
    queue.push(item);
    if (timer === null) {
      const waitMs = Math.max(0, item.dueAt - performance.now());
      timer = setTimeout(flush, waitMs);
    }
  };

  const nextDueAt = () => {
    const now = performance.now();
    const handshake = handshakeUntil > 0 ? Math.max(0, handshakeUntil - now) : 0;
    const dueAt = Math.max(lastDueAt, now + latencyMs + handshake);
    lastDueAt = dueAt;
    return dueAt;
  };

  from.on("data", (chunk: Buffer) => {
    enqueue({ kind: "data", chunk, dueAt: nextDueAt() });
  });
  from.on("end", () => {
    enqueue({ kind: "end", dueAt: nextDueAt() });
  });
  from.on("error", () => {
    cancel();
    if (!to.destroyed) to.destroy();
  });
  to.on("close", cancel);

  return cancel;
}

/**
 * TCP proxy to `target` holding every chunk for `latencyMs` in each direction (and a new
 * connection's first client bytes for one extra RTT) using per-direction FIFO queues.
 * Supports `blackholeConnections()` to simulate half-open dead sockets after iOS background sleep.
 */
export const latencyProxy = Effect.fn("route.latencyProxy")(function* (
  target: number,
  latencyMs: number,
  preferredPort?: number,
) {
  const port = preferredPort ?? (yield* freePort());
  const acquired = yield* Effect.acquireRelease(
    Effect.callback<{ readonly server: NodeNet.Server; readonly handle: ProxyHandle }, RouteError>(
      (resume) => {
        const clientSockets = new Set<NodeNet.Socket>();
        const allSockets = new Set<NodeNet.Socket>();
        const cleanups = new Set<() => void>();
        const blackholeHandlers = new Set<() => void>();
        let paused = false;

        const track = (socket: NodeNet.Socket, isClient: boolean) => {
          allSockets.add(socket);
          if (isClient) clientSockets.add(socket);
          socket.once("close", () => {
            allSockets.delete(socket);
            if (isClient) clientSockets.delete(socket);
          });
        };

        const server = NodeNet.createServer({ noDelay: true, allowHalfOpen: true }, (client) => {
          if (paused) {
            client.destroy();
            return;
          }
          const upstream = NodeNet.connect({
            port: target,
            host: "127.0.0.1",
            noDelay: true,
            allowHalfOpen: true,
          });
          track(client, true);
          track(upstream, false);
          let blackholed = false;

          if (latencyMs <= 0) {
            client.pipe(upstream);
            upstream.pipe(client);
            const destroyUpstream = () => {
              if (!upstream.destroyed) upstream.destroy();
            };
            const destroyClient = () => {
              if (!blackholed && !client.destroyed) client.destroy();
            };
            client.on("error", destroyUpstream);
            client.on("close", destroyUpstream);
            upstream.on("error", destroyClient);
            upstream.on("close", destroyClient);
            const blackhole = () => {
              blackholeHandlers.delete(blackhole);
              if (blackholed || client.destroyed) return;
              blackholed = true;
              clientSockets.delete(client);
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
          const cancelClientToUpstream = pipeDelayed({
            from: client,
            to: upstream,
            latencyMs,
            handshakeUntil: opened + 2 * latencyMs,
            onCancel: () => {
              cleanups.delete(cancelClientToUpstream);
            },
          });
          const cancelUpstreamToClient = pipeDelayed({
            from: upstream,
            to: client,
            latencyMs,
            handshakeUntil: 0,
            onCancel: () => {
              cleanups.delete(cancelUpstreamToClient);
            },
          });
          cleanups.add(cancelClientToUpstream);
          cleanups.add(cancelUpstreamToClient);
          const blackhole = () => {
            blackholeHandlers.delete(blackhole);
            if (blackholed || client.destroyed) return;
            blackholed = true;
            clientSockets.delete(client);
            cancelClientToUpstream();
            cancelUpstreamToClient();
            client.removeAllListeners("data");
            client.removeAllListeners("end");
            client.resume();
            if (!upstream.destroyed) upstream.destroy();
          };
          blackholeHandlers.add(blackhole);
          client.once("close", () => blackholeHandlers.delete(blackhole));
        });

        const dropConnections = () => {
          const droppedClients = clientSockets.size;
          blackholeHandlers.clear();
          const activeCleanups = [...cleanups];
          cleanups.clear();
          for (const cancel of activeCleanups) cancel();
          for (const socket of Array.from(allSockets)) socket.destroy();
          return droppedClients;
        };

        const blackholeConnections = () => {
          const active = [...blackholeHandlers];
          blackholeHandlers.clear();
          for (const fn of active) fn();
          return active.length;
        };

        const setPaused = (next: boolean) => {
          paused = next;
        };

        server.once("error", (error) =>
          resume(Effect.fail(new RouteError({ message: `TCP proxy failed: ${error.message}` }))),
        );
        server.listen(port, "0.0.0.0", () =>
          resume(
            Effect.succeed({
              server,
              handle: { port, dropConnections, blackholeConnections, setPaused },
            }),
          ),
        );
      },
    ),
    ({ server, handle }) =>
      Effect.sync(() => {
        server.close();
        handle.dropConnections();
      }),
  );
  return acquired.handle;
});

const openssl = (args: ReadonlyArray<string>) =>
  Effect.try({
    try: () => {
      const result = NodeChildProcess.spawnSync("openssl", args, { encoding: "utf8" });
      if (result.status !== 0) throw new Error(result.error?.message ?? result.stderr);
    },
    catch: (cause) => new RouteError({ message: `openssl ${args[0]} failed: ${cause}` }),
  });

const newKey = (file: string) =>
  Effect.sync(() => NodeFS.writeFileSync(file, "", { mode: 0o600 })).pipe(
    Effect.andThen(openssl(["ecparam", "-genkey", "-name", "prime256v1", "-noout", "-out", file])),
    Effect.andThen(Effect.sync(() => NodeFS.chmodSync(file, 0o600))),
  );

const sign = Effect.fn("route.sign")(function* (input: {
  readonly dir: string;
  readonly name: string;
  readonly key: string;
  readonly subject: string;
  readonly extensions: string;
  readonly days: number;
  readonly ca?: { readonly cert: string; readonly key: string };
}) {
  const csr = NodePath.join(input.dir, `${input.name}.csr`);
  const ext = NodePath.join(input.dir, `${input.name}.ext`);
  const out = NodePath.join(input.dir, `${input.name}.pem`);
  NodeFS.writeFileSync(ext, input.extensions);
  yield* openssl(["req", "-new", "-key", input.key, "-subj", input.subject, "-out", csr]);
  yield* openssl([
    "x509",
    "-req",
    "-in",
    csr,
    ...(input.ca ? ["-CA", input.ca.cert, "-CAkey", input.ca.key] : ["-signkey", input.key]),
    "-set_serial",
    `0x1${NodeCrypto.randomBytes(8).toString("hex")}`,
    "-days",
    String(input.days),
    "-sha256",
    "-extfile",
    ext,
    "-out",
    `${out}.tmp`,
  ]);
  NodeFS.renameSync(`${out}.tmp`, out);
  NodeFS.rmSync(csr);
  NodeFS.rmSync(ext);
  return out;
});

export const ensureCa = Effect.fn("route.ensureCa")(function* (caDir: string) {
  const cert = NodePath.join(caDir, "ca.pem");
  const key = NodePath.join(caDir, "ca-key.pem");
  if (NodeFS.existsSync(cert) && NodeFS.existsSync(key)) return { cert, key };
  NodeFS.mkdirSync(caDir, { recursive: true });
  yield* newKey(key);
  yield* sign({
    dir: caDir,
    name: "ca",
    key,
    subject: "/CN=SSHCode benchmark root (throwaway)",
    extensions: "basicConstraints=critical,CA:TRUE\nkeyUsage=critical,keyCertSign,cRLSign\n",
    days: 3650,
  });
  return { cert, key };
});

export const trustCommand = (udid: string, caCert: string) =>
  `xcrun simctl keychain ${udid} add-root-cert ${caCert}`;

export interface Certificates {
  readonly caCert: string;
  readonly cert: string;
  readonly key: string;
}

export const leafCertificate = Effect.fn("route.leafCertificate")(function* (input: {
  readonly dir: string;
  readonly caDir: string;
  readonly host: string;
}) {
  const ca = yield* ensureCa(input.caDir);
  NodeFS.mkdirSync(input.dir, { recursive: true });
  const key = NodePath.join(input.dir, "server-key.pem");
  yield* newKey(key);
  const cert = yield* sign({
    dir: input.dir,
    name: "server",
    key,
    subject: `/CN=${input.host}`,
    extensions: [
      `subjectAltName=${NodeNet.isIP(input.host) ? "IP" : "DNS"}:${input.host}`,
      "basicConstraints=critical,CA:FALSE",
      "keyUsage=critical,digitalSignature",
      "extendedKeyUsage=serverAuth",
      "",
    ].join("\n"),
    days: 30,
    ca,
  });
  return { caCert: ca.cert, cert, key } satisfies Certificates;
});

const HOP_BY_HOP = new Set(["connection", "keep-alive", "transfer-encoding"]);

/**
 * Terminates TLS 1.3 and forwards HTTP and WebSocket upgrades to `target` with
 * `X-Forwarded-Proto: https` (matching Tailscale Serve).
 */
export const tlsProxy = Effect.fn("route.tlsProxy")(function* (
  target: number,
  certificates: Certificates,
  listenHost: string,
  preferredPort?: number,
) {
  const port = preferredPort ?? (yield* freePort());
  const acquired = yield* Effect.acquireRelease(
    Effect.callback<
      {
        readonly server: NodeHttps.Server;
        readonly agent: NodeHttp.Agent;
        readonly handle: ProxyHandle;
      },
      RouteError
    >((resume) => {
      const clientSockets = new Set<{ readonly destroy: () => unknown }>();
      const allSockets = new Set<{ readonly destroy: () => unknown }>();
      const blackholeHandlers = new Set<() => void>();
      let paused = false;

      const track = (
        socket: {
          readonly once: (event: "close", listener: () => void) => unknown;
          readonly destroy: () => unknown;
        },
        isClient: boolean,
      ) => {
        allSockets.add(socket);
        if (isClient) clientSockets.add(socket);
        socket.once("close", () => {
          allSockets.delete(socket);
          if (isClient) clientSockets.delete(socket);
        });
      };

      const agent = new NodeHttp.Agent({ keepAlive: true });
      const server = NodeHttps.createServer(
        {
          key: NodeFS.readFileSync(certificates.key),
          cert: NodeFS.readFileSync(certificates.cert),
          // Allow TLS 1.2 so React Native's baseline RCTSRWebSocket (CFStream) can connect
          // while URLSession / URLSessionWebSocketTask still negotiates TLS 1.3.
          minVersion: "TLSv1.2",
        },
        (request, response) => {
          const upstream = NodeHttp.request(
            {
              host: "127.0.0.1",
              port: target,
              method: request.method,
              path: request.url,
              headers: { ...request.headers, "x-forwarded-proto": "https" },
              agent,
            },
            (reply) => {
              const headers = Object.fromEntries(
                Object.entries(reply.headers).filter(([name]) => !HOP_BY_HOP.has(name)),
              );
              response.writeHead(reply.statusCode ?? 502, headers);
              reply.on("error", () => response.destroy());
              reply.pipe(response);
            },
          );
          upstream.on("error", () => response.destroy());
          request.on("error", () => upstream.destroy());
          request.on("aborted", () => upstream.destroy());
          request.pipe(upstream);
        },
      );
      server.on("connection", (socket) => {
        if (paused) {
          socket.destroy();
          return;
        }
        track(socket, true);
      });
      server.on("upgrade", (request: NodeHttp.IncomingMessage, client: NodeNet.Socket, head) => {
        if (paused) {
          client.destroy();
          return;
        }
        const upstream = NodeNet.connect({
          port: target,
          host: "127.0.0.1",
          noDelay: true,
          allowHalfOpen: true,
        });
        track(upstream, false);
        const lines = [`${request.method} ${request.url} HTTP/${request.httpVersion}`];
        for (let index = 0; index < request.rawHeaders.length; index += 2) {
          if (request.rawHeaders[index]?.toLowerCase() === "x-forwarded-proto") continue;
          lines.push(`${request.rawHeaders[index]}: ${request.rawHeaders[index + 1]}`);
        }
        lines.push("X-Forwarded-Proto: https", "", "");
        upstream.write(lines.join("\r\n"));
        if (head.length > 0) upstream.write(head);
        let blackholed = false;
        upstream.pipe(client);
        client.pipe(upstream);
        upstream.on("error", () => {
          if (!blackholed && !client.destroyed) client.destroy();
        });
        client.on("error", () => {
          if (!upstream.destroyed) upstream.destroy();
        });
        upstream.on("close", () => {
          if (!blackholed && !client.destroyed) client.destroy();
        });
        client.on("close", () => {
          if (!upstream.destroyed) upstream.destroy();
        });
        const blackhole = () => {
          blackholeHandlers.delete(blackhole);
          if (blackholed || client.destroyed) return;
          blackholed = true;
          clientSockets.delete(client);
          client.unpipe(upstream);
          upstream.unpipe(client);
          client.resume();
          if (!upstream.destroyed) upstream.destroy();
        };
        blackholeHandlers.add(blackhole);
        client.once("close", () => blackholeHandlers.delete(blackhole));
      });

      const dropConnections = () => {
        const droppedClients = clientSockets.size;
        blackholeHandlers.clear();
        agent.destroy();
        for (const socket of Array.from(allSockets)) socket.destroy();
        return droppedClients;
      };

      const blackholeConnections = () => {
        const active = [...blackholeHandlers];
        blackholeHandlers.clear();
        for (const fn of active) fn();
        return active.length;
      };

      const setPaused = (next: boolean) => {
        paused = next;
      };

      server.once("error", (error) =>
        resume(Effect.fail(new RouteError({ message: `TLS proxy failed: ${error.message}` }))),
      );
      server.listen(port, listenHost, () =>
        resume(
          Effect.succeed({
            server,
            agent,
            handle: { port, dropConnections, blackholeConnections, setPaused },
          }),
        ),
      );
    }),
    ({ server, agent, handle }) =>
      Effect.sync(() => {
        server.close();
        agent.destroy();
        handle.dropConnections();
      }),
  );
  return acquired.handle;
});

export interface RouteOptions {
  readonly latencyMs?: number;
  readonly listenPort?: number;
  readonly https?: { readonly caDir: string; readonly certDir: string; readonly host: string };
}

export interface DeviceRoute {
  readonly scheme: "http" | "https";
  readonly port: number;
  readonly caCert: string | null;
  readonly dropDeviceConnections: () => number;
  readonly blackholeDeviceConnections: () => number;
  readonly setDeviceConnectionsPaused: (paused: boolean) => void;
}

export const deviceRoute = Effect.fn("route.device")(function* (
  target: number,
  options: RouteOptions,
) {
  let port = target;
  let tls: ProxyHandle | null = null;
  let tcp: ProxyHandle | null = null;
  let caCert: string | null = null;
  const needTcp = Boolean(options.latencyMs) || !options.https;
  if (options.https) {
    const certificates = yield* leafCertificate({
      dir: options.https.certDir,
      caDir: options.https.caDir,
      host: options.https.host,
    });
    caCert = certificates.caCert;
    tls = yield* tlsProxy(
      port,
      certificates,
      needTcp ? "127.0.0.1" : "0.0.0.0",
      needTcp ? undefined : options.listenPort,
    );
    port = tls.port;
  }
  if (needTcp) {
    tcp = yield* latencyProxy(port, options.latencyMs ?? 0, options.listenPort);
    port = tcp.port;
  }
  const front = tcp ?? tls!;
  return {
    scheme: options.https ? "https" : "http",
    port,
    caCert,
    dropDeviceConnections: () => front.dropConnections(),
    blackholeDeviceConnections: () => front.blackholeConnections(),
    setDeviceConnectionsPaused: (paused: boolean) => front.setPaused(paused),
  } satisfies DeviceRoute;
});
