import type {
  DesktopSshEnvironmentBootstrap,
  DesktopSshEnvironmentTarget,
} from "@t3tools/contracts";
import {
  describeReadinessCause,
  waitForHttpReady as waitForHttpReadyShared,
} from "@t3tools/shared/httpReadiness";
import {
  ServerDownloadsPublished,
  serverDownloadsUnavailable,
  CLI_ARCHIVE_PLATFORM_KEYS,
  CLI_RELEASE_ARCHIVE_SHA256_ENV,
  CLI_RELEASE_BASE_URL_ENV,
  CLI_RELEASE_CHECKSUMS_FILE,
  CLI_RELEASE_CHECKSUMS_SIGNATURE_FILE,
  CLI_RELEASE_MAX_REDIRECTS,
  CLI_RELEASE_OFFICIAL_API_ORIGIN,
  CLI_RELEASE_PUBLIC_KEY_ENV,
  CLI_RELEASE_REPOSITORY,
  type CliArchivePlatformKey,
  CliReleaseOriginError,
  isGitHubCliReleaseBaseUrl,
  normalizeCliReleaseBaseUrl,
  normalizeSha256Hex,
  parseCliReleaseArchiveSha256Env,
  parseEd25519PublicKeyPem,
  resolveEffectiveCliReleasePublicKeys,
} from "@t3tools/shared/cliRelease";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as NetService from "@t3tools/shared/Net";
import { extractJsonObject, fromLenientJson } from "@t3tools/shared/schemaJson";
import { satisfiesSemverRange } from "@t3tools/shared/semver";
import * as Context from "effect/Context";
import * as Crypto from "effect/Crypto";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { HttpClient } from "effect/http";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import * as SshAuth from "./auth.ts";
import {
  baseSshArgs,
  buildSshHostSpecEffect,
  collectProcessOutput,
  getLastNonEmptyOutputLine,
  redactSshErrorOutput,
  remoteStateKey,
  resolveSshCommand,
  resolveSshTarget,
  sshPromptHosts,
  runSshCommand,
  targetConnectionKey,
} from "./command.ts";
import {
  SshCommandError,
  SshHttpBridgeError,
  SshInvalidTargetError,
  SshLaunchError,
  SshPairingError,
  SshPasswordPromptError,
  SshReadinessError,
} from "./errors.ts";

const DEFAULT_REMOTE_PORT = 3773;
const REMOTE_PORT_SCAN_WINDOW = 200;
const SSH_READY_TIMEOUT_MS = 20_000;
const SSH_READY_PROBE_TIMEOUT_MS = 1_000;
// Probes through the forward pay several link round trips, about 4s at a 1s RTT.
const SSH_TUNNEL_READY_PROBE_TIMEOUT_MS = 5_000;
const TUNNEL_SHUTDOWN_TIMEOUT_MS = 2_000;
const REMOTE_READY_TIMEOUT_MS = 60_000;
const REMOTE_LAUNCH_TIMEOUT_MS = 90_000;
// A cold archive launch also downloads and unpacks a ~70 MB release archive
// and may wait on another installer's lock. The budgets nest: the checksum
// file is tiny and the archive download is bounded; a waiter outlasts both
// downloads plus extraction so it can reuse the result; and the SSH command
// outlasts an install (own or waited-for) plus readiness, with slack for
// verification and extraction, which have no timeout of their own.
const REMOTE_ARCHIVE_CHECKSUMS_SECONDS = 30;
const REMOTE_ARCHIVE_DOWNLOAD_SECONDS = 240;
const REMOTE_ARCHIVE_LOCK_WAIT_SECONDS = 360;
const REMOTE_ARCHIVE_LAUNCH_TIMEOUT_MS = 900_000;
const REMOTE_REUSE_READY_TIMEOUT_MS = 2_000;
// A server with agents at work saves their state before it ends, and holds its
// home until then: a new one started earlier refuses to run.
const REMOTE_REPLACE_STOP_SECONDS = 30;

export interface RemoteT3RunnerOptions {
  /**
   * Dev mode: run `node <path>` on the remote instead of a release archive.
   * The only mode that needs Node on the remote.
   */
  readonly nodeScriptPath?: string | null;
  readonly nodeEngineRange?: string | null;
  /**
   * Exact version whose self-contained release archive the remote installs
   * and runs. Required unless `nodeScriptPath` is set; the remote then needs
   * neither Node nor npm.
   */
  readonly archiveVersion?: string | null;
  readonly releaseBaseUrl?: string | null;
  /**
   * Independent trusted publisher SHA-256 hex digests keyed by platform key
   * (e.g. `linux-x64`, `linux-arm64`, `darwin-arm64`). Overrides
   * `T3CODE_RELEASE_ARCHIVE_SHA256`. When provided, the remote runner verifies
   * the downloaded archive against both this pin and `SHA256SUMS` offline.
   */
  readonly trustedArchiveDigests?: Readonly<Partial<Record<CliArchivePlatformKey, string>>> | null;
  /**
   * Independent trusted Ed25519 SPKI PEM public keys used to verify
   * `SHA256SUMS.sig` on the remote host when pinned digests are not provided.
   * Overrides `T3CODE_RELEASE_PUBLIC_KEY` and `CLI_RELEASE_TRUSTED_PUBLIC_KEYS`.
   */
  readonly trustedPublicKeys?: ReadonlyArray<string> | null;
  /** Environment map used to resolve operator release pins; defaults to `process.env`. */
  readonly env?: Readonly<Record<string, string | undefined>> | null;
}

export interface SshEnvironmentManagerOptions {
  readonly resolveCliRunner?: Effect.Effect<RemoteT3RunnerOptions>;
}

interface SshTunnelEntry {
  readonly key: string;
  readonly target: DesktopSshEnvironmentTarget;
  readonly remotePort: number;
  readonly remoteServerKind: "external" | "managed" | null;
  readonly localPort: number;
  readonly httpBaseUrl: string;
  readonly wsBaseUrl: string;
  readonly process: ChildProcessSpawner.ChildProcessHandle;
  readonly scope: Scope.Closeable;
}

type SshEnvironmentEffectContext =
  | ChildProcessSpawner.ChildProcessSpawner
  | Crypto.Crypto
  | FileSystem.FileSystem
  | Path.Path
  | HttpClient.HttpClient
  | NetService.NetService
  | SshAuth.SshPasswordPrompt;

type SshEnvironmentEffectError =
  | SshCommandError
  | SshInvalidTargetError
  | SshLaunchError
  | SshPairingError
  | SshReadinessError
  | SshPasswordPromptError
  | NetService.NetError;

function sshTargetLogFields(target: DesktopSshEnvironmentTarget) {
  return {
    alias: target.alias,
    hostname: target.hostname,
    username: target.username,
    port: target.port,
  };
}

function isNodeScriptRunner(runner: RemoteT3RunnerOptions | undefined): boolean {
  return Boolean(runner?.nodeScriptPath?.trim());
}

function sshRunnerLogFields(runner: RemoteT3RunnerOptions | undefined) {
  if (runner?.nodeScriptPath?.trim()) {
    return { runner: "node-script", nodeScriptPath: runner.nodeScriptPath.trim() };
  }
  if (runner?.archiveVersion?.trim()) {
    return { runner: "archive", archiveVersion: runner.archiveVersion.trim() };
  }
  return { runner: "archive" };
}

interface SshAuthOperationInput<T> {
  readonly key: string;
  readonly target: DesktopSshEnvironmentTarget;
  readonly operation: (
    authOptions: SshAuth.SshAuthOptions,
  ) => Effect.Effect<T, SshEnvironmentEffectError, SshEnvironmentEffectContext>;
}

interface SshAuthAttemptInput<T> extends SshAuthOperationInput<T> {
  readonly promptCount: number;
  readonly authSecret: string | null;
}

export interface SshEnvironmentManagerShape {
  readonly ensureEnvironment: (
    target: DesktopSshEnvironmentTarget,
    options?: { readonly issuePairingToken?: boolean },
  ) => Effect.Effect<
    DesktopSshEnvironmentBootstrap,
    SshEnvironmentEffectError,
    SshEnvironmentEffectContext
  >;
  readonly disconnectEnvironment: (
    target: DesktopSshEnvironmentTarget,
  ) => Effect.Effect<void, SshEnvironmentEffectError, SshEnvironmentEffectContext>;
}

const RemoteLaunchResult = Schema.Struct({
  remotePort: Schema.Number,
  serverKind: Schema.optional(Schema.Literals(["external", "managed"])),
});

const RemotePairingResult = Schema.Struct({
  credential: Schema.String,
});

const decodeRemoteLaunchResult = Schema.decodeEffect(fromLenientJson(RemoteLaunchResult));
const decodeRemotePairingResult = Schema.decodeEffect(fromLenientJson(RemotePairingResult));

const decodeRemoteJsonOutput = <A, E>(
  stdout: string,
  decode: (input: string) => Effect.Effect<A, E>,
): Effect.Effect<A, E> =>
  decode(stdout).pipe(
    Effect.catch((error) =>
      Effect.gen(function* () {
        const jsonObject = extractJsonObject(stdout);
        if (jsonObject === stdout.trim()) {
          return yield* Effect.fail(error);
        }
        const exit = yield* Effect.exit(decode(jsonObject));
        if (Exit.isSuccess(exit)) {
          return exit.value;
        }
        return yield* Effect.fail(error);
      }),
    ),
  );

const decodeRemoteLaunchOutput = (stdout: string) =>
  decodeRemoteJsonOutput(stdout, decodeRemoteLaunchResult);

const decodeRemotePairingOutput = (stdout: string) =>
  decodeRemoteJsonOutput(stdout, decodeRemotePairingResult);

const remoteNodeEngineCheckMain = function remoteNodeEngineCheckMain() {
  const range = process.argv[2] || "";
  const rawVersion =
    process.versions && process.versions.node ? process.versions.node : process.version;

  if (!satisfiesSemverRange(rawVersion, range)) {
    process.stderr.write(
      "Remote node " + rawVersion + " does not satisfy required range " + range + ".\n",
    );
    process.exit(1);
  }
};

function buildRemoteNodeEngineCheckScript(): string {
  return `${satisfiesSemverRange.toString()}
(${remoteNodeEngineCheckMain.toString()})();`;
}

function normalizeSshErrorMessage(stderr: string, fallbackMessage: string): string {
  const cleaned = stderr.trim();
  return cleaned.length > 0 ? cleaned : fallbackMessage;
}

function stripTrailingNewlines(value: string): string {
  return value.replace(/\n+$/u, "");
}

function shellSingleQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

function applyScriptPlaceholders(
  template: string,
  replacements: Readonly<Record<string, string>>,
): string {
  let result = template;
  for (const [token, value] of Object.entries(replacements)) {
    // A replacer function keeps `$$` and other `$` patterns in the value literal.
    result = result.replaceAll(`@@${token}@@`, () => value);
  }
  return result;
}

// Re-exported from the shared HTTP readiness module so existing importers
// (notably tunnel.test.ts) keep resolving it from here.
export { describeReadinessCause };

export const REMOTE_PICK_PORT_SCRIPT = `const fs = require("node:fs");
const net = require("node:net");
const filePath = process.argv[2] ?? "";
const defaultPort = Number.parseInt(process.argv[3] ?? "", 10);
const scanWindow = Number.parseInt(process.argv[4] ?? "", 10);
const raw = fs.existsSync(filePath) ? fs.readFileSync(filePath, "utf8").trim() : "";
const preferred = Number.parseInt(raw, 10);
const start = Number.isInteger(preferred) ? preferred : defaultPort;
const end = start + scanWindow;

function canBind(port) {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.unref();
    server.once("error", () => resolve(false));
    server.listen(port, "127.0.0.1", () => {
      server.close((error) => resolve(!error));
    });
  });
}

// macOS lets the bind above succeed while another process listens on
// *:<port>, so also skip any port that already answers on loopback.
function answersOnLoopback(port) {
  return new Promise((resolve) => {
    const socket = net.connect({ port, host: "127.0.0.1" });
    socket.setTimeout(1000);
    socket.once("connect", () => {
      socket.destroy();
      resolve(true);
    });
    socket.once("timeout", () => {
      socket.destroy();
      resolve(true);
    });
    socket.once("error", () => resolve(false));
  });
}

(async () => {
  for (let port = start; port < end; port += 1) {
    const available = (await canBind(port)) && !(await answersOnLoopback(port));
    if (available) {
      process.stdout.write(String(port));
      return;
    }
  }
  process.exit(1);
})().catch(() => process.exit(1));
`;

const REMOTE_WAIT_READY_SCRIPT = `const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const http = require("node:http");
const port = Number.parseInt(process.argv[2] ?? "", 10);
const timeoutMs = Number.parseInt(process.argv[3] ?? "", 10);
const probeTimeoutMs = Number.parseInt(process.argv[4] ?? "", 10);
const rawPid = process.env.T3_WAIT_READY_PID ?? "";
const watchedPid = rawPid === "" ? null : Number.parseInt(rawPid, 10);
if (!Number.isInteger(port) || !Number.isInteger(timeoutMs) || !Number.isInteger(probeTimeoutMs)) {
  process.exit(1);
}
const deadline = Date.now() + timeoutMs;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// A newly spawned server that crashes is still an unreaped child of launch.sh
// while wait_ready runs, so kill -0 alone reports it alive as a zombie.
function watchedPidAlive() {
  if (watchedPid === null || !Number.isInteger(watchedPid) || watchedPid <= 0) {
    return true;
  }
  try {
    process.kill(watchedPid, 0);
  } catch (error) {
    return Boolean(error && error.code !== "ESRCH");
  }
  try {
    const stat = fs.readFileSync("/proc/" + watchedPid + "/stat", "utf8");
    return !/\\) [ZX] /.test(stat);
  } catch {}
  try {
    const result = spawnSync("ps", ["-o", "stat=", "-p", String(watchedPid)], { encoding: "utf8" });
    if (result.status === 0 && typeof result.stdout === "string") {
      const state = result.stdout.trim();
      if (state === "" || state.startsWith("Z")) {
        return false;
      }
    }
  } catch {}
  return true;
}

function probe() {
  return new Promise((resolve) => {
    const request = http.get(
      {
        hostname: "127.0.0.1",
        port,
        path: "/",
        agent: false,
        timeout: probeTimeoutMs,
      },
      (response) => {
        response.resume();
        response.once("end", () => {
          resolve(response.statusCode >= 200 && response.statusCode < 300);
        });
        response.once("close", () => resolve(false));
      },
    );
    request.once("timeout", () => {
      request.destroy();
      resolve(false);
    });
    request.once("error", () => resolve(false));
    request.once("close", () => resolve(false));
  });
}

(async () => {
  while (Date.now() < deadline) {
    if (!watchedPidAlive()) {
      process.exit(1);
    }
    if (await probe()) {
      process.exit(watchedPidAlive() ? 0 : 1);
    }
    if (!watchedPidAlive()) {
      process.exit(1);
    }
    await sleep(100);
  }
  process.exit(1);
})().catch(() => process.exit(1));
`;

