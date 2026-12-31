/** A path that both sides of a merge, rebase, cherry-pick or stash changed, as the index keeps it. */
export interface UnmergedFile {
  readonly path: string;
  /** What this side holds: null when it deleted the file. */
  readonly ours: UnmergedSide | null;
  readonly theirs: UnmergedSide | null;
}
interface UnmergedSide {
  readonly mode: string;
  readonly oid: string;
}

/** `git ls-files --unmerged -z`: `mode oid stage<TAB>path`, once for each side that has the file. */
export function parseUnmergedFiles(records: ReadonlyArray<string>): ReadonlyArray<UnmergedFile> {
  const files = new Map<string, { ours: UnmergedSide | null; theirs: UnmergedSide | null }>();
  for (const record of records) {
    const tab = record.indexOf("\t");
    const [mode = "", oid = "", stage] = record.slice(0, tab).split(" ");
    const path = record.slice(tab + 1);
    const file = files.get(path) ?? { ours: null, theirs: null };
    if (stage === "2") file.ours = { mode, oid };
    if (stage === "3") file.theirs = { mode, oid };
    files.set(path, file);
  }
  return [...files].map(([path, sides]) => ({ path, ...sides }));
}

/** The `u XY sub m1 m2 m3 mW h1 h2 h3 path` record of `git status --porcelain=2`. */
export function parseUnmergedStatus(record: string): UnmergedFile {
  const fields = record.split(" ");
  const side = (mode: string | undefined, oid: string | undefined) =>
    mode === undefined || oid === undefined || /^0+$/.test(mode) ? null : { mode, oid };
  return {
    path: fields.slice(10).join(" "),
    ours: side(fields[4], fields[8]),
    theirs: side(fields[5], fields[9]),
  };
}

const isPlainFile = (side: UnmergedSide) => side.mode.startsWith("100");

/** What Git left in the folder where it could not write both versions into one file. */
export const versionLeftBehind = (file: UnmergedFile) => file.ours ?? file.theirs;

/** Whether two versions of a plain file exist, so that Git may have put both between markers. */
export const hasTwoPlainVersions = (file: UnmergedFile) =>
  file.ours !== null && file.theirs !== null && isPlainFile(file.ours) && isPlainFile(file.theirs);

/** Whether a file still holds both versions between conflict markers of this width. */
export function hasConflictMarkers(text: string, width: number): boolean {
  let started = false;
  for (const [marker] of text.matchAll(/^<+(?= )|^>+(?= )/gm)) {
    if (marker.length !== width && marker.length !== 7) continue;
    if (marker.startsWith("<")) started = true;
    else if (started) return true;
  }
  return false;
}

export interface OpenConflict {
  readonly path: string;
  /** Between markers in the file, on one side only, or whole: Git cannot join pictures or links. */
  readonly kind: "markers" | "one-sided" | "whole";
}

/** Why conflicts nobody has settled stop a commit. */
export function openConflictsDetail(open: ReadonlyArray<OpenConflict>): string {
  const first = open.find(({ kind }) => kind === "markers") ?? open[0]!;
  const named =
    open.length > 1
      ? `${first.path} and ${open.length - 1} more still have merge conflicts`
      : `${first.path} still has merge conflicts`;
  if (first.kind === "markers") return `${named}. Resolve them, then commit again.`;
  const why =
    first.kind === "one-sided"
      ? "one side changed the file and the other removed or renamed it"
      : "both sides changed it, and Git cannot join such a file";
  return `${named}: ${why}. Choose which version to keep, or ask the agent to, then commit again.`;
}
