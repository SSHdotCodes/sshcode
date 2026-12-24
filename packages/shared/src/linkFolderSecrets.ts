/**
 * Files a linked chat may never read from a peer's folder, whatever `.gitignore` says (design
 * §8.4). Matched on every segment of both the requested and the real relative path, case-folded
 * and NFC. A pattern with several segments matches those segments in a row anywhere in the path;
 * `*` matches within one segment. Owners can add patterns per link; none of these can be removed.
 */
export const LINK_FOLDER_SECRET_PATTERNS = [
  ".env",
  ".env.*",
  "*.env",
  ".envrc*",
  ".sshcode/",
  ".t3/",
  // Owner-only snapshots even when the server uses a custom state directory.
  "link-journal/",
  "*.pem",
  "*.key",
  "*.p12",
  "*.pfx",
  "*.jks",
  "*.keystore",
  "*.kdbx",
  "*.age",
  "*.ovpn",
  "*.gpg",
  "*.asc",
  "id_rsa*",
  "id_dsa*",
  "id_ecdsa*",
  "id_ed25519*",
  "*_rsa",
  "*_dsa",
  "*_ecdsa",
  "*_ed25519",
  ".ssh/",
  ".gnupg/",
  ".aws/",
  ".azure/",
  ".gcloud/",
  ".config/gcloud/",
  ".config/gh/",
  ".docker/config.json",
  ".dockercfg",
  ".kube/",
  "kubeconfig*",
  "*.kubeconfig",
  ".netrc",
  "_netrc",
  ".npmrc",
  ".yarnrc",
  ".yarnrc.yml",
  ".pypirc",
  ".pgpass",
  ".my.cnf",
  ".git-credentials",
  ".cargo/credentials*",
  "credentials*",
  "*secret*",
  "*token*.json",
  "auth.json",
  "service-account*.json",
  "*.tfstate*",
  ".terraform/",
  ".vault-token",
  ".claude/.credentials.json",
  ".codex/auth.json",
  // Added after security review 1 of L2/L6a (deny-only additions to the §8.4 list).
  "*.env.*",
  ".env-*",
  ".env_*",
  ".dev.vars",
  ".dev.vars.*",
  "*.tfvars",
  "*.tfvars.json",
  "*.p8",
  "*.ppk",
  "*.pkcs8",
  "keystore.properties",
  ".claude.json",
  ".mcp.json",
  ".cursor/mcp.json",
  ".htpasswd",
  ".rclone.conf",
  "rclone.conf",
  "local.settings.json",
  ".s3cfg",
  ".boto",
  "*token*.yml",
  "*token*.yaml",
  "*.token",
  ".zsh_history",
  ".bash_history",
  ".psql_history",
  ".python_history",
  ".node_repl_history",
] as const;

/** Version-control internals, unreadable at any depth. */
export const LINK_VERSION_CONTROL_DIRECTORIES = [".git", ".hg", ".svn", ".jj"] as const;

/**
 * The comparison form of a path segment, used only to make deny rules match more: NFC, then
 * case-folded, repeated until it stops changing (`ẞ` → `ß` → `ss`), so folding is idempotent.
 * Never use it to decide that two paths are the same place.
 */
export const foldLinkPathSegment = (segment: string) => {
  let current = segment;
  for (let round = 0; round < 4; round += 1) {
    const next = current.normalize("NFC").toUpperCase().toLowerCase().normalize("NFC");
    if (next === current) break;
    current = next;
  }
  return current;
};

/**
 * One pattern segment split on `*`: the name must start with the first piece, end with the last,
 * and hold the middle pieces in order between them. Matched with an advancing `indexOf` cursor,
 * never a regular expression, so a long name from a peer costs time linear in its length.
 */
type SegmentMatcher = ReadonlyArray<string>;
type CompiledPattern = ReadonlyArray<SegmentMatcher>;

const segmentMatches = (pieces: SegmentMatcher, name: string) => {
  if (pieces.length === 1) return name === pieces[0];
  const first = pieces[0] ?? "";
  const last = pieces[pieces.length - 1] ?? "";
  if (name.length < first.length + last.length) return false;
  if (!name.startsWith(first) || !name.endsWith(last)) return false;
  let cursor = first.length;
  const end = name.length - last.length;
  for (let index = 1; index < pieces.length - 1; index += 1) {
    const piece = pieces[index] ?? "";
    if (piece.length === 0) continue;
    const found = name.indexOf(piece, cursor);
    if (found < 0 || found + piece.length > end) return false;
    cursor = found + piece.length;
  }
  return true;
};

const compilePattern = (pattern: string): CompiledPattern =>
  pattern
    .split("/")
    .filter((segment) => segment.length > 0)
    .map((segment) => foldLinkPathSegment(segment).split("*"));

const BUILT_IN: ReadonlyArray<CompiledPattern> = LINK_FOLDER_SECRET_PATTERNS.map(compilePattern);
const extraCache = new Map<string, CompiledPattern>();

const compiledExtra = (pattern: string) => {
  let compiled = extraCache.get(pattern);
  if (!compiled) {
    compiled = compilePattern(pattern);
    if (extraCache.size < 1024) extraCache.set(pattern, compiled);
  }
  return compiled;
};

const matchesAnywhere = (folded: ReadonlyArray<string>, pattern: CompiledPattern) => {
  if (pattern.length === 0) return false;
  for (let start = 0; start + pattern.length <= folded.length; start += 1) {
    if (pattern.every((part, offset) => segmentMatches(part, folded[start + offset] ?? "")))
      return true;
  }
  return false;
};

/** True when any segment run of the path matches a built-in or per-link secret pattern. */
export const linkPathIsSecret = (
  segments: ReadonlyArray<string>,
  extraPatterns: ReadonlyArray<string> = [],
): boolean => {
  const folded = segments.map(foldLinkPathSegment);
  return (
    BUILT_IN.some((pattern) => matchesAnywhere(folded, pattern)) ||
    extraPatterns.some((pattern) => matchesAnywhere(folded, compiledExtra(pattern)))
  );
};

const VERSION_CONTROL = new Set<string>(LINK_VERSION_CONTROL_DIRECTORIES);

/** True when any segment is a version-control directory (`.git`, `.hg`, `.svn`), any case. */
export const linkPathIsVersionControl = (segments: ReadonlyArray<string>): boolean =>
  segments.some((segment) => VERSION_CONTROL.has(foldLinkPathSegment(segment)));
