// @effect-diagnostics nodeBuiltinImport:off globalDate:off globalFetch:off -- Plain promises for the installer's stage step: fixed local tools, PyPI downloads and install timestamps.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import {
  SIGSTORE_PUBLIC_GOOD,
  verifyVibeProvenance,
  type SigstoreTrust,
} from "./MacVibeProvenance.ts";

/**
 * Kimi Code and Mistral Vibe run on the Mac as steering builds: the publisher's release
 * tag, the owner's steering patches when upstream lacks steering, their tests, then the
 * publisher's own artifact. The owner's updaters (~/.t3/tools/kimi-code-steer,
 * ~/.t3/tools/vibe-steer) build into the live tool and their own source folder, so automatic
 * updates only take their patches, contract test and smoke checks, and build here
 * instead: a private clone pinned to the commit the publisher attested, and no
 * publisher code runs before that commit and the artifact's digest match.
 */

export type MacSteeringTool = "kimiCode" | "vibePython";

/** What the registry attested for this release (npm provenance for Kimi). */
export interface ApprovedSteeringRelease {
  readonly repo: string;
  readonly integrity: string;
  /**
   * The commit the provenance names. npm leaves `gitHead` out of Kimi's packuments; its
   * SLSA provenance carries it as `resolvedDependencies[0].digest.gitCommit` (a release
   * branch head that the annotated tag points at). Without it the tag's commit on
   * GitHub is the pin.
   */
  readonly gitHead?: string;
}

export interface MacSteeringHost {
  /** Runs a program and resolves its trimmed stdout; rejects on a non-zero exit. */
  readonly exec: (
    program: string,
    args: ReadonlyArray<string>,
    options: {
      readonly cwd: string;
      readonly env: Readonly<Record<string, string>>;
      readonly signal: AbortSignal;
    },
  ) => Promise<string>;
  readonly download: (url: string, maxBytes: number, signal: AbortSignal) => Promise<Uint8Array>;
  /** The Sigstore roots Vibe's PyPI provenance must chain to (the pinned public-good ones). */
  readonly sigstore: SigstoreTrust;
}

const KIMI = {
  package: "@moonshot-ai/kimi-code",
  repo: "https://github.com/MoonshotAI/kimi-code.git",
  github: "MoonshotAI/kimi-code",
  owner: "kimi-code-steer-updater-v1",
  marker: ".kimi-code-steer-install.json",
  launcher: ".t3/tools/kimi-code-steer/bin/kimi-steer",
  // The owner's updater keeps its clone and patch series inside the tool's own home.
  patches: "source/patches",
  // Legacy scratch path used only for a one-time migration into the tool home.
  legacyPatches: ".t3/scratch/kimi-steering/kimi-code-patches",
};
const VIBE = {
  package: "mistral-vibe",
  repo: "https://github.com/mistralai/mistral-vibe.git",
  github: "mistralai/mistral-vibe",
  launcher: ".t3/tools/vibe-steer/bin/vibe-steer",
  contract: "tests/app_server/backend_contract/test_local_steering_contract.py",
  tests: [
    "tests/acp/test_prompt_cancel.py",
    "tests/acp/test_session.py",
    "tests/app_server/test_session.py",
  ],
  // The same pins as the owner's update.py.
  tools: [
    "pytest",
    "pytest-asyncio",
    "pytest-xdist",
    "pytest-timeout",
    "respx",
    "tomlkit",
    "tomli-w",
    "ruff==0.15.18",
    "pyright==1.1.409",
  ],
  changed: [
    "vibe/acp/agent.py",
    "vibe/acp/session.py",
    "vibe/app_server/session.py",
    "tests/acp/test_steering.py",
    "tests/app_server/test_session.py",
  ],
};
const NODE = "/opt/homebrew/bin/node";
const GIT = "/usr/bin/git";
const stable = /^\d{1,10}\.\d{1,10}\.\d{1,10}$/;

/**
 * "https://github.com/Owner/Repo.git", "git+https://…", "github:Owner/Repo" and the bare
 * "Owner/Repo" slug the npm trust check reports for a verified release all name one repo.
 */
export function sameRepository(left: string, right: string) {
  const key = (value: string) => {
    const spelled = value.trim().toLowerCase();
    // A slug is the GitHub repository exactly as written: no host, `.git` or further path.
    if (/^[a-z0-9_.-]+\/[a-z0-9_.-]+$/.test(spelled)) return "github.com/" + spelled;
    return spelled
      .replace(/^git\+/, "")
      .replace(/^github:/, "github.com/")
      .replace(/^(?:https?|ssh|git):\/\/(?:git@)?/, "")
      .replace(/^git@github\.com:/, "github.com/")
      .replace(/\.git$/, "")
      .replace(/\/+$/, "");
  };
  return /^github\.com\/[a-z0-9_.-]+\/[a-z0-9_.-]+$/.test(key(left)) && key(left) === key(right);
}

