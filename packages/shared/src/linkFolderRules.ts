import {
  foldLinkPathSegment,
  linkPathIsSecret,
  linkPathIsVersionControl,
} from "./linkFolderSecrets.ts";

const PROTECTED_FILES = new Set([
  "t3.json",
  "agents.md",
  "claude.md",
  "gemini.md",
  "opencode.json",
  "opencode.jsonc",
  "mcp.json",
  "system.md",
  "skill.md",
  "claude.local.md",
  "agents.override.md",
  "append_system.md",
  "lefthook.yml",
  "lefthook.yaml",
  "lefthook-local.yml",
  "lefthook-local.yaml",
  "mise.toml",
  "mise.local.toml",
]);

// These names and the command paths the owner's configuration runs are defence in depth, not a
// boundary: `package.json` scripts, build configuration and files agent instructions import stay
// writable by design, so do not extend this list case by case. Granting write access means
// trusting the linked chat as a collaborator, including files a dev server the owner runs watches.

/** Literal shell words only. Read the command as data, with no shell or expansion. */
export function linkCommandPaths(
  command: string,
): ReadonlyArray<{ readonly path: string; readonly directories: ReadonlyArray<string> }> {
  const word = /(?:[^\s'"\\;&|<>()]|'[^']*'|"(?:[^"\\]|\\[\s\S])*"|\\[\s\S])+/gu;
  const unquote = /'([^']*)'|"((?:[^"\\]|\\[\s\S])*)"|\\([\s\S])/gu;
  const references: Array<{ path: string; directories: string[] }> = [];
  const scan = (text: string, directories: string[], depth: number) => {
    if (depth > 3) return;
    let previous = "";
    for (const [token] of text.matchAll(word)) {
      const raw = token.replace(
        unquote,
        (
          _match,
          single: string | undefined,
          double: string | undefined,
          escaped: string | undefined,
        ) => single ?? double?.replace(/\\(["\\$\x60])/gu, "$1") ?? escaped ?? "",
      );
      const value = /^(?:[A-Za-z_][A-Za-z0-9_]*|--[\w-]+)=(.+)$/su.exec(raw)?.[1];
      const candidates = value === undefined ? [raw] : [raw, value];
      if (["-c", "-lc", "-Command", "eval"].includes(previous))
        scan(raw, [...directories], depth + 1);
      for (const candidate of candidates) {
        const path = candidate.replace(/^\$(?:\{PWD\}|PWD)(?=[/\\]|$)/u, ".");
        if (path && !path.startsWith("-") && !path.includes("\0")) {
          references.push({ path, directories: [...directories] });
          if (previous === "cd" && directories.length < 16) directories.push(path);
        }
      }
      previous = raw;
    }
  };
  scan(command, [], 0);
  return references;
}

/** Compare a reference and the requested or resolved path in the portable Link spelling. */
export function linkPathMatchesReference(
  target: ReadonlyArray<string>,
  reference: ReadonlyArray<string>,
  directory: boolean,
): boolean {
  return (
    (directory ? target.length >= reference.length : target.length === reference.length) &&
    reference.every(
      (segment, index) => foldLinkPathSegment(segment) === foldLinkPathSegment(target[index]!),
    )
  );
}

/** Check both requested and real path segments. Git admission is checked by the owning server. */
export function linkPathIsNeverWritable(
  segments: ReadonlyArray<string>,
  extraSecretPatterns?: ReadonlyArray<string>,
): boolean {
  return (
    segments.some((segment) => {
      const folded = foldLinkPathSegment(segment);
      return folded.startsWith(".") || PROTECTED_FILES.has(folded);
    }) ||
    linkPathIsVersionControl(segments) ||
    linkPathIsSecret(segments, extraSecretPatterns)
  );
}
