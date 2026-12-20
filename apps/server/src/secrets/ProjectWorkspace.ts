// @effect-diagnostics nodeBuiltinImport:off -- Canonical OS directory and Git registration checks at command launch.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeFS from "node:fs";
import * as NodeCrypto from "node:crypto";
import { KeyRepo, repositoryGroupingKeyOf, type RepositoryIdentity } from "@t3tools/contracts";
import * as Schema from "effect/Schema";

const isRepo = Schema.is(KeyRepo);

// Never run Git in an agent-controlled directory or trust a one-way .git pointer.
async function line(path: string) {
  const h = await NodeFSP.open(
    path,
    NodeFS.constants.O_RDONLY | NodeFS.constants.O_NOFOLLOW | NodeFS.constants.O_NONBLOCK,
  );
  try {
    const st = await h.stat();
    if (!st.isFile() || st.size > 8192) throw new Error();
    const bytes = Buffer.alloc(8193);
    const { bytesRead } = await h.read(bytes);
    const text = bytes.toString("utf8", 0, bytesRead).replace(/\r?\n$/, "");
    if (bytesRead !== st.size || !text || /[\0\r\n]/.test(text)) throw new Error();
    return text;
  } finally {
    await h.close();
  }
}

async function checkout(dir: string) {
  let parent = dir;
  while (parent !== "/") {
    const dot = NodePath.join(parent, ".git");
    const entry = await NodeFSP.lstat(dot).catch(() => null);
    if (!entry) {
      parent = NodePath.dirname(parent);
      continue;
    }
    if (entry.isDirectory()) return { path: parent, common: dot };
    if (!entry.isFile()) throw new Error();
    const record = await line(dot);
    if (!record.startsWith("gitdir: ")) throw new Error();
    const admin = await NodeFSP.realpath(NodePath.resolve(parent, record.slice(8)));
    const common = await NodeFSP.realpath(
      NodePath.resolve(admin, await line(NodePath.join(admin, "commondir"))),
    );
    if (
      NodePath.dirname(admin) !== NodePath.join(common, "worktrees") ||
      (await NodeFSP.realpath(
        NodePath.resolve(admin, await line(NodePath.join(admin, "gitdir"))),
      )) !== dot
    )
      throw new Error();
    return { path: parent, common };
  }
  throw new Error();
}

/** Resolve the actual checkout, including a linked worktree's reciprocal
 * registration. Never use a chat title, origin URL or project id as a root. */
export async function repositoryAt(folder: string): Promise<KeyRepo | undefined> {
  try {
    if (!NodePath.isAbsolute(folder)) return;
    const dir = await NodeFSP.realpath(folder);
    if (!(await NodeFSP.stat(dir)).isDirectory()) return;
    const { common } = await checkout(dir);
    if (NodePath.basename(common) !== ".git" || (await NodeFSP.realpath(common)) !== common) return;
    const root = NodePath.dirname(common);
    const repo = { root, name: NodePath.basename(root) };
    if (!isRepo(repo) || root === "/") return;
    const head = await line(NodePath.join(common, "HEAD"));
    if (!/^(?:ref: refs\/[^\s]+|[a-f0-9]{40}|[a-f0-9]{64})$/.test(head)) return;
    for (const folder of ["objects", "refs"])
      if (!(await NodeFSP.lstat(NodePath.join(common, folder))).isDirectory()) return;
    return repo;
  } catch {
    return;
  }
}

export async function repoIdentity(repo: KeyRepo, identity?: RepositoryIdentity | null) {
  if (!identity?.rootPath || !(identity.origin || identity.provider)) return;
  const verified = await repositoryAt(identity.rootPath);
  if (verified?.root !== repo.root) return;
  return NodeCrypto.createHash("sha256").update(repositoryGroupingKeyOf(identity)).digest("hex");
}