/** An SRI ("sha256-…", "sha512-…") or hex digest as algorithm and hex. */
function digestOf(value: string): { readonly algorithm: string; readonly hex: string } | null {
  const sri = /^(sha256|sha512)-([A-Za-z0-9+/]+={0,2})$/.exec(value.trim());
  if (sri) return { algorithm: sri[1]!, hex: Buffer.from(sri[2]!, "base64").toString("hex") };
  const hex = /^(?:(sha256)[:-])?([a-f0-9]{64})$/i.exec(value.trim());
  return hex ? { algorithm: "sha256", hex: hex[2]!.toLowerCase() } : null;
}

function refuse(message: string): never {
  throw new Error(message);
}

/**
 * Why a fixed tool failed, as one line: its name, how it ended and the last line it
 * printed (git, npm, uv and pytest all put the actionable part last).
 */
export function execFailure(
  program: string,
  error: NodeChildProcess.ExecFileException,
  stdout: string,
  stderr: string,
) {
  const name = NodePath.basename(program);
  const last = (text: string) =>
    text
      .split(/\r?\n/)
      .map((line) => line.trim())
      .findLast((line) => line.length > 0);
  const said = (last(stderr) ?? last(stdout))?.slice(0, 200);
  const ended =
    typeof error.code === "number"
      ? "exited with code " + error.code
      : error.killed || error.signal
        ? "was stopped (" + (error.signal ?? "timeout") + ")"
        : "could not start" + (typeof error.code === "string" ? " (" + error.code + ")" : "");
  return name + " " + ended + (said ? ": " + said : "");
}

/** The owner's file, as their own updater would read it: theirs, not writable by others, not a link. */
async function trustedFile(file: string) {
  const stat = await NodeFSP.lstat(file).catch(() => null);
  if (
    !stat?.isFile() ||
    stat.uid !== process.getuid?.() ||
    stat.mode & 0o022 ||
    stat.size > 1024 ** 2 ||
    (await NodeFSP.realpath(file)) !== file
  )
    refuse("Unrecognized steering updater.");
  return NodeFSP.readFile(file);
}

/** An owner-only directory, not writable by group/others and not reached through a symlink. */
async function trustedDirectory(directory: string, message: string) {
  const stat = await NodeFSP.lstat(directory).catch(() => null);
  if (
    !stat?.isDirectory() ||
    stat.uid !== process.getuid?.() ||
    stat.mode & 0o022 ||
    (await NodeFSP.realpath(directory)) !== directory
  )
    refuse(message);
}

/** The owner's steering patches, in series order, with the digest the install records. */
async function patchSeries(directory: string, pattern: RegExp) {
  await trustedDirectory(directory, "The steering patches are missing.");
  const names = (await NodeFSP.readdir(directory)).filter((name) => pattern.test(name)).sort();
  if (names.length === 0) refuse("The steering patch series is empty.");
  const digest = NodeCrypto.createHash("sha256");
  const patches: Array<{ readonly name: string; readonly sha256: string; readonly body: Buffer }> =
    [];
  for (const name of names) {
    const body = await trustedFile(NodePath.join(directory, name));
    digest.update(body);
    patches.push({
      name,
      body,
      sha256: NodeCrypto.createHash("sha256").update(body).digest("hex"),
    });
  }
  return { patches, sha256: digest.digest("hex") };
}

/**
 * Kimi's patch series under the tool's own home. Falls back to the legacy scratch
 * directory only when the durable path does not exist yet, migrating the verified
 * patches once into an owner-only directory.
 */
async function kimiPatchSeries(tools: string, home: string) {
  const pattern = /^\d+.*\.patch$/;
  const primary = NodePath.join(tools, KIMI.patches);
  const exists = await NodeFSP.lstat(primary).then(
    () => true,
    (error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return false;
      throw error;
    },
  );
  if (exists) return patchSeries(primary, pattern);

  const legacy = NodePath.join(home, KIMI.legacyPatches);
  const series = await patchSeries(legacy, pattern);
  await trustedDirectory(tools, "Unrecognized steering updater.");
  const sourceDir = NodePath.dirname(primary);
  const sourceExists = await NodeFSP.lstat(sourceDir).then(
    () => true,
    (error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return false;
      throw error;
    },
  );
  if (!sourceExists) {
    await NodeFSP.mkdir(sourceDir, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "EEXIST") throw error;
    });
  }
  await trustedDirectory(sourceDir, "Unrecognized steering updater.");

  const temporary = NodePath.join(
    sourceDir,
    ".patches-migrate-" + NodeCrypto.randomBytes(8).toString("hex"),
  );
  await NodeFSP.mkdir(temporary, { mode: 0o700 });
  try {
    for (const patch of series.patches) {
      await writePrivate(NodePath.join(temporary, patch.name), patch.body, 0o600);
    }
    try {
      await NodeFSP.rename(temporary, primary);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "EEXIST" || code === "ENOTEMPTY") {
        await NodeFSP.rm(temporary, { recursive: true, force: true }).catch(() => {});
        return patchSeries(primary, pattern);
      }
      throw error;
    }
  } catch (error) {
    await NodeFSP.rm(temporary, { recursive: true, force: true }).catch(() => {});
    throw error;
  }

  for (const patch of series.patches) {
    await NodeFSP.unlink(NodePath.join(legacy, patch.name)).catch(() => {});
  }
  await NodeFSP.rmdir(legacy).catch(() => {});
  return series;
}

