// @effect-diagnostics nodeBuiltinImport:off -- Verify fixed local launchers and run their own updater with a clean environment.
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeTimersPromises from "node:timers/promises";
import type { ProviderInstanceConfig, ProviderDriverKind } from "@t3tools/contracts";
import type {
  ProviderMaintenanceCapabilities,
  ProviderMaintenanceCommandAction,
} from "@t3tools/provider-core/server/maintenance";
import { collectUint8StreamText } from "@t3tools/provider-core/server/collectStreamText";
import * as Effect from "effect/Effect";
import type {
  ProviderSourceCheck,
  ProviderInstallation,
} from "@t3tools/provider-core/server/maintenance";
import { npmTrustScript } from "@t3tools/provider-core/server/HarnessNpmTrust";
import { verifyMacHarnessIdentity } from "./MacHarnessIdentity.ts";
import { execFailure, GIT_FORMAT, stageMacSteering } from "./MacSteeringTrust.ts";
import { HarnessTimeoutError, lastWords, outOfProcesses } from "./HarnessRollout.ts";
import { verifyStartup } from "./HarnessHandshake.ts";
import { hermesLauncher, refreshHermesLauncher } from "./hermesLauncher.ts";
import { macArtifact, macNpmStage } from "./MacHarnessArtifact.ts";
import { HttpClient, HttpClientRequest } from "effect/http";
import { object } from "./NativePreferences.ts";
import { removeFolder } from "../workspace/folderRemoval.ts";

const stable = /^\d{1,10}\.\d{1,10}\.\d{1,10}$/;
const version = (x: unknown) => (typeof x === "string" && stable.test(x) ? x : null);
const claude = "@anthropic-ai/claude-code";
const minimax = "@minimax-ai/code-acp";
const pi = "@earendil-works/pi-coding-agent";
const npm = {
  [claude]: "claude",
  [minimax]: "code-acp",
  [pi]: "pi",
  "@openai/codex": "codex",
  "opencode-ai": "opencode",
  "@qwen-code/qwen-code": "qwen",
} as const;
const native = {
  stepCode: "stepcode/step",
  devin: "devin/bin/devin",
  agy: "agy/agy",
  kimiCode: "kimi-code/bin/kimi",
  hermes: "hermes/bin/hermes",
  opencode: "opencode",
  grokUnified: "grok-unified/bin/grok",
  vibePython: "mistral-vibe-py/bin/vibe",
  muse: "muse/muse",
} as const;
const mac = {
  [claude]: ".local/bin/claude",
  [pi]: "/opt/homebrew/bin/pi",
  "@openai/codex": "/opt/homebrew/bin/codex",
  opencode: ".opencode/bin/opencode",
  muse: ".local/bin/muse",
  stepCode: ".stepcode/bin/step",
  kimiCode: ".t3/tools/kimi-code-steer/bin/kimi-steer",
  vibePython: ".t3/tools/vibe-steer/bin/vibe-steer",
  hermes: ".local/bin/hermes",
  devin: ".local/bin/devin",
  agy: ".local/bin/agy",
  grokUnified: ".grok/bin/grok",
} as const;
export type HarnessTool = keyof typeof npm | keyof typeof native;
export type Machine = "Mac" | "Remote";
export interface InstalledHarness {
  machine: Machine;
  home: string;
  root: string;
  tool: HarnessTool;
  command: string;
  architecture?: string;
}

const remoteRoot = (home: string) => NodePath.join(home, ".local/share/sshcode");

/** Only a known, managed path can become an updater. Neither the agent id,
 * display name nor an arbitrary local command confers ownership. */
