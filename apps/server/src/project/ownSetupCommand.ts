import { T3_PROJECT_FILE_NAME } from "@t3tools/contracts";
import { normalizeGitRemoteUrl } from "@t3tools/shared/git";
import { parseT3ProjectFile } from "@t3tools/shared/t3ProjectFile";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

/** The setup command a project file declares for new worktrees. */
export const declaredSetupScript = (contents: string) =>
  parseT3ProjectFile(contents)?.scripts?.find((script) => script.runOnWorktreeCreate === true);

/**
 * The Git setting that marks a branch, or a remote, as one that came with a pull request from
 * another repository. Checking such a pull request out sets it; deleting the branch removes it.
 */
export const OTHER_REPOSITORY_SETTING = "t3code-other-repository";

/** What Git prints, or nothing when it fails. */
type AskGit = (cwd: string, args: ReadonlyArray<string>) => Effect.Effect<string>;

const MARKS = `^(branch\\..*\\.(${OTHER_REPOSITORY_SETTING}|remote)|remote\\..*\\.(${OTHER_REPOSITORY_SETTING}|url))$`;

/** An address where Git expects the name of a remote, as `gh pr checkout` writes for a fork. */
const isAddress = (value: string) =>
  /^[a-z][a-z0-9+.-]*:\/\//iu.test(value) || /^[^/\s:@]+@[^/\s:]+:/u.test(value);

/** The main checkout of the repository a checkout belongs to, or null when Git cannot tell. */
const mainCheckout = Effect.fnUntraced(function* (checkout: string, git: AskGit) {
  const path = yield* Path.Path;
  const shared = (yield* git(checkout, [
    "rev-parse",
    "--path-format=absolute",
    "--git-common-dir",
  ])).trim();
  if (!path.isAbsolute(shared)) return null;
  return path.basename(shared) === ".git" ? path.dirname(shared) : shared;
});

/** The branches and remotes of a repository that came from another one, or null without any. */
const strangersMarks = Effect.fnUntraced(function* (repository: string, git: AskGit) {
  const branches = new Set<string>();
  const followed = new Map<string, string>();
  const remotes = new Set<string>();
  const addresses = new Set<string>();
  const settings = yield* git(repository, ["config", "--null", "--get-regexp", MARKS]);
  for (const entry of settings.split("\0")) {
    const newline = entry.indexOf("\n");
    const key = newline < 0 ? entry : entry.slice(0, newline);
    const value = newline < 0 ? "" : entry.slice(newline + 1);
    const name = key.slice(key.indexOf(".") + 1, key.lastIndexOf("."));
    if (key.startsWith("branch.")) {
      if (key.endsWith(".remote")) followed.set(name, value);
      else branches.add(name);
    } else if (key.startsWith("remote.")) {
      if (key.endsWith(".url")) addresses.add(normalizeGitRemoteUrl(value));
      else remotes.add(name);
    }
  }
  // A branch that follows an address this repository has no remote for is a fork's.
  for (const [name, remote] of followed) {
    if (isAddress(remote) && !addresses.has(normalizeGitRemoteUrl(remote))) branches.add(name);
  }
  return branches.size === 0 ? null : { branches, remotes };
});

/**
 * Whether a checkout holds a pull request from another repository: it stands on a commit that
 * only branches which came with such a pull request have. There the files a setup command runs
 * are a stranger's, whatever the words of the command are. A branch that was started on such a
 * commit is marked too, so that work on top of it stays one.
 *
 * A commit that a branch of the owner or a remote of the repository has is the owner's, as after
 * a pull request was merged or its branch was put back, and the branch on it loses its mark.
 * Where Git cannot tell, the answer is no.
 */