const REMOTE_NODE_ENV_SCRIPT = `prepend_path_if_dir() {
  if [ -d "$1" ]; then
    case ":$PATH:" in
      *":$1:"*) ;;
      *) PATH="$1:$PATH" ;;
    esac
  fi
}

remote_node_satisfies_engine() {
  T3_NODE_ENGINE_RANGE=@@T3_NODE_ENGINE_RANGE@@
  if [ -z "$T3_NODE_ENGINE_RANGE" ]; then
    return 0
  fi
  node - "$T3_NODE_ENGINE_RANGE" <<'NODE'
@@T3_NODE_ENGINE_CHECK_SCRIPT@@
NODE
}

ensure_remote_node_path() {
  if command -v node >/dev/null 2>&1 && remote_node_satisfies_engine >/dev/null 2>&1; then
    return 0
  fi

  prepend_path_if_dir "$HOME/.local/bin"
  prepend_path_if_dir "$HOME/bin"
  prepend_path_if_dir "/opt/homebrew/bin"
  prepend_path_if_dir "/home/linuxbrew/.linuxbrew/bin"
  prepend_path_if_dir "/usr/local/bin"
  prepend_path_if_dir "/usr/bin"
  prepend_path_if_dir "/bin"

  if [ -z "\${VOLTA_HOME:-}" ]; then
    VOLTA_HOME="$HOME/.volta"
  fi
  export VOLTA_HOME
  prepend_path_if_dir "$VOLTA_HOME/bin"

  prepend_path_if_dir "$HOME/.asdf/shims"
  prepend_path_if_dir "$HOME/.asdf/bin"
  if [ ! -x "$HOME/.asdf/shims/node" ] && [ -s "$HOME/.asdf/asdf.sh" ]; then
    # shellcheck disable=SC1090
    . "$HOME/.asdf/asdf.sh"
  fi

  prepend_path_if_dir "$HOME/.local/share/mise/shims"
  prepend_path_if_dir "$HOME/.mise/shims"
  if ! command -v node >/dev/null 2>&1 && command -v mise >/dev/null 2>&1; then
    eval "$(mise activate sh)" >/dev/null 2>&1 || true
  fi

  if [ -z "\${FNM_DIR:-}" ]; then
    FNM_DIR="$HOME/.local/share/fnm"
  fi
  export FNM_DIR
  prepend_path_if_dir "$FNM_DIR"
  prepend_path_if_dir "$HOME/.fnm"
  if ! command -v node >/dev/null 2>&1 && command -v fnm >/dev/null 2>&1; then
    eval "$(fnm env --shell bash)" >/dev/null 2>&1 || true
    fnm use --silent-if-unchanged >/dev/null 2>&1 || fnm use default >/dev/null 2>&1 || true
  fi

  prepend_path_if_dir "$HOME/.nodenv/bin"
  prepend_path_if_dir "$HOME/.nodenv/shims"
  if ! command -v node >/dev/null 2>&1 && command -v nodenv >/dev/null 2>&1; then
    eval "$(nodenv init -)" >/dev/null 2>&1 || true
  fi

  if [ -z "\${NVM_DIR:-}" ]; then
    NVM_DIR="$HOME/.nvm"
  fi
  export NVM_DIR

  if [ -s "$NVM_DIR/nvm.sh" ]; then
    # shellcheck disable=SC1090
    . "$NVM_DIR/nvm.sh"
    if ! command -v node >/dev/null 2>&1 && command -v nvm >/dev/null 2>&1; then
      nvm use --silent default >/dev/null 2>&1 || nvm use --silent node >/dev/null 2>&1 || nvm use --silent --lts >/dev/null 2>&1 || true
    fi
  fi

  if ! command -v node >/dev/null 2>&1 && [ -d "$NVM_DIR/versions/node" ]; then
    for T3_NODE_BIN in "$NVM_DIR"/versions/node/*/bin; do
      if [ -x "$T3_NODE_BIN/node" ]; then
        PATH="$T3_NODE_BIN:$PATH"
        export PATH
      fi
    done
  fi

  command -v node >/dev/null 2>&1 && remote_node_satisfies_engine
}
`;