export function identifyInstalledHarness(
  machine: Machine,
  home: string,
  driver: string,
  config: unknown,
): InstalledHarness | undefined {
  const c = object(config);
  if (c.pinned || c.version || c.pinnedVersion || c.binaryVersion) return;
  const configured = driver === "acpRegistry" ? c.commandPath : c.binaryPath;
  if (typeof configured !== "string" || !configured.trim()) return;
  const command = configured.trim().replace(/^~\//, home + "/");
  const root = remoteRoot(home);
  const tools: readonly HarnessTool[] =
    driver === "acpRegistry"
      ? ["devin", "kimiCode", "vibePython", "hermes", minimax, "@qwen-code/qwen-code"]
      : driver === "antigravity"
        ? ["agy"]
        : driver === "grok"
          ? ["grokUnified"]
          : driver === "stepCode"
            ? ["stepCode"]
            : driver === "claudeAgent"
              ? [claude]
              : driver === "codex"
                ? ["@openai/codex"]
                : driver === "pi"
                  ? [pi]
                  : driver === "opencode"
                    ? ["opencode-ai", "opencode"]
                    : driver === "muse"
                      ? ["muse"]
                      : [];
  for (const tool of tools) {
    const location =
      machine === "Mac"
        ? Object.hasOwn(mac, tool)
          ? NodePath.resolve(home, mac[tool as keyof typeof mac])
          : null
        : NodePath.join(
            root,
            "providers",
            Object.hasOwn(native, tool)
              ? native[tool as keyof typeof native]
              : "node_modules/.bin/" + npm[tool as keyof typeof npm],
          );
    if (location === command)
      return { machine, home, root, tool: tool === "opencode-ai" ? "opencode" : tool, command };
  }
  return;
}

const feeds = {
  devin: "https://static.devin.ai/cli/current/manifest.json",
  stepCode: "https://static-openapi.stepfun.com/stepcode/latest.json",
  hermes: "https://api.github.com/repos/NousResearch/hermes-agent/releases/latest",
  vibePython: "https://pypi.org/pypi/mistral-vibe/json",
  grokUnified: "https://storage.googleapis.com/grok-build-public-artifacts/cli/unified/latest",
  muse: "https://api.meta.ai/muse-code/channels/muse-stable",
};
function npmName(tool: HarnessTool) {
  if (tool === "kimiCode") return "@moonshot-ai/kimi-code";
  if (tool === "opencode") return "@opencode/cli";
  return Object.hasOwn(npm, tool) ? tool : null;
}
export function releaseUrl(tool: HarnessTool, platform: NodeJS.Platform, arch: string) {
  const name = npmName(tool);
  if (name) return "https://registry.npmjs.org/" + encodeURIComponent(name) + "/latest";
  if (tool === "agy") {
    const binary = arch === "arm64" ? "arm64" : arch === "x64" ? "amd64" : null;
    if (!binary || !(platform === "darwin" || platform === "linux")) return;
    return (
      "https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests/" +
      platform +
      "_" +
      binary +
      ".json"
    );
  }
  return feeds[tool as keyof typeof feeds];
}
function releaseNumber(tool: HarnessTool, raw: unknown) {
  return tool === "muse" && typeof raw === "string" && /^\d+\.\d+\.\d+-R\d+(?:\.\d+)?$/.test(raw)
    ? raw
    : version(raw);
}
export function parseHarnessRelease(tool: HarnessTool, raw: string): string | null {
  if (tool === "grokUnified") return version(raw.trim());
  try {
    const value = object(JSON.parse(raw));
    if (tool === "hermes") {
      if (value.draft !== false || value.prerelease !== false || typeof value.tag_name !== "string")
        return null;
      return version(value.tag_name.replace(/^v/, ""));
    }
    const pkg = npmName(tool);
    if (pkg && value.name !== pkg) return null;
    return releaseNumber(tool, tool === "vibePython" ? object(value.info).version : value.version);
  } catch {
    return null;
  }
}
export const publisherVersion = (tool: HarnessTool, url: string) =>
  Effect.gen(function* () {
    const http = yield* HttpClient.HttpClient;
    const response = yield* http.execute(
      HttpClientRequest.get(url).pipe(HttpClientRequest.setHeader("User-Agent", "SSHCode")),
    );
    if (response.status !== 200) return null;
    const body = yield* collectUint8StreamText({
      stream: response.stream,
      maxBytes: 2 * 1024 * 1024,
    });
    return body.truncated ? null : parseHarnessRelease(tool, body.text);
  }).pipe(
    Effect.timeout("15 seconds"),
    Effect.orElseSucceed(() => null),
  );

async function readRecord(file: string) {
  const stat = await NodeFSP.lstat(file);
  if (!stat.isFile() || stat.size > 256 * 1024 || stat.uid !== process.getuid?.() || stat.mode & 2)
    throw new Error("Unrecognized provider record.");
  return (await NodeFSP.readFile(file, "utf8")).trim();
}
async function readVersionRecord(file: string) {
  return object(JSON.parse(await readRecord(file)));
}

const ABORTED_EXIT_MS = 1500;
/** Long, because a healthy program can need half a minute to start on a busy computer. */
const PROBE_MS = 60_000;
async function run(
  target: InstalledHarness,
  executable: string,
  args: string[],
  signal: AbortSignal,
  env: Record<string, string> = {},
  probe = false,
  cwd = target.home,
  raw = false,
) {
  const limit = probe ? PROBE_MS : 20 * 60_000;
  return await new Promise<string>((resolve, reject) => {
    const child = NodeChildProcess.execFile(
      executable,
      args,
      {
        signal,
        cwd,
        timeout: limit,
        maxBuffer: 4 * 1024 * 1024,
        env: {
          HOME: target.home,
          PATH:
            target.home + "/.local/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin",
          LANG: "en_US.UTF-8",
          TERM: "dumb",
          GIT_TERMINAL_PROMPT: "0",
          ...env,
        },
      },
      (error, out, err) => {
        if (!error) return resolve(raw ? out : out.trim());
        const timedOut = error.killed && typeof error.code !== "string" && !signal.aborted;
        const failed = () =>
          reject(
            timedOut || outOfProcesses(error.code)
              ? new HarnessTimeoutError()
              : new Error(
                  execFailure(executable, error, String(out), lastWords(String(err)) ?? ""),
                ),
          );
        if (!signal.aborted || child.exitCode !== null || child.signalCode !== null)
          return failed();
        // An aborted program is told to end, and first ends what it started itself.
        void Promise.race([
          new Promise((exited) => child.once("exit", exited)),
          NodeTimersPromises.setTimeout(ABORTED_EXIT_MS, undefined, { ref: false }),
        ]).then(failed, failed);
      },
    );
    child.stdin?.end();
    // Node only asks it to end at the limit, and waits for good if it does not.
    const ended = new AbortController();
    child.once("exit", () => ended.abort());
    void NodeTimersPromises.setTimeout(limit + ABORTED_EXIT_MS, undefined, {
      ref: false,
      signal: ended.signal,
    }).then(
      () => child.kill("SIGKILL"),
      () => {},
    );
  });
}
async function trustedExecutable(file: string) {
  const stat = await NodeFSP.stat(file);
  return (
    stat.isFile() &&
    (stat.uid === process.getuid?.() || stat.uid === 0) &&
    !(stat.mode & 2) &&
    !!(stat.mode & 0o111)
  );
}
export async function installedVersion(
  target: InstalledHarness,
  signal: AbortSignal,
): Promise<string | null> {
  const { machine, home, root, tool, command } = target;
  if (!(await trustedExecutable(command))) return null;
  const active = await selectedSlot(target);
  if (active) {
    const receipt = await readVersionRecord(NodePath.join(active, "verified.json"));
    if (
      receipt.tool !== tool ||
      !releaseNumber(tool, receipt.version) ||
      !(await entryMatches(target, active, receipt.entry))
    )
      return null;
    return String(receipt.version);
  }
  if (machine === "Remote") {
    const dir = NodePath.join(root, "providers");
    if (tool === "opencode")
      return version(await readRecord(NodePath.join(dir, "opencode.version")));
    if (Object.hasOwn(npm, tool)) {
      const record = await readVersionRecord(
        NodePath.join(dir, "node_modules", tool, "package.json"),
      );
      return record.name === tool ? version(record.version) : null;
    }
    const folder = native[tool as keyof typeof native].split("/")[0]!;
    const text = await readRecord(NodePath.join(dir, folder, "version"));
    return releaseNumber(tool, tool === "hermes" ? text.split("+")[0] : text);
  }
  switch (tool) {
    case claude: {
      const file = await NodeFSP.realpath(command);
      const root = NodePath.join(home, ".local/share/claude/versions") + "/";
      if (!file.startsWith(root)) return null;
      const v = file.slice(root.length).match(/^(?:bundles\/)?(\d+\.\d+\.\d+)(?:@|$)/)?.[1];
      return version(v);
    }
    case "@openai/codex":
    case pi: {
      const prefix = NodePath.join("/opt/homebrew/lib/node_modules", tool);
      if (!(await NodeFSP.realpath(command)).startsWith(prefix + "/")) return null;
      const pkg = await readVersionRecord(NodePath.join(prefix, "package.json"));
      return pkg.name === tool ? version(pkg.version) : null;
    }
    case "muse":
      return releaseNumber(tool, await readRecord(NodePath.join(home, ".local/bin/.muse-version")));
    case "opencode":
    case "stepCode": {
      if ((await NodeFSP.realpath(command)) !== command) return null;
      return version(
        (
          await run(
            target,
            command,
            ["--version"],
            signal,
            {
              STEPCODE_DISABLE_UPDATE_CHECK: "1",
              STEPCODE_DISABLE_TELEMETRY: "1",
              OPENCODE_DISABLE_AUTOUPDATE: "true",
            },
            true,
          )
        ).match(/\b[v]?(\d+\.\d+\.\d+)\b/)?.[1],
      );
    }
    case "devin": {
      const base = NodePath.join(home, ".local/share/devin/cli/_versions");
      const file = await NodeFSP.realpath(command);
      if (!file.startsWith(base + "/")) return null;
      return version(file.slice(base.length + 1).split("/")[0]);
    }
    case "hermes":
      return version(
        (await readVersionRecord(NodePath.join(home, ".hermes/hermes-agent/install-stamp.json")))
          .baseVersion,
      );
    case "kimiCode":
    case "vibePython": {
      const location = NodePath.dirname(NodePath.dirname(command));
      const current = version(await NodeFSP.readlink(NodePath.join(location, "current")));
      if (!current) return null;
      const record = await readVersionRecord(
        NodePath.join(
          location,
          current,
          tool === "kimiCode" ? ".kimi-code-steer-install.json" : "manifest.json",
        ),
      );
      if (
        tool === "kimiCode" &&
        (record.verified !== true || record.owner !== "kimi-code-steer-updater-v1")
      )
        return null;
      return record.version === current ? current : null;
    }
    case "grokUnified":
      return version(
        NodePath.basename(await NodeFSP.realpath(command)).match(
          /^agent-host-(\d+\.\d+\.\d+)-macos-(?:aarch64|x86_64)$/,
        )?.[1],
      );
    case "agy":
      return version(await run(target, command, ["--version"], signal, {}, true));
    default:
      return null;
  }
}

function launcher(target: InstalledHarness) {
  return target.machine === "Remote" && target.tool === "opencode"
    ? NodePath.join(target.root, "providers/opencode")
    : target.command;
}

function slotRoot(target: InstalledHarness) {
  return target.machine === "Mac"
    ? NodePath.join(target.home, ".t3/tools/.releases")
    : NodePath.join(target.root, "providers/.releases");
}
/** An earlier SSHCode's launcher gets today's text, so an installed Hermes needs no new release. */
function refreshHermes(target: InstalledHarness) {
  const root =
    target.machine === "Mac" ? slotRoot(target) : NodePath.join(target.root, "providers");
  return refreshHermesLauncher(target.command, root).catch(() => false);
}
/** Runs once when the server starts. */
export function refreshInstalledHermes(machine: Machine, home: string) {
  const root = remoteRoot(home);
  const command =
    machine === "Mac"
      ? NodePath.join(home, mac.hermes)
      : NodePath.join(root, "providers", native.hermes);
  return refreshHermes({ machine, home, root, tool: "hermes", command });
}
async function selectedSlot(target: InstalledHarness) {
  const link = launcher(target);
  if (!(await NodeFSP.lstat(link)).isSymbolicLink()) return;
  const path = await NodeFSP.readlink(link);
  const root = slotRoot(target);
  if (!path.startsWith(root + "/")) return;
  const id = path.slice(root.length + 1).split("/")[0]!;
  if (!/^[a-f0-9]{32}$/.test(id)) throw new Error("Unexpected selection.");
  const folder = NodePath.join(root, id);
  const stat = await NodeFSP.lstat(folder);
  if (
    !stat.isDirectory() ||
    stat.uid !== process.getuid?.() ||
    stat.mode & 0o077 ||
    (await NodeFSP.realpath(folder)) !== folder
  )
    throw new Error("Untrusted release folder.");
  return folder;
}
async function entryMatches(target: InstalledHarness, folder: string, value: unknown) {
  if (typeof value !== "string") return false;
  const candidate = NodePath.resolve(folder, value);
  if (
    !candidate.startsWith(folder + "/") ||
    (await NodeFSP.readlink(launcher(target))) !== candidate
  )
    return false;
  const actual = await NodeFSP.realpath(target.command);
  return actual.startsWith(folder + "/") && actual === (await NodeFSP.realpath(candidate));
}
export function commandVersion(tool: HarnessTool, answer: string) {
  // Muse prints its base SemVer first and then the full publisher release.
  const match = tool === "muse" ? /\bv?(\d+\.\d+\.\d+-R\d+(?:\.\d+)?)\b/ : /\bv?(\d+\.\d+\.\d+)\b/;
  return match.exec(answer)?.[1];
}
async function verifyToolVersion(
  target: InstalledHarness,
  path: string,
  version: string,
  signal: AbortSignal,
  folder?: string,
) {
  const { tool } = target;
  if (!(await trustedExecutable(path))) throw new Error("Missing provider.");
  // For steering shims and ACP-only packages --version would start another
  // interactive session. Check the publisher record and actual handshake instead.
  if (tool === "vibePython" || tool === "kimiCode" || tool === "hermes" || tool === minimax) {
    if (!folder) {
      if ((await installedVersion(target, signal)) !== version)
        throw new Error("Unexpected release.");
    } else if (target.machine === "Mac") {
      if (tool === "hermes") {
        const stamp = await readVersionRecord(
          NodePath.join(folder, "home/.hermes/hermes-agent/install-stamp.json"),
        );
        if (stamp.baseVersion !== version) throw new Error("Unexpected Hermes release.");
      } else {
        const name = tool === "vibePython" ? "manifest.json" : ".kimi-code-steer-install.json";
        const stamp = await readVersionRecord(NodePath.join(folder, "steer", version, name));
        if (stamp.version !== version || (tool === "kimiCode" && stamp.verified !== true))
          throw new Error("Unexpected steering release.");
      }
    } else {
      const release =
        tool === minimax
          ? (
              await readVersionRecord(
                NodePath.join(folder, "node_modules", minimax, "package.json"),
              )
            ).version
          : (await readRecord(NodePath.join(folder, native[tool].split("/")[0]!, "version"))).split(
              "+",
            )[0];
      if (release !== version) throw new Error("Unexpected provider release.");
    }
  } else {
    const sandbox = await NodeFSP.mkdtemp(NodePath.join(slotRoot(target), ".probe-"));
    try {
      const answer = await run(
        target,
        path,
        ["--version"],
        signal,
        {
          HOME: sandbox,
          TMPDIR: sandbox,
          MUSE_NO_AUTO_UPDATE: "1",
          DISABLE_AUTOUPDATER: "1",
          GROK_DISABLE_AUTOUPDATER: "1",
          OPENCODE_DISABLE_AUTOUPDATE: "true",
          STEPCODE_DISABLE_UPDATE_CHECK: "1",
          STEPCODE_DISABLE_TELEMETRY: "1",
        },
        true,
        sandbox,
      );
      const reported = commandVersion(tool, answer);
      if (reported !== version) throw new Error("Unexpected release.");
    } finally {
      await NodeFSP.rm(sandbox, { recursive: true, force: true });
    }
  }
  let owner: string | undefined;
  if (tool === "hermes") {
    if (target.machine === "Mac")
      owner = NodePath.join(folder ? NodePath.join(folder, "home") : target.home, ".hermes");
    else {
      const base = NodePath.join(folder ?? NodePath.join(target.root, "providers"), "hermes");
      const commit = (await readRecord(NodePath.join(base, "version"))).split("+")[1];
      if (!commit || !/^[a-f0-9]{40}$/.test(commit)) throw new Error("Invalid Hermes build.");
      owner = NodePath.join(base, "builds", version + "-" + commit.slice(0, 12), "home/.hermes");
    }
  }
  await verifyStartup(tool, path, signal, owner, target.machine);
}
interface NpmIdentity {
  readonly publisher: string;
  readonly repo: string;
  readonly provenance: boolean;
}
interface StagedRelease {
  readonly file: string;
  readonly npm?: NpmIdentity;
}
export function verifiedNpmIdentity(input: unknown, prior?: NpmIdentity): NpmIdentity {
  const { publisher, repo, provenance } = object(input);
  if (
    typeof publisher !== "string" ||
    typeof repo !== "string" ||
    typeof provenance !== "boolean" ||
    !/^[\x20-\x7e]{1,200}$/.test(publisher) ||
    !/^[\x20-\x7e]{1,200}$/.test(repo) ||
    (prior &&
      (publisher !== prior.publisher || repo !== prior.repo || (prior.provenance && !provenance)))
  )
    throw new Error("Unverified npm release identity.");
  return { publisher, repo, provenance };
}

/** What npm, a maker's site and the checks say on the Mac, by the first that fits. */
const MAC_STAGE_REASONS: ReadonlyArray<readonly [RegExp, string]> = [
  [
    /npm trust: (?:publisher|signing identity) changed/,
    "The npm publisher or signing identity changed.",
  ],
  [/npm trust: repository changed/, "The package repository changed on npm."],
  [/npm trust: repository/, "Could not verify the package repository on npm."],
  [/npm trust: provenance missing/, "The release is missing npm provenance."],
  [/npm trust: provenance lost/, "The release lost its npm provenance."],
  [/npm trust: provenance verifier/, "npm could not check the release's signature."],
  [/npm trust: provenance/, "The npm provenance signature did not verify."],
  [/npm trust: registry signature/, "The npm registry signature did not verify."],
  [/npm trust: lockfile/, "The resolved npm lockfile did not match the verified release."],
  [/npm trust: platform/, "The platform package metadata did not verify."],
  [
    /npm trust: release not found|npm error (?:E404|ETARGET)|HTTP Error (?:403|404|410)/,
    "The release is no longer there to download.",
  ],
  [
    /npm trust: registry (?:unavailable|response)|npm error (?:E5\d\d|E429|EAI_AGAIN|ENOTFOUND|ECONN\w+|E\w*UNREACH|ETIMEDOUT|ERR_SOCKET\w*)/,
    "Could not reach the npm registry.",
  ],
  [/npm trust: /, "Could not verify the npm release identity."],
  [/npm error EINTEGRITY/, "Download checksum did not match the publisher's release."],
  [/release mismatch/, "The download did not match the published release."],
  [
    /HTTP Error [45]\d\d|urlopen error|TimeoutError|ConnectionResetError|IncompleteRead|RemoteDisconnected/,
    "Could not reach the maker's site.",
  ],
];
function macStageError(error: unknown): unknown {
  if (!(error instanceof Error)) return error;
  const npmCode = /npm error (ENOSPC|EDQUOT|EACCES|EPERM)\b/.exec(error.message)?.[1];
  if (npmCode) return Object.assign(new Error(error.message, { cause: error }), { code: npmCode });
  if (/No space left on device/.test(error.message))
    return Object.assign(new Error(error.message, { cause: error }), { code: "ENOSPC" });
  const reason = MAC_STAGE_REASONS.find(([said]) => said.test(error.message))?.[1];
  return reason === undefined ? error : new Error(reason, { cause: error });
}

async function stageRemote(
  target: InstalledHarness,
  folder: string,
  desired: string,
  signal: AbortSignal,
) {
  const { root, tool } = target;
  const helper = NodePath.join(root, "sshcode-remote-update.py");
  const bundled = NodePath.join(root, "app/sshcode-remote-release.py");
  const st = await NodeFSP.lstat(helper);
  if (
    !st.isFile() ||
    st.size > 1024 * 1024 ||
    st.uid !== process.getuid?.() ||
    st.mode & 0o022 ||
    !(await NodeFSP.readFile(helper)).equals(await NodeFSP.readFile(bundled))
  )
    throw new Error("Remote installer unavailable.");
  const output = await run(
    target,
    "/usr/bin/python3",
    ["-I", helper, "update-tool", tool, desired, NodePath.basename(folder)],
    signal,
    {
      XDG_RUNTIME_DIR: "/run/user/" + process.getuid?.(),
      DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/" + process.getuid?.() + "/bus",
    },
    false,
    root,
  );
  const result = object(JSON.parse(output));
  if (result.staged !== true) throw new Error("Remote host could not verify this release.");
  const file = NodePath.join(
    folder,
    NodePath.relative(NodePath.join(root, "providers"), launcher(target)),
  );
  return {
    file,
    ...(Object.hasOwn(npm, tool) || tool === "kimiCode"
      ? { npm: verifiedNpmIdentity(result.npm) }
      : {}),
  };
}
async function stageMac(
  target: InstalledHarness,
  folder: string,
  desired: string,
  signal: AbortSignal,
  previous: string,
  prior?: NpmIdentity,
): Promise<StagedRelease> {
  const { tool, command } = target;
  const home = NodePath.join(folder, "home"),
    tmp = NodePath.join(folder, "tmp");
  await NodeFSP.mkdir(home, { mode: 0o700 });
  await NodeFSP.mkdir(tmp, { mode: 0o700 });
  const isolated = {
    HOME: home,
    TMPDIR: tmp,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    ...GIT_FORMAT,
    UV_NO_CONFIG: "1",
    SSL_CERT_FILE: "/etc/ssl/cert.pem",
    CI: "1",
  };
  const exec = (program: string, args: string[], env: Record<string, string> = {}) =>
    run(target, program, args, signal, { ...isolated, ...env }, false, folder);
  const local = (...parts: string[]) => NodePath.join(folder, ...parts);
  const bin = "/opt/homebrew/bin/node";
  // A steering release is `steer` and its launcher. The checkout and caches it was built from are
  // up to 3 GB and nothing reads them again. Vibe's tests leave read-only folders, so not a plain rm.
  const withoutBuild = async (file: string) => {
    for (const name of ["work", "home", "tmp"]) await removeFolder(local(name)).catch(() => {});
    return file;
  };
  if (Object.hasOwn(npm, tool) || tool === "opencode") {
    const name = npmName(tool)!;
    const exe = tool === "opencode" ? "opencode" : npm[tool as keyof typeof npm];
    const proof = verifiedNpmIdentity(
      JSON.parse(
        await exec(bin, [
          "--input-type=module",
          "-e",
          macNpmStage,
          name,
          desired,
          exe,
          previous,
          JSON.stringify(prior ?? null),
        ]),
      ),
      prior,
    );
    const file = local("node_modules/.bin", exe);
    return { file, npm: proof };
  }
  if (tool === "vibePython")
    return {
      file: await withoutBuild(await stageMacSteering(tool, command, folder, desired, signal)),
    };
  if (tool === "kimiCode") {
    const verified = object(
      JSON.parse(
        await exec(
          bin,
          [
            "--input-type=module",
            "-e",
            npmTrustScript,
            npmName(tool)!,
            desired,
            previous,
            "/opt/homebrew/bin/npm",
            "preflight",
          ],
          { npm_config_userconfig: "/dev/null", npm_config_cache: local(".npm-cache") },
        ),
      ),
    );
    const proof = verifiedNpmIdentity(verified, prior);
    if (typeof verified.integrity !== "string" || !/^sha512-[\w+/]{86}==$/.test(verified.integrity))
      throw new Error("Missing package integrity.");
    return {
      file: await withoutBuild(
        await stageMacSteering(tool, command, folder, desired, signal, {
          repo: proof.repo,
          integrity: verified.integrity,
          ...(typeof verified.gitHead === "string" ? { gitHead: verified.gitHead } : {}),
        }),
      ),
      npm: proof,
    };
  }
  if (tool === "hermes") {
    const repo = "https://github.com/NousResearch/hermes-agent.git";
    const git = (args: string[], raw = false) =>
      run(
        target,
        "/usr/bin/git",
        [
          "-c",
          "protocol.allow=never",
          "-c",
          "protocol.https.allow=always",
          "-c",
          "http.followRedirects=false",
          "-c",
          "transfer.fsckObjects=true",
          "-c",
          "core.hooksPath=/dev/null",
          ...args,
        ],
        signal,
        isolated,
        false,
        folder,
        raw,
      );
    const ref = "refs/tags/v" + desired;
    await git(["init", "--quiet", "--bare", "publisher.git"]);
    const fetch = (args: string[]) => git(["--git-dir=publisher.git", ...args]);
    await fetch(["remote", "add", "origin", repo]);
    await fetch(["fetch", "--depth=1", "--filter=blob:none", "--no-tags", "origin", ref]);
    const commit = await fetch(["rev-parse", "--verify", "FETCH_HEAD^{commit}"]);
    if (!/^[a-f0-9]{40}$/.test(commit)) throw new Error("Missing release.");
    const meta = await exec("/usr/bin/curl", [
      "--disable",
      "--silent",
      "--show-error",
      "--fail",
      "--proto",
      "=https",
      "--max-time",
      "30",
      "--max-filesize",
      "1048576",
      "https://api.github.com/repos/NousResearch/hermes-agent/commits/v" + desired,
    ]);
    const release = object(JSON.parse(meta));
    if (
      release.sha !== commit ||
      release.html_url !== "https://github.com/NousResearch/hermes-agent/commit/" + commit
    )
      throw new Error("Hermes publisher or commit changed.");
    const source = commit + ":scripts/install.sh";
    const install = await git(["--git-dir=publisher.git", "cat-file", "blob", source], true);
    await NodeFSP.writeFile(local("install.sh"), install, { flag: "wx", mode: 0o600 });
    if ((await git(["hash-object", local("install.sh")])) !== (await fetch(["rev-parse", source])))
      throw new Error("Hermes installer changed.");
    await exec(
      "/bin/bash",
      [
        local("install.sh"),
        "--branch",
        "main",
        "--commit",
        commit,
        "--hermes-home",
        local("home/.hermes"),
        "--non-interactive",
        "--skip-browser",
        "--skip-computer-use",
        "--no-gateway-service",
      ],
      { HERMES_REPO_URL: repo },
    );
    const stamp = await readVersionRecord(local("home/.hermes/hermes-agent/install-stamp.json"));
    if (stamp.commit !== commit) throw new Error("Unexpected checkout.");
    // Hermes's own command cannot be linked to: it needs this release's packages and tools.
    const file = local("launch");
    const program = local("home/.hermes/hermes-agent/.hermes/bin/hermes");
    await NodeFSP.writeFile(file, hermesLauncher(program), { flag: "wx", mode: 0o700 });
    return { file };
  }
  if (target.architecture !== "arm64" && target.architecture !== "x64")
    throw new Error("Unsupported Mac architecture.");
  await exec("/usr/bin/python3", ["-IB", "-c", macArtifact, tool, desired, target.architecture]);
  const output = (
    {
      grokUnified: "grok",
      muse: "muse",
      agy: "package/agy",
      devin: "package/bin/devin",
      stepCode: "package/step/step",
    } as Partial<Record<HarnessTool, string>>
  )[tool];
  if (!output) throw new Error("Unknown build.");
  const file = local(output);
  return { file };
}
export function protectedInstall(target: InstalledHarness): ProviderInstallation {
  const root = slotRoot(target);
  const entry = launcher(target);
  let checks: ProviderSourceCheck[] = [];
  return {
    sourceChecks: () => checks,
    root,
    entry,
    key: target.tool.replace(/[^a-zA-Z0-9_-]/g, "-"),
    stage: async (folder, desired, signal, previous) => {
      checks = [];
      if (!releaseNumber(target.tool, desired) || !releaseNumber(target.tool, previous))
        throw new Error("Unexpected release.");
      const active = await selectedSlot(target);
      const last = active
        ? await readVersionRecord(NodePath.join(active, "verified.json"))
        : undefined;
      const prior = last?.npm !== undefined ? verifiedNpmIdentity(last.npm) : undefined;
      const staged: StagedRelease =
        target.machine === "Mac"
          ? await stageMac(target, folder, desired, signal, previous, prior).catch((error) => {
              throw macStageError(error);
            })
          : await stageRemote(target, folder, desired, signal);
      const { file } = staged;
      const nextChecks: ProviderSourceCheck[] = [];
      if (staged.npm) {
        verifiedNpmIdentity(staged.npm, prior);
        nextChecks.push(staged.npm.provenance ? "provenance" : "npm");
      } else if (target.tool === "hermes") nextChecks.push("commit");
      else if (target.tool === "vibePython") nextChecks.push("pypi");
      else nextChecks.push("digest");
      if (target.machine === "Mac") {
        const signature = await verifyMacHarnessIdentity(target.tool, target.command, file, signal);
        if (signature !== "script") nextChecks.push(signature);
        if (target.tool === "kimiCode") nextChecks.push("commit");
      }
      checks = nextChecks;
      await NodeFSP.writeFile(
        NodePath.join(folder, "verified.json"),
        JSON.stringify({
          tool: target.tool,
          version: desired,
          entry: NodePath.relative(folder, file),
          checks,
          ...(staged.npm ? { npm: staged.npm } : {}),
        }),
        { flag: "wx", mode: 0o600 },
      );
      return file;
    },
    check: async (file, expected, signal) => {
      const active = file === entry;
      const folder = active
        ? await selectedSlot(target)
        : NodePath.join(root, NodePath.relative(root, file).split("/")[0]!);
      if (active && (await installedVersion(target, signal)) !== expected)
        throw new Error("Interrupted install.");
      // Undo can bring back a release from before today's launcher.
      if (active && target.tool === "hermes") await refreshHermes(target);
      await verifyToolVersion(target, active ? target.command : file, expected, signal, folder);
    },
  };
}
export function maintenanceForInstalled(
  target: InstalledHarness,
  provider: ProviderDriverKind,
  current: string | null,
  latestVersion: string | null,
  prior: ProviderMaintenanceCapabilities,
): ProviderMaintenanceCapabilities {
  const { machine, tool } = target;
  // Local recovery and Undo do not depend on the publisher being reachable.
  // A missing or damaged install can only recover, never take a new version.
  const update: ProviderMaintenanceCommandAction = {
    command: "Update using the installed harness updater",
    executable: target.command,
    args: [],
    lockKey: "installed:" + machine + ":" + tool,
    installation: protectedInstall(target),
    allowDuringUse: true,
    // A build may take 20 minutes, and its two checks up to 6 each.
    timeoutMs: 35 * 60_000,
  };
  return {
    provider,
    packageName: null,
    installedVersion: current,
    latestVersion: current ? latestVersion : null,
    update,
    ...(prior.compareVersions ? { compareVersions: prior.compareVersions } : {}),
  };
}
export function configuredHarness(
  machine: Machine,
  home: string,
  driver: string,
  item: ProviderInstanceConfig | undefined,
  instance?: string,
) {
  if (item && (item.driver !== driver || item.enabled === false)) return;
  const config = object(item?.config);
  // Only the standard built-in instances may inherit a known location.
  // A renamed or private install stays separate.
  if (
    machine === "Mac" &&
    instance &&
    !config.binaryPath &&
    ((driver === "claudeAgent" && instance === "claudeAgent") ||
      (driver === "codex" && instance === "codex") ||
      (driver === "stepCode" && instance === "stepCode"))
  ) {
    const binaryPath =
      driver === "codex"
        ? mac["@openai/codex"]
        : driver === "stepCode"
          ? mac.stepCode
          : mac[claude];
    return identifyInstalledHarness(machine, home, driver, {
      ...config,
      binaryPath: NodePath.resolve(home, binaryPath),
    });
  }
  if (!item) return;
  return identifyInstalledHarness(machine, home, driver, config);
}
