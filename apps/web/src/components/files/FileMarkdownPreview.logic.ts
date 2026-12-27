import { resolvePathLinkTarget } from "@t3tools/shared/fileLinks";
import { githubHeadingSlug } from "@t3tools/shared/markdownLinks";

export function resolveFileMarkdownBaseDir(path: string, cwd: string): string {
  const lastSeparator = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
  // Keep the separator so a folder ending in a number cannot become a line suffix.
  return lastSeparator < 0 ? cwd : resolvePathLinkTarget(path.slice(0, lastSeparator + 1), cwd);
}

/** The source line of the heading that a link's `#fragment` names. */
export function markdownHeadingLine(contents: string, fragment: string): number | null {
  const timesSeen = new Map<string, number>();
  let fence: string | undefined;
  for (const [index, line] of contents.split("\n").entries()) {
    const fenceMark = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1];
    if (fenceMark && (fence === undefined || fenceMark.startsWith(fence))) {
      fence = fence === undefined ? fenceMark : undefined;
      continue;
    }
    const heading = fence === undefined && /^ {0,3}#{1,6}\s+(.+?)(?:\s+#+)?\s*$/.exec(line)?.[1];
    if (!heading) continue;
    const slug = githubHeadingSlug(heading.replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1"));
    const count = timesSeen.get(slug) ?? 0;
    timesSeen.set(slug, count + 1);
    if (fragment === (count === 0 ? slug : `${slug}-${count}`)) return index + 1;
  }
  return null;
}
