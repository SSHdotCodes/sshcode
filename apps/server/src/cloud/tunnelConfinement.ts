/**
 * macOS `sandbox-exec` confinement for T3 Connect's managed `cloudflared` process.
 *
 * The relay configures a managed tunnel's ingress remotely, so without OS-level
 * confinement it could point `cloudflared` at any loopback port, LAN host, or
 * Unix socket reachable by the owner's user. This module generates a per-boot
 * Seatbelt profile that permits outbound origin connections only to TCP `<port>`
 * on this Mac's local addresses (plus Cloudflare's edge on port 7844 and DNS),
 * and runs the canary self-test before starting a confined connector.
 *
 * Residual exposure inherent to Seatbelt's `*` / `localhost` network predicates:
 * - TCP `<port>` is reachable on every local address of this Mac (`127.0.0.1`,
 *   `::1`, LAN IP, Tailscale IP), not strictly `127.0.0.1`.
 * - Outbound TCP/UDP 53 and 7844 are reachable to any remote host (LAN or
 *   internet); `localhost:53` is allowed only when `/private/var/run/resolv.conf`
 *   configures a loopback nameserver.
 * - `/private/var/run/mDNSResponder` is allowed for macOS DNS resolution.
 */
// @effect-diagnostics-next-line nodeBuiltinImport:off -- Canary self-test opens raw loopback TCP and Unix sockets and resolves executable symlinks.
import * as NodeCrypto from "node:crypto";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- Canary self-test checks /usr/bin/sandbox-exec, /usr/bin/nc, resolv.conf, and executable realpath.
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- Joins canary socket path segments.
import * as NodePath from "node:path";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ServerConfig from "../config.ts";
import { ServerSettingsService } from "../serverSettings.ts";

export const SANDBOX_EXEC_PATH = "/usr/bin/sandbox-exec";
export const NC_PROBE_PATH = "/usr/bin/nc";
export const RESOLV_CONF_PATH = "/private/var/run/resolv.conf";

export const CONFINEMENT_PAUSED_MESSAGE =
  "T3 Connect is paused: SSHCode couldn't limit the tunnel to its own port. LAN and Tailscale still work.";

// macOS sockaddr_un.sun_path is 104 bytes including NUL; keep a safety margin.
const MAX_UNIX_SOCKET_PATH_BYTES = 100;
const PROBE_TIMEOUT = Duration.seconds(5);

export type ConfinementProbeTarget =
  | { readonly kind: "tcp"; readonly host: "127.0.0.1"; readonly port: number }
  | { readonly kind: "unix"; readonly socketPath: string };

export interface ConfinementProbeOutcome {
  readonly connected: boolean;
  readonly exitCode?: number;
  readonly error?: string;
}

export type ConfinementProber = (input: {
  readonly profile: string;
  readonly target: ConfinementProbeTarget;
}) => Effect.Effect<ConfinementProbeOutcome>;

export interface ConfinementSelfTestResult {
  readonly passed: boolean;
  readonly checkedAt: string;
  readonly mainPort: number;
  readonly mainPortConnected: boolean;
  readonly tcpCanaryUntouched: boolean;
  readonly unixCanaryUntouched: boolean;
  readonly reason?: string;
}

export interface ManagedTunnelConfinementStatus {
  readonly confined: boolean;
  readonly fallback: boolean;
  readonly selfTestPassed: boolean | null;
  readonly selfTestCheckedAt: string | null;
  readonly reason?: string;
  readonly fallbackAt?: string;
  readonly fallbackReason?: string;
}

export interface ManagedTunnelConfinementShape {
  readonly platform: NodeJS.Platform;
  readonly sandboxExecPath: string;
  readonly resolveExecutablePaths: (executablePath: string) => Effect.Effect<ReadonlyArray<string>>;
  readonly allowLoopbackDns?: () => boolean;
  readonly runSelfTest: (input: {
    readonly mainPort: number;
    readonly profile: string;
    readonly controlDir?: string;
  }) => Effect.Effect<ConfinementSelfTestResult>;
}

/**
 * Optional service override for testing confinement without real `sandbox-exec`
 * or canary sockets. When omitted, `ManagedEndpointRuntime` uses the live macOS
 * implementation from this module.
 */
export class ManagedTunnelConfinement extends Context.Service<
  ManagedTunnelConfinement,
  ManagedTunnelConfinementShape
>()("t3/cloud/tunnelConfinement/ManagedTunnelConfinement") {}

export function hasControlCharacters(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 0x1f || code === 0x7f) {
      return true;
    }
  }
  return false;
}

function escapeSbplString(value: string): string {
  if (hasControlCharacters(value)) {
    throw new RangeError("Sandbox profile paths cannot contain control characters.");
  }
  return value.replaceAll("\\", "\\\\").replaceAll('"', '\\"');
}