async function writePrivate(file: string, body: string | Uint8Array, mode = 0o600) {
  await NodeFSP.mkdir(NodePath.dirname(file), { recursive: true, mode: 0o700 });
  await NodeFSP.writeFile(file, body, { flag: "wx", mode });
}

async function filesUnder(directory: string, suffix: string): Promise<string[]> {
  const entries = await NodeFSP.readdir(directory, { withFileTypes: true }).catch(() => []);
  const nested = await Promise.all(
    entries.map((entry) => {
      const path = NodePath.join(directory, entry.name);
      if (entry.isDirectory()) return filesUnder(path, suffix);
      return Promise.resolve(entry.isFile() && entry.name.endsWith(suffix) ? [path] : []);
    }),
  );
  return nested.flat();
}

/** The owner's home, read from the launcher path only when it is the managed one. */
function ownerHome(tool: MacSteeringTool, command: string) {
  const suffix = "/" + (tool === "kimiCode" ? KIMI.launcher : VIBE.launcher);
  if (!NodePath.isAbsolute(command) || !command.endsWith(suffix))
    refuse("Unrecognized steering updater.");
  return command.slice(0, -suffix.length);
}

/**
 * Publishers name their commits with SHA-1, and a repository in another format takes none of them.
 * Git 3 starts new ones with SHA-256 and reftable. A Git too old for these names ignores them.
 */
export const GIT_FORMAT = { GIT_DEFAULT_HASH: "sha1", GIT_DEFAULT_REF_FORMAT: "files" };

function context(
  host: MacSteeringHost,
  home: string,
  folder: string,
  signal: AbortSignal,
  extra: Record<string, string>,
) {
  const isolated = {
    PATH: home + "/.local/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin",
    HOME: NodePath.join(folder, "home"),
    TMPDIR: NodePath.join(folder, "tmp"),
    LANG: "en_US.UTF-8",
    TERM: "dumb",
    CI: "1",
    GIT_TERMINAL_PROMPT: "0",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    ...GIT_FORMAT,
    SSL_CERT_FILE: "/etc/ssl/cert.pem",
    ...extra,
  };
  const exec = (
    program: string,
    args: ReadonlyArray<string>,
    cwd: string,
    env: Record<string, string> = {},
  ) => host.exec(program, args, { cwd, env: { ...isolated, ...env }, signal });
  const git = (cwd: string, args: ReadonlyArray<string>) =>
    exec(GIT, ["-c", "core.hooksPath=/dev/null", "-c", "credential.helper=", ...args], cwd);
  return { exec, git };
}

/** JSON from one of the fixed publisher endpoints; any failure refuses the release. */
async function readJson(
  host: MacSteeringHost,
  url: string,
  signal: AbortSignal,
  failure: string,
): Promise<unknown> {
  try {
    return JSON.parse(
      Buffer.from(await host.download(url, 8 * 1024 ** 2, signal)).toString("utf8"),
    ) as unknown;
  } catch {
    return refuse(failure);
  }
}

/**
 * The commit GitHub's public API names for the publisher's tag, after confirming the
 * repository still belongs to its owner (a renamed or transferred repo redirects and fails).
 */
async function githubTagCommit(
  host: MacSteeringHost,
  signal: AbortSignal,
  fullName: string,
  tag: string,
) {
  const api = "https://api.github.com/repos/" + fullName;
  const repository = (await readJson(
    host,
    api,
    signal,
    "GitHub did not confirm the repository.",
  )) as {
    readonly full_name?: unknown;
    readonly owner?: { readonly login?: unknown };
  } | null;
  const owner = fullName.split("/")[0]!.toLowerCase();
  if (
    String(repository?.full_name).toLowerCase() !== fullName.toLowerCase() ||
    String(repository?.owner?.login).toLowerCase() !== owner
  )
    refuse("The release repository's owner changed.");
  const ref = tag.split("/").map(encodeURIComponent).join("/");
  let object = (
    (await readJson(
      host,
      api + "/git/ref/tags/" + ref,
      signal,
      "GitHub does not list the release tag.",
    )) as {
      readonly object?: { readonly type?: unknown; readonly sha?: unknown };
    } | null
  )?.object;
  // An annotated tag points at a tag object; follow it to the commit.
  for (let depth = 0; object?.type === "tag" && depth < 3; depth++) {
    if (typeof object.sha !== "string" || !/^[a-f0-9]{40}$/.test(object.sha)) break;
    object = (
      (await readJson(
        host,
        api + "/git/tags/" + object.sha,
        signal,
        "GitHub does not list the release tag.",
      )) as {
        readonly object?: { readonly type?: unknown; readonly sha?: unknown };
      } | null
    )?.object;
  }
  if (
    object?.type !== "commit" ||
    typeof object.sha !== "string" ||
    !/^[a-f0-9]{40}$/.test(object.sha)
  )
    refuse("GitHub does not list the release tag.");
  return object.sha as string;
}

