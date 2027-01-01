import {
  isWindowsAbsolutePath,
  stripSlashPrefixedWindowsDrive,
  workspaceRelativeFilePath,
} from "./path.ts";
import {
  type FilePathPosition,
  formatFilePathPosition,
  parseFileUrlHref,
  resolvePathLinkTarget,
  splitFilePathPosition,
} from "./fileLinks.ts";

const RELATIVE_PATH_PREFIX_PATTERN = /^(~\/|\.{1,2}\/)/;

const RELATIVE_FILE_PATH_PATTERN =
  /^(?:[A-Za-z0-9._-]+(?: +[A-Za-z0-9._-]+)*\/)+[A-Za-z0-9._-]+(?: +[A-Za-z0-9._-]+)*(?::\d+){0,2}$/;

const RELATIVE_FILE_NAME_PATTERN =
  /^[A-Za-z0-9._-]+(?: +[A-Za-z0-9._-]+)*\.[A-Za-z0-9_-]+(?::\d+){0,2}$/;

// A link names its file on purpose, so any name in a folder counts: `app/(auth)/[id]/page.tsx`,
// `src/routes/+page.svelte`, `docs/übung/a.md`, `src/components/`. Without a folder it needs an
// extension, and `me@example.com` stays an address.
const LINKED_SEGMENT = String.raw`[^\s\p{Cc}/\\:*"<>|{}]+(?: +[^\s\p{Cc}/\\:*"<>|{}]+)*`;
const LINKED_FILE_PATH_PATTERN = new RegExp(
  `^(?:${LINKED_SEGMENT}/)+(?:${LINKED_SEGMENT}(?::\\d+){0,2})?$`,
  "u",
);
const LINKED_FILE_NAME_PATTERN = new RegExp(
  String.raw`^(?!.*@)${LINKED_SEGMENT}\.[A-Za-z0-9_-]+$`,
  "u",
);

// Inline code can as well be a flag, a variable or an import (`--out=dist/a.js`, `$HOME/.zshrc`,
// `@/ui/button.tsx`), so beyond plain names only the forms routers use count, and those starting
// with `@` or `$` not as the first folder.
const ROUTE_WORD = String.raw`[\p{L}\p{M}\p{N}._+-]`;
// One piece of a name. Only the pattern below repeats it: a repeat within a repeat takes twice as
// long with each letter of a path that does not match.
const ROUTE_PIECE = String.raw`${ROUTE_WORD}|\(${ROUTE_WORD}+\)|\[{1,2}${ROUTE_WORD}+\]{1,2}`;
const INLINE_ROUTE_PATH_PATTERN = new RegExp(
  String.raw`^(?!-)(?:${ROUTE_PIECE})+(?:/@?(?:${ROUTE_PIECE}|\$)+)+(?::\d+){0,2}$`,
  "u",
);

const EXTERNAL_SCHEME_PATTERN = /^([A-Za-z][A-Za-z0-9+.-]*):(.*)$/;

const POSITION_SUFFIX_PATTERN = /:\d+(?::\d+)?$/;

const POSITION_ONLY_PATTERN = /^\d+(?::\d+)?$/;

/** Leaves `a.ts:12` of `a.ts:12-20`: a range names the same file as its first line. */
function withoutRangeEnd(path: string): string {
  return path.replace(/(:\d+(?::\d+)?)[-–]\d+(?::\d+)?$/, "$1");
}

const INLINE_CODE_WHITESPACE_PATTERN = /\s/;

// Names with spaces can resemble commands. Leave flags and paths through bin alone.
// An absolute POSIX path with spaces only in the last segment needs a user root.
const SPACED_ABSOLUTE_PATH_ROOT_PATTERN = /^(?:\/|~\/|[A-Za-z]:[\\/]|\\\\)/;
const SPACED_PATH_BODY_PATTERN =
  /^(?:[\p{L}\p{M}\p{N}._$+@()[\]-]+(?: (?!-+\p{L})[\p{L}\p{M}\p{N}._$+@()[\]-]+)*(?:[\\/]|$))+$/u;

function isSpacedFilePath(text: string): boolean {
  const root = SPACED_ABSOLUTE_PATH_ROOT_PATTERN.exec(text)?.[0] ?? "";
  if (!root && !POSITION_SUFFIX_PATTERN.test(text)) return false;
  const body = text.slice(root.length).replace(POSITION_SUFFIX_PATTERN, "");
  if (!SPACED_PATH_BODY_PATTERN.test(body)) return false;
  const firstSpace = body.indexOf(" ");
  // A filename followed by another word, or a local program followed
  // by another path, is usually a command. Keep "./src/test file.ts:12".
  if (/\.[a-zA-Z0-9]+ /.test(body)) return false;
  if (!root && /^node_modules[\\/]/.test(body)) return false;
  const foldersBeforeSpace = body.slice(0, firstSpace).split(PATH_SEPARATOR_PATTERN).slice(0, -1);
  // For a relative path insist on a folder before the space and an explicit
  // line number, as in src/a b/file.ts:12. Leave "read src/a.ts:12" alone.
  if (!root && foldersBeforeSpace.length === 0) return false;
  if (foldersBeforeSpace.some((folder) => folder === "bin" || folder === "sbin")) return false;
  const spaceInFolder = PATH_SEPARATOR_PATTERN.test(body.slice(firstSpace));
  if (spaceInFolder && /^\.{1,2}[\\/]/.test(body)) return false;
  if (root === "\\\\" && foldersBeforeSpace.length < (spaceInFolder ? 1 : 2)) return false;
  if (!spaceInFolder && root === "/" && !/^(?:Users|home)[\\/]/.test(body)) return false;
  if (PATH_SEPARATOR_PATTERN.test(body.at(-1) ?? "")) return true;
  const basename = body.split(PATH_SEPARATOR_PATTERN).at(-1) ?? "";
  return FILE_EXTENSION_PATTERN.test(basename) || EXTENSIONLESS_FILE_NAMES.has(basename);
}