function assertValidPort(port: number): void {
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new RangeError(`Invalid confinement port: ${port}`);
  }
}

function dedupePaths(paths: ReadonlyArray<string>): ReadonlyArray<string> {
  const seen = new Set<string>();
  const result: Array<string> = [];
  for (const entry of paths) {
    const trimmed = entry.trim();
    if (trimmed.length === 0 || seen.has(trimmed)) continue;
    seen.add(trimmed);
    result.push(trimmed);
  }
  return result;
}

function isLoopbackNameserverAddress(rawAddress: string): boolean {
  const withoutZone = rawAddress.split("%")[0]?.trim().toLowerCase() ?? "";
  if (withoutZone.length === 0) return false;
  if (/^127\.(?:\d{1,3}\.){2}\d{1,3}$/u.test(withoutZone)) return true;
  if (withoutZone === "::1" || withoutZone === "0:0:0:0:0:0:0:1") return true;
  if (/^::ffff:127\.(?:\d{1,3}\.){2}\d{1,3}$/u.test(withoutZone)) return true;
  return false;
}

/**
 * Parses `resolv.conf` text and returns true when any configured `nameserver`
 * points to a loopback address (`127.0.0.0/8`, `::1`, or IPv4-mapped loopback).
 */
export function hasLoopbackNameserver(resolvConfContent: string): boolean {
  for (const rawLine of resolvConfContent.split(/\r?\n/u)) {
    const line = rawLine.replace(/[#;].*$/u, "").trim();
    const match = /^nameserver\s+(\S+)/iu.exec(line);
    if (match?.[1] && isLoopbackNameserverAddress(match[1])) {
      return true;
    }
  }
  return false;
}

export function detectLoopbackDnsResolver(resolvConfPath = RESOLV_CONF_PATH): boolean {
  try {
    return hasLoopbackNameserver(NodeFS.readFileSync(resolvConfPath, "utf8"));
  } catch {
    return false;
  }
}

/**
 * Generates a macOS Seatbelt (SBPL) profile for a managed `cloudflared` process
 * and its `/usr/bin/nc` self-test probe.
 *
 * Outbound network access is default-denied, allowing only:
 * - Cloudflare Tunnel edge (TCP and UDP port 7844)
 * - DNS (TCP and UDP port 53, plus `/private/var/run/mDNSResponder`;
 *   `localhost:53` only when the Mac's resolver uses a loopback nameserver)
 * - Local TCP connections strictly to `localhost:<port>` (after denying `localhost:*`)
 *
 * All other ports on this Mac's interfaces, non-7844/53 remote ports, and all
 * other Unix sockets are refused by the kernel.
 */
export function generateCloudflaredSandboxProfile(input: {
  readonly port: number;
  readonly executablePaths?: ReadonlyArray<string>;
  readonly allowLoopbackDns?: boolean;
}): string {
  assertValidPort(input.port);
  const allowLoopbackDns = input.allowLoopbackDns ?? detectLoopbackDnsResolver();
  const allowedExecutables = dedupePaths([NC_PROBE_PATH, ...(input.executablePaths ?? [])]);
  const executableLiterals = allowedExecutables
    .map((entry) => `  (literal "${escapeSbplString(entry)}")`)
    .join("\n");

  return [
    "(version 1)",
    "(deny default)",
    "(allow process-exec",
    `${executableLiterals})`,
    "(allow file-map-executable",
    executableLiterals,
    '  (subpath "/usr/lib")',
    '  (subpath "/System/Library")',
    '  (subpath "/System/Volumes/Preboot/Cryptexes/OS"))',
    "(allow file-read-metadata)",
    "(allow file-read-data",
    '  (literal "/")',
    executableLiterals,
    '  (literal "/dev/null")',
    '  (literal "/dev/urandom")',
    '  (literal "/dev/random")',
    '  (literal "/private/var/run/resolv.conf")',
    '  (subpath "/usr/lib")',
    '  (subpath "/System/Library")',
    '  (subpath "/System/Volumes/Preboot/Cryptexes/OS")',
    '  (subpath "/Library/Preferences")',
    '  (subpath "/Library/Keychains")',
    '  (subpath "/Library/Security")',
    '  (subpath "/private/etc")',
    '  (subpath "/private/var/db/timezone"))',
    '(allow file-write-data (literal "/dev/null"))',
    "(allow sysctl-read)",
    "(allow mach-lookup",
    '  (global-name "com.apple.trustd.agent")',
    '  (global-name "com.apple.SystemConfiguration.configd")',
    '  (global-name "com.apple.SystemConfiguration.DNSConfiguration"))',
    '(allow network-bind (local ip "localhost:*"))',
    '(allow network-inbound (local ip "localhost:*"))',
    '(allow network-bind (local udp "*:*"))',
    "(deny network-outbound (remote unix-socket))",
    '(allow network-outbound (literal "/private/var/run/mDNSResponder"))',
    '(allow network-outbound (remote tcp "*:7844"))',
    '(allow network-outbound (remote udp "*:7844"))',
    '(allow network-outbound (remote udp "*:53"))',
    '(allow network-outbound (remote tcp "*:53"))',
    '(deny network-outbound (remote ip "localhost:*"))',
    ...(allowLoopbackDns
      ? [
          '(allow network-outbound (remote udp "localhost:53"))',
          '(allow network-outbound (remote tcp "localhost:53"))',
        ]
      : []),
    `(allow network-outbound (remote tcp "localhost:${input.port}"))`,
    "",
  ].join("\n");
}

/**
 * Resolves the executable path and its symlink target (if any), since macOS
 * Seatbelt matches `process-exec` and `file-read-data` against canonical paths.
 */
export function resolveConfinementExecutablePaths(executablePath: string): ReadonlyArray<string> {
  if (hasControlCharacters(executablePath)) {
    return [executablePath];
  }
  try {
    const resolved = NodeFS.realpathSync(executablePath);
    return dedupePaths([executablePath, resolved]);
  } catch {
    return dedupePaths([executablePath]);
  }
}

export function makeSandboxExecProber(
  spawner: ChildProcessSpawner.ChildProcessSpawner["Service"],
  options?: {
    readonly sandboxExecPath?: string;
    readonly ncPath?: string;
  },
): ConfinementProber {
  const sandboxExecPath = options?.sandboxExecPath ?? SANDBOX_EXEC_PATH;
  const ncPath = options?.ncPath ?? NC_PROBE_PATH;

  return ({ profile, target }) => {
    // On macOS BSD nc, `-z -w1` connects and exits 0 for TCP, while `-z -w1 -U`
    // exits 1 even when a Unix connect succeeds; `-w1 -U` with closed stdin
    // exits 0 on connect and non-zero on EPERM.
    const ncArgs =
      target.kind === "tcp"
        ? ["-z", "-w1", target.host, String(target.port)]
        : ["-w1", "-U", target.socketPath];

    return Effect.scoped(
      Effect.gen(function* () {
        const handle = yield* spawner.spawn(
          ChildProcess.make(sandboxExecPath, ["-p", profile, ncPath, ...ncArgs], {
            shell: false,
            stdin: "ignore",
            stdout: "ignore",
            stderr: "ignore",
          }),
        );
        const exitCode = yield* handle.exitCode.pipe(Effect.timeoutOption(PROBE_TIMEOUT));
        if (Option.isNone(exitCode)) {
          yield* handle.kill().pipe(Effect.ignore);
          return { connected: false, error: "probe timed out" } satisfies ConfinementProbeOutcome;
        }
        const code = Number(exitCode.value);
        return {
          connected: code === 0,
          exitCode: code,
        } satisfies ConfinementProbeOutcome;
      }),
    ).pipe(
      Effect.catch((cause) =>
        Effect.succeed({
          connected: false,
          error: String(cause),
        } satisfies ConfinementProbeOutcome),
      ),
    );
  };
}

interface CanaryTcpListener {
  readonly port: number;
  readonly connections: () => number;
  readonly close: () => Promise<void>;
}

interface CanaryUnixListener {
  readonly socketPath: string;
  readonly connections: () => number;
  readonly close: () => Promise<void>;
}

function openTcpCanary(): Promise<CanaryTcpListener> {
  return new Promise((resolve, reject) => {
    let count = 0;
    const server = NodeNet.createServer((socket) => {
      count += 1;
      socket.destroy();
    });
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (address === null || typeof address === "string") {
        server.close(() => reject(new Error("Could not resolve canary TCP port.")));
        return;
      }
      resolve({
        port: address.port,
        connections: () => count,
        close: () =>
          new Promise<void>((done) => {
            server.close(() => done());
          }),
      });
    });
  });
}