/** A fresh clone of the publisher's tag at the commit it attested, without running any of it. */
async function pinnedSource(
  git: ReturnType<typeof context>["git"],
  source: string,
  repo: string,
  tag: string,
  attested: string | undefined,
) {
  await NodeFSP.mkdir(source, { mode: 0o700 });
  await git(source, ["init", "--quiet"]);
  const ref = "refs/tags/" + tag;
  await git(source, ["fetch", "--quiet", "--depth=1", "--no-tags", repo, "+" + ref + ":" + ref]);
  const commit = await git(source, ["rev-parse", "--verify", ref + "^{commit}"]);
  if (!/^[a-f0-9]{40}$/.test(commit)) refuse("Missing release tag.");
  if (attested !== undefined && commit !== attested.toLowerCase())
    refuse("The release tag moved away from the published commit.");
  await git(source, ["checkout", "--quiet", "--detach", commit]);
  return commit;
}

async function applySeries(
  git: ReturnType<typeof context>["git"],
  source: string,
  copies: string,
  series: Awaited<ReturnType<typeof patchSeries>>,
) {
  for (const patch of series.patches) {
    // Apply the bytes that were checked and hashed, not the owner's file again.
    const file = NodePath.join(copies, patch.name);
    await writePrivate(file, patch.body);
    // Upstream edits next to a hunk shift its context. Like GNU patch's default fuzz,
    // a second try needs one matching context line; the changed lines must still match
    // exactly, and the steering tests, contract and smoke check refuse a wrong landing.
    let conflict: unknown;
    for (const context of [[], ["-C1"]]) {
      try {
        await git(source, ["apply", "--check", ...context, file]);
      } catch (error) {
        conflict = error;
        continue;
      }
      await git(source, ["apply", ...context, file]);
      conflict = undefined;
      break;
    }
    if (conflict !== undefined)
      refuse(
        "Steering patch " +
          patch.name +
          " no longer applies" +
          (conflict instanceof Error ? " (" + conflict.message + ")" : "") +
          ".",
      );
  }
}

