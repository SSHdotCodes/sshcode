// @effect-diagnostics nodeBuiltinImport:off globalTimers:off - Launch-arg builders read the library synchronously, and git is a short child process with its own timeout.
import {
  providerUsesSharedSkills,
  type SharedSkill,
  type SharedSkillsCommand,
  type SharedSkillsList,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

export { providerUsesSharedSkills };

const STATE_FILE = "shared-skills.json";
const CLAUDE_SHARED_DIR = "shared-skills-claude";
const HOLDING_REPOS_DIR = "shared-skill-repos";
const MAX_FRONTMATTER_BYTES = 8_192;
const MAX_FILES = 2_000;
const MAX_DIRS = 500;
const MAX_DEPTH = 32;
const MAX_BYTES = 32 * 1024 * 1024;
const MAX_GIT_STDOUT_BYTES = 8 * 1024 * 1024;
const COPY_CHUNK_BYTES = 64 * 1024;
const STAGING_PREFIX = ".staging-";
const STALE_STAGING_MS = 10 * 60 * 1000;
const SAFE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const EXCLUDED_NAMES = new Set([".DS_Store", "node_modules", "__pycache__", ".git"]);
const NOFOLLOW_FLAG = NodeFS.constants.O_NOFOLLOW ?? 0;
const NULL_DEVICE = NodePath.sep === "\\" ? "NUL" : "/dev/null";
const BLOCKED_GIT_ENV_KEYS = new Set([
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_INDEX_FILE",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_COMMON_DIR",
  "GIT_TEMPLATE_DIR",
  "GIT_ALLOW_PROTOCOL",
  "GIT_EXTERNAL_DIFF",
  "GIT_CEILING_DIRECTORIES",
  "GIT_CONFIG",
  "GIT_CONFIG_GLOBAL",
  "GIT_CONFIG_SYSTEM",
  "GIT_CONFIG_NOSYSTEM",
  "GIT_CONFIG_PARAMETERS",
  "GIT_CONFIG_COUNT",
]);

/**
 * Harnesses that already read ~/.agents/skills, plus Claude and Antigravity,
 * which SSHCode points at the same folders when it launches them.
 * Grok, Cursor, Pi, Step Code, Kimi, Qwen, and Vibe have no session switch that
 * hides one skill without writing their own home, so a skill that is off is
 * hidden in SSHCode and skipped by Claude, Codex, OpenCode, and Antigravity only.
 */
export const SHARED_SKILL_HARNESSES_ON =
  "Claude, Codex, OpenCode, Grok, Cursor, Pi, Step Code, Antigravity, Kimi, Qwen, and Vibe";
export const SHARED_SKILL_HARNESSES_OFF =
  "Off in SSHCode. Claude, Codex, OpenCode, and Antigravity skip it.";

interface ManagedRecord {
  readonly source: "folder" | "git";
  readonly url?: string;
  readonly from?: string;
  readonly repo?: string;
  readonly child?: string;
  /** The branch a link to one folder named. Absent for the default branch. */
  readonly ref?: string;
}

interface LibraryState {
  readonly version: 1;
  readonly disabled: readonly string[];
  readonly managed: Readonly<Record<string, ManagedRecord>>;
}

const emptyState = (): LibraryState => ({ version: 1, disabled: [], managed: {} });

export function agentsSkillsDir(homeDir: string): string {
  return NodePath.join(homeDir, ".agents", "skills");
}

function statePath(stateDir: string): string {
  return NodePath.join(stateDir, STATE_FILE);
}

function setAsideUnreadable(stateDir: string): void {
  const file = statePath(stateDir);
  const backup = `${STATE_FILE}.unreadable`;
  let destination = backup;
  let suffix = 0;
  let existing: string[] = [];
  try {
    existing = NodeFS.readdirSync(stateDir);
  } catch {
    existing = [];
  }
  while (existing.includes(destination)) destination = `${backup}.${++suffix}`;
  try {
    NodeFS.renameSync(file, NodePath.join(stateDir, destination));
  } catch {
    // A failed move leaves the file in place. The next read tries again.
  }
}

/** What each folder's file said last, for the moments it can't be opened. */
const lastStates = new Map<string, LibraryState>();

/** What is known of the skills. While the file can't be opened, it is what the file said last. */
function readState(stateDir: string): LibraryState {
  try {
    const state = readStateToChange(stateDir);
    lastStates.set(stateDir, state);
    return state;
  } catch {
    return lastStates.get(stateDir) ?? emptyState();
  }
}

/** As `readState`, but fails while the file can't be opened: a write would lose what it holds. */
function readStateToChange(stateDir: string): LibraryState {
  let text: string;
  try {
    text = NodeFS.readFileSync(statePath(stateDir), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return emptyState();
    fail("The list of your skills can't be read right now. Try again.");
  }
  try {
    const parsed = JSON.parse(text) as unknown;
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      setAsideUnreadable(stateDir);
      return emptyState();
    }
    const record = parsed as { disabled?: unknown; managed?: unknown };
    const disabled = Array.isArray(record.disabled)
      ? record.disabled.filter(
          (name): name is string => typeof name === "string" && name.length > 0,
        )
      : [];
    const managed: Record<string, ManagedRecord> = {};
    if (record.managed !== null && typeof record.managed === "object") {
      for (const [dir, value] of Object.entries(record.managed)) {
        if (!SAFE_NAME.test(dir) || value === null || typeof value !== "object") continue;
        const entry = value as {
          source?: unknown;
          url?: unknown;
          from?: unknown;
          repo?: unknown;
          child?: unknown;
          ref?: unknown;
        };
        if (entry.source !== "folder" && entry.source !== "git") continue;
        managed[dir] = {
          source: entry.source,
          ...(typeof entry.url === "string" ? { url: entry.url } : {}),
          ...(typeof entry.from === "string" ? { from: entry.from } : {}),
          ...(typeof entry.repo === "string" ? { repo: entry.repo } : {}),
          ...(typeof entry.child === "string" ? { child: entry.child } : {}),
          ...(typeof entry.ref === "string" && SAFE_NAME.test(entry.ref) ? { ref: entry.ref } : {}),
        };
      }
    }
    return { version: 1, disabled, managed };
  } catch {
    setAsideUnreadable(stateDir);
    return emptyState();
  }
}

function writeState(stateDir: string, state: LibraryState): void {
  NodeFS.mkdirSync(stateDir, { recursive: true });
  const file = statePath(stateDir);
  const temporary = `${file}.${process.pid}.${DateTime.toEpochMillis(DateTime.nowUnsafe())}.tmp`;
  try {
    NodeFS.writeFileSync(temporary, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
    NodeFS.renameSync(temporary, file);
  } catch (error) {
    NodeFS.rmSync(temporary, { force: true });
    throw error;
  }
}

/** A YAML value without its quotes, and with what they made it write differently put back. */
function unquote(value: string): string {
  const trimmed = value.trim();
  if (/^'.*'$/.test(trimmed)) return trimmed.slice(1, -1).replaceAll("''", "'").trim();
  if (!/^".*"$/.test(trimmed)) return trimmed;
  try {
    return (JSON.parse(trimmed) as string).trim();
  } catch {
    return trimmed.slice(1, -1).trim();
  }
}

/** Name and description only. The body stays on disk until a harness opens the skill. */
export function readSkillFrontmatter(
  file: string,
  options?: { readonly followSymlinks?: boolean },
): { name?: string; description?: string } {
  const followSymlinks = options?.followSymlinks ?? true;
  let text: string;
  try {
    const preStat = followSymlinks ? NodeFS.statSync(file) : NodeFS.lstatSync(file);
    if (!preStat.isFile()) return {};
    const flags = followSymlinks
      ? NodeFS.constants.O_RDONLY
      : NodeFS.constants.O_RDONLY | NOFOLLOW_FLAG;
    const fd = NodeFS.openSync(file, flags);
    try {
      if (!NodeFS.fstatSync(fd).isFile()) return {};
      const buffer = Buffer.alloc(MAX_FRONTMATTER_BYTES);
      const read = NodeFS.readSync(fd, buffer, 0, buffer.length, 0);
      text = buffer.subarray(0, read).toString("utf8");
    } finally {
      NodeFS.closeSync(fd);
    }
  } catch {
    return {};
  }
  const normalized = text.replace(/^\uFEFF/, "").replaceAll("\r\n", "\n");
  if (!normalized.startsWith("---")) return {};
  const end = normalized.indexOf("\n---", 3);
  if (end < 0) return {};
  const lines = normalized.slice(normalized.indexOf("\n", 3) + 1, end).split("\n");
  let name: string | undefined;
  let description: string | undefined;
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? "";
    const nameMatch = /^name:\s*(.*)$/.exec(line);
    if (nameMatch && name === undefined) {
      name = unquote(nameMatch[1] ?? "");
      continue;
    }
    const descriptionMatch = /^description:\s*(.*)$/.exec(line);
    if (descriptionMatch && description === undefined) {
      // It goes on in the lines set in below it; `|` and `>` alone only say so.
      const first = (descriptionMatch[1] ?? "").trim();
      const parts = /^[|>][-+\d]*$/.test(first) ? [] : [first];
      while (/^(?:\s|$)/.test(lines[index + 1] ?? "end")) parts.push(lines[++index]!.trim());
      description = unquote(parts.filter((part) => part !== "").join(" "));
    }
  }
  return {
    ...(name && name.length > 0 ? { name } : {}),
    ...(description && description.length > 0 ? { description } : {}),
  };
}

function invocationName(directoryName: string, frontmatterName: string | undefined): string | null {
  if (frontmatterName && SAFE_NAME.test(frontmatterName)) return frontmatterName;
  if (SAFE_NAME.test(directoryName)) return directoryName;
  return null;
}

function clipDescription(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const oneLine = value.replace(/\s+/g, " ").trim();
  if (oneLine.length === 0) return undefined;
  return oneLine.length > 240 ? `${oneLine.slice(0, 239)}…` : oneLine;
}

function isInside(root: string, target: string): boolean {
  const relative = NodePath.relative(root, target);
  return relative === "" || (!relative.startsWith("..") && !NodePath.isAbsolute(relative));
}

/** Folders in the library, linked ones included: every agent follows such a link. */
function listSkillDirs(library: string): string[] {
  try {
    return NodeFS.readdirSync(library, { withFileTypes: true })
      .filter(
        (entry) => (entry.isDirectory() || entry.isSymbolicLink()) && !entry.name.startsWith("."),
      )
      .map((entry) => entry.name)
      .sort();
  } catch {
    return [];
  }
}

/** Clients see a Git URL without a pasted `user:token@` or query. Updates use the stored URL. */
function displayGitUrl(url: string): string {
  const parsed = /^https:\/\//i.test(url) ? URL.parse(url) : null;
  if (!parsed || (!parsed.username && !parsed.password && !parsed.search)) return url;
  parsed.username = "";
  parsed.password = "";
  parsed.search = "";
  return parsed.href;
}

export function readLibrary(homeDir: string, stateDir: string): SharedSkillsList {
  const library = agentsSkillsDir(homeDir);
  const state = readState(stateDir);
  const disabled = new Set(state.disabled.map((name) => name.toLowerCase()));
  const skills: SharedSkill[] = [];
  for (const directoryName of listSkillDirs(library)) {
    const directory = NodePath.join(library, directoryName);
    const skillFile = NodePath.join(directory, "SKILL.md");
    if (!NodeFS.existsSync(skillFile)) continue;
    const frontmatter = readSkillFrontmatter(skillFile);
    const name = invocationName(directoryName, frontmatter.name);
    if (name === null) continue;
    const managed = state.managed[directoryName];
    const enabled = !disabled.has(name.toLowerCase());
    const description = clipDescription(frontmatter.description);
    skills.push({
      name,
      ...(description === undefined ? {} : { description }),
      directoryName,
      path: skillFile,
      enabled,
      source: managed?.source ?? "elsewhere",
      origin:
        managed?.source === "git"
          ? managed.url === undefined
            ? "Git"
            : displayGitUrl(managed.url)
          : managed?.source === "folder"
            ? (managed.from ?? "Added from a folder")
            : "Managed elsewhere",
      harnesses: enabled ? SHARED_SKILL_HARNESSES_ON : SHARED_SKILL_HARNESSES_OFF,
      canRemove: managed !== undefined,
      canUpdate: managed?.source === "git",
    });
  }
  return { libraryRoot: library, skills };
}

/**
 * Claude names a skill after the directory it scans. A plugin whose root is
 * the skill folder is published as `name:name`, so `$name` from the picker
 * misses. Linking `<state>/shared-skills-claude/.claude/skills/<name>` at the
 * library folder and granting that state directory makes the name plain.
 * Returns that directory when at least one link is wanted, otherwise undefined.
 * Real directories are left alone. Symlinks that point into the library and
 * are no longer wanted are removed.
 */
export function syncClaudeSharedSkillDirectory(input: {
  readonly homeDir: string;
  readonly stateDir: string;
  readonly nativeNames: ReadonlySet<string>;
  readonly platform: NodeJS.Platform;
}): string | undefined {
  const library = NodePath.resolve(agentsSkillsDir(input.homeDir));
  const root = NodePath.join(input.stateDir, CLAUDE_SHARED_DIR);
  const skillsDir = NodePath.join(root, ".claude", "skills");
  const wanted = new Map<string, string>();
  for (const skill of readLibrary(input.homeDir, input.stateDir).skills) {
    if (!skill.enabled || !SAFE_NAME.test(skill.name) || wanted.has(skill.name)) continue;
    const native =
      input.nativeNames.has(skill.name.toLowerCase()) ||
      input.nativeNames.has(skill.directoryName.toLowerCase());
    if (native) continue;
    wanted.set(skill.name, NodePath.resolve(NodePath.dirname(skill.path)));
  }

  let skillsDirPresent = false;
  try {
    const existing = NodeFS.lstatSync(skillsDir);
    skillsDirPresent = true;
    if (existing.isSymbolicLink()) {
      NodeFS.unlinkSync(skillsDir);
      skillsDirPresent = false;
    }
  } catch {
    skillsDirPresent = false;
  }
  if (wanted.size === 0 && !skillsDirPresent) return undefined;
  NodeFS.mkdirSync(skillsDir, { recursive: true });

  let entries: NodeFS.Dirent[] = [];
  try {
    entries = NodeFS.readdirSync(skillsDir, { withFileTypes: true });
  } catch {
    entries = [];
  }
  for (const entry of entries) {
    const dest = NodePath.join(skillsDir, entry.name);
    let linked = false;
    try {
      linked = NodeFS.lstatSync(dest).isSymbolicLink();
    } catch {
      continue;
    }
    if (!linked) continue;
    let target: string;
    try {
      target = NodeFS.readlinkSync(dest);
    } catch {
      continue;
    }
    const resolved = NodePath.resolve(skillsDir, target);
    const desired = wanted.get(entry.name);
    const insideLibrary = isInside(library, resolved);
    if (desired !== undefined && NodePath.resolve(desired) === resolved) continue;
    if (!insideLibrary) continue;
    try {
      NodeFS.unlinkSync(dest);
    } catch {
      wanted.delete(entry.name);
    }
  }

  for (const [name, source] of wanted) {
    const dest = NodePath.join(skillsDir, name);
    try {
      NodeFS.lstatSync(dest);
      continue;
    } catch {
      // Missing, so the link can be created.
    }
    try {
      if (input.platform === "win32") NodeFS.symlinkSync(source, dest, "junction");
      else NodeFS.symlinkSync(source, dest);
    } catch {
      // One skill link must not block the session.
    }
  }
  return wanted.size > 0 ? root : undefined;
}

function removeHoldingRepo(stateDir: string, repo: string | undefined): void {
  if (repo === undefined) return;
  const root = NodePath.resolve(stateDir, HOLDING_REPOS_DIR);
  const target = NodePath.resolve(repo);
  if (!isDirectChild(root, target)) return;
  const rootReal = realpathSafe(root);
  const parentReal = realpathSafe(NodePath.dirname(target));
  if (rootReal === null || parentReal === null || rootReal !== parentReal) return;
  NodeFS.rmSync(target, { recursive: true, force: true });
}

function tomlBasic(value: string): string {
  return `"${value.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;
}

/** Session `-c` entries. A launch arg that already sets skills.config is kept. */
export function appendCodexSharedSkillDisable(
  launchArgs: string,
  disabledSkillFiles: readonly string[],
): string {
  const files = disabledSkillFiles.filter(
    (file) => !file.includes("'") && !file.includes("\n") && !file.includes("\0"),
  );
  if (files.length === 0) return launchArgs;
  if (
    /(?:^|\s)(?:--config|-c)(?:\s+|=)\s*skills\.config\b/.test(launchArgs) ||
    launchArgs.includes("skills.config=")
  ) {
    return launchArgs;
  }
  const flag = `-c 'skills.config=[${files
    .map((file) => `{path=${tomlBasic(file)},enabled=false}`)
    .join(",")}]'`;
  return launchArgs.trim().length === 0 ? flag : `${launchArgs.trim()} ${flag}`;
}