export const holdsStrangersPullRequest = Effect.fnUntraced(function* (input: {
  readonly checkout: string;
  /** The commit a checkout will be made from, instead of what is checked out here. */
  readonly commit?: string;
  /**
   * Where the repository's settings and branches are asked. By default the main checkout, so
   * that a stranger's checkout is only asked where its repository is and what it stands on.
   */
  readonly repository?: string;
  readonly git: AskGit;
}) {
  const main = input.repository ?? (yield* mainCheckout(input.checkout, input.git));
  if (main === null) return false;
  const marks = yield* strangersMarks(main, input.git);
  if (marks === null) return false;
  const { branches, remotes } = marks;
  const named =
    input.commit === undefined
      ? (yield* input.git(input.checkout, ["rev-parse", "--abbrev-ref", "HEAD"])).trim()
      : "";
  const branch = named === "HEAD" ? "" : named;
  const commit =
    input.commit ??
    (yield* input.git(input.checkout, [
      "rev-parse",
      "--verify",
      "--quiet",
      "HEAD^{commit}",
    ])).trim();
  if (!/^[0-9a-f]{40,64}$/u.test(commit)) return false;
  // A branch made on this commit that never moved says nothing about whose commit it is: it is
  // this checkout's own new branch, or that of a subagent started beside it.
  const madeHere = Effect.fnUntraced(function* (name: string) {
    const moves = yield* input.git(main, [
      "log",
      "--walk-reflogs",
      "--format=%H",
      "--max-count=2",
      "--end-of-options",
      `refs/heads/${name}`,
    ]);
    return moves.trim() === commit;
  });
  const holders = (yield* input.git(main, [
    "for-each-ref",
    "--format=%(objectname) %(refname)",
    `--contains=${commit}`,
    "refs/remotes",
    "refs/heads",
  ])).split("\n");
  let strangers = false;
  let owners = false;
  for (const holder of holders) {
    const [tip = "", ref = ""] = holder.split(" ");
    if (ref.startsWith("refs/remotes/")) {
      const name = ref.slice("refs/remotes/".length);
      owners = ![...remotes].some((remote) => name.startsWith(`${remote}/`));
    } else if (ref.startsWith("refs/heads/")) {
      const name = ref.slice("refs/heads/".length);
      if (branches.has(name)) strangers = true;
      else owners = tip !== commit || !(yield* madeHere(name));
    }
    if (owners) break;
  }
  const setting = `branch.${branch}.${OTHER_REPOSITORY_SETTING}`;
  if (owners) {
    // Merged, or put back to where the owner was: this branch is one of theirs again.
    if (branches.has(branch)) yield* input.git(main, ["config", "--unset", setting]);
    return false;
  }
  if (strangers && branch !== "" && !branches.has(branch))
    yield* input.git(main, ["config", setting, "true"]);
  return strangers;
});

/**
 * Whether the setup command of a checkout's own `t3.json` may run without asking. The checkout can
 * hold a stranger's pull request, so the command has to be one the owner already has: in the
 * project's own folder or in the main checkout of the repository the work comes from, which is
 * another one when a chat without a repository hands work to a folder. The default branch of
 * their origin counts too, which a folder left behind gets with the next pull. A folder where a
 * stranger's pull request is checked out counts with the branch the owner was on before it.
 */
export const isOwnSetupCommand = Effect.fnUntraced(function* (input: {
  readonly command: string;
  /** The project's own folder, never the worktree or a parent agent's checkout. */
  readonly projectRoot: string;
  /** Any checkout of the repository the work comes from. */
  readonly checkout: string;
  readonly git: AskGit;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const declares = (contents: string) => declaredSetupScript(contents)?.command === input.command;
  const has = Effect.fnUntraced(function* (folder: string) {
    const shows = Effect.fnUntraced(function* (revision: string) {
      const object = `${revision}:${T3_PROJECT_FILE_NAME}`;
      return declares(
        yield* input.git(folder, ["show", "--no-textconv", "--end-of-options", object]),
      );
    });
    const file = yield* fs
      .readFileString(path.join(folder, T3_PROJECT_FILE_NAME))
      .pipe(Effect.orElseSucceed(() => ""));
    // The project can be a folder inside its repository, whose file is at the top.
    const here = declares(file) || (yield* shows("HEAD"));
    const strangers = yield* holdsStrangersPullRequest({
      checkout: folder,
      repository: folder,
      git: input.git,
    });
    if (here && !strangers) return true;
    if (yield* shows("refs/remotes/origin/HEAD")) return true;
    if (!strangers) return false;
    const marks = yield* strangersMarks(folder, input.git);
    for (const earlier of [1, 2, 3, 4]) {
      const ref = (yield* input.git(folder, [
        "rev-parse",
        "--symbolic-full-name",
        `@{-${earlier}}`,
      ])).trim();
      if (!ref.startsWith("refs/heads/")) continue;
      if (marks?.branches.has(ref.slice("refs/heads/".length))) continue;
      return yield* shows(ref);
    }
    return false;
  });
  if (yield* has(input.projectRoot)) return true;
  const main = yield* mainCheckout(input.checkout, input.git);
  return main === null || main === input.projectRoot ? false : yield* has(main);
});