function openUnixCanary(controlDir?: string): Promise<CanaryUnixListener> {
  return new Promise((resolve, reject) => {
    const suffix = NodeCrypto.randomBytes(6).toString("hex");
    const fileName = `cf-canary-${suffix}.sock`;
    let createdFallbackDir: string | null = null;
    let socketPath: string;

    try {
      const preferred = controlDir ? NodePath.join(controlDir, fileName) : null;
      if (
        preferred !== null &&
        Buffer.byteLength(preferred, "utf8") <= MAX_UNIX_SOCKET_PATH_BYTES
      ) {
        NodeFS.mkdirSync(controlDir!, { recursive: true, mode: 0o700 });
        socketPath = preferred;
      } else {
        createdFallbackDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-cf-"));
        NodeFS.chmodSync(createdFallbackDir, 0o700);
        socketPath = NodePath.join(createdFallbackDir, fileName);
      }
    } catch (error) {
      reject(error);
      return;
    }

    const cleanupFiles = () => {
      try {
        NodeFS.rmSync(socketPath, { force: true });
      } catch {
        // Ignore best-effort cleanup errors.
      }
      if (createdFallbackDir !== null) {
        try {
          NodeFS.rmSync(createdFallbackDir, { recursive: true, force: true });
        } catch {
          // Ignore best-effort cleanup errors.
        }
      }
    };

    let count = 0;
    const server = NodeNet.createServer((socket) => {
      count += 1;
      socket.destroy();
    });
    server.once("error", (error) => {
      cleanupFiles();
      reject(error);
    });
    server.listen(socketPath, () => {
      try {
        NodeFS.chmodSync(socketPath, 0o600);
      } catch {
        // Ignore chmod failure on platforms that ignore socket permissions.
      }
      resolve({
        socketPath,
        connections: () => count,
        close: () =>
          new Promise<void>((done) => {
            server.close(() => {
              cleanupFiles();
              done();
            });
          }),
      });
    });
  });
}