const REMOTE_RUNNER_SCRIPT = `#!/bin/sh
set -eu
@@T3_NODE_ENV_SCRIPT@@
T3_NODE_SCRIPT_PATH=@@T3_NODE_SCRIPT_PATH@@
if [ -n "$T3_NODE_SCRIPT_PATH" ]; then
  # Dev mode: a source checkout on the remote. This is the only path that
  # needs Node, so Node discovery runs here and nowhere else.
  ensure_remote_node_path || true
  if ! command -v node >/dev/null 2>&1; then
    printf 'Remote host is missing node on PATH. Install Node or configure a supported version manager for non-interactive shells.\\n' >&2
    exit 1
  fi
  exec node "$T3_NODE_SCRIPT_PATH" "$@"
fi
T3_ARCHIVE_VERSION=@@T3_ARCHIVE_VERSION@@
if [ -z "$T3_ARCHIVE_VERSION" ]; then
  printf 'No sshcode release version was provided for the remote runtime.\\n' >&2
  exit 1
fi
# Self-contained release archive: no Node, npm, or compiler on the remote.
# Unpacked into the pinned-runtime layout so \`sshcode service install\` reuses it.
T3_RELEASE_BASE_URL=@@T3_RELEASE_BASE_URL@@
T3_RELEASE_ORIGIN=@@T3_RELEASE_ORIGIN@@
T3_RELEASE_IS_OFFICIAL=@@T3_RELEASE_IS_OFFICIAL@@
T3_TRUST_MODE=@@T3_TRUST_MODE@@
T3_TRUSTED_PUBLIC_KEYS=@@T3_TRUSTED_PUBLIC_KEYS@@
T3_RUNTIME_DIR="$HOME/.sshcode/runtime/versions/$T3_ARCHIVE_VERSION"
t3_runtime_ready() {
  [ -x "$T3_RUNTIME_DIR/sshcode" ] && [ "$(cat "$T3_RUNTIME_DIR/.install-complete" 2>/dev/null)" = "$T3_ARCHIVE_VERSION" ]
}
if ! t3_runtime_ready; then
  mkdir -p "$HOME/.sshcode/runtime/versions"
  T3_LOCK="$HOME/.sshcode/runtime/versions/.$T3_ARCHIVE_VERSION.install.lock"
  # Some mkdir implementations report success to concurrent creators. The
  # shell's noclobber redirect exclusively creates the owner file even then.
  t3_claim_lock() {
    mkdir "$T3_LOCK" && (set -C; printf '%s\\n' "$$" > "$T3_LOCK/pid")
  }
  T3_LOCK_WAITED=0
  T3_LOCK_UNOWNED=0
  while ! t3_claim_lock 2>/dev/null; do
    # The installer may have finished while this process was trying mkdir.
    if t3_runtime_ready; then exec "$T3_RUNTIME_DIR/sshcode" "$@"; fi
    T3_LOCK_OWNER="$(cat "$T3_LOCK/pid" 2>/dev/null || true)"
    if [ -n "$T3_LOCK_OWNER" ]; then
      T3_LOCK_UNOWNED=0
      if ! kill -0 "$T3_LOCK_OWNER" 2>/dev/null; then
        # Pin the directory and remove only the observed owner's file. Other waiters
        # may already have reclaimed it and installed a different lock here.
        if (
          cd "$T3_LOCK" &&
          [ "$(cat pid)" = "$T3_LOCK_OWNER" ] &&
          rm pid &&
          rmdir "$T3_LOCK"
        ) 2>/dev/null; then continue; fi
      fi
    else
      T3_LOCK_UNOWNED=$((T3_LOCK_UNOWNED + 1))
      if [ "$T3_LOCK_UNOWNED" -ge 5 ]; then
        T3_LOCK_UNOWNED=0
        if (
          cd "$T3_LOCK" || exit 1
          # Recover an interrupted publication, including older runners'
          # temporary pid file, after the grace period.
          [ ! -s pid ] || exit 1
          if [ -f pid ]; then rm pid || exit 1; fi
          rm -f pid.tmp
          rmdir "$T3_LOCK"
        ) 2>/dev/null; then continue; fi
      fi
    fi
    if [ "$T3_LOCK_WAITED" -ge @@T3_ARCHIVE_LOCK_WAIT_SECONDS@@ ]; then
      printf 'Another sshcode %s installation has held %s for too long.\\n' "$T3_ARCHIVE_VERSION" "$T3_LOCK" >&2
      exit 1
    fi
    sleep 1
    T3_LOCK_WAITED=$((T3_LOCK_WAITED + 1))
  done
  trap 'rm -rf "$T3_LOCK"' EXIT
fi
if ! t3_runtime_ready; then
  case "$(uname -s)" in
    Darwin) T3_PLATFORM="darwin" ;;
    Linux) T3_PLATFORM="linux" ;;
    *) printf 'Remote host %s has no sshcode release archive.\\n' "$(uname -s)" >&2; exit 1 ;;
  esac
  case "$(uname -m)" in
    arm64 | aarch64) T3_ARCH="arm64" ;;
    x86_64 | amd64) T3_ARCH="x64" ;;
    *) printf 'Remote host %s has no sshcode release archive.\\n' "$(uname -m)" >&2; exit 1 ;;
  esac
  T3_ARCHIVE="t3-$T3_ARCHIVE_VERSION-$T3_PLATFORM-$T3_ARCH.tar.gz"
  T3_STAGING="$(mktemp -d "$HOME/.sshcode/runtime/versions/.staging-XXXXXX")"
  trap 'rm -rf "$T3_STAGING" "$T3_LOCK"' EXIT
  t3_url_origin() {
    T3_REST="\${1#https://}"
    T3_AUTH="\${T3_REST%%/*}"
    T3_AUTH="\${T3_AUTH%%\\?*}"
    T3_AUTH="\${T3_AUTH%%#*}"
    T3_AUTH="$(printf '%s' "$T3_AUTH" | tr 'A-Z' 'a-z')"
    case "$T3_AUTH" in
      *:443) T3_AUTH="\${T3_AUTH%:443}" ;;
    esac
    printf 'https://%s' "$T3_AUTH"
  }
  t3_check_url() {
    T3_CHECK_URL="$1"
    T3_CHECK_MODE="$2"
    case "$T3_CHECK_URL" in
      https://*) ;;
      *) return 1 ;;
    esac
    if printf '%s' "$T3_CHECK_URL" | LC_ALL=C grep -q '[[:cntrl:][:space:]]'; then
      return 1
    fi
    case "$T3_CHECK_URL" in
      *#*) return 1 ;;
    esac
    T3_REST="\${T3_CHECK_URL#https://}"
    T3_AUTH="\${T3_REST%%/*}"
    T3_AUTH="\${T3_AUTH%%\\?*}"
    case "$T3_AUTH" in
      "" | *@* | *\\\\*) return 1 ;;
    esac
    T3_ORIGIN="$(t3_url_origin "$T3_CHECK_URL")"
    if [ "$T3_CHECK_MODE" = "metadata" ]; then
      [ "$T3_ORIGIN" = "@@T3_RELEASE_OFFICIAL_API_ORIGIN@@" ]
      return $?
    fi
    if [ "$T3_RELEASE_IS_OFFICIAL" = "1" ]; then
      case "$T3_ORIGIN" in
        https://github.com | https://objects.githubusercontent.com | https://release-assets.githubusercontent.com | https://github-releases.githubusercontent.com)
          return 0
          ;;
        *) return 1 ;;
      esac
    fi
    [ "$T3_ORIGIN" = "$T3_RELEASE_ORIGIN" ]
  }
  t3_fetch() {
    T3_CUR_URL="$1"
    T3_OUT="$2"
    T3_TIMEOUT="$3"
    T3_MODE="\${4:-download}"
    T3_HOPS=0
    T3_HDR="$T3_STAGING/.headers"
    while :; do
      if ! t3_check_url "$T3_CUR_URL" "$T3_MODE"; then
        printf 'Refusing unsafe release URL %s.\\n' "$T3_CUR_URL" >&2
        exit 1
      fi
      rm -f "$T3_HDR" "$T3_OUT"
      if command -v curl >/dev/null 2>&1; then
        if [ "$T3_MODE" = "metadata" ]; then
          T3_CODE="$(curl -sS --proto =https --max-redirs 0 --connect-timeout 30 --max-time "$T3_TIMEOUT" -H 'Accept: application/vnd.github+json' -H 'User-Agent: sshcode-t3-runtime-installer' -D "$T3_HDR" -o "$T3_OUT" -w '%{http_code}' "$T3_CUR_URL")"
        else
          T3_CODE="$(curl -sS --proto =https --max-redirs 0 --connect-timeout 30 --max-time "$T3_TIMEOUT" -D "$T3_HDR" -o "$T3_OUT" -w '%{http_code}' "$T3_CUR_URL")"
        fi
      elif command -v wget >/dev/null 2>&1 && wget --help 2>&1 | grep -q -- '--https-only'; then
        T3_WGET_STATUS=0
        if [ "$T3_MODE" = "metadata" ]; then
          wget -q --https-only --max-redirect=0 --timeout=30 --tries=1 --server-response --header='Accept: application/vnd.github+json' --header='User-Agent: sshcode-t3-runtime-installer' "$T3_CUR_URL" -O "$T3_OUT" 2>"$T3_HDR" || T3_WGET_STATUS=$?
        else
          wget -q --https-only --max-redirect=0 --timeout=30 --tries=1 --server-response "$T3_CUR_URL" -O "$T3_OUT" 2>"$T3_HDR" || T3_WGET_STATUS=$?
        fi
        T3_CODE="$(tr -d '\\r' < "$T3_HDR" | awk 'toupper($1) ~ /^HTTP\\// { code=$2 } END { print code }')"
        if [ -z "$T3_CODE" ] && [ "$T3_WGET_STATUS" -ne 0 ]; then
          exit "$T3_WGET_STATUS"
        fi
      else
        printf 'Remote host needs curl (or GNU wget with --https-only) to download %s.\\n' "$T3_ARCHIVE" >&2
        exit 1
      fi
      case "$T3_CODE" in
        2[0-9][0-9])
          rm -f "$T3_HDR"
          return 0
          ;;
        301 | 302 | 303 | 307 | 308)
          T3_HOPS=$((T3_HOPS + 1))
          if [ "$T3_HOPS" -gt @@T3_RELEASE_MAX_REDIRECTS@@ ]; then
            printf 'Too many redirects while downloading %s.\\n' "$T3_ARCHIVE" >&2
            exit 1
          fi
          T3_LOC="$(tr -d '\\r' < "$T3_HDR" | awk '{ line=$0; if (tolower(line) ~ /^[ \\t]*location[ \\t]*:/) { sub(/^[^:]*:[ \\t]*/, "", line); loc=line } } END { print loc }')"
          if [ -z "$T3_LOC" ]; then
            printf 'Redirect missing Location header for %s.\\n' "$T3_CUR_URL" >&2
            exit 1
          fi
          case "$T3_LOC" in
            https://*) T3_NEXT_URL="$T3_LOC" ;;
            //*) T3_NEXT_URL="https:$T3_LOC" ;;
            /*) T3_NEXT_URL="$(t3_url_origin "$T3_CUR_URL")$T3_LOC" ;;
            *)
              case "\${T3_LOC%%/*}" in
                *:*) printf 'Refusing unsafe redirect from %s.\\n' "$T3_CUR_URL" >&2; exit 1 ;;
                *)
                  T3_CUR_NO_Q="\${T3_CUR_URL%%\\?*}"
                  T3_NEXT_URL="\${T3_CUR_NO_Q%/*}/$T3_LOC"
                  ;;
              esac
              ;;
          esac
          T3_CUR_URL="$T3_NEXT_URL"
          ;;
        *)
          printf 'Failed to download %s (HTTP %s).\\n' "$T3_CUR_URL" "\${T3_CODE:-unknown}" >&2
          exit 1
          ;;
      esac
    done
  }
  t3_sha256_file() {
    if command -v sha256sum >/dev/null 2>&1; then
      sha256sum "$1" | awk '{ print tolower($1) }'
    elif command -v shasum >/dev/null 2>&1; then
      shasum -a 256 "$1" | awk '{ print tolower($1) }'
    else
      printf 'Remote host needs sha256sum or shasum to verify %s.\\n' "$T3_ARCHIVE" >&2
      exit 1
    fi
  }
  t3_lookup_checksum() {
    awk -v target="$1" '
      {
        sub(/\\r$/, "")
        line = $0
        sub(/^[ \\t]+/, "", line)
        sub(/[ \\t]+$/, "", line)
        if (length(line) > 65) {
          hex = substr(line, 1, 64)
          sep = substr(line, 65, 1)
          if (hex !~ /[^0-9a-fA-F]/ && (sep == " " || sep == "\\t")) {
            rest = substr(line, 65)
            sub(/^[ \\t]+\\*?/, "", rest)
            if (rest == target) {
              hex = tolower(hex)
              if (found != "" && found != hex) { conflict = 1 }
              else { found = hex }
            }
          }
        }
      }
      END {
        if (conflict || found == "") exit 1
        print found
      }
    ' "$2"
  }
  t3_pinned_digest() {
    case "$1" in
@@T3_TRUSTED_DIGESTS_CASE@@
    esac
  }
  t3_verify_ed25519_sig() {
    if ! command -v openssl >/dev/null 2>&1; then
      printf 'Remote host needs openssl to verify the signature for %s.\\n' "$T3_ARCHIVE" >&2
      exit 1
    fi
    if ! openssl pkeyutl -help 2>&1 | grep -q -- '-rawin'; then
      printf 'Remote host openssl does not support Ed25519 -rawin verification (OpenSSL 3+ required); configure T3CODE_RELEASE_ARCHIVE_SHA256 for pinned verification of %s.\\n' "$T3_ARCHIVE" >&2
      exit 1
    fi
    T3_SIG_BIN="$T3_STAGING/.sig.bin"
    rm -f "$T3_SIG_BIN"
    T3_SIG_SIZE="$(wc -c < "$2" | tr -d '[:space:]')"
    if [ "$T3_SIG_SIZE" -eq 64 ]; then
      cp "$2" "$T3_SIG_BIN"
    else
      T3_SIG_TEXT="$(tr -d ' \\t\\r\\n' < "$2")"
      if printf '%s\\n' "$T3_SIG_TEXT" | awk 'END { exit !(NR == 1 && length($0) == 128 && $0 !~ /[^0-9a-fA-F]/) }'; then
        T3_SIG_OCTAL="$(printf '%s' "$T3_SIG_TEXT" | awk '
          BEGIN {
            digits = "0123456789abcdef"
            for (i = 0; i < 16; i++) h[substr(digits, i + 1, 1)] = i
          }
          {
            s = tolower($0)
            out = ""
            for (i = 1; i <= length(s); i += 2) {
              v = h[substr(s, i, 1)] * 16 + h[substr(s, i + 1, 1)]
              out = out sprintf("\\\\%03o", v)
            }
            print out
          }
        ')"
        printf "$T3_SIG_OCTAL" > "$T3_SIG_BIN"
      else
        printf '%s' "$T3_SIG_TEXT" | openssl base64 -d -A > "$T3_SIG_BIN" 2>/dev/null || {
          printf 'Invalid signature encoding for %s.\\n' "$T3_ARCHIVE" >&2
          exit 1
        }
      fi
    fi
    if [ "$(wc -c < "$T3_SIG_BIN" | tr -d '[:space:]')" -ne 64 ]; then
      printf 'Invalid signature length for %s.\\n' "$T3_ARCHIVE" >&2
      exit 1
    fi
    for T3_PUBKEY_B64 in $T3_TRUSTED_PUBLIC_KEYS; do
      printf '%s\\n%s\\n%s\\n' '-----BEGIN PUBLIC KEY-----' "$T3_PUBKEY_B64" '-----END PUBLIC KEY-----' > "$T3_STAGING/.pubkey.pem"
      if openssl pkeyutl -verify -pubin -inkey "$T3_STAGING/.pubkey.pem" -rawin -in "$1" -sigfile "$T3_SIG_BIN" >/dev/null 2>&1; then
        return 0
      fi
    done
    printf 'Signature verification failed for %s.\\n' "$T3_ARCHIVE" >&2
    exit 1
  }
  t3_extract_github_digests() {
    awk -v target_tag="$2" -v target_file="$3" -v sums_file="@@T3_RELEASE_CHECKSUMS_FILE@@" '
      function skip_ws(   c) {
        while (pos <= len) {
          c = substr(src, pos, 1)
          if (c == " " || c == "\\t" || c == "\\r" || c == "\\n") pos++
          else break
        }
      }
      function parse_string(   out, c, esc, uhex) {
        if (substr(src, pos, 1) != "\\"") { err = 1; return 0 }
        pos++
        out = ""
        while (pos <= len) {
          c = substr(src, pos, 1)
          pos++
          if (c == "\\"") { tok_str = out; return 1 }
          if (c == "\\\\") {
            if (pos > len) { err = 1; return 0 }
            esc = substr(src, pos, 1)
            pos++
            if (esc == "\\"" || esc == "\\\\" || esc == "/") out = out esc
            else if (esc == "b") out = out "\\b"
            else if (esc == "f") out = out "\\f"
            else if (esc == "n") out = out "\\n"
            else if (esc == "r") out = out "\\r"
            else if (esc == "t") out = out "\\t"
            else if (esc == "u") {
              uhex = substr(src, pos, 4)
              if (length(uhex) != 4 || uhex ~ /[^0-9a-fA-F]/) { err = 1; return 0 }
              out = out "\\\\u" uhex
              pos += 4
            } else { err = 1; return 0 }
          } else {
            out = out c
          }
        }
        err = 1
        return 0
      }
      function parse_primitive(   start, c) {
        start = pos
        while (pos <= len) {
          c = substr(src, pos, 1)
          if (c == "," || c == "}" || c == "]" || c == " " || c == "\\t" || c == "\\r" || c == "\\n") break
          pos++
        }
        tok_prim = substr(src, start, pos - start)
        if (tok_prim == "true" || tok_prim == "false" || tok_prim == "null") return 1
        if (tok_prim ~ /^-?(0|[1-9][0-9]*)(\\.[0-9]+)?([eE][+-]?[0-9]+)?$/) return 1
        err = 1
        return 0
      }
      function parse_array(ctx,   c) {
        pos++
        skip_ws()
        if (substr(src, pos, 1) == "]") { pos++; return 1 }
        while (pos <= len && !err) {
          if (!parse_value(ctx == "assets" ? "asset" : "skip")) return 0
          skip_ws()
          c = substr(src, pos, 1)
          if (c == ",") { pos++; skip_ws() }
          else if (c == "]") { pos++; return 1 }
          else { err = 1; return 0 }
        }
        err = 1
        return 0
      }
      function parse_object(ctx,   key, vtype, a_name, a_digest, d, c) {
        pos++
        skip_ws()
        a_name = ""
        a_digest = ""
        if (substr(src, pos, 1) == "}") { pos++; return 1 }
        while (pos <= len && !err) {
          if (!parse_string()) return 0
          key = tok_str
          skip_ws()
          if (substr(src, pos, 1) != ":") { err = 1; return 0 }
          pos++
          if (ctx == "root") {
            if (key == "tag_name") {
              vtype = parse_value("skip")
              if (vtype == "string") {
                saw_tag = 1
                if (tok_str == target_tag) tag_ok = 1
              }
            } else if (key == "draft") {
              vtype = parse_value("skip")
              if (vtype == "primitive" && tok_prim == "true") is_draft = 1
            } else if (key == "assets") {
              parse_value("assets")
            } else {
              parse_value("skip")
            }
          } else if (ctx == "asset") {
            if (key == "name") {
              vtype = parse_value("skip")
              if (vtype == "string") a_name = tok_str
            } else if (key == "digest") {
              vtype = parse_value("skip")
              if (vtype == "string") a_digest = tok_str
            } else {
              parse_value("skip")
            }
          } else {
            parse_value("skip")
          }
          if (err) return 0
          skip_ws()
          c = substr(src, pos, 1)
          if (c == ",") { pos++; skip_ws() }
          else if (c == "}") { pos++; break }
          else { err = 1; return 0 }
        }
        if (ctx == "asset" && substr(a_digest, 1, 7) == "sha256:") {
          d = substr(a_digest, 8)
          if (length(d) == 64 && d !~ /[^0-9a-fA-F]/) {
            d = tolower(d)
            if (a_name == target_file) {
              if (archive_digest != "" && archive_digest != d) conflict = 1
              else archive_digest = d
            } else if (a_name == sums_file) {
              if (sums_digest != "" && sums_digest != d) conflict = 1
              else sums_digest = d
            }
          }
        }
        return !err
      }
      function parse_value(ctx,   c) {
        skip_ws()
        if (pos > len) { err = 1; return "" }
        c = substr(src, pos, 1)
        if (c == "\\"") { return parse_string() ? "string" : "" }
        if (c == "{") { return parse_object(ctx) ? "object" : "" }
        if (c == "[") { return parse_array(ctx) ? "array" : "" }
        return parse_primitive() ? "primitive" : ""
      }
      { src = (NR == 1 ? $0 : src "\\n" $0) }
      END {
        len = length(src)
        pos = 1
        err = 0
        saw_tag = 0
        tag_ok = 0
        is_draft = 0
        conflict = 0
        archive_digest = ""
        sums_digest = ""
        if (parse_value("root") != "object") exit 1
        skip_ws()
        if (err || pos <= len || is_draft || !saw_tag || !tag_ok || conflict || archive_digest == "") exit 1
        print archive_digest " " sums_digest
      }
    ' "$1"
  }
  t3_fetch "$T3_RELEASE_BASE_URL/v$T3_ARCHIVE_VERSION/SHA256SUMS" "$T3_STAGING/SHA256SUMS" @@T3_ARCHIVE_CHECKSUMS_SECONDS@@
  if ! T3_EXPECTED="$(t3_lookup_checksum "$T3_ARCHIVE" "$T3_STAGING/SHA256SUMS")"; then
    printf 'Checksum entry missing or conflicting for %s.\\n' "$T3_ARCHIVE" >&2
    exit 1
  fi
  T3_TRUSTED_SHA256=""
  if [ "$T3_TRUST_MODE" = "pinned" ]; then
    T3_TRUSTED_SHA256="$(t3_pinned_digest "$T3_PLATFORM-$T3_ARCH")"
    if [ -z "$T3_TRUSTED_SHA256" ] || [ "$T3_EXPECTED" != "$T3_TRUSTED_SHA256" ]; then
      printf 'Checksum mismatch against trusted publisher digest for %s.\\n' "$T3_ARCHIVE" >&2
      exit 1
    fi
  elif [ "$T3_TRUST_MODE" = "signature" ]; then
    t3_fetch "$T3_RELEASE_BASE_URL/v$T3_ARCHIVE_VERSION/@@T3_RELEASE_CHECKSUMS_SIGNATURE_FILE@@" "$T3_STAGING/SHA256SUMS.sig" @@T3_ARCHIVE_CHECKSUMS_SECONDS@@
    t3_verify_ed25519_sig "$T3_STAGING/SHA256SUMS" "$T3_STAGING/SHA256SUMS.sig"
    T3_TRUSTED_SHA256="$T3_EXPECTED"
  else
    t3_fetch "@@T3_RELEASE_OFFICIAL_API_ORIGIN@@/repos/@@T3_RELEASE_REPOSITORY@@/releases/tags/v$T3_ARCHIVE_VERSION" "$T3_STAGING/release.json" @@T3_ARCHIVE_CHECKSUMS_SECONDS@@ metadata
    if ! T3_META_DIGESTS="$(t3_extract_github_digests "$T3_STAGING/release.json" "v$T3_ARCHIVE_VERSION" "$T3_ARCHIVE")"; then
      printf 'Trusted publisher digest missing or invalid for %s (for offline HTTPS mirrors, set T3CODE_RELEASE_ARCHIVE_SHA256 or T3CODE_RELEASE_PUBLIC_KEY).\\n' "$T3_ARCHIVE" >&2
      exit 1
    fi
    T3_TRUSTED_SHA256="\${T3_META_DIGESTS%% *}"
    T3_TRUSTED_SUMS_SHA256="\${T3_META_DIGESTS#* }"
    if [ "$T3_TRUSTED_SUMS_SHA256" = "$T3_META_DIGESTS" ]; then
      T3_TRUSTED_SUMS_SHA256=""
    fi
    if [ -n "$T3_TRUSTED_SUMS_SHA256" ]; then
      T3_ACTUAL_SUMS_SHA256="$(t3_sha256_file "$T3_STAGING/SHA256SUMS")"
      if [ "$T3_ACTUAL_SUMS_SHA256" != "$T3_TRUSTED_SUMS_SHA256" ]; then
        printf 'SHA256SUMS digest mismatch against trusted publisher metadata for %s.\\n' "$T3_ARCHIVE" >&2
        exit 1
      fi
    fi
    if [ -z "$T3_TRUSTED_SHA256" ] || [ "$T3_EXPECTED" != "$T3_TRUSTED_SHA256" ]; then
      printf 'Checksum mismatch against trusted publisher digest for %s.\\n' "$T3_ARCHIVE" >&2
      exit 1
    fi
  fi
  t3_fetch "$T3_RELEASE_BASE_URL/v$T3_ARCHIVE_VERSION/$T3_ARCHIVE" "$T3_STAGING/$T3_ARCHIVE" @@T3_ARCHIVE_DOWNLOAD_SECONDS@@
  T3_ACTUAL="$(t3_sha256_file "$T3_STAGING/$T3_ARCHIVE")"
  if [ -z "$T3_EXPECTED" ] || [ -z "$T3_TRUSTED_SHA256" ] || [ "$T3_ACTUAL" != "$T3_EXPECTED" ] || [ "$T3_ACTUAL" != "$T3_TRUSTED_SHA256" ]; then
    printf 'Checksum mismatch for %s.\\n' "$T3_ARCHIVE" >&2; exit 1
  fi
  tar -xzf "$T3_STAGING/$T3_ARCHIVE" -C "$T3_STAGING" --strip-components=1
  rm -f "$T3_STAGING/$T3_ARCHIVE" "$T3_STAGING/SHA256SUMS" "$T3_STAGING/SHA256SUMS.sig" "$T3_STAGING/release.json" "$T3_STAGING/.headers" "$T3_STAGING/.pubkey.pem" "$T3_STAGING/.sig.bin"
  # Prove the binary runs here (libc, arch) before marking it ready, or every
  # later launch would exec a broken install instead of retrying.
  if ! "$T3_STAGING/sshcode" --version >/dev/null 2>&1; then
    printf 'The sshcode %s executable does not run on this host.\\n' "$T3_ARCHIVE_VERSION" >&2; exit 1
  fi
  printf '%s\\n' "$T3_ARCHIVE_VERSION" > "$T3_STAGING/.install-complete"
  rm -rf "$T3_RUNTIME_DIR"
  mv "$T3_STAGING" "$T3_RUNTIME_DIR"
fi
if [ -n "\${T3_LOCK:-}" ]; then
  rm -rf "$T3_LOCK"
  trap - EXIT
fi
exec "$T3_RUNTIME_DIR/sshcode" "$@"
`;

