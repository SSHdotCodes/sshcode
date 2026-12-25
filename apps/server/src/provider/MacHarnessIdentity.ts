// @effect-diagnostics nodeBuiltinImport:off -- Reads staged files and asks the system codesign about them; never runs them.
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import type { HarnessTool } from "./InstalledHarness.ts";

/**
 * Whether a staged Mac harness keeps its maker's code identity. `stageMac` calls this after
 * the artifact's integrity check and before anything runs the staged copy; a throw keeps the
 * current install. Only `/usr/bin/codesign` runs, never the candidate.
 *
 * - "team": every native binary verifies strictly and satisfies the maker's Developer ID
 *   requirement with its pinned Team ID; the installed copy carries the same team.
 * - "adhoc": a maker that ships ad hoc builds (Step Code), on both copies. A signed copy is
 *   never replaced by an ad hoc one, nor an ad hoc one by a signed one.
 * - "script": a JS or Python entry point, on both copies. Native code in its place refuses.
 */
export type MacHarnessIdentity = "team" | "adhoc" | "script";

/** `/usr/bin/codesign` with these arguments: its exit code and combined output. */
export type Codesign = (
  args: ReadonlyArray<string>,
  signal: AbortSignal,
) => Promise<{ readonly code: number; readonly output: string }>;

/** codesign gave no answer (it did not start, or took too long): nothing is known about a signer. */
export class NoSignatureVerdictError extends Error {
  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : "codesign gave no answer.", { cause });
    this.name = "NoSignatureVerdictError";
  }
}

type Spec =
  | {
      readonly kind: "team";
      /** The staged entry, relative to the stage folder `stageMac` builds it in. */
      readonly staged: string;
      readonly team: string;
      /** The main binary's signing identifier. */
      readonly identifier: RegExp;
      /** An npm launcher's package and the platform package holding its binaries. */
      readonly npm?: {
        readonly names: ReadonlyArray<string>;
        readonly platforms: ReadonlyArray<string>;
        readonly binary: string;
      };
      /** A launcher script that runs a `<binary>-<version>` file beside it (Muse). */
      readonly sibling?: RegExp;
    }
  | { readonly kind: "adhoc"; readonly staged: string }
  | { readonly kind: "script"; readonly staged: string };

const OPENCODE: Spec = {
  kind: "team",
  staged: "node_modules/.bin/opencode",
  team: "5NZ4Q7NXJ4",
  identifier: /^opencode$/,
  npm: {
    names: ["@opencode/cli", "opencode-ai"],
    platforms: ["@opencode/cli-darwin-", "opencode-darwin-"],
    binary: "opencode",
  },
};
// Team IDs as the installed copies and the makers' public npm artifacts carry them (Dec 2026).
const SPECS: Record<HarnessTool, Spec> = {
  "@anthropic-ai/claude-code": {
    kind: "team",
    staged: "node_modules/.bin/claude",
    team: "Q6L2SF6YDW",
    identifier: /^com\.anthropic\.claude-code$/,
    npm: {
      names: ["@anthropic-ai/claude-code"],
      platforms: ["@anthropic-ai/claude-code-darwin-"],
      binary: "claude",
    },
  },
  "@openai/codex": {
    kind: "team",
    staged: "node_modules/.bin/codex",
    team: "2DC432GLL2",
    identifier: /^codex$/,
    npm: { names: ["@openai/codex"], platforms: ["@openai/codex-darwin-"], binary: "codex" },
  },
  // opencode-ai is the npm package; both reach the same signed binary.
  opencode: OPENCODE,
  "opencode-ai": OPENCODE,
  devin: { kind: "team", staged: "package/bin/devin", team: "83Z2LHX6XW", identifier: /^devin$/ },
  agy: { kind: "team", staged: "package/agy", team: "EQHXZ8M8AV", identifier: /^cli$/ },
  grokUnified: {
    kind: "team",
    staged: "grok",
    team: "5Y6N3AJ54S",
    identifier: /^agent-host-\d{1,10}\.\d{1,10}\.\d{1,10}-macos-(?:aarch64|x86_64)$/,
  },
  muse: {
    kind: "team",
    staged: "muse",
    team: "V9WTTPBFK9",
    identifier: /^muse-(?:arm64|x86_64)$/,
    sibling: /^muse-bin(?:-[0-9][0-9A-Za-z.-]{0,40})?$/,
  },
  stepCode: { kind: "adhoc", staged: "package/step/step" },
  "@earendil-works/pi-coding-agent": { kind: "script", staged: "node_modules/.bin/pi" },
  "@minimax-ai/code-acp": { kind: "script", staged: "node_modules/.bin/code-acp" },
  "@qwen-code/qwen-code": { kind: "script", staged: "node_modules/.bin/qwen" },
  kimiCode: { kind: "script", staged: "launch" },
  vibePython: { kind: "script", staged: "launch" },
  hermes: { kind: "script", staged: "launch" },
};

