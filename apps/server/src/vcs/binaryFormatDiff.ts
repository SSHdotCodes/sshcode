import { filePreviewKind } from "@t3tools/shared/filePreview";

export const OUTPUT_TRUNCATED_MARKER = "\n\n[truncated]";

// Git searches only the first 8 KB for a NUL. PDFs with long ASCII headers can
// otherwise turn thousands of bytes of encoded data into lines of code.
export function isBinaryFormat(path: string): boolean {
  if (/\.(?:woff2?|ttf|otf|zip|7z|gz|rar|sqlite3?|docx|xlsx|pptx|odt|ods|odp|epub)$/i.test(path))
    return true;
  const kind = filePreviewKind({ name: path });
  return (
    kind === "pdf" ||
    kind === "audio" ||
    kind === "video" ||
    (kind === "image" && !/\.svg$/i.test(path))
  );
}

const pathToken = (line: string) => (line.endsWith("\t") ? line.slice(0, -1) : line);

/** Keep file metadata and Git's binary summary in display patches. Never rewrite the stored diff. */
export function collapseBinaryFormatPatches(output: string): string {
  const marker = output.endsWith(OUTPUT_TRUNCATED_MARKER) ? OUTPUT_TRUNCATED_MARKER : "";
  const patch = marker ? output.slice(0, -marker.length) : output;
  // A checkpoint can span millions of lines. Visit headers without allocating every line.
  const kept: string[] = [];
  let inHeader = false;
  let skipping = false;
  let from = 0;
  for (const match of patch.matchAll(/^diff --git |^@@|^--- ([^\n]+)\n\+\+\+ ([^\n]+)/gm)) {
    if (match[0] === "diff --git ") {
      if (skipping) {
        kept.push("\n");
        from = match.index;
      }
      inHeader = true;
      skipping = false;
      continue;
    }
    if (!inHeader) continue;
    inHeader = false;
    if (match[1] === undefined || match[2] === undefined) continue;
    const oldPath = pathToken(match[1]);
    const newPath = pathToken(match[2]);
    const file = newPath === "/dev/null" ? oldPath : newPath;
    if (!isBinaryFormat(file.replace(/^"|"$/g, ""))) continue;
    kept.push(patch.slice(from, match.index), `Binary files ${oldPath} and ${newPath} differ`);
    skipping = true;
  }
  if (kept.length === 0) return output;
  if (!skipping) kept.push(patch.slice(from));
  else if (patch.endsWith("\n")) kept.push("\n");
  return kept.join("") + marker;
}