// The file outlives a restart of the remote, and its number can then belong to any other program
// of this user. That program must be neither waited for nor stopped. Check the full command line
// against our managed server flags; only fall back to the file when neither ps nor /proc exists.
const REMOTE_READ_PID_SCRIPT = `read_remote_pid() {
  RECORDED_PID="$(cat "$PID_FILE" 2>/dev/null || true)"
  case "$RECORDED_PID" in
    ""|*[!0-9]*) return 0 ;;
  esac
  CMDLINE=""
  if command -v ps >/dev/null 2>&1; then
    CMDLINE="$(ps -ww -o args= -p "$RECORDED_PID" 2>/dev/null || true)"
  fi
  if [ -z "$CMDLINE" ] && [ -r "/proc/$RECORDED_PID/cmdline" ]; then
    CMDLINE="$(tr '\\0' ' ' < "/proc/$RECORDED_PID/cmdline" 2>/dev/null || true)"
  fi
  if [ -z "$CMDLINE" ]; then
    if ! command -v ps >/dev/null 2>&1 && [ ! -r "/proc/$$/cmdline" ]; then
      printf '%s' "$RECORDED_PID"
    fi
    return 0
  fi
  case "$CMDLINE" in
    *" serve --host 127.0.0.1 --port "*) printf '%s' "$RECORDED_PID" ;;
  esac
}`;

// Every computer that connects to this account shares the runner. One with an older version leaves
// a newer one's in place: replacing it would end that server and its agents, start an old server on
// newer data, and be undone again when the other computer connects next.
const REMOTE_NEWER_RUNNER_SCRIPT = `runner_is_newer() {
  T3_OWN_VERSION=@@T3_ARCHIVE_VERSION@@
  T3_RUNNER_VERSION="$(sed -n "s/^T3_ARCHIVE_VERSION='\\([^']*\\)'$/\\1/p" "$RUNNER_FILE" 2>/dev/null | head -n 1)"
  [ -n "$T3_OWN_VERSION" ] && [ -n "$T3_RUNNER_VERSION" ] || return 1
  # Semantic Versioning order: a preview comes before its release, and numbers count as numbers.
  awk -v own="$T3_OWN_VERSION" -v other="$T3_RUNNER_VERSION" '
    function newer(a, b,   x, y, n, m, i, xn, yn) {
      n = split(a, x, "."); m = split(b, y, ".")
      for (i = 1; i <= n && i <= m; i++) {
        if (x[i] == y[i]) continue
        xn = x[i] ~ /^[0-9]+$/; yn = y[i] ~ /^[0-9]+$/
        if (xn && yn) return x[i] + 0 > y[i] + 0
        if (xn || yn) return yn
        return x[i] "" > y[i] ""
      }
      return n > m
    }
    BEGIN {
      dash = index(own, "-"); ownPreview = dash ? substr(own, dash + 1) : ""
      if (dash) own = substr(own, 1, dash - 1)
      dash = index(other, "-"); otherPreview = dash ? substr(other, dash + 1) : ""
      if (dash) other = substr(other, 1, dash - 1)
      if (own != other) exit !newer(other, own)
      if (ownPreview == "" || otherPreview == "") exit !(ownPreview != "" && otherPreview == "")
      exit !newer(otherPreview, ownPreview)
    }'
}`;

const REMOTE_LAUNCH_SCRIPT = `set -eu
# sh -s executes complete commands as they arrive. Parse the entire launch before
# running it, then exit without waiting for SSH to deliver EOF.
{
@@T3_NODE_ENV_SCRIPT@@
STATE_KEY="$1"
STATE_DIR="$HOME/.sshcode/ssh-launch/$STATE_KEY"
DEFAULT_SERVER_HOME="$HOME/.sshcode"
DEFAULT_RUNTIME_FILE="$DEFAULT_SERVER_HOME/userdata/server-runtime.json"
PORT_FILE="$STATE_DIR/port"
PID_FILE="$STATE_DIR/pid"
MANAGED_FILE="$STATE_DIR/managed"
LOG_FILE="$STATE_DIR/server.log"
RUNNER_FILE="$STATE_DIR/run-t3.sh"
RUNNER_NEXT="$STATE_DIR/run-t3.next.$$"
# The server prints an administrator's pairing code, which ends up in LOG_FILE. The mask stays in
# here: the server would hand it to every file its agents make.
(umask 077; mkdir -p "$STATE_DIR"; [ -e "$LOG_FILE" ] || : >"$LOG_FILE")
chmod 700 "$STATE_DIR"
chmod 600 "$LOG_FILE"
cleanup_runner_next() {
  rm -f "$RUNNER_NEXT"
}
trap cleanup_runner_next EXIT
@@T3_NEWER_RUNNER@@
cat >"$RUNNER_NEXT" <<'SH'
@@T3_RUNNER_SCRIPT@@
SH
RUNNER_CHANGED=0
if [ ! -f "$RUNNER_FILE" ] || ! cmp -s "$RUNNER_NEXT" "$RUNNER_FILE"; then
  RUNNER_CHANGED=1
fi
chmod 700 "$RUNNER_NEXT"
T3_ARCHIVE_MODE=@@T3_ARCHIVE_MODE@@
if runner_is_newer && "$RUNNER_FILE" --version >/dev/null 2>&1; then
  RUNNER_CHANGED=0
  cp "$RUNNER_FILE" "$RUNNER_NEXT"
elif [ "$T3_ARCHIVE_MODE" = "1" ]; then
  # The archive ships the helpers below inside the executable; the remote
  # needs no Node at all. Resolving the runner once here also downloads the
  # archive before the port and readiness probes rely on it.
  "$RUNNER_NEXT" --version >/dev/null
elif ! ensure_remote_node_path; then
  printf 'Remote host is missing node on PATH. Install Node or configure a supported version manager for non-interactive shells.\\n' >&2
  exit 1
fi
# Only now: after a download that failed, the next launch must still see that
# the runner changed, or it keeps the old server for good.
mv "$RUNNER_NEXT" "$RUNNER_FILE"
pick_port() {
  if [ "$T3_ARCHIVE_MODE" = "1" ]; then
    "$RUNNER_FILE" __ssh-helper pick-port "$PORT_FILE" "@@T3_DEFAULT_REMOTE_PORT@@" "@@T3_REMOTE_PORT_SCAN_WINDOW@@"
    return
  fi
  node - "$PORT_FILE" "@@T3_DEFAULT_REMOTE_PORT@@" "@@T3_REMOTE_PORT_SCAN_WINDOW@@" <<'NODE'
@@T3_PICK_PORT_SCRIPT@@
NODE
}
wait_ready() {
  if [ "$T3_ARCHIVE_MODE" = "1" ]; then
    T3_WAIT_READY_PID="\${2:-}" "$RUNNER_FILE" __ssh-helper wait-ready "$REMOTE_PORT" "$1" "@@T3_READY_PROBE_TIMEOUT_MS@@"
    return
  fi
  T3_WAIT_READY_PID="\${2:-}" node - "$REMOTE_PORT" "$1" "@@T3_READY_PROBE_TIMEOUT_MS@@" <<'NODE'
@@T3_WAIT_READY_SCRIPT@@
NODE
}
wait_for_pid_exit() {
  PID_TO_WAIT="$1"
  WAIT_TENTHS="\${2:-20}"
  WAIT_COUNT=0
  while server_running "$PID_TO_WAIT" && [ "$WAIT_COUNT" -lt "$WAIT_TENTHS" ]; do
    WAIT_COUNT=$((WAIT_COUNT + 1))
    sleep 0.1
  done
}
# kill -0 also succeeds for a server that exited but was not reaped yet, so
# a zombie does not count as running. Without ps to tell, trust kill -0.
server_running() {
  [ -n "$1" ] && kill -0 "$1" 2>/dev/null || return 1
  case "$(ps -o stat= -p "$1" 2>/dev/null || true)" in
    *Z*) return 1 ;;
  esac
}
resolve_default_runtime_port() {
  if [ "$T3_ARCHIVE_MODE" = "1" ]; then
    "$RUNNER_FILE" __ssh-helper runtime-port "$DEFAULT_RUNTIME_FILE"
    return
  fi
  node - "$DEFAULT_RUNTIME_FILE" <<'NODE'
const fs = require("node:fs");
const runtimePath = process.argv[2] ?? "";
try {
	  const runtime = JSON.parse(fs.readFileSync(runtimePath, "utf8"));
	  const pid = Number(runtime.pid);
	  const port = Number(runtime.port);
	  if (!Number.isInteger(pid) || pid <= 0 || !Number.isInteger(port)) {
	    process.exit(1);
	  }
  const origin = new URL(String(runtime.origin ?? ""));
  if (origin.protocol !== "http:" || !["127.0.0.1", "localhost"].includes(origin.hostname)) {
    process.exit(1);
  }
  process.kill(pid, 0);
  process.stdout.write(\`\${pid} \${port}\`);
} catch {
  process.exit(1);
}
NODE
}
@@T3_READ_REMOTE_PID@@
REMOTE_PID="$(read_remote_pid)"
REMOTE_PORT="$(cat "$PORT_FILE" 2>/dev/null || true)"
REMOTE_MANAGED="$(cat "$MANAGED_FILE" 2>/dev/null || true)"
DEFAULT_RUNTIME_INFO="$(resolve_default_runtime_port 2>/dev/null || true)"
DEFAULT_RUNTIME_PID=""
DEFAULT_REMOTE_PORT=""
ADOPTED_PID=""
if [ -n "$DEFAULT_RUNTIME_INFO" ]; then
  DEFAULT_RUNTIME_PID="\${DEFAULT_RUNTIME_INFO%% *}"
  DEFAULT_REMOTE_PORT="\${DEFAULT_RUNTIME_INFO#* }"
fi
# The managed server runs on the default home, so it writes the default
# runtime file too. When that file names the PID this launcher recorded as
# managed, it describes our own server and its real port, not one to adopt.
if [ -n "$DEFAULT_REMOTE_PORT" ] && [ "$REMOTE_MANAGED" = "managed" ] && [ "$DEFAULT_RUNTIME_PID" = "$REMOTE_PID" ]; then
  REMOTE_PORT="$DEFAULT_REMOTE_PORT"
  printf '%s\\n' "$REMOTE_PORT" >"$PORT_FILE"
elif [ -n "$DEFAULT_REMOTE_PORT" ]; then
  REMOTE_PORT="$DEFAULT_REMOTE_PORT"
  if wait_ready "@@T3_REUSE_READY_TIMEOUT_MS@@"; then
    ADOPTED_PID="$DEFAULT_RUNTIME_PID"
    if [ "$REMOTE_MANAGED" = "managed" ]; then
      if [ -n "$REMOTE_PID" ] && kill -0 "$REMOTE_PID" 2>/dev/null; then
        kill "$REMOTE_PID" 2>/dev/null || true
        wait_for_pid_exit "$REMOTE_PID"
      fi
      REMOTE_PID=""
      REMOTE_PORT="$DEFAULT_REMOTE_PORT"
      REMOTE_MANAGED="external"
      rm -f "$PID_FILE"
      printf '%s\\n' "$REMOTE_PORT" >"$PORT_FILE"
      printf 'external\\n' >"$MANAGED_FILE"
    else
      printf '%s\\n' "$REMOTE_PORT" >"$PORT_FILE"
      printf 'external\\n' >"$MANAGED_FILE"
      REMOTE_PID=""
      REMOTE_MANAGED="external"
    fi
  else
    REMOTE_PID="$(read_remote_pid)"
    REMOTE_PORT="$(cat "$PORT_FILE" 2>/dev/null || true)"
    REMOTE_MANAGED="$(cat "$MANAGED_FILE" 2>/dev/null || true)"
  fi
fi
if [ "$REMOTE_MANAGED" = "external" ]; then
  # A server adopted above has just answered. While it is still alive, probing
  # it again could catch a momentary stall and launch a second server beside it.
  if server_running "$ADOPTED_PID"; then
    :
  elif [ -z "$REMOTE_PORT" ] || ! wait_ready "@@T3_REUSE_READY_TIMEOUT_MS@@"; then
    REMOTE_PID=""
    REMOTE_PORT=""
    REMOTE_MANAGED=""
  fi
elif [ -n "$REMOTE_PID" ] && [ -n "$REMOTE_PORT" ] && server_running "$REMOTE_PID"; then
  # Reconnect owns the local tunnel, not the lifetime of an already running
  # server. A changed runner is the update path and still replaces it.
  if [ "$RUNNER_CHANGED" -eq 1 ]; then
    kill "$REMOTE_PID" 2>/dev/null || true
    wait_for_pid_exit "$REMOTE_PID" "@@T3_REPLACE_STOP_TENTHS@@"
    REMOTE_PID=""
    REMOTE_PORT=""
    REMOTE_MANAGED=""
  elif ! wait_ready "@@T3_READY_TIMEOUT_MS@@" "$REMOTE_PID" || ! server_running "$REMOTE_PID"; then
    if server_running "$REMOTE_PID"; then
      printf 'Remote SSHCode server is still running but did not become ready. Retry the connection; the server was left running.\\n' >&2
      exit 1
    fi
    REMOTE_PID=""
    REMOTE_PORT=""
    REMOTE_MANAGED=""
  fi
else
  REMOTE_PID=""
  REMOTE_PORT=""
  REMOTE_MANAGED=""
fi
if [ -z "$REMOTE_PORT" ]; then
  REMOTE_PORT="$(pick_port)" || true
  if [ -z "$REMOTE_PORT" ]; then
    if [ "$T3_ARCHIVE_MODE" = "1" ]; then
      printf 'Failed to find an available port on the remote host.\\n' >&2
    else
      printf 'Failed to find an available port on the remote host. Ensure node is available on PATH.\\n' >&2
    fi
    exit 1
  fi
  nohup env T3CODE_NO_BROWSER=1 "$RUNNER_FILE" serve --host 127.0.0.1 --port "$REMOTE_PORT" --base-dir "$DEFAULT_SERVER_HOME" >>"$LOG_FILE" 2>&1 < /dev/null &
  REMOTE_PID="$!"
  printf '%s\\n' "$REMOTE_PID" >"$PID_FILE"
  printf '%s\\n' "$REMOTE_PORT" >"$PORT_FILE"
  printf 'managed\\n' >"$MANAGED_FILE"
  if ! wait_ready "@@T3_READY_TIMEOUT_MS@@" "$REMOTE_PID" || ! server_running "$REMOTE_PID"; then
    printf 'Remote SSHCode server did not become ready on 127.0.0.1:%s.\\n' "$REMOTE_PORT" >&2
    if [ -s "$LOG_FILE" ]; then
      tail -n 80 "$LOG_FILE" >&2 2>/dev/null || true
    else
      printf 'It wrote nothing to %s, so it exited before producing any output.\\n' "$LOG_FILE" >&2
    fi
    kill "$REMOTE_PID" 2>/dev/null || true
    wait_for_pid_exit "$REMOTE_PID"
    rm -f "$PID_FILE" "$PORT_FILE" "$MANAGED_FILE"
    exit 1
  fi
fi
printf '{"remotePort":%s,"serverKind":"%s"}\\n' "$REMOTE_PORT" "\${REMOTE_MANAGED:-managed}"
exit 0
}
`;

