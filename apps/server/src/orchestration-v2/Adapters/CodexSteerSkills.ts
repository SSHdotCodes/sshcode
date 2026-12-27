// @effect-diagnostics nodeBuiltinImport:off -- Skill reads need realpath, O_NOFOLLOW and O_NONBLOCK from Node's fs.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

const MAX_REPO_ANCESTOR_HOPS = 64;
// eslint-disable-next-line no-control-regex -- Control characters and tag brackets must not enter <path>.
const UNSAFE_SKILL_PATH = /[\x00-\x1f\x7f<>]/u;

const isInside = (root: string, candidate: string) => {
  const relative = NodePath.relative(root, candidate);
  return (
    relative !== "" &&
    relative !== ".." &&
    !relative.startsWith(`..${NodePath.sep}`) &&
    !NodePath.isAbsolute(relative)
  );
};

const exists = (target: string) =>
  NodeFS.promises.lstat(target).then(
    () => true,
    () => false,
  );

const realDirectory = async (dir: string) => {
  try {
    const real = await NodeFS.promises.realpath(dir);
    return (await NodeFS.promises.stat(real)).isDirectory() ? real : undefined;
  } catch {
    return undefined;
  }
};

/** The repository `cwd` is in, or `cwd` itself outside one. */
async function projectRoot(cwd: string): Promise<string> {
  const start = await NodeFS.promises.realpath(cwd).catch(() => NodePath.resolve(cwd));
  let current = start;
  for (let hop = 0; hop < MAX_REPO_ANCESTOR_HOPS; hop++) {
    if (await exists(NodePath.join(current, ".git"))) return current;
    const parent = NodePath.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return start;
}

/**
 * Real folders a skill that comes with a project may be read from: the project, and the skill
 * folders of the person and of the computer, which a project's own link may name.
 */
export async function projectSkillRoots(input: {
  readonly cwd: string | null;
  readonly codexHome: string | undefined;
  readonly homeDir: string;
  readonly platform: NodeJS.Platform;
  readonly environment: NodeJS.ProcessEnv;
}): Promise<ReadonlyArray<string>> {
  const programData = Object.entries(input.environment).find(
    ([key]) => key.toLowerCase() === "programdata",
  )?.[1];
  const candidates = [
    input.cwd === null ? undefined : await projectRoot(input.cwd),
    input.codexHome && NodePath.join(input.codexHome, "skills"),
    NodePath.join(input.homeDir, ".agents", "skills"),
    NodePath.join(input.homeDir, ".codex", "skills"),
    input.platform === "win32"
      ? programData && NodePath.join(programData.trim(), "codex", "skills")
      : "/etc/codex/skills",
  ].filter((dir): dir is string => !!dir && NodePath.isAbsolute(dir));
  const roots = await Promise.all(candidates.map(realDirectory));
  return [...new Set(roots.filter((dir) => dir !== undefined))];
}

export type SteerSkill =
  | { readonly kind: "contents"; readonly contents: string; readonly bytes: number }
  | { readonly kind: "too-large" };

/**
 * Reads the `SKILL.md` the running Codex named. Codex tells whose skill it is: the person's own
 * and a plugin's may be linked from anywhere, one that comes with a project (`repo`) must really
 * lie in `projectRoots`, so a cloned project's link can't bring another file into the chat.
 */
export async function readSteerSkill(
  skill: { readonly path: string; readonly scope: string },
  projectRoots: ReadonlyArray<string>,
  maxBytes: number,
): Promise<SteerSkill | undefined> {
  if (
    !NodePath.isAbsolute(skill.path) ||
    UNSAFE_SKILL_PATH.test(skill.path) ||
    NodePath.basename(skill.path).toLowerCase() !== "skill.md"
  )
    return undefined;
  let handle: NodeFS.promises.FileHandle | undefined;
  try {
    const realPath = await NodeFS.promises.realpath(skill.path);
    if (
      skill.scope === "repo" &&
      (NodePath.basename(realPath).toLowerCase() !== "skill.md" ||
        !projectRoots.some((root) => isInside(root, realPath)))
    )
      return undefined;
    // The path is resolved, so a link here was put in its place since; a pipe must not block.
    handle = await NodeFS.promises.open(
      realPath,
      NodeFS.constants.O_RDONLY |
        (NodeFS.constants.O_NOFOLLOW ?? 0) |
        (NodeFS.constants.O_NONBLOCK ?? 0),
    );
    const stat = await handle.stat();
    if (!stat.isFile()) return undefined;
    if (stat.size > maxBytes) return { kind: "too-large" };
    // One byte more than allowed shows a file that grew since.
    const buffer = Buffer.allocUnsafe(maxBytes + 1);
    let bytes = 0;
    while (bytes < buffer.length) {
      const { bytesRead } = await handle.read(buffer, bytes, buffer.length - bytes, bytes);
      if (bytesRead === 0) break;
      bytes += bytesRead;
    }
    if (bytes === 0) return undefined;
    if (bytes > maxBytes) return { kind: "too-large" };
    return { kind: "contents", contents: buffer.toString("utf8", 0, bytes), bytes };
  } catch {
    return undefined;
  } finally {
    await handle?.close().catch(() => undefined);
  }
}