const TEAM_ID = /^[A-Z0-9]{10}$/;
const IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,127}$/;
const MAX_SCAN = 5000;

/** Developer ID Application, issued under Apple's Developer ID CA, for one team. */
const developerId = (identifier: string, team: string) =>
  `identifier "${identifier}" and anchor apple generic and ` +
  "certificate 1[field.1.2.840.113635.100.6.2.6] exists and " +
  `certificate leaf[field.1.2.840.113635.100.6.1.13] exists and certificate leaf[subject.OU] = "${team}"`;

/** Off macOS there is no `/usr/bin/codesign`; the spawn error refuses like any other. */
const systemCodesign: Codesign = (args, signal) =>
  new Promise((resolve, reject) =>
    NodeChildProcess.execFile(
      "/usr/bin/codesign",
      [...args],
      { signal, env: {}, timeout: 120_000, maxBuffer: 1024 * 1024, encoding: "utf8" },
      (error, stdout, stderr) => {
        // A spawn failure, abort, timeout or overflow has no exit code: no verdict at all.
        if (error && typeof error.code !== "number") reject(error);
        else resolve({ code: error ? Number(error.code) : 0, output: stdout + stderr });
      },
    ),
  );

type Head = "macho" | "script" | "other";
async function headOf(file: string): Promise<Head> {
  const handle = await NodeFSP.open(file, "r");
  try {
    const bytes = Buffer.alloc(8);
    const { bytesRead } = await handle.read(bytes, 0, 8, 0);
    if (bytesRead >= 2 && bytes[0] === 0x23 && bytes[1] === 0x21) return "script";
    if (bytesRead < 8) return "other";
    const little = bytes.readUInt32LE(0);
    if (little === 0xfeedfacf || little === 0xfeedface) return "macho";
    const big = bytes.readUInt32BE(0);
    // Java class files share 0xcafebabe; a fat header's count of architectures is small.
    if ((big === 0xcafebabe || big === 0xcafebabf) && bytes.readUInt32BE(4) < 32) return "macho";
    return "other";
  } finally {
    await handle.close();
  }
}

/** The regular file an entry runs, through its links. */
async function resolveEntry(entry: string) {
  const file = await NodeFSP.realpath(entry);
  if (!(await NodeFSP.stat(file)).isFile()) throw new Error("Harness entry is not a file.");
  return { file, head: await headOf(file) };
}

/** What codesign checks for a binary: its `.app` when it is a bundle's executable. */
const codeTarget = (file: string) => /^(.+\.app)\/Contents\/MacOS\/[^/]+$/.exec(file)?.[1] ?? file;

async function readName(dir: string) {
  try {
    const file = NodePath.join(dir, "package.json");
    if ((await NodeFSP.stat(file)).size > 1024 * 1024) return null;
    const name: unknown = JSON.parse(await NodeFSP.readFile(file, "utf8")).name;
    return typeof name === "string" ? name : null;
  } catch {
    return null;
  }
}

async function isDirectory(dir: string) {
  return NodeFSP.stat(dir).then(
    (st) => st.isDirectory(),
    () => false,
  );
}

/** Mach-O files under a platform package, not following links. */
async function machOFiles(root: string) {
  const found: string[] = [];
  const queue = [root];
  let seen = 0;
  while (queue.length > 0) {
    const dir = queue.shift()!;
    for (const entry of await NodeFSP.readdir(dir, { withFileTypes: true })) {
      if (++seen > MAX_SCAN) throw new Error("Harness package is too large to check.");
      const path = NodePath.join(dir, entry.name);
      if (entry.isDirectory()) queue.push(path);
      else if (entry.isFile() && (await headOf(path)) === "macho") found.push(path);
    }
  }
  return found;
}

type Native = { readonly file: string; readonly main: boolean };

/** The native binaries an entry runs: itself, the platform package behind an npm launcher,
 * or the versioned binary beside a launcher script. Empty for a plain script. */