const REMOTE_PAIRING_SCRIPT = `set -eu
STATE_DIR="$HOME/.sshcode/ssh-launch/@@T3_STATE_KEY@@"
DEFAULT_SERVER_HOME="$HOME/.sshcode"
RUNNER_FILE="$STATE_DIR/run-t3.sh"
RUNNER_NEXT="$STATE_DIR/run-t3.next.$$"
(umask 077; mkdir -p "$STATE_DIR")
chmod 700 "$STATE_DIR"
# A launch may be running the current runner; replace it whole, never rewrite it in place.
trap 'rm -f "$RUNNER_NEXT"' EXIT
@@T3_NEWER_RUNNER@@
if ! runner_is_newer; then
  cat >"$RUNNER_NEXT" <<'SH'
@@T3_RUNNER_SCRIPT@@
SH
  chmod 700 "$RUNNER_NEXT"
  mv "$RUNNER_NEXT" "$RUNNER_FILE"
fi
PAIRING_BASE_DIR="$DEFAULT_SERVER_HOME"
"$RUNNER_FILE" auth pairing create --base-dir "$PAIRING_BASE_DIR" --json
`;

const REMOTE_STOP_SCRIPT = `set -eu
STATE_DIR="$HOME/.sshcode/ssh-launch/@@T3_STATE_KEY@@"
PID_FILE="$STATE_DIR/pid"
PORT_FILE="$STATE_DIR/port"
MANAGED_FILE="$STATE_DIR/managed"
@@T3_READ_REMOTE_PID@@
REMOTE_MANAGED="$(cat "$MANAGED_FILE" 2>/dev/null || true)"
REMOTE_PID="$(read_remote_pid)"
if [ "$REMOTE_MANAGED" != "external" ] && [ -n "$REMOTE_PID" ] && kill -0 "$REMOTE_PID" 2>/dev/null; then
  kill "$REMOTE_PID" 2>/dev/null || true
  WAIT_COUNT=0
  while kill -0 "$REMOTE_PID" 2>/dev/null && [ "$WAIT_COUNT" -lt 20 ]; do
    WAIT_COUNT=$((WAIT_COUNT + 1))
    sleep 0.1
  done
  if kill -0 "$REMOTE_PID" 2>/dev/null; then
    printf 'Remote SSHCode server with PID %s did not stop within 2 seconds. Its ownership files were kept.\\n' "$REMOTE_PID" >&2
    exit 1
  fi
fi
rm -f "$PID_FILE" "$PORT_FILE" "$MANAGED_FILE"
printf '{"stopped":true}\\n'
`;

const REMOTE_LOG_TAIL_SCRIPT = `set -eu
STATE_DIR="$HOME/.sshcode/ssh-launch/@@T3_STATE_KEY@@"
LOG_FILE="$STATE_DIR/server.log"
if [ -f "$LOG_FILE" ]; then
  tail -n 80 "$LOG_FILE" 2>/dev/null || true
fi
`;

export class SshInvalidArchiveVersionError extends Schema.TaggedError<SshInvalidArchiveVersionError>()(
  "SshInvalidArchiveVersionError",
  { archiveVersion: Schema.String },
) {
  override get message(): string {
    return `'${this.archiveVersion}' is not an exact sshcode version and cannot name a runtime directory.`;
  }
}

// The version becomes a directory name the runner removes and recreates, so
// it must be one exact SemVer segment: no separators, no `..`, no shell
// metacharacters beyond what SemVer allows.
const EXACT_ARCHIVE_VERSION =
  /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/u;

export class SshInvalidReleaseBaseUrlError extends Schema.TaggedError<SshInvalidReleaseBaseUrlError>()(
  "SshInvalidReleaseBaseUrlError",
  { releaseBaseUrl: Schema.String, reason: Schema.String },
) {
  override get message(): string {
    return `Unsafe t3 release base URL '${this.releaseBaseUrl}': ${this.reason}`;
  }
}

export class SshInvalidArchiveDigestError extends Schema.TaggedError<SshInvalidArchiveDigestError>()(
  "SshInvalidArchiveDigestError",
  { platformKey: Schema.String, digest: Schema.String },
) {
  override get message(): string {
    return `Invalid SHA-256 archive digest for '${this.platformKey}'.`;
  }
}

export class SshInvalidReleasePublicKeyError extends Schema.TaggedError<SshInvalidReleasePublicKeyError>()(
  "SshInvalidReleasePublicKeyError",
  {},
) {
  override get message(): string {
    return "Invalid trusted Ed25519 public key for t3 release verification.";
  }
}

export class SshMissingRunnerError extends Schema.TaggedError<SshMissingRunnerError>()(
  "SshMissingRunnerError",
  {},
) {
  override get message(): string {
    return "A remote sshcode runner needs an archive version or a node script path.";
  }
}

export function buildRemoteT3RunnerScript(input?: RemoteT3RunnerOptions): string {
  const nodeScriptPath = input?.nodeScriptPath?.trim() || "";
  const archiveVersion = input?.archiveVersion?.trim() || "";
  if (nodeScriptPath === "" && archiveVersion === "") {
    throw new SshMissingRunnerError();
  }
  if (archiveVersion !== "" && !EXACT_ARCHIVE_VERSION.test(archiveVersion)) {
    throw new SshInvalidArchiveVersionError({ archiveVersion });
  }
  const env = input?.env ?? process.env;
  const rawReleaseBaseUrl = input?.releaseBaseUrl ?? env[CLI_RELEASE_BASE_URL_ENV] ?? undefined;
  let releaseBaseUrl: string;
  try {
    releaseBaseUrl = normalizeCliReleaseBaseUrl(rawReleaseBaseUrl);
  } catch (error) {
    throw new SshInvalidReleaseBaseUrlError({
      releaseBaseUrl: rawReleaseBaseUrl ?? "",
      reason:
        error instanceof CliReleaseOriginError
          ? error.message
          : "The download address is not valid.",
    });
  }
  const releaseOrigin = new URL(releaseBaseUrl).origin;
  const releaseIsOfficial = isGitHubCliReleaseBaseUrl(releaseBaseUrl) ? "1" : "0";

  let singlePinnedDigest: string | undefined;
  const pinnedDigestCases: Array<string> = [];
  const hasExplicitDigests =
    input?.trustedArchiveDigests !== undefined && input.trustedArchiveDigests !== null;
  if (hasExplicitDigests) {
    const entries = Object.entries(input.trustedArchiveDigests).sort(([a], [b]) =>
      a.localeCompare(b),
    );
    for (const [platformKey, rawDigest] of entries) {
      if (rawDigest === undefined) continue;
      if (!(CLI_ARCHIVE_PLATFORM_KEYS as ReadonlyArray<string>).includes(platformKey)) {
        throw new SshInvalidArchiveDigestError({ platformKey, digest: rawDigest });
      }
      const normalized = normalizeSha256Hex(rawDigest);
      if (normalized === null) {
        throw new SshInvalidArchiveDigestError({ platformKey, digest: rawDigest });
      }
      pinnedDigestCases.push(`      ${platformKey}) printf '%s' '${normalized}' ;;`);
    }
    if (pinnedDigestCases.length === 0) {
      throw new SshInvalidArchiveDigestError({ platformKey: "*", digest: "" });
    }
  } else {
    let envPin: ReturnType<typeof parseCliReleaseArchiveSha256Env>;
    try {
      envPin = parseCliReleaseArchiveSha256Env(env[CLI_RELEASE_ARCHIVE_SHA256_ENV]);
    } catch {
      throw new SshInvalidArchiveDigestError({
        platformKey: CLI_RELEASE_ARCHIVE_SHA256_ENV,
        digest: env[CLI_RELEASE_ARCHIVE_SHA256_ENV] ?? "",
      });
    }
    if (envPin?.kind === "single") {
      singlePinnedDigest = envPin.sha256;
    } else if (envPin?.kind === "by-platform") {
      const entries = Object.entries(envPin.digests).sort(([a], [b]) => a.localeCompare(b));
      for (const [platformKey, digest] of entries) {
        if (digest !== undefined) {
          pinnedDigestCases.push(`      ${platformKey}) printf '%s' '${digest}' ;;`);
        }
      }
    }
  }

  let effectivePublicKeys: ReadonlyArray<string>;
  try {
    effectivePublicKeys = resolveEffectiveCliReleasePublicKeys({
      normalizedBaseUrl: releaseBaseUrl,
      explicitPublicKeys: input?.trustedPublicKeys,
      envPublicKeyRaw: env[CLI_RELEASE_PUBLIC_KEY_ENV],
    });
  } catch {
    throw new SshInvalidReleasePublicKeyError();
  }
  const validatedPublicKeyBodies: Array<string> = [];
  for (const key of effectivePublicKeys) {
    const parsed = parseEd25519PublicKeyPem(key);
    if (parsed === null) {
      throw new SshInvalidReleasePublicKeyError();
    }
    const body = parsed.pem.split("\n")[1];
    if (body === undefined || body.length === 0) {
      throw new SshInvalidReleasePublicKeyError();
    }
    validatedPublicKeyBodies.push(body);
  }

  const hasPinnedDigests = singlePinnedDigest !== undefined || pinnedDigestCases.length > 0;
  const trustMode = hasPinnedDigests
    ? "pinned"
    : validatedPublicKeyBodies.length > 0
      ? "signature"
      : "github-api";
  const trustedDigestsCase =
    singlePinnedDigest !== undefined
      ? `      *) printf '%s' '${singlePinnedDigest}' ;;`
      : [...pinnedDigestCases, "      *) printf '' ;;"].join("\n");

  return stripTrailingNewlines(
    applyScriptPlaceholders(REMOTE_RUNNER_SCRIPT, {
      T3_NODE_SCRIPT_PATH: shellSingleQuote(nodeScriptPath),
      T3_ARCHIVE_VERSION: shellSingleQuote(archiveVersion),
      T3_RELEASE_BASE_URL: shellSingleQuote(releaseBaseUrl),
      T3_RELEASE_ORIGIN: shellSingleQuote(releaseOrigin),
      T3_RELEASE_IS_OFFICIAL: shellSingleQuote(releaseIsOfficial),
      T3_TRUST_MODE: shellSingleQuote(trustMode),
      T3_TRUSTED_PUBLIC_KEYS: shellSingleQuote(validatedPublicKeyBodies.join(" ")),
      T3_TRUSTED_DIGESTS_CASE: trustedDigestsCase,
      T3_RELEASE_MAX_REDIRECTS: String(CLI_RELEASE_MAX_REDIRECTS),
      T3_RELEASE_OFFICIAL_API_ORIGIN: CLI_RELEASE_OFFICIAL_API_ORIGIN,
      T3_RELEASE_REPOSITORY: CLI_RELEASE_REPOSITORY,
      T3_RELEASE_CHECKSUMS_FILE: CLI_RELEASE_CHECKSUMS_FILE,
      T3_RELEASE_CHECKSUMS_SIGNATURE_FILE: CLI_RELEASE_CHECKSUMS_SIGNATURE_FILE,
      T3_ARCHIVE_LOCK_WAIT_SECONDS: String(REMOTE_ARCHIVE_LOCK_WAIT_SECONDS),
      T3_ARCHIVE_DOWNLOAD_SECONDS: String(REMOTE_ARCHIVE_DOWNLOAD_SECONDS),
      T3_ARCHIVE_CHECKSUMS_SECONDS: String(REMOTE_ARCHIVE_CHECKSUMS_SECONDS),
      T3_NODE_ENV_SCRIPT: buildRemoteNodeEnvScript(input),
    }),
  );
}