const PATH_SEPARATOR_PATTERN = /[\\/]/;

const FILE_EXTENSION_PATTERN = /\.[A-Za-z0-9_-]+$/;
// A final dot between digits marks a version or model id (`glm-5.3`,
// `Qwen2.5-Coder`), not an extension. `ls.1` and `libfoo.so.1` stay files.
const VERSION_SUFFIX_PATTERN = /\d\.\d[^.]*$/;
const NUMERIC_DOTTED_PATTERN = /^\d+(?:\.\d+)+$/;

// Standard OS and dev-container roots; deliberately excludes app-route-ish
// prefixes like /app/ or /chat/ so SPA routes never read as files.
const POSIX_FILE_ROOT_PREFIXES = [
  "/Users/",
  "/home/",
  "/tmp/",
  "/var/",
  "/etc/",
  "/opt/",
  "/mnt/",
  "/Volumes/",
  "/private/",
  "/root/",
  "/usr/",
  "/bin/",
  "/sbin/",
  "/lib/",
  "/lib64/",
  "/srv/",
  "/dev/",
  "/proc/",
  "/sys/",
  "/run/",
  "/boot/",
  "/media/",
  "/workspace/",
  "/workspaces/",
] as const;

// `Name:digits` also matches `error:1`, `port:3000`, and `TODO:12`.
const EXTENSIONLESS_FILE_NAMES = new Set([
  "Makefile",
  "makefile",
  "GNUmakefile",
  "Dockerfile",
  "Containerfile",
  "Justfile",
  "justfile",
  "Rakefile",
  "Gemfile",
  "Procfile",
  "Brewfile",
  "Caddyfile",
  "Vagrantfile",
  "Jenkinsfile",
  "Podfile",
  "Fastfile",
  "BUILD",
  "WORKSPACE",
  "LICENSE",
  "LICENCE",
  "COPYING",
  "NOTICE",
  "AUTHORS",
  "CONTRIBUTORS",
  "CHANGELOG",
  "README",
  "CODEOWNERS",
]);

const SINGLE_LABEL_HOSTNAMES = new Set(["localhost"]);

// These allowlists avoid classifying dotted directories such as `conf.d/`
// or filenames such as `Makefile.in:12` as hosts.
const GENERIC_HOSTNAME_TLDS = new Set([
  "com",
  "net",
  "org",
  "io",
  "dev",
  "app",
  "ai",
  "co",
  "edu",
  "gov",
  "mil",
  "info",
  "biz",
  "xyz",
  "me",
  "tv",
  "cc",
  "gg",
  "chat",
  "cloud",
  "site",
  "online",
  "tech",
  "store",
  "link",
]);

// Country codes also name file extensions. A :line suffix makes `.pl`
// and `.pt` files more likely than hostnames.
const COUNTRY_HOSTNAME_TLDS = new Set([
  "uk",
  "de",
  "fr",
  "nl",
  "se",
  "no",
  "fi",
  "dk",
  "pl",
  "ch",
  "at",
  "be",
  "es",
  "it",
  "pt",
  "eu",
  "us",
  "ca",
  "au",
  "nz",
  "jp",
  "kr",
  "cn",
  "br",
  "ru",
  "mx",
  "ie",
  "cz",
  "tr",
  "sg",
  "hk",
]);

function looksLikeHostname(segment: string, hasPosition: boolean): boolean {
  if (segment.startsWith(".")) return false;
  const lowered = segment.toLowerCase();
  if (SINGLE_LABEL_HOSTNAMES.has(lowered)) return true;
  if (NUMERIC_DOTTED_PATTERN.test(segment)) return true;
  const labels = lowered.split(".");
  const lastLabel = labels.at(-1);
  if (labels.length < 2 || lastLabel === undefined) return false;
  if (GENERIC_HOSTNAME_TLDS.has(lastLabel)) return true;
  return !hasPosition && COUNTRY_HOSTNAME_TLDS.has(lastLabel);
}

// Sentences need more evidence than explicit Markdown links. In particular,
// a service name and port can look exactly like a file and line.
const SOURCE_EXTENSIONS = new Set(
  (
    "js jsx ts tsx mjs mts cjs cts vue svelte astro css sass scss less html htm xml svg " +
    "md mdx markdown rst txt json jsonc jsonl yaml yml toml ini conf cfg env sql graphql gql proto " +
    "py pyi pyw ipynb rb php go rs c h cpp hpp cxx hxx cc hh cs fs fsx m mm swift java kt kts " +
    "gradle scala groovy dart lua pl r jl ex exs erl hrl hs clj cljs cljc zig nim wasm wat asm " +
    "sh bash zsh fish ps1 bat cmd lock diff patch log tf tex sol " +
    "csv tsv plist entitlements pbxproj xcconfig strings storyboard csproj sln prisma tfvars nix mk " +
    "cmake properties hbs ejs pug njk liquid tmpl cu cuh cl metal glsl vert frag wgsl hlsl mli ml " +
    "elm f90 bzl vb"
  ).split(" "),
);

function knownLocationFile(path: string) {
  const extension = path.slice(path.lastIndexOf(".") + 1).toLowerCase();
  return SOURCE_EXTENSIONS.has(extension) && !/(?:^|[\\/])node\.js$/i.test(path);
}