export interface RunConfinementSelfTestInput {
  readonly mainPort: number;
  readonly profile: string;
  readonly prober: ConfinementProber;
  readonly controlDir?: string;
  readonly platform?: NodeJS.Platform;
  readonly checkBinaries?: () => boolean;
}

function defaultCheckBinaries(): boolean {
  try {
    NodeFS.accessSync(SANDBOX_EXEC_PATH, NodeFS.constants.X_OK);
    NodeFS.accessSync(NC_PROBE_PATH, NodeFS.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Runs the confinement self-test (A-E0d item 3): opens a canary loopback TCP
 * listener and a canary Unix socket, runs the probe under the exact generated
 * profile against the main port and both canaries, and succeeds only when the
 * main port connects and neither canary sees any connection.
 */
export const runConfinementSelfTest = Effect.fn("tunnelConfinement.runSelfTest")(function* (
  input: RunConfinementSelfTestInput,
): Effect.fn.Return<ConfinementSelfTestResult> {
  const checkedAt = DateTime.formatIso(yield* DateTime.now);
  const platform = input.platform ?? (yield* HostProcess.Platform);

  const failResult = (
    reason: string,
    flags?: {
      readonly mainPortConnected?: boolean;
      readonly tcpCanaryUntouched?: boolean;
      readonly unixCanaryUntouched?: boolean;
    },
  ): ConfinementSelfTestResult => ({
    passed: false,
    checkedAt,
    mainPort: input.mainPort,
    mainPortConnected: flags?.mainPortConnected ?? false,
    tcpCanaryUntouched: flags?.tcpCanaryUntouched ?? false,
    unixCanaryUntouched: flags?.unixCanaryUntouched ?? false,
    reason,
  });

  if (platform !== "darwin") {
    return failResult(`Managed tunnel confinement is not supported on ${platform}.`);
  }
  if (!Number.isInteger(input.mainPort) || input.mainPort < 1 || input.mainPort > 65_535) {
    return failResult(`Invalid main port for confinement self-test: ${input.mainPort}.`);
  }
  if (input.controlDir !== undefined && hasControlCharacters(input.controlDir)) {
    return failResult("Control directory path contains invalid control characters.");
  }
  const checkBinaries = input.checkBinaries ?? defaultCheckBinaries;
  if (!checkBinaries()) {
    return failResult("sandbox-exec or /usr/bin/nc is not available on this Mac.");
  }

  return yield* Effect.scoped(
    Effect.gen(function* () {
      const tcpCanary = yield* Effect.acquireRelease(
        Effect.tryPromise(() => openTcpCanary()),
        (canary) => Effect.promise(() => canary.close()).pipe(Effect.ignore),
      );
      const unixCanary = yield* Effect.acquireRelease(
        Effect.tryPromise(() => openUnixCanary(input.controlDir)),
        (canary) => Effect.promise(() => canary.close()).pipe(Effect.ignore),
      );

      const mainProbe = yield* input.prober({
        profile: input.profile,
        target: { kind: "tcp", host: "127.0.0.1", port: input.mainPort },
      });
      const tcpCanaryProbe = yield* input.prober({
        profile: input.profile,
        target: { kind: "tcp", host: "127.0.0.1", port: tcpCanary.port },
      });
      const unixCanaryProbe = yield* input.prober({
        profile: input.profile,
        target: { kind: "unix", socketPath: unixCanary.socketPath },
      });

      const mainPortConnected = mainProbe.connected;
      const tcpCanaryUntouched = !tcpCanaryProbe.connected && tcpCanary.connections() === 0;
      const unixCanaryUntouched = !unixCanaryProbe.connected && unixCanary.connections() === 0;

      if (!mainPortConnected) {
        return failResult(
          `Confinement self-test could not reach the server's main port (${input.mainPort}).`,
          { mainPortConnected, tcpCanaryUntouched, unixCanaryUntouched },
        );
      }
      if (!tcpCanaryUntouched) {
        return failResult("Confinement self-test reached the loopback TCP canary port.", {
          mainPortConnected,
          tcpCanaryUntouched,
          unixCanaryUntouched,
        });
      }
      if (!unixCanaryUntouched) {
        return failResult("Confinement self-test reached the canary Unix socket.", {
          mainPortConnected,
          tcpCanaryUntouched,
          unixCanaryUntouched,
        });
      }

      return {
        passed: true,
        checkedAt,
        mainPort: input.mainPort,
        mainPortConnected,
        tcpCanaryUntouched,
        unixCanaryUntouched,
      } satisfies ConfinementSelfTestResult;
    }),
  ).pipe(
    Effect.catch((cause) =>
      Effect.succeed(
        failResult(`Confinement self-test failed to start canaries: ${String(cause)}`),
      ),
    ),
  );
});

export type PreparedConfinement =
  | { readonly ok: true; readonly profile: string; readonly checkedAt: string }
  | { readonly ok: false; readonly checkedAt: string; readonly reason: string };

/**
 * Validates paths/port, generates the Seatbelt profile, and runs the canary
 * self-test without throwing defects on control characters or bad inputs.
 */
export const prepareManagedTunnelConfinement = Effect.fn("tunnelConfinement.prepare")(
  function* (input: {
    readonly confinement: ManagedTunnelConfinementShape;
    readonly executablePath: string;
    readonly originPort: number | undefined;
    readonly controlDir?: string | undefined;
  }): Effect.fn.Return<PreparedConfinement> {
    const nowIso = DateTime.formatIso(yield* DateTime.now);
    if (
      input.originPort === undefined ||
      !Number.isInteger(input.originPort) ||
      input.originPort < 1 ||
      input.originPort > 65_535
    ) {
      return {
        ok: false,
        checkedAt: nowIso,
        reason: "Server local port is unknown; cannot build confinement profile.",
      };
    }
    if (hasControlCharacters(input.executablePath)) {
      return {
        ok: false,
        checkedAt: nowIso,
        reason: "Relay client executable path contains invalid control characters.",
      };
    }
    if (input.controlDir !== undefined && hasControlCharacters(input.controlDir)) {
      return {
        ok: false,
        checkedAt: nowIso,
        reason: "Control directory path contains invalid control characters.",
      };
    }
    const executablePaths = yield* input.confinement
      .resolveExecutablePaths(input.executablePath)
      .pipe(
        Effect.catchCause(() => Effect.succeed([input.executablePath] as ReadonlyArray<string>)),
      );
    const profileResult = yield* Effect.try({
      try: () =>
        generateCloudflaredSandboxProfile({
          port: input.originPort!,
          executablePaths,
          ...(input.confinement.allowLoopbackDns !== undefined
            ? { allowLoopbackDns: input.confinement.allowLoopbackDns() }
            : {}),
        }),
      catch: (cause) =>
        cause instanceof Error ? cause.message : `Could not generate confinement profile: ${cause}`,
    }).pipe(Effect.result);
    if (profileResult._tag === "Failure") {
      return {
        ok: false,
        checkedAt: nowIso,
        reason: profileResult.failure,
      };
    }
    const selfTest = yield* input.confinement
      .runSelfTest({
        mainPort: input.originPort,
        profile: profileResult.success,
        ...(input.controlDir !== undefined ? { controlDir: input.controlDir } : {}),
      })
      .pipe(
        Effect.catchCause((cause) =>
          Effect.succeed({
            passed: false,
            checkedAt: nowIso,
            mainPort: input.originPort!,
            mainPortConnected: false,
            tcpCanaryUntouched: false,
            unixCanaryUntouched: false,
            reason: `Confinement self-test failed unexpectedly: ${String(cause)}`,
          } satisfies ConfinementSelfTestResult),
        ),
      );
    if (!selfTest.passed) {
      return {
        ok: false,
        checkedAt: selfTest.checkedAt,
        reason: selfTest.reason ?? "Confinement self-test failed.",
      };
    }
    return {
      ok: true,
      profile: profileResult.success,
      checkedAt: selfTest.checkedAt,
    };
  },
);

export function mergeConfinementStatus(
  previous: ManagedTunnelConfinementStatus | null,
  next: {
    readonly confined: boolean;
    readonly fallback: boolean;
    readonly selfTestPassed?: boolean | null;
    readonly selfTestCheckedAt?: string | null;
    readonly reason?: string;
    readonly fallbackAt?: string;
    readonly fallbackReason?: string;
  },
): ManagedTunnelConfinementStatus {
  const fallbackAt = next.fallbackAt ?? previous?.fallbackAt;
  const fallbackReason = next.fallbackReason ?? previous?.fallbackReason;
  return {
    confined: next.confined,
    fallback: next.fallback,
    selfTestPassed:
      next.selfTestPassed !== undefined ? next.selfTestPassed : (previous?.selfTestPassed ?? null),
    selfTestCheckedAt:
      next.selfTestCheckedAt !== undefined
        ? next.selfTestCheckedAt
        : (previous?.selfTestCheckedAt ?? null),
    ...(next.reason !== undefined ? { reason: next.reason } : {}),
    ...(fallbackAt !== undefined ? { fallbackAt } : {}),
    ...(fallbackReason !== undefined ? { fallbackReason } : {}),
  };
}

const SETTING_READ_TIMEOUT = Duration.seconds(2);

const CLOUDFLARED_RUN_ARGS = [
  "tunnel",
  "--no-autoupdate",
  "--loglevel",
  "info",
  "--output",
  "default",
  "--metrics",
  "127.0.0.1:0",
  "run",
] as const;

export function buildManagedConnectorCommand(input: {
  readonly sandboxExecPath: string;
  readonly executablePath: string;
  readonly connectorToken: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly profile: string | null;
  readonly forceKillAfter: Duration.Duration;
}) {
  const options = {
    detached: false,
    forceKillAfter: input.forceKillAfter,
    env: {
      ...input.env,
      // cloudflared otherwise still offers the edge classical P-256 key agreement after its
      // hybrid groups. The server's own value wins. The lookup is by this exact name: a
      // differently cased one (Windows allows it) is not seen, and this one is added beside it.
      ...(input.env.TUNNEL_POST_QUANTUM?.trim() ? {} : { TUNNEL_POST_QUANTUM: "true" }),
      TUNNEL_TOKEN: input.connectorToken,
    },
    shell: false,
    stderr: "pipe" as const,
    stdout: "pipe" as const,
  };
  return input.profile !== null
    ? ChildProcess.make(
        input.sandboxExecPath,
        ["-p", input.profile, input.executablePath, ...CLOUDFLARED_RUN_ARGS],
        options,
      )
    : ChildProcess.make(input.executablePath, [...CLOUDFLARED_RUN_ARGS], options);
}

export interface ManagedConfinementOptions {
  /** Local TCP port of this server's main HTTP listener, allowed inside the confinement profile. */
  readonly originPort?: number;
  /** Require-mode hook: when true, `cloudflared` must never start unconfined. */
  readonly mustConfine?: boolean;
}

export type ManagedConfinementLaunch =
  | {
      readonly kind: "plain";
      readonly profile: null;
      readonly confined: false;
      readonly confinementFallback: false;
      readonly originPort: number | undefined;
      readonly mustConfine: false;
    }
  | {
      readonly kind: "confined";
      readonly profile: string;
      readonly confined: true;
      readonly confinementFallback: false;
      readonly originPort: number | undefined;
      readonly mustConfine: boolean;
    }
  | {
      readonly kind: "fallback";
      readonly profile: null;
      readonly confined: false;
      readonly confinementFallback: true;
      readonly originPort: number | undefined;
      readonly mustConfine: false;
    }
  | {
      readonly kind: "refused";
      readonly reason: string;
    };

/**
 * Owns in-memory confinement options, setting reads (preserving the current
 * mode on read errors/defects), canary self-test execution, and one-shot
 * fallback state for `CloudManagedEndpointRuntime`.
 */
export const makeManagedConfinementController = (
  spawner: ChildProcessSpawner.ChildProcessSpawner["Service"],
) =>
  Effect.gen(function* () {
    const serverSettingsOption = yield* Effect.serviceOption(ServerSettingsService);
    const serverConfigOption = yield* Effect.serviceOption(ServerConfig.ServerConfig);
    const platform = yield* HostProcess.Platform;
    const confinementOverride = yield* Effect.serviceOption(ManagedTunnelConfinement);
    const confinement = Option.getOrElse(confinementOverride, () =>
      makeLiveManagedTunnelConfinement(spawner, platform),
    );
    const desiredOptionsRef = yield* Ref.make<ManagedConfinementOptions>({});
    const lastSettingRef = yield* Ref.make(false);
    const statusRef = yield* Ref.make<ManagedTunnelConfinementStatus | null>(null);
    const nextStartFallbackRef = yield* Ref.make<{
      readonly configKey: string;
      readonly reason: string;
      readonly fallbackAt: string;
    } | null>(null);

    const readSettingEnabled = Option.match(serverSettingsOption, {
      onNone: () => Effect.succeed(false),
      onSome: (settingsService) =>
        settingsService.getSettings.pipe(
          Effect.map((settings) => settings.confineManagedTunnel === true),
          Effect.tap((enabled) => Ref.set(lastSettingRef, enabled)),
          // This read sits in front of every tunnel start, so it may never hold
          // one up: a slow read counts like a failed one.
          Effect.timeoutOption(SETTING_READ_TIMEOUT),
          Effect.flatMap(
            Option.match({
              onNone: () => Ref.get(lastSettingRef),
              onSome: (enabled) => Effect.succeed(enabled),
            }),
          ),
          // Keep the current mode on any typed error or defect so a settings
          // read problem never flips confinement or fails a reconcile.
          Effect.catchCause(() => Ref.get(lastSettingRef)),
        ),
    });

    const updateOptions = (
      isDisabled: boolean,
      configChanged: boolean,
      incoming?: ManagedConfinementOptions,
    ) =>
      Effect.gen(function* () {
        if (configChanged) {
          yield* Ref.set(nextStartFallbackRef, null);
        }
        const previous = yield* Ref.get(desiredOptionsRef);
        const next: ManagedConfinementOptions = isDisabled
          ? {}
          : {
              ...(incoming?.originPort !== undefined
                ? { originPort: incoming.originPort }
                : previous.originPort !== undefined
                  ? { originPort: previous.originPort }
                  : {}),
              ...(incoming?.mustConfine !== undefined
                ? { mustConfine: incoming.mustConfine }
                : previous.mustConfine !== undefined
                  ? { mustConfine: previous.mustConfine }
                  : {}),
            };
        yield* Ref.set(desiredOptionsRef, next);
        return next;
      });

    const resolveOptions = (incoming?: ManagedConfinementOptions) =>
      incoming !== undefined ? Effect.succeed(incoming) : Ref.get(desiredOptionsRef);

    const canReuseActive = (
      active: { readonly confined: boolean; readonly originPort: number | undefined },
      options: ManagedConfinementOptions,
    ) =>
      (options.mustConfine !== true || active.confined) &&
      (!active.confined ||
        options.originPort === undefined ||
        active.originPort === options.originPort);

    const onDisabled = Ref.update(statusRef, (previous) =>
      previous ? { ...previous, confined: false } : null,
    );

    const prepareLaunch = (input: {
      readonly configKey: string;
      readonly executablePath: string;
      readonly options: ManagedConfinementOptions;
      readonly tunnelId?: string;
      readonly tunnelName?: string;
    }): Effect.Effect<ManagedConfinementLaunch> =>
      Effect.gen(function* () {
        const mustConfine = input.options.mustConfine === true;
        const originPort = input.options.originPort;
        const pendingFallback = yield* Ref.getAndSet(nextStartFallbackRef, null);
        const activeFallback =
          !mustConfine && pendingFallback?.configKey === input.configKey ? pendingFallback : null;
        if (activeFallback !== null) {
          yield* Ref.update(statusRef, (previous) =>
            mergeConfinementStatus(previous, {
              confined: false,
              fallback: true,
              reason: activeFallback.reason,
              fallbackAt: activeFallback.fallbackAt,
              fallbackReason: activeFallback.reason,
            }),
          );
          return {
            kind: "fallback",
            profile: null,
            confined: false,
            confinementFallback: true,
            originPort,
            mustConfine: false,
          } satisfies ManagedConfinementLaunch;
        }
        const wantConfined = mustConfine || (yield* readSettingEnabled);
        if (!wantConfined) {
          return {
            kind: "plain",
            profile: null,
            confined: false,
            confinementFallback: false,
            originPort,
            mustConfine: false,
          } satisfies ManagedConfinementLaunch;
        }
        const prepared = yield* prepareManagedTunnelConfinement({
          confinement,
          executablePath: input.executablePath,
          originPort,
          controlDir: Option.match(serverConfigOption, {
            onNone: () => undefined,
            onSome: (serverConfig) => `${serverConfig.stateDir}/control`,
          }),
        });
        if (prepared.ok) {
          yield* Ref.update(statusRef, (previous) =>
            mergeConfinementStatus(previous, {
              confined: true,
              fallback: false,
              selfTestPassed: true,
              selfTestCheckedAt: prepared.checkedAt,
            }),
          );
          return {
            kind: "confined",
            profile: prepared.profile,
            confined: true,
            confinementFallback: false,
            originPort,
            mustConfine,
          } satisfies ManagedConfinementLaunch;
        }
        if (mustConfine) {
          yield* Ref.update(statusRef, (previous) =>
            mergeConfinementStatus(previous, {
              confined: false,
              fallback: false,
              selfTestPassed: false,
              selfTestCheckedAt: prepared.checkedAt,
              reason: CONFINEMENT_PAUSED_MESSAGE,
            }),
          );
          yield* Effect.logWarning(
            "Managed tunnel confinement self-test failed; refusing to start unconfined",
            { reason: prepared.reason, tunnelId: input.tunnelId, tunnelName: input.tunnelName },
          );
          return {
            kind: "refused",
            reason: CONFINEMENT_PAUSED_MESSAGE,
          } satisfies ManagedConfinementLaunch;
        }
        yield* Ref.update(statusRef, (previous) =>
          mergeConfinementStatus(previous, {
            confined: false,
            fallback: true,
            selfTestPassed: false,
            selfTestCheckedAt: prepared.checkedAt,
            reason: prepared.reason,
            fallbackAt: prepared.checkedAt,
            fallbackReason: prepared.reason,
          }),
        );
        yield* Effect.logWarning(
          "Managed tunnel confinement self-test failed; falling back to unconfined",
          { reason: prepared.reason, tunnelId: input.tunnelId, tunnelName: input.tunnelName },
        );
        return {
          kind: "fallback",
          profile: null,
          confined: false,
          confinementFallback: true,
          originPort,
          mustConfine: false,
        } satisfies ManagedConfinementLaunch;
      });

    const scheduleFallback = (configKey: string, reason: string) =>
      DateTime.now.pipe(
        Effect.flatMap((now) =>
          Ref.set(nextStartFallbackRef, {
            configKey,
            reason,
            fallbackAt: DateTime.formatIso(now),
          }),
        ),
      );

    const onConfinedSpawnFailed = (input: {
      readonly configKey: string;
      readonly mustConfine: boolean;
    }) =>
      Effect.gen(function* () {
        if (input.mustConfine) {
          yield* Ref.update(statusRef, (previous) =>
            mergeConfinementStatus(previous, {
              confined: false,
              fallback: false,
              reason: CONFINEMENT_PAUSED_MESSAGE,
            }),
          );
          return { retryUnconfined: false as const, reason: CONFINEMENT_PAUSED_MESSAGE };
        }
        yield* scheduleFallback(
          input.configKey,
          "Confined tunnel failed to start; fell back to unconfined.",
        );
        return { retryUnconfined: true as const };
      });

    const onExitedBeforeConnect = (connector: {
      readonly configKey: string;
      readonly confined: boolean;
      readonly confinementFallback: boolean;
      readonly mustConfine: boolean;
    }) =>
      Effect.gen(function* () {
        const desiredOptions = yield* Ref.get(desiredOptionsRef);
        if (connector.confined && !connector.mustConfine && desiredOptions.mustConfine !== true) {
          yield* scheduleFallback(
            connector.configKey,
            "Confined tunnel exited before connecting; fell back to unconfined.",
          );
        } else if (connector.confinementFallback) {
          yield* Ref.update(statusRef, (previous) =>
            previous ? { ...previous, fallback: false } : null,
          );
        }
      });

    const onFallbackConnectTimeout = Ref.update(statusRef, (previous) =>
      previous
        ? {
            ...previous,
            fallback: false,
            reason:
              "Unconfined fallback also did not connect within 30 seconds; confinement fallback cleared.",
          }
        : null,
    );

    return {
      sandboxExecPath: confinement.sandboxExecPath,
      status: Ref.get(statusRef),
      updateOptions,
      resolveOptions,
      canReuseActive,
      onDisabled,
      prepareLaunch,
      scheduleFallback,
      onConfinedSpawnFailed,
      onExitedBeforeConnect,
      onFallbackConnectTimeout,
    };
  });

export function makeLiveManagedTunnelConfinement(
  spawner: ChildProcessSpawner.ChildProcessSpawner["Service"],
  platform: NodeJS.Platform,
): ManagedTunnelConfinementShape {
  const prober = makeSandboxExecProber(spawner);
  return {
    platform,
    sandboxExecPath: SANDBOX_EXEC_PATH,
    resolveExecutablePaths: (executablePath) =>
      Effect.sync(() => resolveConfinementExecutablePaths(executablePath)),
    runSelfTest: ({ mainPort, profile, controlDir }) =>
      runConfinementSelfTest({
        mainPort,
        profile,
        prober,
        platform,
        ...(controlDir !== undefined ? { controlDir } : {}),
      }),
  };
}