export function codexLaunchArgsWithSharedSkills(
  launchArgs: string | undefined,
  environment: NodeJS.ProcessEnv,
  homeDir: string,
  stateDir: string,
  resolve: (launchArgs: string | undefined, environment: NodeJS.ProcessEnv) => string,
): string {
  return appendCodexSharedSkillDisable(
    resolve(launchArgs, environment),
    disabledSharedSkills(homeDir, stateDir).map((skill) => skill.path),
  );
}

/** The library's skills that are switched off, for programs that can skip them. */
export function disabledSharedSkills(homeDir: string, stateDir: string): readonly SharedSkill[] {
  return readState(stateDir).disabled.length === 0
    ? []
    : readLibrary(homeDir, stateDir).skills.filter((skill) => !skill.enabled);
}

function fail(message: string): never {
  throw new Error(message);
}

function lstatSafe(path: string): NodeFS.Stats | null {
  try {
    return NodeFS.lstatSync(path);
  } catch {
    return null;
  }
}

function realpathSafe(path: string): string | null {
  try {
    return NodeFS.realpathSync(path);
  } catch {
    return null;
  }
}

function pathExistsOrSymlink(path: string): boolean {
  return lstatSafe(path) !== null;
}

function hasControlChars(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function isRegularDirectory(path: string): boolean {
  const stat = lstatSafe(path);
  return stat !== null && stat.isDirectory();
}

function isDirectChild(parent: string, child: string): boolean {
  const resolvedParent = NodePath.resolve(parent);
  const resolvedChild = NodePath.resolve(child);
  return (
    resolvedChild !== resolvedParent &&
    isInside(resolvedParent, resolvedChild) &&
    NodePath.dirname(resolvedChild) === resolvedParent
  );
}

function isContainedHoldingRepo(stateDir: string, repo: string): boolean {
  const root = NodePath.resolve(stateDir, HOLDING_REPOS_DIR);
  const target = NodePath.resolve(repo);
  if (!isDirectChild(root, target)) return false;
  const rootReal = realpathSafe(root);
  const targetStat = lstatSafe(target);
  if (rootReal === null || targetStat === null) return false;
  if (targetStat.isSymbolicLink() || !targetStat.isDirectory()) return false;
  const targetReal = realpathSafe(target);
  return targetReal !== null && isDirectChild(rootReal, targetReal);
}

function expandHomePath(rawPath: string, homeDir: string): string {
  if (rawPath === "~") return homeDir;
  if (rawPath.startsWith("~/")) return NodePath.join(homeDir, rawPath.slice(2));
  return rawPath;
}

function lastUrlSegment(url: string): string | undefined {
  let last = "";
  const trimmed = url.replace(/\/+$/, "").replace(/\.git$/i, "");
  for (const part of trimmed.split(/[/:]/)) {
    if (part.length > 0) last = part;
  }
  return last.length > 0 ? last : undefined;
}

function safeHoldingSlug(raw: string | undefined): string {
  const cleaned = (raw ?? "repo")
    .replace(/[^A-Za-z0-9._-]/g, "-")
    .replace(/^[^A-Za-z0-9]+/, "")
    .slice(0, 48);
  return cleaned.length > 0 && SAFE_NAME.test(cleaned) ? cleaned : "repo";
}

function allocateHoldingRepoDir(holdingRoot: string, rawSlug: string | undefined): string {
  const base = safeHoldingSlug(rawSlug);
  const resolvedRoot = NodePath.resolve(holdingRoot);
  for (let suffix = 1; suffix <= 1_000; suffix += 1) {
    const candidateName = suffix === 1 ? base : `${base}-${suffix}`;
    if (!SAFE_NAME.test(candidateName)) continue;
    const candidate = NodePath.join(resolvedRoot, candidateName);
    if (!isDirectChild(resolvedRoot, candidate)) continue;
    if (!pathExistsOrSymlink(candidate)) return candidate;
  }
  fail("Could not allocate a holding directory for that repository.");
}

export type GitProtocol = "https" | "ssh" | "file";

export interface ParsedGitRemote {
  readonly kind: "https" | "ssh" | "local";
  readonly protocol: GitProtocol;
  readonly cloneTarget: string;
  readonly displayUrl: string;
  readonly repoName: string | undefined;
  /** The branch, tag or full commit id, and the folder, of a pasted GitHub link to one folder. */
  readonly ref?: string;
  readonly folder?: string;
}

/**
 * The repository behind the address of a GitHub page: a tab of its front page, or a folder or its
 * SKILL.md, the usual link people share for one skill.
 */
function githubPage(url: URL): { address: string; ref?: string; folder?: string } | undefined {
  if (!/^(?:www\.)?github\.com$/i.test(url.hostname)) return undefined;
  const link = /^\/([^/]+\/[^/]+)\/(?:tree|blob)\/([^/]+)(?:\/(.+?))?\/?$/.exec(url.pathname);
  const address = new URL(url);
  address.search = "";
  address.hash = "";
  if (!link) return url.searchParams.has("tab") ? { address: address.href } : undefined;
  const [, repository, ref, rest = ""] = link;
  const folder = rest.replace(/(?:^|\/)SKILL\.md$/, "") || ".";
  if (!SAFE_NAME.test(ref!) || !isSkillChild(folder)) fail("That Git URL is not usable.");
  address.pathname = `/${repository}`;
  return { address: address.href, ref: ref!, folder };
}

function isSafeHostname(hostname: string): boolean {
  if (hostname.length === 0 || hostname.startsWith("-") || hostname.startsWith(".")) return false;
  if (hostname.includes("..")) return false;
  // Bracketed IPv6 literal (e.g. [::1]) or standard DNS/IPv4 hostname.
  if (hostname.startsWith("[") && hostname.endsWith("]")) {
    return /^\[[0-9A-Fa-f:.]+\]$/.test(hostname);
  }
  return /^[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?$/.test(hostname);
}

function isLegacyInsecureGitUrl(url: string): boolean {
  return /^(?:http|git):\/\//i.test(url);
}

/**
 * Validates and classifies a Git remote. Only https, ssh (`ssh://` or `git@host:path`),
 * and explicit local paths (`/` or `~/`) are permitted; cleartext `http://`, `git://`,
 * `file://`, remote helpers (`ext::`, `fd::`), and option-like inputs are denied.
 */
export function parseGitRemote(rawUrl: string, homeDir: string): ParsedGitRemote {
  if (
    rawUrl.length === 0 ||
    rawUrl.trim() !== rawUrl ||
    hasControlChars(rawUrl) ||
    rawUrl.startsWith("-")
  ) {
    fail("That Git URL is not usable.");
  }

  if (rawUrl.startsWith("/") || rawUrl.startsWith("~/")) {
    const resolved = NodePath.resolve(expandHomePath(rawUrl, homeDir));
    return {
      kind: "local",
      protocol: "file",
      cloneTarget: resolved,
      displayUrl: rawUrl,
      repoName: lastUrlSegment(resolved),
    };
  }

  if (/\s/.test(rawUrl) || rawUrl.includes("::")) {
    fail("That Git URL is not usable.");
  }

  if (isLegacyInsecureGitUrl(rawUrl)) {
    fail(
      "Insecure http:// and git:// URLs are not supported. Use an https://, ssh://, git@ URL, or an explicit local path.",
    );
  }

  if (/^https:\/\//i.test(rawUrl)) {
    let parsed: URL;
    try {
      parsed = new URL(rawUrl);
    } catch {
      fail("That Git URL is not usable.");
    }
    if (
      parsed.protocol !== "https:" ||
      !isSafeHostname(parsed.hostname) ||
      lastUrlSegment(parsed.pathname) === undefined ||
      parsed.username.startsWith("-")
    ) {
      fail("That Git URL is not usable.");
    }
    const page = githubPage(parsed);
    if (page === undefined && parsed.hash.length > 0) fail("That Git URL is not usable.");
    const { address, ...link } = page ?? { address: rawUrl };
    return {
      kind: "https",
      protocol: "https",
      cloneTarget: address,
      displayUrl: address,
      repoName: lastUrlSegment(new URL(address).pathname),
      ...link,
    };
  }

  if (/^ssh:\/\//i.test(rawUrl)) {
    let parsed: URL;
    try {
      parsed = new URL(rawUrl);
    } catch {
      fail("That Git URL is not usable.");
    }
    if (
      parsed.protocol !== "ssh:" ||
      !isSafeHostname(parsed.hostname) ||
      lastUrlSegment(parsed.pathname) === undefined ||
      parsed.pathname.startsWith("/-") ||
      parsed.password.length > 0 ||
      parsed.search.length > 0 ||
      parsed.hash.length > 0 ||
      (parsed.username.length > 0 &&
        (parsed.username.startsWith("-") || !/^[A-Za-z0-9._-]+$/.test(parsed.username)))
    ) {
      fail("That Git URL is not usable.");
    }
    return {
      kind: "ssh",
      protocol: "ssh",
      cloneTarget: rawUrl,
      displayUrl: rawUrl,
      repoName: lastUrlSegment(parsed.pathname),
    };
  }

  const scpMatch = /^git@([^:\s@]+):([^\s]+)$/.exec(rawUrl);
  if (scpMatch) {
    const host = scpMatch[1] ?? "";
    const repoPath = scpMatch[2] ?? "";
    if (
      !isSafeHostname(host) ||
      repoPath.length === 0 ||
      repoPath.startsWith("-") ||
      repoPath.includes("::")
    ) {
      fail("That Git URL is not usable.");
    }
    return {
      kind: "ssh",
      protocol: "ssh",
      cloneTarget: rawUrl,
      displayUrl: rawUrl,
      repoName: lastUrlSegment(repoPath),
    };
  }

  fail("Enter an https, ssh, or git@ URL, or an explicit local path.");
}

function buildGitSafeConfigArgs(protocol: GitProtocol): string[] {
  return [
    "-c",
    "protocol.allow=never",
    "-c",
    `protocol.${protocol}.allow=always`,
    "-c",
    `core.hooksPath=${NULL_DEVICE}`,
    "-c",
    "core.fsmonitor=false",
    // Git's housekeeping must not go on writing into a folder that is moved or deleted next.
    "-c",
    "maintenance.autoDetach=false",
    "-c",
    "gc.autoDetach=false",
    "-c",
    "core.symlinks=false",
    "-c",
    `core.attributesFile=${NULL_DEVICE}`,
    "-c",
    "init.templateDir=",
    "-c",
    "submodule.recurse=false",
    "-c",
    "fetch.recurseSubmodules=false",
    "-c",
    "transfer.fsckObjects=true",
    "-c",
    "fetch.fsckObjects=true",
    "-c",
    "credential.interactive=never",
    "-c",
    "filter.lfs.smudge=",
    "-c",
    "filter.lfs.process=",
    "-c",
    "filter.lfs.required=false",
  ];
}

/** What a GitHub link holds after "Copy permalink": such a skill stays at that commit. */
const isCommitId = (ref: string | undefined): ref is string =>
  ref !== undefined && /^[0-9a-f]{40}$/.test(ref);

export function buildGitCloneArgs(remote: ParsedGitRemote, destination: string): string[] {
  return [
    ...buildGitSafeConfigArgs(remote.protocol),
    "clone",
    "--depth",
    "1",
    ...(remote.kind === "local" ? ["--no-local"] : []),
    // A clone takes branches and tags only; a commit is fetched into it afterwards.
    ...(remote.ref === undefined || isCommitId(remote.ref) ? [] : ["--branch", remote.ref]),
    "--no-recurse-submodules",
    "--upload-pack=git-upload-pack",
    "--config",
    `core.hooksPath=${NULL_DEVICE}`,
    "--config",
    "core.fsmonitor=false",
    "--config",
    "core.symlinks=false",
    "--config",
    "submodule.recurse=false",
    "--config",
    "fetch.recurseSubmodules=false",
    "--",
    remote.cloneTarget,
    destination,
  ];
}

function buildPinnedRepoArgs(repoDir: string, protocol: GitProtocol): string[] {
  const gitDir = NodePath.join(repoDir, ".git");
  if (!isRegularDirectory(gitDir)) {
    fail("That skill's repository is missing its .git directory.");
  }
  return ["--git-dir", gitDir, "--work-tree", repoDir, ...buildGitSafeConfigArgs(protocol)];
}

/**
 * The newest commit of the remote's default branch, or of `ref`. The holding repository only mirrors the
 * remote, so an update resets it to this: a pull stops for good once a history was rewritten.
 */
export function buildGitFetchArgs(protocol: GitProtocol, repoDir?: string, ref = "HEAD"): string[] {
  return [
    ...(repoDir !== undefined
      ? buildPinnedRepoArgs(repoDir, protocol)
      : buildGitSafeConfigArgs(protocol)),
    "fetch",
    "--depth",
    "1",
    "--no-tags",
    "--no-recurse-submodules",
    "--upload-pack=git-upload-pack",
    "origin",
    ref,
  ];
}

export function sanitizedGitEnv(options?: {
  readonly sourceEnv?: NodeJS.ProcessEnv;
  readonly cwd?: string;
  readonly ceilingDir?: string;
  readonly isolateConfig?: boolean;
}): NodeJS.ProcessEnv {
  const source = options?.sourceEnv ?? process.env;
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(source)) {
    if (value === undefined) continue;
    if (BLOCKED_GIT_ENV_KEYS.has(key)) continue;
    if (/^GIT_CONFIG_(?:KEY|VALUE)_\d+$/.test(key)) continue;
    env[key] = value;
  }
  env.GIT_TERMINAL_PROMPT = "0";
  // `gitFailure` reads Git's English words.
  env.LC_ALL = "C";
  const ceiling =
    options?.ceilingDir ??
    (options?.cwd !== undefined ? NodePath.dirname(NodePath.resolve(options.cwd)) : undefined);
  if (ceiling !== undefined) {
    env.GIT_CEILING_DIRECTORIES = ceiling;
  }
  if (options?.isolateConfig) {
    env.GIT_CONFIG_NOSYSTEM = "1";
    env.GIT_CONFIG_GLOBAL = NULL_DEVICE;
  }
  return env;
}

function runGitCapture(
  args: readonly string[],
  options?: {
    readonly cwd?: string;
    readonly ceilingDir?: string;
    readonly isolateConfig?: boolean;
    readonly captureStdout?: boolean;
  },
): Promise<string> {
  const captureStdout = options?.captureStdout ?? false;
  return new Promise((resolve, reject) => {
    const child = NodeChildProcess.spawn("git", [...args], {
      cwd: options?.cwd,
      env: sanitizedGitEnv({
        ...(options?.cwd !== undefined ? { cwd: options.cwd } : {}),
        ...(options?.ceilingDir !== undefined ? { ceilingDir: options.ceilingDir } : {}),
        ...(options?.isolateConfig !== undefined ? { isolateConfig: options.isolateConfig } : {}),
      }),
      stdio: ["ignore", captureStdout ? "pipe" : "ignore", "pipe"],
    });
    let stderr = "";
    const stdoutChunks: Buffer[] = [];
    let stdoutBytes = 0;
    let settled = false;
    const finishError = (error: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(error);
    };
    if (captureStdout && child.stdout) {
      child.stdout.on("data", (chunk: Buffer) => {
        stdoutBytes += chunk.length;
        if (stdoutBytes > MAX_GIT_STDOUT_BYTES) {
          child.kill("SIGTERM");
          finishError(new Error("That skill is too large to add."));
          return;
        }
        stdoutChunks.push(chunk);
      });
    }
    if (child.stderr) {
      child.stderr.on("data", (chunk: Buffer) => {
        if (stderr.length < 500) stderr += chunk.toString("utf8");
      });
    }
    const timer = setTimeout(() => {
      child.kill("SIGTERM");
      finishError(new Error("Git took too long. Try again."));
    }, 60_000);
    child.on("error", (error) => {
      finishError(error);
    });
    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (code === 0) {
        resolve(captureStdout ? Buffer.concat(stdoutChunks).toString("utf8") : "");
      } else {
        reject(new Error(stderr.trim() || `Git exited ${code ?? "unknown"}.`));
      }
    });
  });
}