async function nativesOf(spec: Spec, entry: string): Promise<Native[]> {
  const { file, head } = await resolveEntry(entry);
  if (head === "macho") return [{ file, main: true }];
  if (head !== "script") throw new Error("Unrecognized harness entry.");
  if (spec.kind !== "team") return [];
  if (spec.sibling) {
    const dir = NodePath.dirname(file);
    const natives: Native[] = [];
    for (const name of await NodeFSP.readdir(dir)) {
      const path = NodePath.join(dir, name);
      if (!spec.sibling.test(name) || !(await NodeFSP.lstat(path)).isFile()) continue;
      if ((await headOf(path)) === "macho") natives.push({ file: path, main: true });
    }
    return natives;
  }
  if (!spec.npm) return [];
  const { names, platforms, binary } = spec.npm;
  let root = NodePath.dirname(file);
  let name: string | null = null;
  for (let depth = 0; depth < 6 && name === null; depth++) {
    const found = await readName(root);
    if (found !== null && names.includes(found)) name = found;
    else root = NodePath.dirname(root);
  }
  if (name === null) throw new Error("Unrecognized harness launcher.");
  // Nested under the launcher's package first, as Node resolves it, else hoisted beside it.
  const hoisted = NodePath.dirname(name.startsWith("@") ? NodePath.dirname(root) : root);
  for (const modules of [NodePath.join(root, "node_modules"), hoisted]) {
    const packages: string[] = [];
    for (const prefix of platforms)
      for (const arch of ["arm64", "x64"]) {
        const dir = NodePath.join(modules, prefix + arch);
        if (await isDirectory(dir)) packages.push(dir);
      }
    if (packages.length === 0) continue;
    const natives: Native[] = [];
    for (const dir of packages)
      for (const path of await machOFiles(dir))
        natives.push({ file: path, main: NodePath.basename(path) === binary });
    return natives;
  }
  return [];
}

type Identity = {
  readonly identifier: string;
  readonly team: string | null;
  readonly adhoc: boolean;
  readonly runtime: boolean;
};

/** A strict verification, then the identity codesign reports for that same code. */
async function identify(file: string, codesign: Codesign, signal: AbortSignal): Promise<Identity> {
  const target = codeTarget(file);
  const name = NodePath.basename(file);
  if ((await codesign(["--verify", "--strict", target], signal)).code !== 0)
    throw new Error(`${name} has an invalid or altered code signature.`);
  const shown = await codesign(["-d", "--verbose=2", target], signal);
  if (shown.code !== 0) throw new Error(`${name} has an unreadable code signature.`);
  const lines = shown.output.split("\n");
  const field = (key: string) => {
    const values = lines
      .filter((line) => line.startsWith(key + "="))
      .map((line) => line.slice(key.length + 1).trim());
    if (values.length !== 1) throw new Error(`${name} has an unreadable code signature.`);
    return values[0]!;
  };
  const identifier = field("Identifier");
  const teamField = field("TeamIdentifier");
  const flags =
    /\bflags=0x[0-9a-f]+\(([^)]*)\)/.exec(field("CodeDirectory v"))?.[1]?.split(",") ?? [];
  const adhoc = flags.includes("adhoc") || lines.includes("Signature=adhoc");
  const team = teamField === "not set" ? null : teamField;
  if (!IDENTIFIER.test(identifier) || (team !== null && (!TEAM_ID.test(team) || adhoc)))
    throw new Error(`${name} has an unreadable code signature.`);
  return { identifier, team, adhoc, runtime: flags.includes("runtime") };
}

/** Developer ID with this team, checked by codesign against Apple's chain, not by its text. */
async function requireDeveloperId(
  file: string,
  identity: Identity,
  team: string,
  codesign: Codesign,
  signal: AbortSignal,
) {
  if (identity.adhoc || identity.team !== team)
    throw new Error(
      `${NodePath.basename(file)} is signed by ${identity.team ?? "no team"}, not ${team}.`,
    );
  const requirement = developerId(identity.identifier, team);
  const verdict = await codesign(
    ["--verify", "--strict", "-R=" + requirement, codeTarget(file)],
    signal,
  );
  if (verdict.code !== 0)
    throw new Error(`${NodePath.basename(file)} is not a Developer ID build from ${team}.`);
}

/** Stage-relative entries stay inside their stage, links included. */
async function requireInside(spec: Spec, candidate: string, files: ReadonlyArray<string>) {
  const suffix = "/" + spec.staged;
  if (!NodePath.isAbsolute(candidate) || !candidate.endsWith(suffix))
    throw new Error("Unexpected staged harness layout.");
  const stage = await NodeFSP.realpath(candidate.slice(0, -suffix.length));
  for (const file of files)
    if (!file.startsWith(stage + "/")) throw new Error("Staged harness reaches outside its stage.");
}

