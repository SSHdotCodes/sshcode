// @effect-diagnostics nodeBuiltinImport:off preferSchemaOverJson:off globalDateInEffect:off globalConsole:off - simulator CLI runner for SSHCode reopen benchmarks.
/**
 * Measures SSHCode iOS simulator cold reopen and half-open warm resume latency against a
 * qa_sandbox server through the latency + TLS proxy and release-bytecode (or debug) Metro bundle.
 *
 * Usage:
 *   node scripts/metrics/mobile/mobile-metrics.ts \
 *     --udid <simulator-udid> \
 *     --server-port <qa_sandbox_port> \
 *     --base-dir /private/tmp/t3-qa-<id>/base \
 *     --metro-port 8081 \
 *     --rounds 3 \
 *     --latency-ms 10 \
 *     --https \
 *     --build release \
 *     --out /private/tmp/sshcode-mobile-metrics/baseline.json
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodePath from "node:path";
import * as Clock from "effect/Clock";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { FetchHttpClient, HttpClient, HttpClientResponse } from "effect/http";

import { mobileBundleIdentifierBase } from "../../lib/public-config.ts";
import { serveReleaseBytecode } from "./release-bytecode.ts";
import {
  formatComparisonMarkdown,
  reopenOf,
  summarizeReopens,
  type Reopen,
  type Timeline,
} from "./report.ts";
import { deviceRoute, freePort } from "./route.ts";

const APP_ID =
  process.env.T3CODE_IOS_PERSONAL_TEAM_BUNDLE_ID?.trim() ||
  `${mobileBundleIdentifierBase(process.env)}.dev`;
const SCHEME = "sshcode-dev";

const InspectorTargets = Schema.Array(
  Schema.Struct({
    appId: Schema.String,
    deviceName: Schema.optional(Schema.String),
    webSocketDebuggerUrl: Schema.String,
  }),
);

class MetricsError extends Schema.TaggedError<MetricsError>()("MetricsError", {
  message: Schema.String,
}) {}

interface CliOptions {
  readonly udid: string;
  readonly serverPort: number;
  readonly baseDir: string;
  readonly metroPort: number;
  readonly rounds: number;
  readonly latencyMs: number;
  readonly https: boolean;
  readonly build: "release" | "debug";
  readonly out: string;
  readonly compare?: string;
  readonly proxyPort?: number;
  readonly skipPair: boolean;
}

function parseArgs(argv: ReadonlyArray<string>): CliOptions {
  const get = (flag: string): string | undefined => {
    const idx = argv.indexOf(flag);
    return idx >= 0 ? argv[idx + 1] : undefined;
  };
  const has = (flag: string): boolean => argv.includes(flag);
  const udid = get("--udid");
  const serverPort = Number(get("--server-port") ?? "0");
  const baseDir = get("--base-dir") ?? "";
  if (!udid || !serverPort || !baseDir) {
    throw new Error("--udid, --server-port and --base-dir are required.");
  }
  const proxyPortRaw = get("--proxy-port");
  return {
    udid,
    serverPort,
    baseDir,
    metroPort: Number(get("--metro-port") ?? "8081"),
    rounds: Number(get("--rounds") ?? "3"),
    latencyMs: Number(get("--latency-ms") ?? "10"),
    https: !has("--no-https"),
    build: get("--build") === "debug" ? "debug" : "release",
    out: get("--out") ?? "/private/tmp/sshcode-mobile-metrics/metrics.json",
    ...(get("--compare") ? { compare: get("--compare")! } : {}),
    ...(proxyPortRaw ? { proxyPort: Number(proxyPortRaw) } : {}),
    skipPair: has("--skip-pair"),
  };
}

function simctl(
  args: ReadonlyArray<string>,
  timeoutMs = 30_000,
): Effect.Effect<string, MetricsError> {
  return Effect.try({
    try: () =>
      NodeChildProcess.execFileSync("xcrun", ["simctl", ...args], {
        encoding: "utf8",
        timeout: timeoutMs,
        stdio: ["ignore", "pipe", "pipe"],
      }),
    catch: (cause) =>
      new MetricsError({ message: `xcrun simctl ${args.join(" ")} failed: ${String(cause)}` }),
  });
}

function mintPairingCredential(
  checkout: string,
  baseDir: string,
): Effect.Effect<string, MetricsError> {
  return Effect.try({
    try: () => {
      const stdout = NodeChildProcess.execFileSync(
        "node",
        ["apps/server/src/bin.ts", "pair", "--base-dir", baseDir],
        { cwd: checkout, encoding: "utf8", timeout: 20_000, stdio: ["ignore", "pipe", "pipe"] },
      );
      const match = /^Token:\s*(\S+)/m.exec(stdout);
      if (!match?.[1]) throw new Error("Pairing output missing Token line");
      return match[1];
    },
    catch: (cause) =>
      new MetricsError({ message: `Failed to mint pairing code: ${String(cause)}` }),
  });
}

function encodeWsTextFrame(text: string): Buffer {
  const payload = Buffer.from(text, "utf8");
  const mask = NodeCrypto.randomBytes(4);
  const len = payload.length;
  let header: Buffer;
  if (len < 126) {
    header = Buffer.alloc(6);
    header[0] = 0x81;
    header[1] = 0x80 | len;
    mask.copy(header, 2);
  } else if (len < 65536) {
    header = Buffer.alloc(8);
    header[0] = 0x81;
    header[1] = 0x80 | 126;
    header.writeUInt16BE(len, 2);
    mask.copy(header, 4);
  } else {
    header = Buffer.alloc(14);
    header[0] = 0x81;
    header[1] = 0x80 | 127;
    header.writeBigUInt64BE(BigInt(len), 2);
    mask.copy(header, 10);
  }
  const masked = Buffer.allocUnsafe(len);
  for (let i = 0; i < len; i++) {
    masked[i] = payload[i]! ^ mask[i & 3]!;
  }
  return Buffer.concat([header, masked]);
}

function wsRpcEval(
  wsUrl: string,
  origin: string,
  expression: string,
): Effect.Effect<unknown, MetricsError> {
  return Effect.callback<unknown, MetricsError>((resume) => {
    const parsed = new URL(wsUrl);
    const key = NodeCrypto.randomBytes(16).toString("base64");
    const req = NodeHttp.request({
      host: parsed.hostname,
      port: Number(parsed.port || 80),
      path: `${parsed.pathname}${parsed.search}`,
      headers: {
        Connection: "Upgrade",
        Upgrade: "websocket",
        "Sec-WebSocket-Version": "13",
        "Sec-WebSocket-Key": key,
        Origin: origin,
      },
    });
    let done = false;
    let activeSocket: import("node:net").Socket | null = null;
    const finish = (effect: Effect.Effect<unknown, MetricsError>) => {
      if (done) return;
      done = true;
      activeSocket?.destroy();
      resume(effect);
    };
    req.on("error", (error) =>
      finish(
        Effect.fail(new MetricsError({ message: `Inspector socket error: ${error.message}` })),
      ),
    );
    req.on("response", (res) =>
      finish(
        Effect.fail(
          new MetricsError({ message: `Inspector rejected upgrade (${res.statusCode ?? 0}).` }),
        ),
      ),
    );
    req.on("upgrade", (_res, socket, head) => {
      activeSocket = socket;
      let buf = Buffer.from(head);
      let fragmented: Buffer[] = [];
      const processBuffer = () => {
        while (buf.length >= 2) {
          const b0 = buf[0]!;
          const b1 = buf[1]!;
          const fin = (b0 & 0x80) !== 0;
          const opcode = b0 & 0x0f;
          const masked = (b1 & 0x80) !== 0;
          let payloadLen = b1 & 0x7f;
          let offset = 2;
          if (payloadLen === 126) {
            if (buf.length < 4) return;
            payloadLen = buf.readUInt16BE(2);
            offset = 4;
          } else if (payloadLen === 127) {
            if (buf.length < 10) return;
            payloadLen = Number(buf.readBigUInt64BE(2));
            offset = 10;
          }
          const maskLen = masked ? 4 : 0;
          if (buf.length < offset + maskLen + payloadLen) return;
          const raw = buf.subarray(offset + maskLen, offset + maskLen + payloadLen);
          let data: Buffer;
          if (masked) {
            const m = buf.subarray(offset, offset + 4);
            data = Buffer.allocUnsafe(payloadLen);
            for (let i = 0; i < payloadLen; i++) data[i] = raw[i]! ^ m[i & 3]!;
          } else {
            data = Buffer.from(raw);
          }
          buf = buf.subarray(offset + maskLen + payloadLen);

          if (opcode === 0x08) {
            finish(Effect.fail(new MetricsError({ message: "Inspector closed before replying." })));
            return;
          }
          if (opcode === 0x09) {
            // Pong
            continue;
          }
          if (opcode === 0x01 || opcode === 0x00) {
            fragmented.push(data);
            if (!fin) continue;
            const text = Buffer.concat(fragmented).toString("utf8");
            fragmented = [];
            try {
              const reply = JSON.parse(text) as {
                id?: number;
                result?: { result?: { value?: unknown }; exceptionDetails?: unknown };
              };
              if (reply.id !== 1) continue;
              if (reply.result?.exceptionDetails) {
                finish(
                  Effect.fail(
                    new MetricsError({
                      message: `Hermes eval threw: ${JSON.stringify(reply.result.exceptionDetails).slice(0, 400)}`,
                    }),
                  ),
                );
                return;
              }
              finish(Effect.succeed(reply.result?.result?.value));
              return;
            } catch {
              // Ignore non-JSON frames.
            }
          }
        }
      };
      socket.on("data", (chunk: Buffer) => {
        buf = Buffer.concat([buf, chunk]);
        processBuffer();
      });
      socket.on("error", (error) =>
        finish(Effect.fail(new MetricsError({ message: `Inspector error: ${error.message}` }))),
      );
      socket.on("close", () =>
        finish(Effect.fail(new MetricsError({ message: "Inspector socket closed." }))),
      );
      socket.write(
        encodeWsTextFrame(
          JSON.stringify({
            id: 1,
            method: "Runtime.evaluate",
            params: { expression, returnByValue: true, awaitPromise: true },
          }),
        ),
      );
      processBuffer();
    });
    req.end();
    return Effect.sync(() => {
      done = true;
      req.destroy();
      activeSocket?.destroy();
    });
  });
}

const evaluateHermes = Effect.fn("mobileMetrics.evaluateHermes")(
  function* (metroUrl: string, expression: string) {
    const targets = yield* HttpClient.get(`${metroUrl}/json/list`).pipe(
      Effect.flatMap(HttpClientResponse.schemaBodyJson(InspectorTargets)),
      Effect.provide(FetchHttpClient.layer),
      Effect.mapError(
        () => new MetricsError({ message: `Metro inspector at ${metroUrl} did not answer.` }),
      ),
    );
    const target = targets.findLast((entry) => entry.appId === APP_ID);
    if (!target) {
      return yield* new MetricsError({
        message: `No ${APP_ID} runtime attached to Metro (${targets.length} target(s) found).`,
      });
    }
    const metroParsed = new URL(metroUrl);
    const primaryOrigin =
      metroParsed.hostname === "localhost"
        ? `${metroParsed.protocol}//127.0.0.1${metroParsed.port ? `:${metroParsed.port}` : ""}`
        : metroParsed.origin;
    return yield* wsRpcEval(target.webSocketDebuggerUrl, primaryOrigin, expression).pipe(
      Effect.catch(() =>
        primaryOrigin === metroParsed.origin
          ? Effect.fail(new MetricsError({ message: "Inspector closed before replying." }))
          : wsRpcEval(target.webSocketDebuggerUrl, metroParsed.origin, expression),
      ),
    );
  },
  Effect.timeoutOrElse({
    duration: "25 seconds",
    orElse: () => Effect.fail(new MetricsError({ message: "Hermes inspector timed out." })),
  }),
);

function readTimeline(metroUrl: string): Effect.Effect<Timeline, MetricsError> {
  return evaluateHermes(metroUrl, "globalThis.__t3Behavior?.timeline?.() ?? null").pipe(
    Effect.flatMap((raw) => {
      if (typeof raw !== "string") {
        return Effect.fail(
          new MetricsError({ message: "__t3Behavior.timeline() unavailable (probe not loaded?)." }),
        );
      }
      return Effect.succeed(JSON.parse(raw) as Timeline);
    }),
  );
}

function readHeapMB(metroUrl: string): Effect.Effect<number | null> {
  return evaluateHermes(metroUrl, "globalThis.__t3Behavior?.heap?.() ?? null").pipe(
    Effect.map((raw) => {
      if (typeof raw !== "string") return null;
      const parsed = JSON.parse(raw) as { readonly bytes?: number | null };
      return typeof parsed.bytes === "number"
        ? Math.round((parsed.bytes / (1024 * 1024)) * 10) / 10
        : null;
    }),
    Effect.orElseSucceed(() => null),
  );
}

const waitForTimeline = Effect.fn("mobileMetrics.waitForTimeline")(function* (
  metroUrl: string,
  predicate: (timeline: Timeline) => boolean,
  timeoutMs: number,
  label: string,
) {
  const deadline = (yield* Clock.currentTimeMillis) + timeoutMs;
  let last: Timeline | null = null;
  let lastError: string | null = null;
  while ((yield* Clock.currentTimeMillis) < deadline) {
    const tl = yield* readTimeline(metroUrl).pipe(
      Effect.catch((error) => {
        lastError = error.message;
        return Effect.succeed(null);
      }),
    );
    if (tl !== null) {
      last = tl;
      if (predicate(tl)) return tl;
    }
    yield* Effect.sleep("200 millis");
  }
  const tail = last?.marks
    .slice(-12)
    .map((m) => `${Math.round(m.at)}:${m.mark}`)
    .join(" | ");
  return yield* new MetricsError({
    message: `Timed out waiting for ${label}. Last marks: ${tail ?? "none"}${lastError ? ` (lastError: ${lastError})` : ""}`,
  });
});

function launchApp(udid: string, bundlerUrl: string): Effect.Effect<void, MetricsError> {
  const devUrl = `${SCHEME}://expo-development-client/?url=${encodeURIComponent(bundlerUrl)}&disableOnboarding=1&disableFab=1&disableAutoLaunch=1`;
  return simctl(["openurl", udid, devUrl]).pipe(Effect.asVoid);
}

function sendAppToBackground(udid: string): Effect.Effect<void, MetricsError> {
  return simctl(["launch", udid, "com.apple.Preferences"]).pipe(Effect.asVoid);
}

function foregroundApp(udid: string): Effect.Effect<void, MetricsError> {
  return simctl(["openurl", udid, `${SCHEME}://`]).pipe(Effect.asVoid);
}

const program = Effect.scoped(
  Effect.gen(function* () {
    const opts = parseArgs(process.argv.slice(2));
    const checkout = process.cwd();
    const workDir = NodePath.join(NodePath.dirname(opts.out), "harness-runtime");
    NodeFS.mkdirSync(workDir, { recursive: true });

    const route = yield* deviceRoute(opts.serverPort, {
      latencyMs: opts.latencyMs,
      ...(opts.proxyPort ? { listenPort: opts.proxyPort } : {}),
      ...(opts.https
        ? {
            https: {
              caDir: NodePath.join(workDir, "ca"),
              certDir: NodePath.join(workDir, "leaf"),
              host: "127.0.0.1",
            },
          }
        : {}),
    });
    if (route.caCert) {
      yield* simctl(["keychain", opts.udid, "add-root-cert", route.caCert]);
      yield* Console.error(`[metrics] Trusted benchmark CA on simulator ${opts.udid}`);
    }

    let bundlerPort = opts.metroPort;
    if (opts.build === "release") {
      bundlerPort = yield* freePort();
      yield* Console.error(
        `[metrics] Compiling production Hermes bytecode from Metro :${opts.metroPort} -> proxy :${bundlerPort}...`,
      );
      const compiled = yield* serveReleaseBytecode({
        port: bundlerPort,
        metroPort: opts.metroPort,
        checkout,
        out: NodePath.join(workDir, "bytecode"),
        platform: "ios",
        minify: true,
      });
      yield* Console.error(
        `[metrics] Serving ${Math.round(compiled.bytes / 1024)} KB release .hbc on :${bundlerPort}`,
      );
    }
    const bundlerUrl = `http://localhost:${bundlerPort}`;
    const metroUrl = `http://localhost:${opts.metroPort}`;

    yield* simctl(["terminate", opts.udid, APP_ID]).pipe(Effect.ignore);
    yield* Effect.sleep("500 millis");
    yield* launchApp(opts.udid, bundlerUrl);
    yield* waitForTimeline(
      metroUrl,
      (tl) => tl.marks.some((m) => m.mark === "js-start"),
      30_000,
      "initial boot",
    );

    if (!opts.skipPair) {
      yield* Console.error(
        "[metrics] Clearing old environments and pairing to proxied qa_sandbox...",
      );
      const removed = yield* evaluateHermes(
        metroUrl,
        "globalThis.__t3Behavior.forgetAllEnvironments()",
      );
      yield* Console.error(`[metrics] Cleared old environments: ${JSON.stringify(removed)}`);
      yield* Effect.sleep("500 millis");
      const credential = yield* mintPairingCredential(checkout, opts.baseDir);
      const pairingUrl = `${route.scheme}://127.0.0.1:${route.port}/pair#token=${encodeURIComponent(credential)}`;
      yield* Console.error(
        `[metrics] Pairing via ${route.scheme}://127.0.0.1:${route.port}/pair ...`,
      );
      const pairResult = yield* evaluateHermes(
        metroUrl,
        `globalThis.__t3Behavior.pair(${JSON.stringify(pairingUrl)})`,
      );
      yield* Console.error(
        `[metrics] Pair command result: ${JSON.stringify(pairResult).slice(0, 300)}`,
      );
      yield* waitForTimeline(
        metroUrl,
        (tl) =>
          tl.marks.some((m) => m.mark.startsWith("connection:") && m.mark.endsWith(":connected")) &&
          tl.marks.some((m) => m.mark.startsWith("shell:") && m.mark.endsWith(":live")),
        30_000,
        "initial pair sync",
      );
      yield* Console.error("[metrics] Paired and synchronized; letting caches flush (2s)...");
      yield* Effect.sleep("2 seconds");
    }

    const reopens: Reopen[] = [];

    for (let round = 1; round <= opts.rounds; round++) {
      yield* Console.error(`[metrics] reopen-cold round ${round}/${opts.rounds}...`);
      const pre = yield* readTimeline(metroUrl);
      const beforeBgAt = pre.now ?? pre.marks.at(-1)?.at ?? 0;
      yield* sendAppToBackground(opts.udid);
      yield* waitForTimeline(
        metroUrl,
        (tl) => tl.marks.some((m) => m.at > beforeBgAt && m.mark === "app:background"),
        10_000,
        "cold background",
      ).pipe(Effect.ignore);
      yield* Effect.sleep("1 second");
      yield* simctl(["terminate", opts.udid, APP_ID]).pipe(Effect.ignore);
      yield* Effect.sleep("500 millis");
      yield* launchApp(opts.udid, bundlerUrl);
      const tl = yield* waitForTimeline(
        metroUrl,
        (candidate) => {
          if (candidate.bootId && pre.bootId && candidate.bootId === pre.bootId) return false;
          const r = reopenOf(candidate, { case: "reopen-cold", round });
          return r.connectedMs !== null && r.shellMs !== null && r.splashMs !== null;
        },
        30_000,
        `reopen-cold r${round}`,
      );
      yield* Effect.sleep("500 millis");
      const settled = yield* readTimeline(metroUrl).pipe(Effect.orElseSucceed(() => tl));
      const heapMB = yield* readHeapMB(metroUrl);
      const earlySocketRaw = yield* evaluateHermes(
        metroUrl,
        "globalThis.__t3Behavior?.earlySocket?.() ?? null",
      ).pipe(Effect.orElseSucceed(() => null));
      const row = { ...reopenOf(settled, { case: "reopen-cold", round }), heapMB };
      reopens.push(row);
      yield* Console.error(
        `[metrics] reopen-cold r${round}: ${JSON.stringify(row)} earlySocket=${String(earlySocketRaw)}`,
      );
      yield* Effect.sleep("1 second");
    }

    for (let round = 1; round <= opts.rounds; round++) {
      yield* Console.error(`[metrics] reopen-warm round ${round}/${opts.rounds}...`);
      const before = yield* readTimeline(metroUrl);
      const bootIdBefore = before.bootId ?? null;
      const beforeBgAt = before.now ?? before.marks.at(-1)?.at ?? 0;
      yield* sendAppToBackground(opts.udid);
      const bgTl = yield* waitForTimeline(
        metroUrl,
        (tl) => tl.marks.some((m) => m.at > beforeBgAt && m.mark === "app:background"),
        10_000,
        `reopen-warm r${round} background`,
      );
      const backgroundAt =
        bgTl.marks.find((m) => m.at > beforeBgAt && m.mark === "app:background")?.at ?? beforeBgAt;
      yield* Effect.sleep("1 second");
      const blackholed = route.blackholeDeviceConnections();
      yield* Console.error(
        `[metrics] reopen-warm r${round}: blackholed ${blackholed} half-open connection(s)`,
      );
      if (blackholed === 0) {
        return yield* new MetricsError({
          message: `reopen-warm r${round}: no active proxied device socket to blackhole.`,
        });
      }
      yield* foregroundApp(opts.udid);
      const tl = yield* waitForTimeline(
        metroUrl,
        (candidate) => {
          if (bootIdBefore && candidate.bootId && candidate.bootId !== bootIdBefore) return true;
          const r = reopenOf(
            candidate,
            { case: "reopen-warm", round },
            { origin: "app:active", afterAt: backgroundAt },
          );
          return r.connectedMs !== null && r.shellMs !== null;
        },
        25_000,
        `reopen-warm r${round}`,
      );
      if (bootIdBefore && tl.bootId && tl.bootId !== bootIdBefore) {
        return yield* new MetricsError({
          message: `reopen-warm r${round}: JS reloaded instead of warm-resuming.`,
        });
      }
      const row = reopenOf(
        tl,
        { case: "reopen-warm", round },
        { origin: "app:active", afterAt: backgroundAt },
      );
      reopens.push(row);
      yield* Console.error(`[metrics] reopen-warm r${round}: ${JSON.stringify(row)}`);
      yield* Effect.sleep("1 second");
    }

    const summary = Object.fromEntries(summarizeReopens(reopens));
    const payload = {
      meta: {
        timestamp: new Date().toISOString(),
        udid: opts.udid,
        build: opts.build,
        https: opts.https,
        latencyMs: opts.latencyMs,
        rounds: opts.rounds,
      },
      reopens,
      summary,
    };
    NodeFS.mkdirSync(NodePath.dirname(opts.out), { recursive: true });
    NodeFS.writeFileSync(opts.out, `${JSON.stringify(payload, null, 2)}\n`);
    yield* Console.log(`\nSaved metrics to ${opts.out}`);
    yield* Console.log(JSON.stringify(summary, null, 2));

    if (opts.compare && NodeFS.existsSync(opts.compare)) {
      const base = JSON.parse(NodeFS.readFileSync(opts.compare, "utf8")) as {
        readonly reopens: ReadonlyArray<Reopen>;
      };
      yield* Console.log(`\n${formatComparisonMarkdown(base.reopens, reopens)}`);
    }
  }),
);

Effect.runPromise(program).catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