// Consume quoted phrases as a unit, so a rejected command or ambiguous
// path never gets a second chance to link just its last word.
const LOCATION_TOKEN =
  /`{3}[\s\S]*?(?:`{3}|$)|~{3}[\s\S]*?(?:~{3}|$)|(?:^|[\s(*（「『、。，：；！？])(?:(["'`])([^"'\n`]+)\1|((?:[\w./~-]|\[[\w.+-]+\]|\[\[[\w.+-]+\]\])+:\d+(?::\d+)?(?:[-–]\d+(?::\d+)?)?))(?=$|[\s*),;!?）」』、。，：；！？]|[.:](?=\s|$))/gu;

// Recognize code and escapes before cell boundaries. A line break stops
// quotes at the edge of a cell while preserving every source offset.
const TABLE_TOKEN =
  /`{3}[\s\S]*?(?:`{3}|$)|~{3}[\s\S]*?(?:~{3}|$)|\\[\\`|]|(`{1,2})(?!`)[^\n]*?(?<!`)\1(?!`)|\|/g;

function separateTableCells(text: string) {
  return text.replace(TABLE_TOKEN, (token) => {
    if (token === "|") return "\n";
    if (!token.startsWith("`") || !token.includes("|")) return token;
    // A code example with a pipe can itself contain quotes and file names.
    // Keep its backticks so adjacent text cannot become part of a path.
    return "`" + " ".repeat(token.length - 2) + "`";
  });
}

/** Exact offsets in the supplied text, excluding surrounding quotes or backticks. */
export function findFileLocations(text: string, inTableCell = false) {
  const locations: { path: string; start: number; end: number }[] = [];
  if (!text.includes("/") || !text.includes(":")) return locations;
  const cells = !inTableCell && text.includes("|") ? separateTableCells(text) : text;
  let previousEnd = 0;
  for (const match of cells.matchAll(LOCATION_TOKEN)) {
    const path = match[2] ?? match[3];
    const end = match.index + match[0].length - (match[1] ? 1 : 0);
    const before = previousEnd;
    previousEnd = match.index + match[0].length;
    if (!path?.includes("/")) continue;
    const start = end - path.length;
    const { path: file, line } = splitFilePathPosition(path);
    if (!line || !knownLocationFile(file)) continue;
    if (!match[1]) {
      // A space in an unquoted folder or command makes the start uncertain.
      const prefix =
        cells
          .slice(before, start)
          .split(/[\n,;:!?，。]/)
          .at(-1) ?? "";
      const precedingWord = prefix.trimEnd().split(/\s+/).at(-1) ?? "";
      if (
        precedingWord.includes("/") ||
        /(?:^|\s)(?:[~/]|\.{1,2}\/|node_modules\/|-+\w)/.test(prefix) ||
        /^\s+-+\w/.test(text.slice(end))
      )
        continue;
    }
    if (inlineCodeFilePathCandidate(path)) locations.push({ path, start, end });
  }
  return locations;
}

/**
 * Picks path-shaped inline code for the client's markdown file-link resolver.
 * It does not resolve paths or turn plain prose and fenced code into links.
 */
export function inlineCodeFilePathCandidate(codeText: string): string | null {
  const trimmed = codeText.trim();
  if (trimmed.length === 0 || trimmed.includes("`") || /[<>]/.test(trimmed)) return null;
  if (INLINE_CODE_WHITESPACE_PATTERN.test(trimmed) && !isSpacedFilePath(withoutRangeEnd(trimmed))) {
    return null;
  }

  // Normalizing an escape such as \.ts would turn it into an absolute path. Keep UNC paths.
  if (trimmed[0] === "\\" && trimmed[1] !== "\\") return null;
  const authored = isWindowsAbsolutePath(trimmed) ? trimmed : trimmed.replaceAll("\\", "/");
  const candidate = withoutRangeEnd(authored);
  const hasPosition = POSITION_SUFFIX_PATTERN.test(candidate);
  if (!hasPosition && !PATH_SEPARATOR_PATTERN.test(candidate)) return null;

  if (hasPosition && PATH_SEPARATOR_PATTERN.test(candidate)) {
    const { path: file, line } = splitFilePathPosition(candidate);
    if (!line || (FILE_EXTENSION_PATTERN.test(file) && !knownLocationFile(file))) return null;
  }

  const hasExplicitPathShape =
    RELATIVE_PATH_PREFIX_PATTERN.test(candidate) ||
    candidate.startsWith("/") ||
    isWindowsAbsolutePath(candidate);
  if (!hasExplicitPathShape) {
    const withoutPosition = candidate.replace(POSITION_SUFFIX_PATTERN, "");
    const firstSegment = withoutPosition.split("/")[0] ?? withoutPosition;
    if (looksLikeHostname(firstSegment, hasPosition)) return null;
    const basename =
      withoutPosition
        .replace(/[/\\]+$/, "")
        .split(/[\\/]/)
        .at(-1) ?? "";
    if (VERSION_SUFFIX_PATTERN.test(basename)) return null;
    if (!hasPosition && !FILE_EXTENSION_PATTERN.test(basename)) return null;
    if (!parsePlainFileLink(candidate) && !INLINE_ROUTE_PATH_PATTERN.test(candidate)) return null;
  }
  return authored;
}

// Marks no address holds as typed: full-width and Arabic punctuation, brackets, quotes, dashes,
// arrows and the lines a terminal draws. `–` and `’` stand in some page names, so those end one
// only at its end.
const AFTER_BARE_URL =
  /[\u060c\u061b\u061f\u06d4\u3000-\u3003\u3008-\u301b\uff01\uff08\uff09\uff0c\uff1a\uff1b\uff1f\uff5b\uff5d“”„«»‹›—→⇒\u2500-\u257f]|[‘’](?!\p{L}{2})|[–…]+$/u;
// Digits in a host such as `[::1]` or in a password before `@` are no port.
const AFTER_PORT = /^https?:\/\/(?:\[[^\]/?#]*\]|[^[/?#])*?:\d+(?=[^\d/?#])(?![^/?#]*@)/iu;

/**
 * How much of a run of text without spaces, which starts with a web address, is that address:
 * writers put quotes, dashes and Chinese or Japanese text right behind one.
 */
export function bareUrlLength(run: string): number {
  const port = AFTER_PORT.exec(run)?.[0].length ?? run.length;
  const mark = AFTER_BARE_URL.exec(run)?.index ?? run.length;
  return Math.min(port, mark);
}

const URL_CHAR = String.raw`[^\s\x60{}<>|\\^"'$*]`;
const SCHEMED_INLINE_CODE_URL = new RegExp(`^https?://${URL_CHAR}+$`, "iu");
// Lowercase only: `Xcode.app/Contents` and `README.md` stay code.
const BARE_INLINE_CODE_URL = new RegExp(`^((?:[a-z0-9-]+\\.)+[a-z]{2,})(/${URL_CHAR}*)?$`, "u");

/**
 * The web address URL-shaped inline code names (`https://…`, `x.com/user/status/1`),
 * or null. A bare host needs a path or `www.` so `main.cc` and `node.js` stay code.
 */
export function inlineCodeUrlHref(codeText: string): string | null {
  const trimmed = codeText.trim();
  if (trimmed.length > 2048) return null;
  if (SCHEMED_INLINE_CODE_URL.test(trimmed)) return trimmed;
  const bare = BARE_INLINE_CODE_URL.exec(trimmed);
  const host = bare?.[1];
  if (host === undefined || !looksLikeHostname(host, false)) return null;
  const hasPath = /[^/]/u.test(bare?.[2] ?? "");
  return hasPath || host.startsWith("www.") ? `https://${trimmed}` : null;
}

/**
 * Links URL-shaped inline code outside fenced code, for renderers that only
 * link real markdown links. Code already inside link text stays as written.
 */
export function linkInlineCodeUrls(markdown: string): string {
  if (!markdown.includes("`")) return markdown;
  const segments = markdown.split(FENCED_CODE_SEGMENT_PATTERN);
  for (let index = 0; index < segments.length; index += 2) {
    const segment = segments[index] ?? "";
    segments[index] = segment.replace(
      INLINE_CODE_SPAN_PATTERN,
      (span: string, content: string, offset: number) => {
        if (segment[offset - 1] === "`" || segment[offset + span.length] === "`") return span;
        const lineStart = segment.lastIndexOf("\n", offset) + 1;
        const before = segment.slice(lineStart, offset);
        if (before.lastIndexOf("[") > before.lastIndexOf("]")) return span;
        const href = inlineCodeUrlHref(content);
        if (href === null) return span;
        return `[${span}](${href.replaceAll("(", "%28").replaceAll(")", "%29")})`;
      },
    );
  }
  return segments.join("");
}

export function safeDecodeURIComponent(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

export function normalizeMarkdownLinkDestination(value: string): string {
  const trimmed = value.trim();
  return trimmed.startsWith("<") && trimmed.endsWith(">") ? trimmed.slice(1, -1) : trimmed;
}

export function splitMarkdownLinkSearchAndHash(value: string): {
  readonly path: string;
  readonly hash: string;
} {
  const hashIndex = value.indexOf("#");
  const pathWithSearch = hashIndex >= 0 ? value.slice(0, hashIndex) : value;
  const hash = hashIndex >= 0 ? value.slice(hashIndex) : "";
  const queryIndex = pathWithSearch.indexOf("?");
  return {
    path: queryIndex >= 0 ? pathWithSearch.slice(0, queryIndex) : pathWithSearch,
    hash,
  };
}

/** Keeps filename and destination-path labels compact without discarding prose. */
export function isMarkdownFileLinkLabel(label: string, href: string): boolean {
  const destination = parseMarkdownFileLink(href);
  if (!destination) return false;
  const normalize = (path: string) =>
    path.replaceAll("\\", "/").replace(/^\.\//, "").replace(/\/+$/, "");
  const trimmed = label.trim();
  const isWindowsDestination = isWindowsAbsolutePath(destination.path);
  const destinationPath = isWindowsDestination
    ? normalize(destination.path).toLowerCase()
    : normalize(destination.path);
  const matchesLabelPosition = (labelPosition: FilePathPosition): boolean => {
    if (
      (labelPosition.line !== undefined && labelPosition.line !== destination.line) ||
      (labelPosition.column !== undefined && labelPosition.column !== destination.column)
    ) {
      return false;
    }
    let labelPath = normalize(labelPosition.path);
    if (labelPath.length === 0) return true;
    if (isWindowsDestination) {
      labelPath = labelPath.toLowerCase();
    }
    return destinationPath === labelPath || destinationPath.endsWith(`/${labelPath}`);
  };
  const hashIndex = trimmed.lastIndexOf("#");
  if (hashIndex >= 0) {
    const path = trimmed.slice(0, hashIndex);
    const anchored = splitFilePathPosition(path, trimmed.slice(hashIndex));
    // A `:line` suffix before the hash wins in splitFilePathPosition; only a position from the anchor counts here.
    if (anchored.line !== undefined && anchored.path === path && matchesLabelPosition(anchored)) {
      return true;
    }
  }
  return matchesLabelPosition(splitFilePathPosition(trimmed));
}

export function isRelativeFilePath(path: string): boolean {
  return (
    RELATIVE_PATH_PREFIX_PATTERN.test(path) ||
    (!path.startsWith("/") && !isWindowsAbsolutePath(path))
  );
}

function looksLikePosixFilesystemPath(path: string): boolean {
  if (!path.startsWith("/")) return false;
  if (POSIX_FILE_ROOT_PREFIXES.some((prefix) => path.startsWith(prefix))) return true;
  if (POSITION_SUFFIX_PATTERN.test(path)) return true;
  const basename = path.slice(path.lastIndexOf("/") + 1);
  return EXTENSIONLESS_FILE_NAMES.has(basename) || FILE_EXTENSION_PATTERN.test(basename);
}

/**
 * Decides whether a decoded link destination is a file path rather than a route
 * or prose. Only a `:line` suffix the author wrote counts as evidence; a `#L`
 * anchor never turns `/chat/settings` into a file.
 */
function looksLikeFilePath(path: string, authoredPath: string): boolean {
  if (isWindowsAbsolutePath(path) || RELATIVE_PATH_PREFIX_PATTERN.test(path)) return true;
  if (path.startsWith("/")) return looksLikePosixFilesystemPath(authoredPath);
  if (EXTENSIONLESS_FILE_NAMES.has(path)) return true;
  return RELATIVE_FILE_PATH_PATTERN.test(authoredPath) || RELATIVE_FILE_NAME_PATTERN.test(path);
}

function hasExternalScheme(path: string): boolean {
  if (isWindowsAbsolutePath(path)) return false;
  const match = path.match(EXTERNAL_SCHEME_PATTERN);
  if (!match) return false;
  const rest = match[2] ?? "";
  if (rest.startsWith("//")) return true;
  return !POSITION_ONLY_PATTERN.test(rest);
}

// In odd/hash#file.txt, odd/build#2.ts:7, odd/a#b#c.txt, and c#/program.cs
// the extension comes after the delimiter. Keep those path characters literal,
// leaving any later #L anchor, :line suffix, or query to the URL parser.
function protectFileNameDelimiter(href: string) {
  const value = normalizeMarkdownLinkDestination(href);
  const index = value.search(/[?#]/);
  if (index <= 0) return value;
  const prefix = value.slice(0, index);
  if (hasExternalScheme(prefix) || isWindowsAbsolutePath(prefix)) return value;
  // Root-relative app routes (/app#/files/index.html, /docs/api#next.js, /search?index.html)
  // are never local files unless rooted under a standard OS filesystem prefix.
  if (prefix.startsWith("/") && !POSIX_FILE_ROOT_PREFIXES.some((root) => prefix.startsWith(root)))
    return value;
  const name = safeDecodeURIComponent(prefix.slice(prefix.lastIndexOf("/") + 1));
  if (!name || FILE_EXTENSION_PATTERN.test(name) || EXTENSIONLESS_FILE_NAMES.has(name))
    return value;
  const rest = value.slice(index);
  const match = /^([^\\=&]*?\.[a-zA-Z0-9_-]+)(?=$|[?#]|:\d+(?::\d+)?(?:$|[?#]))/.exec(rest);
  if (!match) return value;
  const candidate = match[1]!;
  // Never absorb an embedded URL (guide#https://example.com) or a version anchor (release#v1.2).
  if (candidate.includes("://")) return value;
  const finalSegment = candidate.slice(candidate.lastIndexOf("/") + 1);
  if (VERSION_SUFFIX_PATTERN.test(finalSegment)) return value;
  const protectedPath = candidate.replaceAll("#", "%23").replaceAll("?", "%3F");
  return prefix + protectedPath + rest.slice(candidate.length);
}

/** The file a link's destination names, with its line. Null for web addresses, routes and prose. */
export function parseMarkdownFileLink(href: string): FilePathPosition | null {
  return parseFileLink(
    protectFileNameDelimiter(href),
    (path, authoredPath) =>
      looksLikeFilePath(path, authoredPath) ||
      (!path.startsWith("/") &&
        (LINKED_FILE_PATH_PATTERN.test(authoredPath) || LINKED_FILE_NAME_PATTERN.test(path))),
  );
}

/** Only the destinations that builds before app/(auth)/page.tsx was a link read as files too. */
export function parsePlainFileLink(href: string): FilePathPosition | null {
  return parseFileLink(href, looksLikeFilePath);
}

function parseFileLink(
  href: string,
  looksLikeFile: (path: string, authoredPath: string) => boolean,
): FilePathPosition | null {
  const normalized = normalizeMarkdownLinkDestination(href);
  if (normalized.length === 0 || normalized.startsWith("#") || normalized.startsWith("//")) {
    return null;
  }

  const source =
    (/^(?:file|sandbox):/i.test(normalized) ? parseFileUrlHref(normalized) : null) ??
    splitMarkdownLinkSearchAndHash(normalized);
  // A percent-encoded drive colon (`/c%3A/`) only becomes strippable once decoded.
  const path = stripSlashPrefixedWindowsDrive(safeDecodeURIComponent(source.path.trim()));
  const hash = safeDecodeURIComponent(source.hash.trim());
  const start = withoutRangeEnd(path);
  if (path.length === 0 || hasExternalScheme(start)) return null;

  const position = splitFilePathPosition(path, hash);
  return looksLikeFile(position.path, start) ? position : null;
}

/** The end of the range a link names, which the path that opens leaves out. */
export function fileLinkRange(href: string): { readonly endLine?: number } {
  const endLine = parseMarkdownFileLink(href)?.endLine;
  return endLine === undefined ? {} : { endLine };
}

const FENCED_CODE_SEGMENT_PATTERN = /(```[\s\S]*?(?:```|$))/;

const INLINE_CODE_SPAN_PATTERN = /`([^`\n]+)`/g;

const BACKTICK_RUN_PATTERN = /`+/g;

export function extractInlineCodeSpans(text: string): string[] {
  const spans: string[] = [];
  const segments = text.split(FENCED_CODE_SEGMENT_PATTERN);
  for (let index = 0; index < segments.length; index += 2) {
    const segment = segments[index] ?? "";
    if (!segment.includes("`")) continue;
    for (const line of segment.split("\n")) {
      const runs = line.includes("`") ? [...line.matchAll(BACKTICK_RUN_PATTERN)] : [];
      if (runs.length < 2) continue;
      const runsByLength = new Map<number, number[]>();
      for (const [i, run] of runs.entries()) {
        const indexes = runsByLength.get(run[0].length);
        if (indexes) indexes.push(i);
        else runsByLength.set(run[0].length, [i]);
      }
      const cursorByLength = new Map<number, number>();
      let textStart = 0;
      for (let i = 0; i < runs.length; i += 1) {
        const run = runs[i]!;
        let backslashes = 0;
        while (run.index - backslashes > textStart && line[run.index - backslashes - 1] === "\\") {
          backslashes += 1;
        }
        // An escaped backtick is literal outside code spans; only closers keep backslashes literal.
        const length = run[0].length - (backslashes % 2);
        const candidates = runsByLength.get(length) ?? [];
        let cursor = cursorByLength.get(length) ?? 0;
        while (cursor < candidates.length && candidates[cursor]! <= i) cursor += 1;
        cursorByLength.set(length, cursor);
        const close = candidates[cursor];
        if (length === 0 || close === undefined) continue;
        const span = line.slice(run.index + run[0].length, runs[close]!.index).trim();
        if (span) spans.push(span);
        i = close;
        textStart = runs[close]!.index + runs[close]![0].length;
      }
    }
  }
  return spans;
}

const ABBREVIATED_PATH_PATTERN = /^(?:…|\.\.\.)[\\/](.+)$/;

function isFullInlineCodePath(path: string): boolean {
  return (
    (path.startsWith("/") || path.startsWith("~/") || isWindowsAbsolutePath(path)) &&
    inlineCodeFilePathCandidate(path) !== null
  );
}

function expandAbbreviatedPath(fullPath: string, rest: string): string {
  const separator = fullPath.includes("/") ? "/" : "\\";
  const directories = fullPath.split(/[\\/]/).slice(0, -1);
  const restSegments = rest.split(/[\\/]/);
  // `…/final/b.mp4` after `~/promo/final/a.mp4` continues from where `final` sits.
  const overlap = restSegments.length > 1 ? directories.lastIndexOf(restSegments[0]!) : -1;
  const base = overlap > 0 ? directories.slice(0, overlap) : directories;
  return [...base, ...restSegments].join(separator);
}

/**
 * Agents often write a file's full path once and shorten the next ones in the
 * same message to `…/b.mp4`. Expands those inline code spans against the
 * nearest full path before them, so they open like the first one. A shortened
 * span with no full path before it stays as written.
 */
export function expandAbbreviatedInlineCodePaths(markdown: string): string {
  if (!/(?:…|\.\.\.)[\\/]/.test(markdown)) return markdown;
  let lastFullPath: string | null = null;
  const segments = markdown.split(FENCED_CODE_SEGMENT_PATTERN);
  for (let index = 0; index < segments.length; index += 2) {
    segments[index] = (segments[index] ?? "").replace(
      INLINE_CODE_SPAN_PATTERN,
      (span, content: string) => {
        const trimmed = content.trim();
        const abbreviated = ABBREVIATED_PATH_PATTERN.exec(trimmed);
        if (abbreviated?.[1] !== undefined) {
          return lastFullPath === null
            ? span
            : `\`${expandAbbreviatedPath(lastFullPath, abbreviated[1])}\``;
        }
        if (isFullInlineCodePath(trimmed)) lastFullPath = trimmed;
        return span;
      },
    );
  }
  return segments.join("");
}

/** Reuses delimiter searches when successive candidates fall in the same run. */
function markdownRunEndFinder(markdown: string, delimiter: RegExp) {
  let runStart = -1;
  let runEnd = -1;
  return (start: number) => {
    if (start >= runStart && start <= runEnd) return runEnd;
    delimiter.lastIndex = start;
    runStart = start;
    let match = delimiter.exec(markdown);
    while (match?.[0].length === 2 && match[0][0] === "\\") match = delimiter.exec(markdown);
    runEnd = match?.index ?? markdown.length;
    return runEnd;
  };
}

function markdownLinkTailScanner(markdown: string) {
  // A blank line ends the paragraph, so no part of a link's tail runs past one.
  const whitespaceEnd = markdownRunEndFinder(markdown, /\S|\n[ \t\r]*\n/g);
  // Escape pairs (`\"`, `\\`) match so the finder can skip them.
  const doubleQuoteEnd = markdownRunEndFinder(markdown, /\\[\\"]|"|\n[ \t\r]*\n/g);
  const singleQuoteEnd = markdownRunEndFinder(markdown, /\\[\\']|'|\n[ \t\r]*\n/g);
  const looseQuoteEnd = markdownRunEndFinder(markdown, /\\[\\"']|["']|\n[ \t\r]*\n/g);
  const parenthesisEnd = markdownRunEndFinder(markdown, /\\[\\()]|[()]|\n[ \t\r]*\n/g);
  const titleWhitespaceEnd = markdownRunEndFinder(markdown, /\S|\n[ \t\r]*\n/g);
  return (start: number) => {
    const end = whitespaceEnd(start);
    const quote = markdown[end];
    if (quote === ")") return end + 1;
    if (end === start || (quote !== '"' && quote !== "'" && quote !== "(")) return null;
    const titleEnd =
      quote === '"' ? doubleQuoteEnd : quote === "'" ? singleQuoteEnd : parenthesisEnd;
    const quoteEnd = titleEnd(end + 1);
    if (markdown[quoteEnd] === (quote === "(" ? ")" : quote)) {
      const close = titleWhitespaceEnd(quoteEnd + 1);
      if (markdown[close] === ")") return close + 1;
    }
    if (quote === "(") return null;
    // Preserve the tolerant fallback for unfinished agent Markdown with mismatched delimiters.
    const looseEnd = looseQuoteEnd(end + 1);
    if (markdown[looseEnd] !== '"' && markdown[looseEnd] !== "'") return null;
    const close = titleWhitespaceEnd(looseEnd + 1);
    return markdown[close] === ")" ? close + 1 : null;
  };
}

/** How far past its first `)` an address is followed, so unfinished text costs no more than that. */
const MAX_PAIRED_HREF_LENGTH = 512;

/** `app/(auth)/page.tsx` goes on past the `)` of a pair. Null when what follows is no such address. */
function pairedHrefEnd(markdown: string, start: number, firstEnd: number): number | null {
  if (markdown[firstEnd] !== ")") return null;
  let open = markdown.slice(start, firstEnd).split("(").length - 1;
  if (open === 0) return null;
  const limit = Math.min(markdown.length, firstEnd + MAX_PAIRED_HREF_LENGTH);
  for (let index = firstEnd; index < limit; index++) {
    const char = markdown[index]!;
    if (char === "(") open += 1;
    else if (char === ")") open -= 1;
    if (open < 0 || (open === 0 && /\s/.test(char))) return index;
  }
  return null;
}

/** How far past `](` the end of a path with spaces is looked for. */
const MAX_SPACED_HREF_LENGTH = 1024;
const WITH_FILE_EXTENSION_PATTERN = /\.[A-Za-z][A-Za-z0-9]*$/;

/**
 * The file in `](/Users/me/My Project/plan.md:3)`, and where its `)` is. Markdown ends an address
 * at its first space unless `<` and `>` are around it, but agents write such paths as they are.
 * `start` is behind the `(`. Null for prose in brackets, web addresses and everything Markdown reads.
 */
export function spacedFileHref(
  text: string,
  start: number,
): { readonly href: string; readonly end: number } | null {
  const limit = Math.min(text.length, start + MAX_SPACED_HREF_LENGTH);
  let open = 0;
  for (let index = start; index < limit; index += 1) {
    const char = text[index]!;
    if (char === "(") open += 1;
    else if (char === ")") {
      if (open > 0) {
        open -= 1;
        continue;
      }
      const href = text.slice(start, index).trim();
      const file = /\S +\S/.test(href) ? parseMarkdownFileLink(href) : null;
      if (!file) return null;
      const named =
        /^(?:file:|sandbox:)/i.test(href) ||
        RELATIVE_PATH_PREFIX_PATTERN.test(href) ||
        SPACED_ABSOLUTE_PATH_ROOT_PATTERN.test(href) ||
        // Without a root, `(yes and/or no)` is prose and `(My Notes/plan.md)` is a file.
        (PATH_SEPARATOR_PATTERN.test(file.path) && WITH_FILE_EXTENSION_PATTERN.test(file.path));
      return named ? { href, end: index } : null;
    } else if (char === "\n" || char === "<" || char === ">" || char === '"' || char === "`") {
      return null;
    }
  }
  return null;
}

/**
 * Puts `<` and `>` around the paths `spacedFileHref` finds outside code, for renderers that only
 * read what Markdown reads.
 */
export function markdownWithSpacedFileLinks(markdown: string): string {
  if (!markdown.includes("](")) return markdown;
  const segments = markdown.split(FENCED_CODE_SEGMENT_PATTERN);
  for (let index = 0; index < segments.length; index += 2) {
    const segment = segments[index] ?? "";
    let edited = "";
    let kept = 0;
    let labelled = false;
    const scanDestination = markdownLinkDestinationScanner(segment);
    for (const match of segment.matchAll(/`[^`\n]+`|\]\(|[[\n]/g)) {
      if (match.index < kept) continue;
      if (match[0] === "[") labelled = true;
      else if (match[0] === "\n") labelled = false;
      if (!labelled || match[0] !== "](") continue;
      // Respect ordinary Markdown first, including a title after the file name.
      const destination = scanDestination(match.index + 1);
      if (!destination?.spaced) continue;
      edited += `${segment.slice(kept, match.index + 2)}<${destination.spaced.href}>`;
      kept = destination.spaced.end;
    }
    segments[index] = edited + segment.slice(kept);
  }
  return segments.join("");
}

function markdownLinkDestinationScanner(markdown: string) {
  const whitespaceEnd = markdownRunEndFinder(markdown, /\S/g);
  const angleEnd = markdownRunEndFinder(markdown, /\\[\\<>]|[<>\r\n]/g);
  const bareEnd = markdownRunEndFinder(markdown, /[\s)]/g);
  // Separate caches keep each branch's searches moving forward even when an
  // angle destination fails and falls back to an ordinary destination.
  const angleTail = markdownLinkTailScanner(markdown);
  const bareTail = markdownLinkTailScanner(markdown);
  return (start: number) => {
    if (markdown[start] !== "(") return null;
    const hrefStart = whitespaceEnd(start + 1);
    if (markdown[hrefStart] === "<") {
      const hrefEnd = angleEnd(hrefStart + 1);
      if (hrefEnd > hrefStart + 1 && markdown[hrefEnd] === ">") {
        const end = angleTail(hrefEnd + 1);
        if (end !== null) return { hrefStart: hrefStart + 1, hrefEnd, end };
      }
    }
    const hrefEnd = bareEnd(hrefStart);
    const pairedEnd = pairedHrefEnd(markdown, hrefStart, hrefEnd);
    const pairedTail = pairedEnd === null ? null : bareTail(pairedEnd);
    if (pairedEnd !== null && pairedTail !== null) {
      return { hrefStart, hrefEnd: pairedEnd, end: pairedTail };
    }
    const end = bareTail(hrefEnd);
    if (end !== null) return { hrefStart, hrefEnd, end };
    const spaced = spacedFileHref(markdown, start + 1);
    return spaced && { hrefStart: start + 1, hrefEnd: spaced.end, end: spaced.end + 1, spaced };
  };
}

/** Scans balanced labels once, including escaped brackets and paragraph boundaries. */
export function extractMarkdownLinks(
  markdown: string,
): ReadonlyArray<{ readonly href: string; readonly label: string }> {
  const links: Array<{ href: string; label: string }> = [];
  const scanDestination = markdownLinkDestinationScanner(markdown);
  const bracket = /!\[|[[\]\\]|\n[ \t\r]*\n/g;
  const openers: Array<{ image: boolean; labelStart: number }> = [];
  for (let match = bracket.exec(markdown); match; match = bracket.exec(markdown)) {
    if (match[0] === "\\") {
      bracket.lastIndex = match.index + 2;
    } else if (match[0].startsWith("\n")) {
      openers.length = 0;
    } else if (match[0].endsWith("[")) {
      openers.push({
        image: match[0] === "![",
        labelStart: match.index + match[0].length,
      });
    } else {
      const opener = openers.pop();
      if (!opener) continue;
      const destination = scanDestination(match.index + 1);
      if (!destination) continue;
      // A link cannot contain a link, but it can contain an image.
      if (!opener.image) openers.length = 0;
      bracket.lastIndex = destination.end;
      const href = markdown.slice(destination.hrefStart, destination.hrefEnd).trim();
      if (href) links.push({ href, label: markdown.slice(opener.labelStart, match.index) });
    }
  }
  return links;
}

export const extractMarkdownLinkHrefs = (markdown: string): string[] =>
  extractMarkdownLinks(markdown).map(({ href }) => href);

/**
 * `baseDir` anchors relative links; it defaults to the workspace root and is the
 * file's own directory when rendering a markdown file. `cwd` stays the workspace
 * root so the result still knows whether the target is inside it.
 */
export function resolveMarkdownFileLinkTarget(
  href: string | undefined,
  cwd?: string,
  baseDir: string | undefined = cwd,
): string | null {
  if (!href) return null;
  const target = parseMarkdownFileLink(href);
  if (!target) return null;

  const pathWithPosition = formatFilePathPosition(target);
  if (!isRelativeFilePath(pathWithPosition)) return pathWithPosition;
  if (!baseDir) return null;
  return resolvePathLinkTarget(pathWithPosition, baseDir);
}

/** `package.json:3` names a line of a file, though a URL parser reads `package.json` as a scheme. */
export function isFileNameWithLineHref(href: string): boolean {
  const name = /^([^/\\?#:]+):\d+(?=[-–:?#]|$)/.exec(href)?.[1];
  if (name === undefined) return false;
  if (/^\.\w/.test(name)) return true;
  return !looksLikeHostname(name, true) && parseMarkdownFileLink(href) !== null;
}

/**
 * A repository's own file means the repository by a leading slash, as on GitHub: `/docs/setup.md`.
 * Folders that every computer has, such as `/tmp`, stay that computer's.
 */
export function repositoryRootHref(href: string, root: string): string {
  if (!/^\/[^/]/.test(href) || POSIX_FILE_ROOT_PREFIXES.some((prefix) => href.startsWith(prefix)))
    return href;
  const folder = root.replaceAll("\\", "/").replace(/\/+$/, "");
  if (href.startsWith(`${folder}/`)) return href;
  return folder.replace(/[^/:]+/g, encodeURIComponent) + href;
}

export function isWindowsDrivePathHref(href: string): boolean {
  return /^[A-Za-z]:[\\/]/.test(safeDecodeURIComponent(href));
}

/** GitHub's heading anchor slug, so `[Setup](#setup)` table-of-contents links find their heading. */
export function githubHeadingSlug(text: string): string {
  return text
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}\p{Pc} -]/gu, "")
    .replace(/ /g, "-");
}

/**
 * Prose in a workspace file names other files from the repo root (`docs/ai/design.md`),
 * unlike an explicit link. Single-segment names (`design.md:12`) and `./`, `../`
 * paths still read as siblings, and files outside the workspace keep their own base.
 */
export function inlineCodePathNamesFromWorkspaceRoot(
  candidate: string,
  cwd: string | undefined,
  baseDir: string | undefined,
): boolean {
  if (!cwd || !baseDir || !isRelativeFilePath(candidate)) return false;
  if (/^(?:~|\.{1,2})\//.test(candidate)) return false;
  if (!splitFilePathPosition(candidate).path.includes("/")) return false;
  return workspaceRelativeFilePath(baseDir, cwd) !== null;
}