/**
 * The installed copy's signer, unchanged: its Developer ID team (and hardened runtime), or ad
 * hoc on both. Any new identity, even a first Developer ID build, refuses until a person
 * reinstalls; an update never adopts one.
 */
async function keepSigner(
  installed: ReadonlyArray<Identity>,
  file: string,
  codesign: Codesign,
  signal: AbortSignal,
): Promise<{ readonly kind: "team" | "adhoc"; readonly identity: Identity }> {
  const teams = new Set(installed.map((identity) => identity.team));
  if (teams.size !== 1) throw new Error("Installed binaries disagree on their signer.");
  const team = [...teams][0]!;
  const identity = await identify(file, codesign, signal);
  if (team === null) {
    if (identity.team !== null || !identity.adhoc || installed.some((before) => !before.adhoc))
      throw new Error(`${NodePath.basename(file)} changed its signer from ad hoc.`);
    return { kind: "adhoc", identity };
  }
  await requireDeveloperId(file, identity, team, codesign, signal);
  if (installed.some((before) => before.runtime) && !identity.runtime)
    throw new Error(`${NodePath.basename(file)} dropped the hardened runtime.`);
  return { kind: "team", identity };
}

/**
 * Two native binaries at any local paths, with no harness pin or stage layout: the candidate
 * keeps the installed copy's signer (see `keepSigner`) and, when signed, its identifier.
 * Neither file runs. Fails with `NoSignatureVerdictError` when codesign could not be asked.
 */
export async function verifyMacNativeIdentity(
  installedPath: string,
  candidatePath: string,
  signal: AbortSignal,
  ask: Codesign = systemCodesign,
): Promise<"team" | "adhoc"> {
  const codesign: Codesign = (args, stop) =>
    ask(args, stop).catch((cause: unknown) => {
      throw new NoSignatureVerdictError(cause);
    });
  const installed = await resolveEntry(installedPath);
  const candidate = await resolveEntry(candidatePath);
  if (installed.head !== "macho" || candidate.head !== "macho")
    throw new Error("Not a native binary.");
  signal.throwIfAborted();
  const before = await identify(installed.file, codesign, signal);
  const after = await keepSigner([before], candidate.file, codesign, signal);
  if (before.team !== null && after.identity.identifier !== before.identifier)
    throw new Error(`Unexpected signing identifier ${after.identity.identifier}.`);
  return after.kind;
}

export async function verifyMacHarnessIdentity(
  tool: HarnessTool,
  installedEntry: string,
  candidateEntry: string,
  signal: AbortSignal,
  codesign: Codesign = systemCodesign,
): Promise<MacHarnessIdentity> {
  const spec = SPECS[tool];
  if (!spec) throw new Error("Unknown harness.");
  const candidate = await nativesOf(spec, candidateEntry);
  await requireInside(spec, candidateEntry, [
    (await resolveEntry(candidateEntry)).file,
    ...candidate.map((native) => native.file),
  ]);
  const installed = await nativesOf(spec, installedEntry);
  signal.throwIfAborted();

  if (spec.kind === "script") {
    if (candidate.length > 0) throw new Error("A script harness now ships native code.");
    if (installed.length > 0) throw new Error("A native harness cannot become a script.");
    return "script";
  }

  const installedMain = installed.filter((native) => native.main);
  const candidateMain = candidate.filter((native) => native.main);
  if (installedMain.length === 0) throw new Error("Installed harness has no native binary.");
  if (candidateMain.length !== 1) throw new Error("Staged harness has no single native binary.");
  const before = await Promise.all(
    installedMain.map((native) => identify(native.file, codesign, signal)),
  );

  if (spec.kind === "adhoc")
    return (await keepSigner(before, candidateMain[0]!.file, codesign, signal)).kind;

  for (const identity of before)
    if (identity.adhoc || identity.team !== spec.team)
      throw new Error(
        `Installed harness is signed by ${identity.team ?? "no team"}, not ${spec.team}.`,
      );
  for (const native of candidate) {
    const after = await identify(native.file, codesign, signal);
    await requireDeveloperId(native.file, after, spec.team, codesign, signal);
    if (!native.main) continue;
    if (!spec.identifier.test(after.identifier))
      throw new Error(`Unexpected signing identifier ${after.identifier}.`);
    if (before.some((identity) => identity.runtime) && !after.runtime)
      throw new Error("Staged harness dropped the hardened runtime.");
  }
  return "team";
}