async function launch(folder: string, file: string, args: string, kimi: boolean) {
  if (!file.startsWith(folder + "/") || /["$\x60\\\n]/.test(file)) refuse("Invalid path");
  const out = NodePath.join(folder, "launch");
  const normalize = kimi ? 'if [ "$1" = acp ]; then shift; fi\n' : "";
  await writePrivate(
    out,
    "#!/bin/sh\n" + normalize + 'exec "' + file + '" ' + args + ' "$@"\n',
    0o700,
  );
  return out;
}

async function activate(steer: string, desired: string) {
  await NodeFSP.symlink(desired, NodePath.join(steer, "current"));
}

async function stageKimi(
  host: MacSteeringHost,
  command: string,
  folder: string,
  desired: string,
  signal: AbortSignal,
  approved: ApprovedSteeringRelease | undefined,
) {
  const home = ownerHome("kimiCode", command);
  // Without npm provenance from the expected repository nothing is staged.
  if (!approved) refuse("Kimi Code has no verified npm provenance.");
  if (!sameRepository(approved.repo, KIMI.repo)) refuse("Kimi Code's release repository changed.");
  if (approved.gitHead !== undefined && !/^[a-f0-9]{40}$/i.test(approved.gitHead))
    refuse("Kimi Code's provenance commit is malformed.");
  const integrity = digestOf(approved.integrity);
  if (integrity?.algorithm !== "sha512") refuse("Kimi Code's npm integrity is missing.");
  const steer = NodePath.join(folder, "steer");
  const work = NodePath.join(folder, "work");
  await NodeFSP.mkdir(steer, { mode: 0o700 });
  await NodeFSP.mkdir(work, { mode: 0o700 });
  const tools = NodePath.dirname(NodePath.dirname(command));
  const smoke = NodePath.join(steer, "bin/acp-smoke.mjs");
  await writePrivate(smoke, await trustedFile(NodePath.join(tools, "bin/acp-smoke.mjs")));
  const { exec, git } = context(host, home, folder, signal, {
    XDG_CACHE_HOME: NodePath.join(folder, "home/.cache"),
    XDG_DATA_HOME: NodePath.join(folder, "home/.local/share"),
    PNPM_HOME: NodePath.join(folder, "home/.pnpm"),
    COREPACK_HOME: NodePath.join(folder, "home/.corepack"),
    npm_config_cache: NodePath.join(folder, "home/.npm"),
    KIMI_DISABLE_TELEMETRY: "1",
  });

  const tag = KIMI.package + "@" + desired;
  const published = await githubTagCommit(host, signal, KIMI.github, tag);
  if (approved.gitHead !== undefined && published !== approved.gitHead.toLowerCase())
    refuse("The release tag moved away from the published commit.");
  const source = NodePath.join(work, "source");
  const commit = await pinnedSource(git, source, KIMI.repo, tag, published);
  const manifest = JSON.parse(
    await NodeFSP.readFile(NodePath.join(source, "apps/kimi-code/package.json"), "utf8"),
  );
  if (manifest.name !== KIMI.package || manifest.version !== desired)
    refuse("The release tag and CLI package disagree.");
  let server = "";
  for (const name of ["server.ts", "session.ts"])
    server += await NodeFSP.readFile(
      NodePath.join(source, "packages/acp-server/src", name),
      "utf8",
    ).catch(() => "");
  const native =
    server.includes("_session/steering") &&
    /steering\s*:\s*\{\s*supported\s*:\s*true/s.test(server);
  let patchHash: string | null = null;
  if (!native) {
    const series = await kimiPatchSeries(tools, home);
    await applySeries(git, source, NodePath.join(steer, "patches"), series);
    patchHash = series.sha256;
  }

  await exec("pnpm", ["install", "--frozen-lockfile"], source);
  await exec(
    "pnpm",
    ["--filter", "@moonshot-ai/acp-server", "exec", "vitest", "run", "--maxWorkers=1"],
    source,
  );
  await exec(
    "pnpm",
    [
      "--filter",
      "@moonshot-ai/acp-server",
      "--filter",
      "@moonshot-ai/klient",
      "--filter",
      "@moonshot-ai/agent-core-v2",
      "run",
      "typecheck",
    ],
    source,
  );
  const packed = NodePath.join(work, "packed");
  await NodeFSP.mkdir(packed, { mode: 0o700 });
  let artifact: string;
  if (native) {
    // Upstream steers on its own: install the exact tarball npm provenance approved.
    const [entry] = JSON.parse(
      await exec("npm", ["pack", tag, "--json", "--pack-destination", packed], work),
    ) as Array<{ readonly filename?: unknown; readonly integrity?: unknown }>;
    if (typeof entry?.integrity !== "string" || entry.integrity !== approved.integrity)
      refuse("Kimi Code's npm tarball does not match its provenance.");
    if (typeof entry.filename !== "string" || !/^[a-z0-9._-]+\.tgz$/.test(entry.filename))
      refuse("Unexpected Kimi Code tarball.");
    artifact = NodePath.join(packed, entry.filename);
  } else {
    await exec("pnpm", ["--filter", KIMI.package + "...", "run", "build"], source);
    await exec("pnpm", ["--filter", KIMI.package, "pack", "--pack-destination", packed], source);
    artifact = NodePath.join(packed, "moonshot-ai-kimi-code-" + desired + ".tgz");
  }
  const install = NodePath.join(steer, desired);
  await NodeFSP.mkdir(NodePath.join(install, "bin"), { recursive: true, mode: 0o700 });
  await exec(
    "npm",
    [
      "install",
      "--prefix",
      install,
      "--omit=optional",
      "--ignore-scripts",
      "--no-audit",
      "--no-fund",
      artifact,
    ],
    work,
  );
  const kimi = NodePath.join(install, "bin/kimi");
  await writePrivate(
    kimi,
    '#!/bin/sh\nset -eu\nroot=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)\nexec \'' +
      NODE +
      '\' "$root/node_modules/@moonshot-ai/kimi-code/dist/main.mjs" "$@"\n',
    0o700,
  );
  await exec(NODE, [smoke, kimi, NodePath.join(work, "smoke")], work);
  await writePrivate(
    NodePath.join(install, KIMI.marker),
    JSON.stringify({
      owner: KIMI.owner,
      verified: true,
      version: desired,
      mode: native ? "native" : "patched",
      sourceTag: tag,
      sourceSha: commit,
      provenanceCommit: approved.gitHead?.toLowerCase() ?? null,
      patchHash,
      npmIntegrity: native ? approved.integrity : null,
      installedAt: new Date().toISOString(),
    }) + "\n",
  );
  await activate(steer, desired);
  return launch(folder, kimi, "acp", true);
}

export interface PyPiFile {
  readonly filename: string;
  readonly url: string;
  readonly sha256: string;
}

/** The one wheel this Python and Mac can run, from PyPI's metadata for the release. */
export function pickVibeWheel(
  metadata: unknown,
  desired: string,
  python: { readonly minor: number; readonly machine: string },
): PyPiFile {
  const value = metadata as {
    readonly info?: { readonly name?: unknown; readonly version?: unknown };
    readonly urls?: ReadonlyArray<Record<string, unknown>>;
  };
  if (value?.info?.version !== desired || !Array.isArray(value.urls))
    refuse("PyPI does not list this Vibe release.");
  const cp = "cp3" + python.minor;
  const arch = python.machine === "arm64" ? "arm64" : python.machine === "x86_64" ? "x86_64" : null;
  if (!arch) refuse("Unsupported Mac architecture.");
  let best: { readonly file: PyPiFile; readonly rank: number } | null = null;
  for (const entry of value.urls) {
    const filename = entry.filename;
    const url = entry.url;
    const sha256 = (entry.digests as { readonly sha256?: unknown } | undefined)?.sha256;
    if (
      entry.packagetype !== "bdist_wheel" ||
      entry.yanked === true ||
      typeof filename !== "string" ||
      typeof url !== "string" ||
      typeof sha256 !== "string" ||
      !/^[A-Za-z0-9_.+-]+\.whl$/.test(filename) ||
      !url.startsWith("https://files.pythonhosted.org/") ||
      !/^[a-f0-9]{64}$/.test(sha256)
    )
      continue;
    const parts = filename.slice(0, -4).split("-");
    if (parts.length < 5) continue;
    const [py, abi, platform] = parts.slice(-3) as [string, string, string];
    const pys = py.split("."),
      abis = abi.split("."),
      platforms = platform.split(".");
    if (!pys.some((tag) => tag === cp || tag === "py3")) continue;
    if (!abis.some((tag) => tag === cp || tag === "abi3" || tag === "none")) continue;
    const fits = (tag: string) =>
      tag === "any"
        ? 3
        : new RegExp("^macosx_\\d+_\\d+_" + arch + "$").test(tag)
          ? 0
          : /^macosx_\d+_\d+_universal2$/.test(tag)
            ? 1
            : -1;
    const platformRank = Math.max(...platforms.map(fits));
    if (platformRank < 0) continue;
    const rank = platformRank * 4 + (abis.includes(cp) ? 0 : abis.includes("abi3") ? 1 : 2);
    if (best === null || rank < best.rank) best = { file: { filename, url, sha256 }, rank };
  }
  return best?.file ?? refuse("No compatible upstream Vibe wheel.");
}

async function stageVibe(
  host: MacSteeringHost,
  command: string,
  folder: string,
  desired: string,
  signal: AbortSignal,
  approved: ApprovedSteeringRelease | undefined,
) {
  const home = ownerHome("vibePython", command);
  if (approved && !sameRepository(approved.repo, VIBE.repo))
    refuse("Mistral Vibe's release repository changed.");
  const pinned = approved ? digestOf(approved.integrity) : null;
  if (approved && pinned?.algorithm !== "sha256") refuse("Mistral Vibe's wheel digest is missing.");
  const steer = NodePath.join(folder, "steer");
  const work = NodePath.join(folder, "work");
  await NodeFSP.mkdir(steer, { mode: 0o700 });
  await NodeFSP.mkdir(work, { mode: 0o700 });
  const tools = NodePath.dirname(NodePath.dirname(command));
  const lib = NodePath.join(steer, "lib");
  for (const name of ["steering_contract.py", "smoke.py"])
    await writePrivate(
      NodePath.join(lib, name),
      await trustedFile(NodePath.join(tools, "lib", name)),
    );
  const { exec, git } = context(host, home, folder, signal, {
    // The interpreter lives in the slot, so it survives the slot and nothing else.
    UV_PYTHON_INSTALL_DIR: NodePath.join(steer, "python"),
    UV_CACHE_DIR: NodePath.join(folder, "home/.cache/uv"),
    VIBE_TEST_DISABLE_KEYRING: "1",
    PYTHONUNBUFFERED: "1",
    GIT_CONFIG_SYSTEM: "/dev/null",
  });

  const tag = "v" + desired;
  const published = await githubTagCommit(host, signal, VIBE.github, tag);
  if (approved?.gitHead !== undefined && published !== approved.gitHead.toLowerCase())
    refuse("The release tag moved away from the published commit.");
  const source = NodePath.join(work, "source");
  const commit = await pinnedSource(git, source, VIBE.repo, tag, published);
  const pyproject = await NodeFSP.readFile(NodePath.join(source, "pyproject.toml"), "utf8");
  const project = /^\[project\]\s*$([\s\S]*?)(?=^\[|(?![\s\S]))/m.exec(pyproject)?.[1] ?? "";
  if (/^version\s*=\s*"([^"]+)"/m.exec(project)?.[1] !== desired)
    refuse("The release tag and package version disagree.");
  let native = false;
  for (const file of await filesUnder(NodePath.join(source, "vibe/acp"), ".py"))
    native ||= /["']_?session\/steering["']/.test(await NodeFSP.readFile(file, "utf8"));
  const series = native
    ? null
    : await patchSeries(NodePath.join(tools, "patches"), /^[A-Za-z0-9_.-]+\.patch$/);
  if (series) await applySeries(git, source, NodePath.join(steer, "patches"), series);
  // Nothing in the clone is verified yet: replace the contract test without writing through
  // a link the release put at it or at its folder.
  const contract = NodePath.join(source, VIBE.contract);
  if ((await NodeFSP.realpath(NodePath.dirname(contract))) !== NodePath.dirname(contract))
    refuse("The release's contract test folder is a link.");
  await NodeFSP.rm(contract, { force: true });
  await writePrivate(contract, await NodeFSP.readFile(NodePath.join(lib, "steering_contract.py")));

  const release = NodePath.join(steer, desired);
  const python = NodePath.join(release, "venv/bin/python");
  await NodeFSP.mkdir(release, { mode: 0o700 });
  await exec(
    "uv",
    ["--no-config", "venv", "--python", "3.12", NodePath.join(release, "venv")],
    work,
  );
  const [minor, machine] = JSON.parse(
    await exec(
      python,
      [
        "-I",
        "-c",
        "import json,platform,sys;print(json.dumps([sys.version_info[1],platform.machine()]))",
      ],
      work,
    ),
  ) as [number, string];
  const metadata = await readJson(
    host,
    "https://pypi.org/pypi/" + VIBE.package + "/" + desired + "/json",
    signal,
    "PyPI does not list this Vibe release.",
  );
  const file = pickVibeWheel(metadata, desired, { minor, machine });
  // Before the wheel is fetched, installed or rebuilt: Mistral's release workflow signed this
  // file at this tag, from the very commit the private clone checked out.
  verifyVibeProvenance(
    await readJson(
      host,
      "https://pypi.org/integrity/" +
        VIBE.package +
        "/" +
        desired +
        "/" +
        encodeURIComponent(file.filename) +
        "/provenance",
      signal,
      "Mistral Vibe's wheel lost its PyPI provenance.",
    ),
    file,
    { version: desired, commit },
    host.sigstore,
  );
  const bytes = await host.download(file.url, 512 * 1024 ** 2, signal);
  const actual = NodeCrypto.createHash("sha256").update(bytes).digest("hex");
  // Nothing from PyPI is installed until the wheel matches PyPI's digest (and the approval).
  if (actual !== file.sha256 || (pinned && pinned.hex !== actual))
    refuse("Mistral Vibe's wheel checksum does not match.");
  const wheel = NodePath.join(work, file.filename);
  await writePrivate(wheel, bytes);

  const uv = (args: ReadonlyArray<string>, extra: Record<string, string> = {}) =>
    exec("uv", ["--no-config", ...args], work, extra);
  await uv(["pip", "install", "--python", python, "--only-binary", ":all:", wheel, ...VIBE.tools]);
  // Reuse the release's exact Rust artifacts; only ACP Python code differs.
  const wheelTags = file.filename.slice(0, -4).split("-").slice(-3).join("-");
  const harness = NodePath.join(work, "mistralai_vibe_local_harness-0.0.0-" + wheelTags + ".whl");
  const tui = NodePath.join(work, "vibe-rs");
  await exec(
    python,
    [
      "-I",
      "-c",
      [
        "import os,sys,zipfile",
        "wheel,harness,tui=sys.argv[1:]",
        "with zipfile.ZipFile(wheel) as o, zipfile.ZipFile(harness,'x') as r:",
        " [r.writestr(n,o.read(n)) for n in o.namelist() if n.startswith('mistralai_vibe_local_harness/')]",
        " open(tui,'xb').write(o.read('vibe/_bin/vibe-rs'))",
        "os.chmod(tui,0o755)",
      ].join("\n"),
      wheel,
      harness,
      tui,
    ],
    work,
  );
  const offline = {
    HTTP_PROXY: "http://127.0.0.1:9",
    HTTPS_PROXY: "http://127.0.0.1:9",
    ALL_PROXY: "http://127.0.0.1:9",
  };
  const tests = [...VIBE.tests, VIBE.contract, ...(series ? ["tests/acp/test_steering.py"] : [])];
  await exec(python, ["-m", "pytest", "-n", "0", ...tests], source, {
    ...offline,
    PYTHONPATH: source,
  });
  if (series) {
    const changed = [...VIBE.changed, VIBE.contract];
    const check = { ...offline, PYTHONPATH: source };
    await exec(python, ["-m", "ruff", "check", ...changed], source, check);
    await exec(python, ["-m", "ruff", "format", "--check", ...changed], source, check);
    await exec(python, ["-m", "pyright", "--pythonpath", python, ...changed], source, check);
  }
  const dist = NodePath.join(work, "dist");
  await uv(["build", "--wheel", "--out-dir", dist, source], {
    VIBE_PREBUILT_HARNESS_WHEEL: harness,
    VIBE_PREBUILT_RUST_TUI: tui,
  });
  const built = (await NodeFSP.readdir(dist)).filter((name) => name.endsWith(".whl"));
  if (built.length !== 1) refuse("Expected exactly one built wheel.");
  await uv([
    "pip",
    "install",
    "--python",
    python,
    "--no-deps",
    "--reinstall-package",
    VIBE.package,
    NodePath.join(dist, built[0]!),
  ]);
  await uv(["pip", "check", "--python", python]);
  // The wire contract runs against the installed wheel, not the source's vibe package.
  const support = NodePath.join(work, "installed-test-support");
  await NodeFSP.mkdir(support, { mode: 0o700 });
  await NodeFSP.symlink(NodePath.join(source, "tests"), NodePath.join(support, "tests"));
  await NodeFSP.symlink(
    NodePath.join(source, "pytest_vibe.py"),
    NodePath.join(support, "pytest_vibe.py"),
  );
  await NodeFSP.copyFile(
    NodePath.join(source, "pyproject.toml"),
    NodePath.join(support, "pyproject.toml"),
  );
  await exec(python, ["-m", "pytest", "-n", "0", VIBE.contract], support, {
    ...offline,
    PYTHONPATH: support,
  });
  await exec(
    python,
    [NodePath.join(lib, "smoke.py"), python, "-m", "vibe.acp.entrypoint"],
    release,
  );
  await writePrivate(
    NodePath.join(release, "manifest.json"),
    JSON.stringify(
      {
        version: desired,
        tag,
        sourceSha: commit,
        mode: series ? "patched" : "native",
        installedAt: new Date().toISOString(),
        upstreamWheelSha256: actual,
        patches: Object.fromEntries(series?.patches.map((p) => [p.name, p.sha256]) ?? []),
      },
      null,
      2,
    ) + "\n",
  );
  await activate(steer, desired);
  return launch(folder, python, "-m vibe.acp.entrypoint", false);
}

/**
 * Stages a steering release in `folder` (fresh, private, with home/ and tmp/) and
 * returns its launcher. Throws before running any publisher code when the tag, its
 * provenance or the artifact digest does not match; the caller keeps the current release.
 */
export async function stageMacSteeringWith(
  host: MacSteeringHost,
  tool: MacSteeringTool,
  command: string,
  folder: string,
  desired: string,
  signal: AbortSignal,
  approved?: ApprovedSteeringRelease,
): Promise<string> {
  if (!stable.test(desired)) refuse("Unexpected release.");
  if (!NodePath.isAbsolute(folder) || (await NodeFSP.realpath(folder)) !== folder)
    refuse("Untrusted release folder.");
  return tool === "kimiCode"
    ? stageKimi(host, command, folder, desired, signal, approved)
    : stageVibe(host, command, folder, desired, signal, approved);
}

const macHost: MacSteeringHost = {
  exec: (program, args, options) =>
    new Promise((resolve, reject) => {
      const child = NodeChildProcess.execFile(
        program,
        [...args],
        {
          cwd: options.cwd,
          env: { ...options.env },
          signal: options.signal,
          timeout: 20 * 60_000,
          maxBuffer: 64 * 1024 ** 2,
        },
        (error, out, err) =>
          error ? reject(new Error(execFailure(program, error, out, err))) : resolve(out.trim()),
      );
      child.stdin?.end();
    }),
  download: async (url, maxBytes, signal) => {
    const response = await fetch(url, {
      signal,
      redirect: "error",
      headers: { "User-Agent": "SSHCode", Accept: "application/json, */*" },
    });
    if (response.status !== 200 || !response.body) refuse("Download failed.");
    const chunks: Uint8Array[] = [];
    let size = 0;
    for await (const chunk of response.body) {
      size += chunk.byteLength;
      if (size > maxBytes) refuse("Download too large.");
      chunks.push(chunk);
    }
    return Buffer.concat(chunks);
  },
  sigstore: SIGSTORE_PUBLIC_GOOD,
};

export function stageMacSteering(
  tool: MacSteeringTool,
  command: string,
  folder: string,
  desired: string,
  signal: AbortSignal,
  approved?: ApprovedSteeringRelease,
): Promise<string> {
  return stageMacSteeringWith(macHost, tool, command, folder, desired, signal, approved);
}