export function buildRemoteNodeEnvScript(input?: RemoteT3RunnerOptions): string {
  return stripTrailingNewlines(
    applyScriptPlaceholders(REMOTE_NODE_ENV_SCRIPT, {
      T3_NODE_ENGINE_RANGE: shellSingleQuote(input?.nodeEngineRange?.trim() || ""),
      T3_NODE_ENGINE_CHECK_SCRIPT: stripTrailingNewlines(buildRemoteNodeEngineCheckScript()),
    }),
  );
}

const buildNewerRunnerScript = (input?: RemoteT3RunnerOptions) =>
  applyScriptPlaceholders(REMOTE_NEWER_RUNNER_SCRIPT, {
    T3_ARCHIVE_VERSION: shellSingleQuote(
      isNodeScriptRunner(input) ? "" : (input?.archiveVersion?.trim() ?? ""),
    ),
  });

export function buildRemoteLaunchScript(input?: RemoteT3RunnerOptions): string {
  return applyScriptPlaceholders(REMOTE_LAUNCH_SCRIPT, {
    T3_ARCHIVE_MODE: isNodeScriptRunner(input) ? "0" : "1",
    T3_NODE_ENV_SCRIPT: buildRemoteNodeEnvScript(input),
    T3_NEWER_RUNNER: buildNewerRunnerScript(input),
    T3_RUNNER_SCRIPT: stripTrailingNewlines(buildRemoteT3RunnerScript(input)),
    T3_READ_REMOTE_PID: REMOTE_READ_PID_SCRIPT,
    T3_PICK_PORT_SCRIPT: stripTrailingNewlines(REMOTE_PICK_PORT_SCRIPT),
    T3_WAIT_READY_SCRIPT: stripTrailingNewlines(REMOTE_WAIT_READY_SCRIPT),
    T3_DEFAULT_REMOTE_PORT: String(DEFAULT_REMOTE_PORT),
    T3_REMOTE_PORT_SCAN_WINDOW: String(REMOTE_PORT_SCAN_WINDOW),
    T3_READY_TIMEOUT_MS: String(REMOTE_READY_TIMEOUT_MS),
    T3_REUSE_READY_TIMEOUT_MS: String(REMOTE_REUSE_READY_TIMEOUT_MS),
    T3_REPLACE_STOP_TENTHS: String(REMOTE_REPLACE_STOP_SECONDS * 10),
    T3_READY_PROBE_TIMEOUT_MS: String(SSH_READY_PROBE_TIMEOUT_MS),
  });
}

export function buildRemotePairingScript(stateKey: string, input?: RemoteT3RunnerOptions): string {
  return applyScriptPlaceholders(REMOTE_PAIRING_SCRIPT, {
    T3_STATE_KEY: stateKey,
    T3_NEWER_RUNNER: buildNewerRunnerScript(input),
    T3_RUNNER_SCRIPT: stripTrailingNewlines(buildRemoteT3RunnerScript(input)),
  });
}

export function buildRemoteStopScript(stateKey: string): string {
  return applyScriptPlaceholders(REMOTE_STOP_SCRIPT, {
    T3_STATE_KEY: stateKey,
    T3_READ_REMOTE_PID: REMOTE_READ_PID_SCRIPT,
  });
}

function buildRemoteLogTailScript(stateKey: string): string {
  return applyScriptPlaceholders(REMOTE_LOG_TAIL_SCRIPT, {
    T3_STATE_KEY: stateKey,
  });
}

const isSshInvalidReleaseBaseUrlError = Schema.is(SshInvalidReleaseBaseUrlError);
const isSshInvalidArchiveDigestError = Schema.is(SshInvalidArchiveDigestError);
const isSshInvalidReleasePublicKeyError = Schema.is(SshInvalidReleasePublicKeyError);
const isSshInvalidArchiveVersionError = Schema.is(SshInvalidArchiveVersionError);

// Configuration errors are actionable. Never reflect the invalid setting itself
// in trace messages, since an accidentally pasted URL can contain credentials.
function runnerSetupMessage(error: unknown): string {
  if (isSshInvalidReleaseBaseUrlError(error))
    return "Check the SSH release mirror. Use an HTTPS address without credentials, a query or a fragment.";
  if (isSshInvalidArchiveDigestError(error))
    return "Check the archive SHA-256 pin for the selected SSH release and platform.";
  if (isSshInvalidReleasePublicKeyError(error))
    return "Check the Ed25519 public key for the SSH release.";
  if (isSshInvalidArchiveVersionError(error)) return "Choose an exact version for the SSH release.";
  return "Could not prepare the SSH server. Check the runtime and release settings.";
}

export const launchOrReuseRemoteServer = Effect.fn("ssh/tunnel.launchOrReuseRemoteServer")(
  function* (
    target: DesktopSshEnvironmentTarget,
    input?: SshAuth.SshAuthOptions,
    runner?: RemoteT3RunnerOptions,
  ): Effect.fn.Return<
    { readonly remotePort: number; readonly remoteServerKind: "external" | "managed" | null },
    SshCommandError | SshInvalidTargetError | SshLaunchError,
    ChildProcessSpawner.ChildProcessSpawner | Crypto.Crypto | FileSystem.FileSystem | Path.Path
  > {
    const stateKey = yield* remoteStateKey(target);
    yield* Effect.logInfo("ssh.remoteServer.launch.start", {
      ...sshTargetLogFields(target),
      ...sshRunnerLogFields(runner),
      stateKey,
    });
    const stdin = yield* Effect.try({
      try: () => buildRemoteLaunchScript(runner),
      catch: (error) => new SshLaunchError({ message: runnerSetupMessage(error), stdout: "" }),
    });
    const result = yield* runSshCommand(target, {
      remoteCommandArgs: ["sh", "-l", "-s", "--", stateKey],
      stdin,
      answer: /^\{"remotePort":.*\}$/m,
      timeoutMs: isNodeScriptRunner(runner)
        ? REMOTE_LAUNCH_TIMEOUT_MS
        : REMOTE_ARCHIVE_LAUNCH_TIMEOUT_MS,
      ...(input?.authSecret === undefined ? {} : { authSecret: input.authSecret }),
      ...(input?.batchMode === undefined ? {} : { batchMode: input.batchMode }),
      ...(input?.interactiveAuth === undefined ? {} : { interactiveAuth: input.interactiveAuth }),
    });
    if (!getLastNonEmptyOutputLine(result.stdout)) {
      return yield* new SshLaunchError({
        message:
          "SSHCode was started on that computer, but its answer could not be read. Try connecting again.",
        stdout: result.stdout,
      });
    }
    const parsed = yield* decodeRemoteLaunchOutput(result.stdout).pipe(
      Effect.mapError(
        (cause) =>
          new SshLaunchError({
            message:
              "SSHCode was started on that computer, but its answer could not be read. Try connecting again.",
            stdout: result.stdout,
            cause,
          }),
      ),
    );
    if (!Number.isInteger(parsed.remotePort)) {
      return yield* new SshLaunchError({
        message:
          "SSHCode was started on that computer, but its answer could not be read. Try connecting again.",
        stdout: result.stdout,
      });
    }
    yield* Effect.logInfo("ssh.remoteServer.launch.ready", {
      ...sshTargetLogFields(target),
      remotePort: parsed.remotePort,
      remoteServerKind: parsed.serverKind ?? null,
      stateKey,
    });
    return {
      remotePort: parsed.remotePort,
      remoteServerKind: parsed.serverKind ?? null,
    };
  },
);

export const issueRemotePairingToken = Effect.fn("ssh/tunnel.issueRemotePairingToken")(function* (
  target: DesktopSshEnvironmentTarget,
  input?: SshAuth.SshAuthOptions,
  runner?: RemoteT3RunnerOptions,
): Effect.fn.Return<
  {
    readonly credential: string;
  },
  SshCommandError | SshInvalidTargetError | SshPairingError,
  ChildProcessSpawner.ChildProcessSpawner | Crypto.Crypto | FileSystem.FileSystem | Path.Path
> {
  const stateKey = yield* remoteStateKey(target);
  yield* Effect.logDebug("ssh.remoteServer.pairingToken.start", {
    ...sshTargetLogFields(target),
    stateKey,
  });
  const stdin = yield* Effect.try({
    try: () => buildRemotePairingScript(stateKey, runner),
    catch: (error) => new SshPairingError({ message: runnerSetupMessage(error), stdout: "" }),
  });
  const result = yield* runSshCommand(target, {
    remoteCommandArgs: ["sh", "-s"],
    stdin,
    // Pairing may be the first command on a cold remote, so it can install
    // the archive on the way.
    ...(isNodeScriptRunner(runner) ? {} : { timeoutMs: REMOTE_ARCHIVE_LAUNCH_TIMEOUT_MS }),
    ...(input?.authSecret === undefined ? {} : { authSecret: input.authSecret }),
    ...(input?.batchMode === undefined ? {} : { batchMode: input.batchMode }),
    ...(input?.interactiveAuth === undefined ? {} : { interactiveAuth: input.interactiveAuth }),
  });
  if (!getLastNonEmptyOutputLine(result.stdout)) {
    return yield* new SshPairingError({
      message:
        "That computer did not hand out a sign-in. Update SSHCode there, then try connecting again.",
      stdout: redactSshErrorOutput(result.stdout),
    });
  }
  const parsed = yield* decodeRemotePairingOutput(result.stdout).pipe(
    Effect.mapError(
      (cause) =>
        new SshPairingError({
          message:
            "That computer did not hand out a sign-in. Update SSHCode there, then try connecting again.",
          stdout: redactSshErrorOutput(result.stdout),
          cause,
        }),
    ),
  );
  if (parsed.credential.trim().length === 0) {
    return yield* new SshPairingError({
      message:
        "That computer did not hand out a sign-in. Update SSHCode there, then try connecting again.",
      stdout: redactSshErrorOutput(result.stdout),
    });
  }
  yield* Effect.logDebug("ssh.remoteServer.pairingToken.created", {
    ...sshTargetLogFields(target),
    stateKey,
  });
  return {
    credential: parsed.credential,
  };
});

const stopRemoteServer = Effect.fn("ssh/tunnel.stopRemoteServer")(function* (
  target: DesktopSshEnvironmentTarget,
  input?: SshAuth.SshAuthOptions,
): Effect.fn.Return<
  void,
  SshCommandError | SshInvalidTargetError,
  ChildProcessSpawner.ChildProcessSpawner | Crypto.Crypto | FileSystem.FileSystem | Path.Path
> {
  const stateKey = yield* remoteStateKey(target);
  yield* Effect.logInfo("ssh.remoteServer.stop.start", {
    ...sshTargetLogFields(target),
    stateKey,
  });
  yield* runSshCommand(target, {
    remoteCommandArgs: ["sh", "-s"],
    stdin: buildRemoteStopScript(stateKey),
    ...(input?.authSecret === undefined ? {} : { authSecret: input.authSecret }),
    ...(input?.batchMode === undefined ? {} : { batchMode: input.batchMode }),
    ...(input?.interactiveAuth === undefined ? {} : { interactiveAuth: input.interactiveAuth }),
  });
  yield* Effect.logInfo("ssh.remoteServer.stop.succeeded", {
    ...sshTargetLogFields(target),
    stateKey,
  });
});

const readRemoteServerLogTail = Effect.fn("ssh/tunnel.readRemoteServerLogTail")(function* (
  target: DesktopSshEnvironmentTarget,
  input?: SshAuth.SshAuthOptions,
): Effect.fn.Return<
  string,
  SshCommandError | SshInvalidTargetError,
  ChildProcessSpawner.ChildProcessSpawner | Crypto.Crypto | FileSystem.FileSystem | Path.Path
> {
  const result = yield* runSshCommand(target, {
    remoteCommandArgs: ["sh", "-s"],
    stdin: buildRemoteLogTailScript(yield* remoteStateKey(target)),
    timeoutMs: 10_000,
    ...(input?.authSecret === undefined ? {} : { authSecret: input.authSecret }),
    ...(input?.batchMode === undefined ? {} : { batchMode: input.batchMode }),
    ...(input?.interactiveAuth === undefined ? {} : { interactiveAuth: input.interactiveAuth }),
  });
  return redactSshErrorOutput(result.stdout.trim());
});

export const waitForHttpReady = (input: {
  readonly baseUrl: string;
  readonly timeoutMs?: number;
  readonly intervalMs?: number;
  readonly probeTimeoutMs?: number;
  readonly path?: string;
}): Effect.Effect<void, SshReadinessError, HttpClient.HttpClient> =>
  waitForHttpReadyShared({
    baseUrl: input.baseUrl,
    ...(input.path === undefined ? {} : { path: input.path }),
    ...(input.timeoutMs === undefined ? {} : { timeoutMs: input.timeoutMs }),
    ...(input.intervalMs === undefined ? {} : { intervalMs: input.intervalMs }),
    probeTimeoutMs: input.probeTimeoutMs ?? SSH_TUNNEL_READY_PROBE_TIMEOUT_MS,
    makeError: ({ requestUrl, probeTimeoutMs, cause }) => {
      if (typeof cause === "object" && cause !== null && "kind" in cause) {
        const kind = (cause as { readonly kind?: unknown }).kind;
        if (kind === "probe-timeout") {
          return new SshReadinessError({
            message: "SSHCode on that computer did not answer in time. Try connecting again.",
            cause,
          });
        }
        if (kind === "overall-timeout") {
          const overall = cause as unknown as {
            readonly baseUrl: string;
            readonly timeoutMs: number;
            readonly lastFailure: unknown;
          };
          return new SshReadinessError({
            message: "SSHCode on that computer did not start in time. Try connecting again.",
            cause: overall.lastFailure,
          });
        }
      }
      return new SshReadinessError({
        message: "SSHCode on that computer did not answer. Try connecting again.",
        cause,
      });
    },
  });

function isLoopbackHostname(hostname: string): boolean {
  const normalized = hostname
    .trim()
    .toLowerCase()
    .replace(/^\[(.*)\]$/, "$1");
  return normalized === "127.0.0.1" || normalized === "::1" || normalized === "localhost";
}