/** Why Git could not reach a repository. Its own text can repeat a token from the address. */
function gitFailure(error: unknown, otherwise: string): string {
  const text = error instanceof Error ? error.message : "";
  if (text === "Git took too long. Try again.") return "That repository took too long to answer.";
  if (/could not read (?:Username|Password)|Authentication failed|Permission denied/i.test(text))
    return "Git could not sign in to that repository. Check the address, or your access if it is private.";
  if (/Host key verification failed/i.test(text))
    return "Git does not know the SSH key of that address yet. Connect to it once with ssh on this computer, then try again.";
  if (/Remote branch .*not found|couldn't find remote ref/i.test(text))
    return "That repository no longer has that branch.";
  if (/not our ref/i.test(text)) return "That repository no longer has that commit.";
  if (/repository .*not found|returned error: 404|does not exist/i.test(text))
    return "That repository was not found.";
  if (
    /Could not resolve host|Failed to connect|Connection (?:refused|timed out)|unreachable/i.test(
      text,
    )
  )
    return "Git could not reach that address.";
  return otherwise;
}

function runGit(
  args: readonly string[],
  options?: {
    readonly cwd?: string;
    readonly ceilingDir?: string;
    readonly isolateConfig?: boolean;
  },
): Promise<void> {
  return runGitCapture(args, { ...options, captureStdout: false }).then(() => undefined);
}

/** Puts a held repository on what `buildGitFetchArgs` brings. */
async function resetToRemote(repoDir: string, protocol: GitProtocol, ref?: string): Promise<void> {
  await runGit(buildGitFetchArgs(protocol, repoDir, ref), {
    cwd: repoDir,
    isolateConfig: protocol === "file",
  });
  await runGit([...buildPinnedRepoArgs(repoDir, protocol), "reset", "--hard", "FETCH_HEAD"], {
    cwd: repoDir,
    isolateConfig: true,
  });
}

interface GitTreeEntry {
  readonly mode: string;
  readonly type: string;
  readonly path: string;
}

function parseGitLsTree(output: string): GitTreeEntry[] {
  const entries: GitTreeEntry[] = [];
  for (const record of output.split("\0")) {
    if (record.length === 0) continue;
    const tabIndex = record.indexOf("\t");
    if (tabIndex < 0) continue;
    const header = record.slice(0, tabIndex);
    const path = record.slice(tabIndex + 1);
    const parts = header.split(" ");
    const mode = parts[0] ?? "";
    const type = parts[1] ?? "";
    if (mode.length > 0 && path.length > 0) {
      entries.push({ mode, type, path });
    }
  }
  return entries;
}

function isRegularGitBlob(entry: GitTreeEntry): boolean {
  return entry.type === "blob" && (entry.mode === "100644" || entry.mode === "100755");
}

async function listGitTreeEntries(
  repoDir: string,
  protocol: GitProtocol,
  options: { readonly recursive: boolean; readonly paths?: readonly string[] },
): Promise<GitTreeEntry[]> {
  const args = [
    ...buildPinnedRepoArgs(repoDir, protocol),
    "ls-tree",
    ...(options.recursive ? ["-r"] : []),
    "-z",
    "HEAD",
    ...(options.paths && options.paths.length > 0 ? ["--", ...options.paths] : []),
  ];
  const output = await runGitCapture(args, {
    cwd: repoDir,
    isolateConfig: true,
    captureStdout: true,
  });
  return parseGitLsTree(output);
}

async function gitNonRegularPaths(
  repoDir: string,
  protocol: GitProtocol,
  paths?: readonly string[],
): Promise<Set<string>> {
  const entries = await listGitTreeEntries(repoDir, protocol, {
    recursive: true,
    ...(paths !== undefined ? { paths } : {}),
  });
  const excluded = new Set<string>();
  for (const entry of entries) {
    if (!isRegularGitBlob(entry)) excluded.add(entry.path);
  }
  return excluded;
}

function scopedExcludedPaths(
  repoNonRegularPaths: ReadonlySet<string>,
  child: string,
): ReadonlySet<string> {
  if (child === ".") return repoNonRegularPaths;
  const prefix = `${child}/`;
  const scoped = new Set<string>();
  for (const entry of repoNonRegularPaths) {
    if (entry.startsWith(prefix)) scoped.add(entry.slice(prefix.length));
  }
  return scoped;
}

interface CopyBudget {
  files: number;
  dirs: number;
  bytes: number;
}

interface CopyTreeOptions {
  readonly budget?: CopyBudget;
  /** POSIX-style relative paths inside `source` that are non-regular in Git (e.g. symlinks, submodules). */
  readonly excludedRelPaths?: ReadonlySet<string>;
  /** Canonical directory that `source` and every traversed subdirectory must stay within. */
  readonly containmentRootReal?: string;
}

function copyRegularFile(src: string, dst: string, budget: CopyBudget, chunkBuffer: Buffer): void {
  let srcFd: number;
  try {
    srcFd = NodeFS.openSync(src, NodeFS.constants.O_RDONLY | NOFOLLOW_FLAG);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ELOOP") return;
    throw error;
  }
  try {
    const stat = NodeFS.fstatSync(srcFd);
    if (!stat.isFile()) return;
    if (budget.files + 1 > MAX_FILES || budget.bytes + stat.size > MAX_BYTES) {
      fail("That skill is too large to add.");
    }
    const dstFlags =
      NodeFS.constants.O_WRONLY |
      NodeFS.constants.O_CREAT |
      NodeFS.constants.O_EXCL |
      NOFOLLOW_FLAG;
    const dstMode = ((stat.mode & 0o111) !== 0 ? stat.mode & 0o777 : stat.mode & 0o666) | 0o600;
    const dstFd = NodeFS.openSync(dst, dstFlags, dstMode);
    let copied = 0;
    try {
      while (true) {
        const bytesRead = NodeFS.readSync(srcFd, chunkBuffer, 0, chunkBuffer.length, null);
        if (bytesRead === 0) break;
        copied += bytesRead;
        if (budget.bytes + copied > MAX_BYTES) {
          fail("That skill is too large to add.");
        }
        let offset = 0;
        while (offset < bytesRead) {
          offset += NodeFS.writeSync(dstFd, chunkBuffer, offset, bytesRead - offset);
        }
      }
      if ((stat.mode & 0o111) !== 0) {
        NodeFS.fchmodSync(dstFd, dstMode);
      }
    } finally {
      NodeFS.closeSync(dstFd);
    }
    budget.files += 1;
    budget.bytes += copied;
  } finally {
    NodeFS.closeSync(srcFd);
  }
}

function copyTree(source: string, destination: string, options: CopyTreeOptions = {}): void {
  const sourceStat = lstatSafe(source);
  if (!sourceStat || !sourceStat.isDirectory()) {
    fail("That skill folder is not a regular directory.");
  }
  const sourceReal = NodeFS.realpathSync(source);
  const containmentReal = options.containmentRootReal ?? sourceReal;
  if (!isInside(containmentReal, sourceReal)) {
    fail("That skill folder is outside the allowed directory.");
  }
  const destRoot = NodePath.resolve(destination);
  const budget = options.budget ?? { files: 0, dirs: 0, bytes: 0 };
  const excludedRelPaths = options.excludedRelPaths;
  const chunkBuffer = Buffer.allocUnsafe(COPY_CHUNK_BYTES);

  const walk = (from: string, to: string, relPrefix: string, depth: number) => {
    if (depth > MAX_DEPTH) fail("That skill is nested too deeply to add.");
    const fromReal = NodeFS.realpathSync(from);
    if (!isInside(sourceReal, fromReal)) {
      fail("That skill escapes its source folder.");
    }
    const resolvedTo = NodePath.resolve(to);
    if (!isInside(destRoot, resolvedTo)) {
      fail("That skill escapes its destination folder.");
    }
    budget.dirs += 1;
    if (budget.dirs > MAX_DIRS) fail("That skill is too large to add.");
    NodeFS.mkdirSync(resolvedTo, { recursive: true });

    for (const entry of NodeFS.readdirSync(from, { withFileTypes: true })) {
      const name = entry.name;
      if (
        name === "." ||
        name === ".." ||
        name.includes("/") ||
        name.includes("\\") ||
        name.includes("\0")
      ) {
        fail("That skill contains an invalid file name.");
      }
      if (EXCLUDED_NAMES.has(name)) continue;

      const relPath = relPrefix.length === 0 ? name : `${relPrefix}/${name}`;
      if (excludedRelPaths?.has(relPath)) continue;

      const src = NodePath.join(from, name);
      const dst = NodePath.join(resolvedTo, name);
      if (!isInside(destRoot, NodePath.resolve(dst))) {
        fail("That skill escapes its destination folder.");
      }

      const stat = lstatSafe(src);
      if (stat === null || stat.isSymbolicLink()) continue;
      if (stat.isDirectory()) {
        walk(src, dst, relPath, depth + 1);
        continue;
      }
      if (!stat.isFile()) continue;
      copyRegularFile(src, dst, budget, chunkBuffer);
    }
  };

  walk(source, destRoot, "", 0);
}

function assertRegularSkillFile(directory: string, excludedRelPaths?: ReadonlySet<string>): void {
  if (excludedRelPaths?.has("SKILL.md")) fail("SKILL.md must be a regular file.");
  const skillFile = NodePath.join(directory, "SKILL.md");
  const stat = lstatSafe(skillFile);
  if (stat === null) fail("The repository no longer has that skill.");
  if (!stat.isFile()) fail("SKILL.md must be a regular file.");
}

/**
 * Where collections keep their skills, in the order to look. A `skills` folder comes before the
 * top level, whose own folders are then templates and examples.
 */
const SKILL_CONTAINERS = ["skills", ".", "skills/.curated", ".agents/skills", ".claude/skills"];

/** A skill's place in its repository: `.`, or a path of plain folder names. */
function isSkillChild(child: string): boolean {
  return (
    child === "." ||
    child.split("/").every((part) => part !== ".git" && SAFE_NAME.test(part.replace(/^\./, "")))
  );
}

/** The skills of a folder, as paths inside it: `.` when the folder itself is one. */
function skillsIn(source: string): string[] {
  const sourceReal = realpathSafe(source);
  if (sourceReal === null) return [];
  const rootSkillStat = lstatSafe(NodePath.join(source, "SKILL.md"));
  if (rootSkillStat !== null) {
    if (!rootSkillStat.isFile()) fail("SKILL.md must be a regular file.");
    return ["."];
  }
  for (const container of SKILL_CONTAINERS) {
    const parent = NodePath.join(source, container);
    const parentReal = realpathSafe(parent);
    if (parentReal === null || !isInside(sourceReal, parentReal)) continue;
    let entries: NodeFS.Dirent[] = [];
    try {
      entries = NodeFS.readdirSync(parent, { withFileTypes: true });
    } catch {
      continue;
    }
    const found: string[] = [];
    for (const entry of entries) {
      if (entry.name.startsWith(".")) continue;
      const dir = NodePath.join(parent, entry.name);
      if (!isRegularDirectory(dir)) continue;
      const dirReal = realpathSafe(dir);
      if (dirReal === null || !isInside(sourceReal, dirReal)) continue;
      const skillStat = lstatSafe(NodePath.join(dir, "SKILL.md"));
      if (skillStat === null) continue;
      if (!skillStat.isFile()) fail("SKILL.md must be a regular file.");
      found.push(container === "." ? entry.name : `${container}/${entry.name}`);
    }
    if (found.length > 0) return found.sort();
  }
  return [];
}

function removeDir(library: string, directoryName: string): void {
  if (!SAFE_NAME.test(directoryName)) fail("That skill is outside the library.");
  const resolvedLibrary = NodePath.resolve(library);
  const target = NodePath.resolve(resolvedLibrary, directoryName);
  if (!isDirectChild(resolvedLibrary, target)) {
    fail("That skill is outside the library.");
  }
  NodeFS.rmSync(target, { recursive: true, force: true });
}

function sweepStaleStagingDirs(parentDir: string, maxAgeMs = STALE_STAGING_MS): void {
  const resolvedParent = NodePath.resolve(parentDir);
  let entries: NodeFS.Dirent[];
  try {
    entries = NodeFS.readdirSync(resolvedParent, { withFileTypes: true });
  } catch {
    return;
  }
  const cutoff = DateTime.toEpochMillis(DateTime.nowUnsafe()) - maxAgeMs;
  for (const entry of entries) {
    if (!entry.name.startsWith(STAGING_PREFIX)) continue;
    const candidate = NodePath.join(resolvedParent, entry.name);
    if (!isDirectChild(resolvedParent, candidate)) continue;
    const stat = lstatSafe(candidate);
    if (stat === null || stat.isSymbolicLink() || !stat.isDirectory()) continue;
    if (stat.mtimeMs > cutoff) continue;
    try {
      NodeFS.rmSync(candidate, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup of abandoned staging directories.
    }
  }
}

function assertLocalRepoAllowed(localPath: string, library: string, holdingRoot: string): string {
  const localReal = realpathSafe(localPath);
  if (localReal === null) fail("Git could not clone that repository.");
  if (!isRegularDirectory(localReal)) {
    fail("That Git repository folder is not a regular directory.");
  }
  const libraryReal = realpathSafe(library);
  const holdingReal = realpathSafe(holdingRoot);
  if (
    libraryReal !== null &&
    (isInside(libraryReal, localReal) || isInside(localReal, libraryReal))
  ) {
    fail("That folder overlaps with the skill library.");
  }
  if (
    holdingReal !== null &&
    (isInside(holdingReal, localReal) || isInside(localReal, holdingReal))
  ) {
    fail("That folder overlaps with managed repositories.");
  }
  return localReal;
}

function swapStagedDirectory(stagedDir: string, destination: string, backupDir: string): void {
  NodeFS.renameSync(destination, backupDir);
  try {
    NodeFS.renameSync(stagedDir, destination);
  } catch (error) {
    try {
      NodeFS.renameSync(backupDir, destination);
    } catch {
      // Best-effort restore of the previous skill directory.
    }
    throw error;
  }
}

/**
 * The skill a command is for. Two folders can hold skills of one name, so the row's folder
 * decides; without one it is the skill the command can act on.
 */
function findSkill(
  list: SharedSkillsList,
  command: { readonly name: string; readonly directoryName?: string | undefined },
  actsOn: (skill: SharedSkill) => boolean,
): SharedSkill | undefined {
  const key = command.name.toLowerCase();
  const named = list.skills.filter((skill) => skill.name.toLowerCase() === key);
  return (
    named.find((skill) => skill.directoryName === command.directoryName) ??
    named.find(actsOn) ??
    named[0]
  );
}

const alreadyAdded = (name: string) => `“${name}” is already in the library.`;

interface SharedSkillsChange {
  readonly homeDir: string;
  readonly stateDir: string;
  readonly command: SharedSkillsCommand;
}

let lastUpdate: Promise<unknown> = Promise.resolve();

/** Updates run one after another, because skills of one repository share its checkout. */
export function applySharedSkillsCommand(input: SharedSkillsChange): Promise<SharedSkillsList> {
  if (input.command.type !== "update") return applyCommand(input);
  const update = lastUpdate.then(() => applyCommand(input));
  lastUpdate = update.catch(() => undefined);
  return update;
}

async function applyCommand(input: SharedSkillsChange): Promise<SharedSkillsList> {
  const library = NodePath.resolve(agentsSkillsDir(input.homeDir));
  NodeFS.mkdirSync(library, { recursive: true });
  const holdingRoot = NodePath.resolve(input.stateDir, HOLDING_REPOS_DIR);
  const state = readStateToChange(input.stateDir);
  const command = input.command;

  if (command.type === "setSharing") {
    const disabled = state.disabled.filter(
      (name) => name.toLowerCase() !== command.name.toLowerCase(),
    );
    writeState(input.stateDir, {
      ...state,
      disabled: command.enabled ? disabled : [...disabled, command.name],
    });
    return readLibrary(input.homeDir, input.stateDir);
  }

  if (command.type === "remove") {
    const current = readLibrary(input.homeDir, input.stateDir);
    const skill = findSkill(current, command, (entry) => entry.canRemove);
    if (!skill) fail("That skill is not in the library.");
    if (!skill.canRemove) fail("That skill is managed elsewhere.");
    const managed = state.managed[skill.directoryName];
    removeDir(library, skill.directoryName);
    const nextManaged = { ...state.managed };
    delete nextManaged[skill.directoryName];
    if (managed?.repo && !Object.values(nextManaged).some((entry) => entry.repo === managed.repo)) {
      removeHoldingRepo(input.stateDir, managed.repo);
    }
    const remaining = readLibrary(input.homeDir, input.stateDir);
    // Its switch goes with it, so the same skill added later starts on.
    const key = skill.name.toLowerCase();
    writeState(input.stateDir, {
      ...state,
      disabled: remaining.skills.some((other) => other.name.toLowerCase() === key)
        ? state.disabled
        : state.disabled.filter((name) => name.toLowerCase() !== key),
      managed: nextManaged,
    });
    return readLibrary(input.homeDir, input.stateDir);
  }

  if (command.type === "update") {
    const current = readLibrary(input.homeDir, input.stateDir);
    const skill = findSkill(current, command, (entry) => entry.canUpdate);
    if (!skill) fail("That skill is not in the library.");
    if (!skill.canUpdate) fail("Only a skill added from Git can be updated here.");
    const managed = state.managed[skill.directoryName];
    if (!managed || managed.source !== "git") {
      fail("Only a skill added from Git can be updated here.");
    }
    if (!SAFE_NAME.test(skill.directoryName)) fail("That skill is outside the library.");
    const destination = NodePath.join(library, skill.directoryName);
    if (!isDirectChild(library, destination)) fail("That skill is outside the library.");
    if (!managed.url) fail("That Git URL is not usable.");
    if (isLegacyInsecureGitUrl(managed.url)) {
      fail(
        "This skill uses an insecure http:// or git:// URL and can no longer be updated automatically. Remove it and re-add it with an https:// or ssh:// URL.",
      );
    }
    const remote = parseGitRemote(managed.url, input.homeDir);
    sweepStaleStagingDirs(library);
    sweepStaleStagingDirs(holdingRoot);

    if (managed.repo !== undefined) {
      if (!isContainedHoldingRepo(input.stateDir, managed.repo)) {
        fail("That skill's repository is outside the managed directory.");
      }
      const child = managed.child ?? skill.directoryName;
      if (!isSkillChild(child)) {
        fail("That skill's repository path is not usable.");
      }
      const pinnedArgs = buildPinnedRepoArgs(managed.repo, remote.protocol);
      let originUrl: string;
      try {
        originUrl = (
          await runGitCapture([...pinnedArgs, "config", "--get", "remote.origin.url"], {
            cwd: managed.repo,
            isolateConfig: true,
            captureStdout: true,
          })
        ).trim();
      } catch {
        fail("Git could not update that skill.");
      }
      const originRemote = parseGitRemote(originUrl, input.homeDir);
      if (originRemote.protocol !== remote.protocol) {
        fail("That Git URL is not usable.");
      }
      if (originRemote.kind === "local") {
        const expectedLocalReal = assertLocalRepoAllowed(remote.cloneTarget, library, holdingRoot);
        const originLocalReal = assertLocalRepoAllowed(
          originRemote.cloneTarget,
          library,
          holdingRoot,
        );
        if (originLocalReal !== expectedLocalReal) {
          fail("That Git URL is not usable.");
        }
      } else if (originRemote.cloneTarget !== remote.cloneTarget) {
        fail("That Git URL is not usable.");
      }

      let prevHead = "";
      try {
        prevHead = (
          await runGitCapture([...pinnedArgs, "rev-parse", "HEAD"], {
            cwd: managed.repo,
            isolateConfig: true,
            captureStdout: true,
          })
        ).trim();
        await resetToRemote(managed.repo, remote.protocol, managed.ref);
      } catch (error) {
        fail(gitFailure(error, "Git could not update that skill."));
      }

      const stagingRoot = NodeFS.mkdtempSync(NodePath.join(library, STAGING_PREFIX));
      try {
        const repoReal = NodeFS.realpathSync(managed.repo);
        const source = child === "." ? managed.repo : NodePath.join(managed.repo, child);
        if (!isRegularDirectory(source)) {
          fail("The repository no longer has that skill.");
        }
        const sourceReal = NodeFS.realpathSync(source);
        if (!isInside(repoReal, sourceReal)) {
          fail("That skill escapes its repository.");
        }
        const repoExcluded = await gitNonRegularPaths(
          managed.repo,
          remote.protocol,
          child === "." ? undefined : [child],
        );
        const excludedRelPaths = scopedExcludedPaths(repoExcluded, child);
        assertRegularSkillFile(source, excludedRelPaths);
        const stagedSkillDir = NodePath.join(stagingRoot, "next");
        copyTree(source, stagedSkillDir, {
          excludedRelPaths,
          containmentRootReal: repoReal,
        });
        assertRegularSkillFile(stagedSkillDir);
        swapStagedDirectory(stagedSkillDir, destination, NodePath.join(stagingRoot, "backup"));
      } catch (error) {
        if (/^[0-9a-f]{40,64}$/i.test(prevHead)) {
          try {
            await runGit([...pinnedArgs, "reset", "--hard", prevHead], {
              cwd: managed.repo,
              isolateConfig: true,
            });
          } catch {
            // Best-effort rollback of the holding repo.
          }
        }
        throw error;
      } finally {
        NodeFS.rmSync(stagingRoot, { recursive: true, force: true });
      }
      return readLibrary(input.homeDir, input.stateDir);
    }

    // Legacy root Git skill without a holding repo: re-clone into a holding repo and stage via copyTree.
    NodeFS.mkdirSync(holdingRoot, { recursive: true });
    if (remote.kind === "local") {
      assertLocalRepoAllowed(remote.cloneTarget, library, holdingRoot);
    }
    const stagedRepo = NodeFS.mkdtempSync(NodePath.join(holdingRoot, STAGING_PREFIX));
    const stagingRoot = NodeFS.mkdtempSync(NodePath.join(library, STAGING_PREFIX));
    let movedRepoDir: string | undefined;
    try {
      try {
        await runGit(buildGitCloneArgs(remote, stagedRepo), {
          ceilingDir: holdingRoot,
          isolateConfig: remote.protocol === "file",
        });
      } catch (error) {
        fail(gitFailure(error, "Git could not update that skill."));
      }
      const repoReal = NodeFS.realpathSync(stagedRepo);
      const repoExcluded = await gitNonRegularPaths(stagedRepo, remote.protocol);
      assertRegularSkillFile(stagedRepo, repoExcluded);
      const stagedSkillDir = NodePath.join(stagingRoot, "next");
      copyTree(stagedRepo, stagedSkillDir, {
        excludedRelPaths: repoExcluded,
        containmentRootReal: repoReal,
      });
      assertRegularSkillFile(stagedSkillDir);
      const repoDir = allocateHoldingRepoDir(holdingRoot, remote.repoName ?? skill.directoryName);
      const backupDir = NodePath.join(stagingRoot, "backup");
      NodeFS.renameSync(stagedRepo, repoDir);
      movedRepoDir = repoDir;
      swapStagedDirectory(stagedSkillDir, destination, backupDir);
      try {
        // Another command may have written while git ran. Keep its changes.
        const latest = readStateToChange(input.stateDir);
        const nextManaged = {
          ...latest.managed,
          [skill.directoryName]: {
            ...managed,
            repo: repoDir,
            child: ".",
          },
        };
        writeState(input.stateDir, { ...latest, managed: nextManaged });
      } catch (error) {
        try {
          NodeFS.rmSync(destination, { recursive: true, force: true });
          NodeFS.renameSync(backupDir, destination);
        } catch {
          // Best-effort rollback of the previous skill directory.
        }
        throw error;
      }
      movedRepoDir = undefined;
      return readLibrary(input.homeDir, input.stateDir);
    } catch (error) {
      if (movedRepoDir !== undefined) {
        NodeFS.rmSync(movedRepoDir, { recursive: true, force: true });
      }
      throw error;
    } finally {
      NodeFS.rmSync(stagedRepo, { recursive: true, force: true });
      NodeFS.rmSync(stagingRoot, { recursive: true, force: true });
    }
  }

  if (command.type === "addFolder") {
    if (hasControlChars(command.path)) fail("That folder path is not usable.");
    sweepStaleStagingDirs(library);
    const source = NodePath.resolve(expandHomePath(command.path, input.homeDir));
    const sourceReal = realpathSafe(source);
    if (sourceReal === null) fail("That folder has no SKILL.md.");
    if (!isRegularDirectory(sourceReal)) {
      fail("That folder is not a regular directory.");
    }
    const libraryReal = NodeFS.realpathSync(library);
    if (isInside(libraryReal, sourceReal)) fail("That folder is already in the library.");
    if (isInside(sourceReal, libraryReal)) fail("That folder contains the skill library.");

    const children = skillsIn(sourceReal);
    if (children.length === 0) fail("That folder has no SKILL.md.");

    const planned = children.map((child) => {
      const dir = child === "." ? sourceReal : NodePath.join(sourceReal, child);
      const name = NodePath.basename(child === "." ? source : dir);
      if (!SAFE_NAME.test(name)) fail("That skill's folder name is not usable.");
      const destination = NodePath.join(library, name);
      if (!isDirectChild(library, destination)) fail("That skill is outside the library.");
      if (pathExistsOrSymlink(destination)) fail(alreadyAdded(name));
      return { dir, from: child === "." ? source : dir, name, destination };
    });

    const stagingRoot = NodeFS.mkdtempSync(NodePath.join(library, STAGING_PREFIX));
    const committed: string[] = [];
    try {
      const staged = planned.map((item) => {
        const stagedDir = NodePath.join(stagingRoot, item.name);
        copyTree(item.dir, stagedDir, { containmentRootReal: sourceReal });
        assertRegularSkillFile(stagedDir);
        return { ...item, stagedDir };
      });
      const managed = { ...state.managed };
      for (const item of staged) {
        if (pathExistsOrSymlink(item.destination)) fail(alreadyAdded(item.name));
        NodeFS.renameSync(item.stagedDir, item.destination);
        committed.push(item.destination);
        managed[item.name] = { source: "folder", from: item.from };
      }
      writeState(input.stateDir, { ...state, managed });
      return readLibrary(input.homeDir, input.stateDir);
    } catch (error) {
      for (const destination of committed) {
        NodeFS.rmSync(destination, { recursive: true, force: true });
      }
      throw error;
    } finally {
      NodeFS.rmSync(stagingRoot, { recursive: true, force: true });
    }
  }

  const remote = parseGitRemote(command.url, input.homeDir);
  NodeFS.mkdirSync(holdingRoot, { recursive: true });
  sweepStaleStagingDirs(library);
  sweepStaleStagingDirs(holdingRoot);
  if (remote.kind === "local") {
    assertLocalRepoAllowed(remote.cloneTarget, library, holdingRoot);
  }
  const stagedRepo = NodeFS.mkdtempSync(NodePath.join(holdingRoot, STAGING_PREFIX));
  const stagingRoot = NodeFS.mkdtempSync(NodePath.join(library, STAGING_PREFIX));
  const committedSkills: string[] = [];
  let movedRepoDir: string | undefined;
  try {
    try {
      await runGit(buildGitCloneArgs(remote, stagedRepo), {
        ceilingDir: holdingRoot,
        isolateConfig: remote.protocol === "file",
      });
      if (isCommitId(remote.ref)) await resetToRemote(stagedRepo, remote.protocol, remote.ref);
    } catch (error) {
      fail(gitFailure(error, "Git could not clone that repository."));
    }
    const stagedRepoReal = NodeFS.realpathSync(stagedRepo);
    let topEntries: GitTreeEntry[];
    try {
      topEntries = await listGitTreeEntries(stagedRepo, remote.protocol, { recursive: false });
    } catch (error) {
      if (error instanceof Error && error.message === "That skill is too large to add.") {
        throw error;
      }
      fail("That repository has no SKILL.md.");
    }
    const topByPath = new Map(topEntries.map((entry) => [entry.path, entry]));
    const rootGitSkill = topByPath.get("SKILL.md");
    if (rootGitSkill !== undefined && !isRegularGitBlob(rootGitSkill)) {
      fail("SKILL.md must be a regular file.");
    }

    const folder = remote.folder ?? ".";
    const linked = NodePath.join(stagedRepo, folder);
    // The checkout holds no links, so a folder inside it stays inside it.
    const children = (isRegularDirectory(linked) ? skillsIn(linked) : []).map((child) =>
      folder === "." ? child : child === "." ? folder : `${folder}/${child}`,
    );
    if (children.length === 0)
      fail(`That ${folder === "." ? "repository" : "folder"} has no SKILL.md.`);
    const rootSkill = children[0] === ".";

    const inRepository = children.flatMap((child) => {
      const dir = NodePath.join(stagedRepo, child);
      let name = NodePath.basename(child);
      if (rootSkill) {
        const frontmatter = readSkillFrontmatter(NodePath.join(dir, "SKILL.md"), {
          followSymlinks: false,
        });
        const invoked = invocationName(
          remote.repoName !== undefined && SAFE_NAME.test(remote.repoName)
            ? remote.repoName
            : "skill",
          frontmatter.name,
        );
        if (invoked === null) fail("That skill's name is not usable.");
        name = invoked;
      } else {
        if (!SAFE_NAME.test(name)) fail("That skill's folder name is not usable.");
        // Git's own list decides: a submodule's checkout is a folder here too.
        if (!child.includes("/") && topByPath.get(name)?.type !== "tree") return [];
      }
      const destination = NodePath.join(library, name);
      if (!isDirectChild(library, destination)) fail("That skill is outside the library.");
      return [{ dir, child, name, destination }];
    });
    if (inRepository.length === 0) fail("That repository has no SKILL.md.");
    // Adding a repository again brings the skills it gained since, and those deleted by hand.
    const planned = inRepository.filter(({ name, child, destination }) => {
      const own = state.managed[name];
      return !(
        own?.source === "git" &&
        own.url === remote.displayUrl &&
        own.child === child &&
        pathExistsOrSymlink(destination)
      );
    });
    if (planned.length === 0) {
      fail(rootSkill ? alreadyAdded(inRepository[0]!.name) : "The library has all its skills.");
    }
    for (const { name, destination } of planned) {
      if (pathExistsOrSymlink(destination)) fail(alreadyAdded(name));
    }

    const repoNonRegular = await gitNonRegularPaths(
      stagedRepo,
      remote.protocol,
      rootSkill ? undefined : planned.map((item) => item.child),
    );

    const staged = planned.map((item) => {
      const excludedRelPaths = scopedExcludedPaths(repoNonRegular, item.child);
      assertRegularSkillFile(item.dir, excludedRelPaths);
      const stagedDir = NodePath.join(stagingRoot, item.name);
      copyTree(item.dir, stagedDir, {
        excludedRelPaths,
        containmentRootReal: stagedRepoReal,
      });
      assertRegularSkillFile(stagedDir);
      return { ...item, stagedDir };
    });

    const repoDir = allocateHoldingRepoDir(holdingRoot, remote.repoName ?? "repo");
    NodeFS.renameSync(stagedRepo, repoDir);
    movedRepoDir = repoDir;

    // Another command may have written while git ran. Keep its changes.
    const latest = readStateToChange(input.stateDir);
    const managed = { ...latest.managed };
    for (const item of staged) {
      if (pathExistsOrSymlink(item.destination)) fail(alreadyAdded(item.name));
      NodeFS.renameSync(item.stagedDir, item.destination);
      committedSkills.push(item.destination);
      managed[item.name] = {
        source: "git",
        url: remote.displayUrl,
        repo: repoDir,
        child: item.child,
        ...(remote.ref === undefined ? {} : { ref: remote.ref }),
      };
    }
    writeState(input.stateDir, { ...latest, managed });
    movedRepoDir = undefined;
    for (const { name } of staged) {
      const repo = latest.managed[name]?.repo;
      if (!Object.values(managed).some((entry) => entry.repo === repo))
        removeHoldingRepo(input.stateDir, repo);
    }
    return readLibrary(input.homeDir, input.stateDir);
  } catch (error) {
    for (const destination of committedSkills) {
      NodeFS.rmSync(destination, { recursive: true, force: true });
    }
    if (movedRepoDir !== undefined) {
      NodeFS.rmSync(movedRepoDir, { recursive: true, force: true });
    }
    throw error;
  } finally {
    NodeFS.rmSync(stagedRepo, { recursive: true, force: true });
    NodeFS.rmSync(stagingRoot, { recursive: true, force: true });
  }
}