export const resolveLoopbackSshHttpBaseUrl = Effect.fn("ssh/tunnel.resolveLoopbackSshHttpBaseUrl")(
  function* (rawHttpBaseUrl: unknown): Effect.fn.Return<string, SshHttpBridgeError> {
    return yield* Effect.try({
      try: () => {
        if (typeof rawHttpBaseUrl !== "string" || rawHttpBaseUrl.trim().length === 0) {
          throw new Error("Invalid SSH forwarded http base URL.");
        }
        const baseUrl = new URL(rawHttpBaseUrl);
        if (!isLoopbackHostname(baseUrl.hostname)) {
          throw new Error("SSH desktop bridge only supports loopback forwarded URLs.");
        }
        return baseUrl.toString();
      },
      catch: (cause) =>
        new SshHttpBridgeError({
          message: cause instanceof Error ? cause.message : "Invalid SSH forwarded http base URL.",
          cause,
        }),
    });
  },
);

const reserveLocalTunnelPort = Effect.fn("ssh/tunnel.reserveLocalTunnelPort")(function* () {
  const net = yield* NetService.NetService;
  return yield* net.reserveLoopbackPort();
});

const startSshTunnel = Effect.fn("ssh/tunnel.startSshTunnel")(function* (input: {
  readonly key: string;
  readonly resolvedTarget: DesktopSshEnvironmentTarget;
  readonly remotePort: number;
  readonly localPort: number;
  readonly httpBaseUrl: string;
  readonly wsBaseUrl: string;
  readonly authOptions: SshAuth.SshAuthOptions;
  readonly remoteServerKind: "external" | "managed" | null;
  readonly scope: Scope.Closeable;
}): Effect.fn.Return<
  SshTunnelEntry,
  SshCommandError | SshInvalidTargetError | SshReadinessError,
  | ChildProcessSpawner.ChildProcessSpawner
  | Crypto.Crypto
  | FileSystem.FileSystem
  | Path.Path
  | HttpClient.HttpClient
  | NetService.NetService
> {
  const hostSpec = yield* buildSshHostSpecEffect(input.resolvedTarget);
  const childEnvironment = yield* SshAuth.buildSshChildEnvironment({
    ...(input.authOptions.authSecret === undefined
      ? {}
      : { authSecret: input.authOptions.authSecret }),
    ...(input.authOptions.interactiveAuth === undefined
      ? {}
      : { interactiveAuth: input.authOptions.interactiveAuth }),
    expectedHosts: sshPromptHosts(input.resolvedTarget),
  }).pipe(
    Effect.provideService(Scope.Scope, input.scope),
    Effect.mapError(
      (cause) =>
        new SshCommandError({
          command: ["ssh"],
          exitCode: null,
          stderr: "",
          message:
            "The SSH connection could not be prepared. Check that the disk is not full, then try again.",
          cause,
        }),
    ),
  );
  const args = [
    ...baseSshArgs(input.resolvedTarget, {
      batchMode: input.authOptions.batchMode ?? "no",
    }),
    "-o",
    "ExitOnForwardFailure=yes",
    "-o",
    "ControlMaster=no",
    "-o",
    "ControlPath=none",
    "-o",
    "ControlPersist=no",
    "-o",
    "ServerAliveInterval=5",
    "-o",
    "ServerAliveCountMax=3",
    "-n",
    "-N",
    "-L",
    `127.0.0.1:${input.localPort}:127.0.0.1:${input.remotePort}`,
    "--",
    hostSpec,
  ];
  const sshCommand = yield* resolveSshCommand;
  const tunnelCommand = [sshCommand, ...args];
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const { scope } = input;
  yield* Effect.logDebug("ssh.tunnel.spawn.start", {
    ...sshTargetLogFields(input.resolvedTarget),
    command: tunnelCommand,
    localPort: input.localPort,
    remotePort: input.remotePort,
    remoteServerKind: input.remoteServerKind,
    httpBaseUrl: input.httpBaseUrl,
  });
  const child = yield* spawner
    .spawn(
      ChildProcess.make(sshCommand, args, {
        env: childEnvironment,
        extendEnv: true,
        stdin: {
          stream: Stream.empty,
          endOnDone: true,
        },
      }),
    )
    .pipe(
      Effect.provideService(Scope.Scope, scope),
      Effect.mapError(
        (cause) =>
          new SshCommandError({
            command: tunnelCommand,
            exitCode: null,
            stderr: "",
            message:
              cause instanceof Error
                ? cause.message
                : `SSH could not be started for ${input.resolvedTarget.alias}. Check that it is installed.`,
            cause,
          }),
      ),
    );
  yield* Effect.logDebug("ssh.tunnel.spawn.succeeded", {
    ...sshTargetLogFields(input.resolvedTarget),
    command: tunnelCommand,
    pid: child.pid,
    localPort: input.localPort,
    remotePort: input.remotePort,
    httpBaseUrl: input.httpBaseUrl,
  });
  const tunnelEntry: SshTunnelEntry = {
    key: input.key,
    target: input.resolvedTarget,
    remotePort: input.remotePort,
    remoteServerKind: input.remoteServerKind,
    localPort: input.localPort,
    httpBaseUrl: input.httpBaseUrl,
    wsBaseUrl: input.wsBaseUrl,
    process: child,
    scope,
  };
  const exitFailure = Effect.all(
    [collectProcessOutput(child.stderr), child.exitCode.pipe(Effect.map(Number))],
    { concurrency: "unbounded" },
  ).pipe(
    Effect.mapError(
      (cause) =>
        new SshCommandError({
          command: tunnelCommand,
          exitCode: null,
          stderr: "",
          message:
            cause instanceof Error
              ? cause.message
              : `The SSH connection to ${input.resolvedTarget.alias} was lost. Try again.`,
          cause,
        }),
    ),
    Effect.flatMap(([stderr, exitCode]) => {
      const redactedStderr = redactSshErrorOutput(stderr);
      const error = new SshCommandError({
        command: tunnelCommand,
        exitCode,
        stderr: redactedStderr,
        message: normalizeSshErrorMessage(
          redactedStderr,
          `The SSH connection to ${input.resolvedTarget.alias} ended (error ${exitCode}). Try connecting again.`,
        ),
      });
      return Effect.logWarning("ssh.tunnel.process.exited", {
        ...sshTargetLogFields(input.resolvedTarget),
        command: tunnelCommand,
        pid: child.pid,
        localPort: input.localPort,
        remotePort: input.remotePort,
        httpBaseUrl: input.httpBaseUrl,
        exitCode,
        stderr: redactedStderr,
      }).pipe(Effect.andThen(Effect.fail(error)));
    }),
  );
  yield* Effect.raceFirst(
    waitForHttpReady({
      baseUrl: input.httpBaseUrl,
      timeoutMs: SSH_READY_TIMEOUT_MS,
    }),
    exitFailure,
  ).pipe(
    Effect.tap(() =>
      Effect.logInfo("ssh.tunnel.ready", {
        ...sshTargetLogFields(input.resolvedTarget),
        command: tunnelCommand,
        pid: child.pid,
        localPort: input.localPort,
        remotePort: input.remotePort,
        httpBaseUrl: input.httpBaseUrl,
      }),
    ),
    Effect.tapError((cause) =>
      Effect.gen(function* () {
        const net = yield* NetService.NetService;
        const processRunningExit = yield* Effect.exit(child.isRunning);
        const localPortAvailableExit = yield* Effect.exit(
          net.canListenOnHost(input.localPort, "127.0.0.1"),
        );
        const remoteLogTailExit = yield* Effect.exit(
          readRemoteServerLogTail(input.resolvedTarget, input.authOptions),
        );
        const processRunning = Exit.isSuccess(processRunningExit) ? processRunningExit.value : null;
        const localPortAvailable = Exit.isSuccess(localPortAvailableExit)
          ? localPortAvailableExit.value
          : null;
        const remoteLogTail = Exit.isSuccess(remoteLogTailExit)
          ? remoteLogTailExit.value || null
          : null;
        yield* Effect.logWarning("ssh.tunnel.ready.failed", {
          ...sshTargetLogFields(input.resolvedTarget),
          command: tunnelCommand,
          pid: child.pid,
          processRunning,
          ...(Exit.isSuccess(processRunningExit)
            ? {}
            : { processRunningError: processRunningExit.cause }),
          localPort: input.localPort,
          localPortListening: localPortAvailable === null ? null : !localPortAvailable,
          remotePort: input.remotePort,
          httpBaseUrl: input.httpBaseUrl,
          ...(Exit.isSuccess(localPortAvailableExit)
            ? {}
            : { localPortProbeError: localPortAvailableExit.cause }),
          ...(remoteLogTail === null ? {} : { remoteLogTail }),
          ...(Exit.isSuccess(remoteLogTailExit)
            ? {}
            : { remoteLogTailError: remoteLogTailExit.cause }),
          cause,
        });
      }),
    ),
    Effect.onExit((exit) =>
      Exit.isSuccess(exit)
        ? Effect.void
        : child
            .kill({
              killSignal: "SIGTERM",
              forceKillAfter: TUNNEL_SHUTDOWN_TIMEOUT_MS,
            })
            .pipe(Effect.ignore),
    ),
  );
  return tunnelEntry;
});

const makeSshEnvironmentManager = Effect.fn("ssh/tunnel.SshEnvironmentManager.make")(function* (
  options: SshEnvironmentManagerOptions = {},
): Effect.fn.Return<SshEnvironmentManagerShape, never, Scope.Scope> {
  const managerScope = yield* Scope.Scope;
  const tunnels = new Map<string, SshTunnelEntry>();
  const targetLocks = yield* KeyedLock.make<string>();
  const authSecrets = new Map<string, string>();

  // Keep one lock per target so reconnect cannot reuse a server while stop is pending.
  const withTargetLock = Effect.fn("ssh/tunnel.withTargetLock")(function* <A, E, R>(
    key: string,
    effect: Effect.Effect<A, E, R>,
  ): Effect.fn.Return<A, E, R> {
    return yield* targetLocks.withLock(key, effect);
  });

  const closeTunnelEntry = Effect.fn("ssh/tunnel.closeTunnelEntry")(function* (
    entry: SshTunnelEntry,
  ) {
    yield* Effect.logDebug("ssh.tunnel.close.start", {
      ...sshTargetLogFields(entry.target),
      key: entry.key,
      localPort: entry.localPort,
      remotePort: entry.remotePort,
    });
    yield* Scope.close(entry.scope, Exit.void).pipe(Effect.ignore);
    yield* Effect.logInfo("ssh.tunnel.close.succeeded", {
      ...sshTargetLogFields(entry.target),
      key: entry.key,
      localPort: entry.localPort,
      remotePort: entry.remotePort,
    });
  });

  yield* Scope.addFinalizer(
    managerScope,
    Effect.sync(() => [...tunnels.values()]).pipe(
      Effect.flatMap((entries) =>
        Effect.forEach(entries, closeTunnelEntry, { concurrency: "unbounded" }),
      ),
      Effect.ignore,
    ),
  );

  const promptForPassword = Effect.fn("ssh/tunnel.promptForPassword")(function* (
    target: DesktopSshEnvironmentTarget,
    attempt: number,
  ): Effect.fn.Return<
    string,
    SshInvalidTargetError | SshPasswordPromptError,
    SshAuth.SshPasswordPrompt
  > {
    const promptService = yield* SshAuth.SshPasswordPrompt;
    const hostSpec = yield* buildSshHostSpecEffect(target);
    if (!promptService.isAvailable) {
      yield* Effect.logWarning("ssh.auth.passwordPrompt.unavailable", {
        ...sshTargetLogFields(target),
        attempt,
      });
      return yield* new SshPasswordPromptError({
        message: `SSH authentication failed for ${hostSpec}.`,
      });
    }

    yield* Effect.logInfo("ssh.auth.passwordPrompt.request", {
      ...sshTargetLogFields(target),
      attempt,
    });
    const password = yield* promptService.request({
      attempt,
      destination: target.alias.trim() || target.hostname.trim(),
      username: target.username,
      prompt: `Enter the SSH password for ${hostSpec}.`,
    });
    if (password === null) {
      yield* Effect.logWarning("ssh.auth.passwordPrompt.cancelled", {
        ...sshTargetLogFields(target),
        attempt,
      });
      return yield* new SshPasswordPromptError({
        message: `SSH authentication cancelled for ${hostSpec}.`,
      });
    }
    yield* Effect.logInfo("ssh.auth.passwordPrompt.received", {
      ...sshTargetLogFields(target),
      attempt,
    });
    return password;
  });

  const handleSshAuthFailure = Effect.fn("ssh/tunnel.runWithSshAuthAttempt.handleFailure")(
    function* <T>(
      input: SshAuthAttemptInput<T> & {
        readonly error: SshEnvironmentEffectError;
      },
    ): Effect.fn.Return<T, SshEnvironmentEffectError, SshEnvironmentEffectContext> {
      if (!SshAuth.isSshAuthFailure(input.error)) {
        return yield* input.error;
      }

      yield* Effect.logWarning("ssh.auth.failed", {
        ...sshTargetLogFields(input.target),
        key: input.key,
        promptCount: input.promptCount,
        cause: input.error,
      });
      const promptService = yield* SshAuth.SshPasswordPrompt;
      if (!promptService.isAvailable) {
        return yield* input.error;
      }
      if (input.authSecret !== null) {
        authSecrets.delete(input.key);
      }
      if (input.promptCount >= 2) {
        return yield* input.error;
      }

      const nextPromptCount = input.promptCount + 1;
      const nextAuthSecret = yield* promptForPassword(input.target, nextPromptCount);
      authSecrets.set(input.key, nextAuthSecret);
      return yield* runWithSshAuthAttempt({
        ...input,
        promptCount: nextPromptCount,
        authSecret: nextAuthSecret,
      });
    },
  );

  const runWithSshAuthAttempt = Effect.fn("ssh/tunnel.runWithSshAuthAttempt")(function* <T>(
    input: SshAuthAttemptInput<T>,
  ): Effect.fn.Return<T, SshEnvironmentEffectError, SshEnvironmentEffectContext> {
    const promptService = yield* SshAuth.SshPasswordPrompt;
    const authOptions =
      input.authSecret === null
        ? {
            batchMode: promptService.isAvailable ? ("yes" as const) : ("no" as const),
            interactiveAuth: !promptService.isAvailable,
          }
        : {
            authSecret: input.authSecret,
            batchMode: "no" as const,
            interactiveAuth: true,
          };

    return yield* input
      .operation(authOptions)
      .pipe(Effect.catch((error) => handleSshAuthFailure({ ...input, error })));
  });

  const runWithSshAuth = Effect.fn("ssh/tunnel.runWithSshAuth")(function* <T>(
    input: SshAuthOperationInput<T>,
  ): Effect.fn.Return<T, SshEnvironmentEffectError, SshEnvironmentEffectContext> {
    return yield* runWithSshAuthAttempt({
      ...input,
      promptCount: 0,
      authSecret: authSecrets.get(input.key) ?? null,
    });
  });

  const checkTunnelAfterPairing = Effect.fnUntraced(function* (entry: SshTunnelEntry) {
    if (!(yield* entry.process.isRunning.pipe(Effect.orElseSucceed(() => false)))) {
      return yield* new SshReadinessError({
        message: "The SSH connection ended while signing in. Try connecting again.",
      });
    }
  });

  const createTunnelEntry = Effect.fn("ssh/tunnel.ensureTunnelEntry.create")(function* (input: {
    readonly key: string;
    readonly resolvedTarget: DesktopSshEnvironmentTarget;
    readonly runner?: RemoteT3RunnerOptions;
    readonly issuePairingToken?: boolean;
  }): Effect.fn.Return<
    { readonly entry: SshTunnelEntry; readonly pairingToken: string | null },
    SshEnvironmentEffectError,
    SshEnvironmentEffectContext
  > {
    yield* Effect.logDebug("ssh.environment.tunnel.create.start", {
      ...sshTargetLogFields(input.resolvedTarget),
      ...sshRunnerLogFields(input.runner),
      key: input.key,
    });
    const remoteLaunch = yield* runWithSshAuth({
      key: input.key,
      target: input.resolvedTarget,
      operation: (authOptions) =>
        launchOrReuseRemoteServer(input.resolvedTarget, authOptions, input.runner),
    });
    const remotePort = remoteLaunch.remotePort;
    yield* Effect.logDebug("ssh.environment.remotePort.ready", {
      ...sshTargetLogFields(input.resolvedTarget),
      key: input.key,
      remotePort,
      remoteServerKind: remoteLaunch.remoteServerKind,
    });
    const localPort = yield* reserveLocalTunnelPort();
    const httpBaseUrl = `http://127.0.0.1:${localPort}/`;
    const wsBaseUrl = `ws://127.0.0.1:${localPort}/`;
    yield* Effect.logDebug("ssh.environment.localPort.reserved", {
      ...sshTargetLogFields(input.resolvedTarget),
      key: input.key,
      localPort,
      remotePort,
    });
    const entryScope = yield* Scope.make("sequential");
    // Once the remote server is running, opening the port-forward and minting
    // a pairing credential are independent SSH sessions — run them in parallel
    // to eliminate a full serial SSH handshake + remote CLI startup.
    const startTunnelEffect = runWithSshAuth({
      key: input.key,
      target: input.resolvedTarget,
      operation: (authOptions) =>
        startSshTunnel({
          key: input.key,
          resolvedTarget: input.resolvedTarget,
          remotePort,
          localPort,
          httpBaseUrl,
          wsBaseUrl,
          authOptions,
          remoteServerKind: remoteLaunch.remoteServerKind,
          scope: entryScope,
        }),
    });
    const issuePairingEffect = input.issuePairingToken
      ? runWithSshAuth({
          key: input.key,
          target: input.resolvedTarget,
          operation: (authOptions) =>
            issueRemotePairingToken(input.resolvedTarget, authOptions, input.runner),
        }).pipe(Effect.map((result) => result.credential))
      : Effect.succeed<string | null>(null);
    const [tunnelEntry, pairingToken] = yield* Effect.all([startTunnelEffect, issuePairingEffect], {
      concurrency: 2,
    }).pipe(
      Effect.tap(([entry]) =>
        input.issuePairingToken ? checkTunnelAfterPairing(entry) : Effect.void,
      ),
      Effect.onExit((exit) =>
        Exit.isSuccess(exit) ? Effect.void : Scope.close(entryScope, Exit.void).pipe(Effect.ignore),
      ),
    );
    tunnels.set(input.key, tunnelEntry);
    const spawnerService = yield* ChildProcessSpawner.ChildProcessSpawner;
    const cryptoService = yield* Crypto.Crypto;
    const fileSystemService = yield* FileSystem.FileSystem;
    const pathService = yield* Path.Path;
    yield* Scope.addFinalizer(
      entryScope,
      Effect.gen(function* () {
        const stopRemote = tunnels.get(tunnelEntry.key) === tunnelEntry;
        if (stopRemote) {
          tunnels.delete(tunnelEntry.key);
        }
        yield* tunnelEntry.process
          .kill({
            killSignal: "SIGTERM",
            forceKillAfter: TUNNEL_SHUTDOWN_TIMEOUT_MS,
          })
          .pipe(Effect.ignore);
        if (!stopRemote) {
          return;
        }
        yield* Effect.logDebug("ssh.environment.tunnel.finalizer.start", {
          ...sshTargetLogFields(tunnelEntry.target),
          key: tunnelEntry.key,
          localPort: tunnelEntry.localPort,
          remotePort: tunnelEntry.remotePort,
        });
        const authSecret = authSecrets.get(tunnelEntry.key) ?? null;
        yield* stopRemoteServer(
          tunnelEntry.target,
          authSecret === null
            ? {
                batchMode: "yes",
                interactiveAuth: false,
              }
            : {
                authSecret,
                batchMode: "no",
                interactiveAuth: true,
              },
        ).pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawnerService),
          Effect.provideService(Crypto.Crypto, cryptoService),
          Effect.provideService(FileSystem.FileSystem, fileSystemService),
          Effect.provideService(Path.Path, pathService),
        );
        yield* Effect.logDebug("ssh.environment.tunnel.finalizer.succeeded", {
          ...sshTargetLogFields(tunnelEntry.target),
          key: tunnelEntry.key,
          localPort: tunnelEntry.localPort,
          remotePort: tunnelEntry.remotePort,
        });
      }).pipe(Effect.ignore),
    );
    // Evict the entry as soon as the ssh forward exits unexpectedly (e.g.
    // after sleep or keepalive timeout) so the next reconnect starts fresh in
    // 0ms instead of probing a dead local port for 5 seconds. Deleting before
    // closing `entryScope` leaves the remote server running.
    yield* tunnelEntry.process.exitCode.pipe(
      Effect.flatMap((exitCode) =>
        Effect.gen(function* () {
          if (tunnels.get(tunnelEntry.key) !== tunnelEntry) {
            return;
          }
          yield* Effect.logWarning("ssh.environment.tunnel.exitedUnexpectedly", {
            ...sshTargetLogFields(tunnelEntry.target),
            key: tunnelEntry.key,
            localPort: tunnelEntry.localPort,
            remotePort: tunnelEntry.remotePort,
            exitCode: Number(exitCode),
          });
          tunnels.delete(tunnelEntry.key);
          yield* closeTunnelEntry(tunnelEntry);
        }).pipe(Effect.uninterruptible),
      ),
      Effect.ignore,
      Effect.forkIn(managerScope),
    );
    yield* Effect.logDebug("ssh.environment.tunnel.create.succeeded", {
      ...sshTargetLogFields(input.resolvedTarget),
      key: input.key,
      localPort,
      remotePort,
    });
    return { entry: tunnelEntry, pairingToken };
  });

  const ensureTunnelEntry = Effect.fn("ssh/tunnel.ensureTunnelEntry")(function* (
    key: string,
    resolvedTarget: DesktopSshEnvironmentTarget,
    runner?: RemoteT3RunnerOptions,
    issuePairingToken?: boolean,
  ): Effect.fn.Return<
    { readonly entry: SshTunnelEntry; readonly pairingToken: string | null },
    SshEnvironmentEffectError,
    SshEnvironmentEffectContext
  > {
    const entry = tunnels.get(key) ?? null;

    if (entry !== null) {
      yield* Effect.logDebug("ssh.environment.tunnel.existing.check", {
        ...sshTargetLogFields(resolvedTarget),
        key,
        localPort: entry.localPort,
        remotePort: entry.remotePort,
      });
      const running = yield* entry.process.isRunning.pipe(Effect.orElseSucceed(() => false));
      const readinessExit = running
        ? yield* Effect.exit(
            Effect.raceFirst(
              // One probe's worth: a slow link must not read as a dead forward.
              waitForHttpReady({
                baseUrl: entry.httpBaseUrl,
                timeoutMs: SSH_TUNNEL_READY_PROBE_TIMEOUT_MS,
              }),
              entry.process.exitCode.pipe(
                Effect.flatMap((exitCode) =>
                  Effect.fail(
                    new SshReadinessError({
                      message: `The SSH connection ended (error ${Number(exitCode)}). Try connecting again.`,
                    }),
                  ),
                ),
              ),
            ),
          )
        : Exit.fail(
            new SshReadinessError({
              message: "The SSH connection ended. Try connecting again.",
            }),
          );
      if (Exit.isSuccess(readinessExit)) {
        yield* Effect.logDebug("ssh.environment.tunnel.reused", {
          ...sshTargetLogFields(resolvedTarget),
          key,
          localPort: entry.localPort,
          remotePort: entry.remotePort,
        });
        const pairingResult = issuePairingToken
          ? yield* runWithSshAuth({
              key,
              target: entry.target,
              operation: (authOptions) =>
                issueRemotePairingToken(entry.target, authOptions, runner),
            })
          : null;
        if (pairingResult !== null) yield* checkTunnelAfterPairing(entry);
        return { entry, pairingToken: pairingResult?.credential ?? null };
      }
      yield* Effect.logWarning("ssh.environment.tunnel.existing.stale", {
        ...sshTargetLogFields(resolvedTarget),
        key,
        localPort: entry.localPort,
        remotePort: entry.remotePort,
        cause: readinessExit.cause,
      });
      // Closing a stale forward must not run the manager-owned remote stop.
      tunnels.delete(key);
      yield* closeTunnelEntry(entry);
    }

    return yield* createTunnelEntry({
      key,
      resolvedTarget,
      ...(runner === undefined ? {} : { runner }),
      ...(issuePairingToken === undefined ? {} : { issuePairingToken }),
    }).pipe(
      Effect.tapError((cause) =>
        Effect.logWarning("ssh.environment.tunnel.create.failed", {
          ...sshTargetLogFields(resolvedTarget),
          key,
          cause,
        }),
      ),
    );
  });

  const ensureEnvironment = Effect.fn("ssh/tunnel.ensureEnvironment")(function* (
    target: DesktopSshEnvironmentTarget,
    requestOptions?: { readonly issuePairingToken?: boolean },
  ): Effect.fn.Return<
    DesktopSshEnvironmentBootstrap,
    SshEnvironmentEffectError,
    SshEnvironmentEffectContext
  > {
    yield* Effect.logInfo("ssh.environment.ensure.start", {
      ...sshTargetLogFields(target),
      issuePairingToken: requestOptions?.issuePairingToken === true,
    });
    const runner =
      options.resolveCliRunner === undefined ? undefined : yield* options.resolveCliRunner;
    // Only a dev node-script runner works without the release archive the remote would install.
    const unavailable = isNodeScriptRunner(runner)
      ? null
      : serverDownloadsUnavailable(yield* ServerDownloadsPublished);
    if (unavailable !== null)
      return yield* new SshLaunchError({ message: unavailable, stdout: "" });
    const baseResolved = yield* resolveSshTarget(target.alias || target.hostname);
    const resolvedTarget: DesktopSshEnvironmentTarget = {
      ...baseResolved,
      ...(target.username !== null ? { username: target.username } : {}),
      ...(target.port !== null ? { port: target.port } : {}),
    };
    const key = targetConnectionKey(resolvedTarget);
    yield* Effect.logDebug("ssh.environment.target.resolved", {
      ...sshTargetLogFields(resolvedTarget),
      key,
    });
    yield* Effect.logDebug("ssh.environment.runner.resolved", {
      ...sshTargetLogFields(resolvedTarget),
      ...sshRunnerLogFields(runner),
      key,
    });
    return yield* withTargetLock(
      key,
      Effect.gen(function* () {
        const { entry, pairingToken } = yield* ensureTunnelEntry(
          key,
          resolvedTarget,
          runner,
          requestOptions?.issuePairingToken,
        );

        yield* Effect.logInfo("ssh.environment.ensure.succeeded", {
          ...sshTargetLogFields(entry.target),
          key,
          localPort: entry.localPort,
          remotePort: entry.remotePort,
          remoteServerKind: entry.remoteServerKind,
          issuedPairingToken: pairingToken !== null,
        });
        return {
          target: entry.target,
          httpBaseUrl: entry.httpBaseUrl,
          wsBaseUrl: entry.wsBaseUrl,
          pairingToken,
          remotePort: entry.remotePort,
          ...(entry.remoteServerKind ? { remoteServerKind: entry.remoteServerKind } : {}),
        };
      }),
    );
  });

  const disconnectEnvironment = Effect.fn("ssh/tunnel.disconnectEnvironment")(function* (
    target: DesktopSshEnvironmentTarget,
  ): Effect.fn.Return<void, SshEnvironmentEffectError, SshEnvironmentEffectContext> {
    yield* Effect.logInfo("ssh.environment.disconnect.start", sshTargetLogFields(target));
    const baseResolved = yield* resolveSshTarget(target.alias || target.hostname);
    const resolvedTarget: DesktopSshEnvironmentTarget = {
      ...baseResolved,
      ...(target.username !== null ? { username: target.username } : {}),
      ...(target.port !== null ? { port: target.port } : {}),
    };
    const key = targetConnectionKey(resolvedTarget);
    yield* withTargetLock(
      key,
      Effect.gen(function* () {
        const entry = tunnels.get(key) ?? null;
        yield* Effect.logDebug("ssh.environment.disconnect.targetResolved", {
          ...sshTargetLogFields(resolvedTarget),
          key,
          hasTunnel: entry !== null,
        });
        if (entry !== null) {
          // Explicit disconnect owns the remote stop so its failure reaches the caller.
          yield* Effect.gen(function* () {
            tunnels.delete(key);
            yield* closeTunnelEntry(entry);
          }).pipe(Effect.uninterruptible);
        }
        yield* runWithSshAuth({
          key,
          target: resolvedTarget,
          operation: (authOptions) => stopRemoteServer(resolvedTarget, authOptions),
        });
        yield* Effect.logInfo("ssh.environment.disconnect.succeeded", {
          ...sshTargetLogFields(resolvedTarget),
          key,
        });
      }),
    );
  });

  return SshEnvironmentManager.of({ ensureEnvironment, disconnectEnvironment });
});

/**
 * @effect-expect-leaking ChildProcessSpawner | Crypto | FileSystem | HttpClient | NetService | Path | SshPasswordPrompt
 */
export class SshEnvironmentManager extends Context.Service<
  SshEnvironmentManager,
  SshEnvironmentManagerShape
>()("@t3tools/ssh/tunnel/SshEnvironmentManager") {
  static readonly layer = (options: SshEnvironmentManagerOptions = {}) =>
    Layer.effect(SshEnvironmentManager, makeSshEnvironmentManager(options));
}
