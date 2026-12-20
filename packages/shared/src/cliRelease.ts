/**
 * Naming shared by the release workflow, the runtime installers, and
 * install scripts for the per-platform CLI archives attached to GitHub
 * Releases. Every consumer derives the same file names from a version and a
 * platform key, so a rename here is a release-breaking change.
 */

import type { ServerSelfUpdateCapability } from "@t3tools/contracts";
import * as Context from "effect/Context";

// SSHCode's own releases: `update` on a headless host must never install upstream T3 Code.
export const CLI_RELEASE_REPOSITORY = "SSHdotCodes/sshcode";
export const CLI_RELEASE_CHECKSUMS_FILE = "SHA256SUMS";
export const CLI_RELEASE_CHECKSUMS_SIGNATURE_FILE = "SHA256SUMS.sig";

/**
 * Whether this build's GitHub releases carry the server downloads: the `t3-<version>-<platform>`
 * archives and their `SHA256SUMS`. False turns off every flow that needs them (SSH environments,
 * `sshcode update`, `sshcode service install|update`, updating a server that downloads its
 * update) with {@link SERVER_DOWNLOADS_UNAVAILABLE} in their place. Flip it in the release that
 * starts shipping the downloads.
 */
export const SERVER_DOWNLOADS_PUBLISHED = false;

/** {@link SERVER_DOWNLOADS_PUBLISHED} for Effect code; tests provide either value. */
export class ServerDownloadsPublished extends Context.Reference<boolean>(
  "t3/serverDownloadsPublished",
  { defaultValue: () => SERVER_DOWNLOADS_PUBLISHED },
) {}

/** Said wherever a flow needs the server download this build's releases do not carry. */
export const SERVER_DOWNLOADS_UNAVAILABLE =
  "Not available yet: SSHCode's releases don't include the server download this needs, so run the server from a source checkout instead.";

/** The sentence to show instead of a flow that needs the server download, or null when it can run. */
export function serverDownloadsUnavailable(
  published: boolean = SERVER_DOWNLOADS_PUBLISHED,
): string | null {
  return published ? null : SERVER_DOWNLOADS_UNAVAILABLE;
}

/**
 * {@link serverDownloadsUnavailable} for updating a server: only the desktop app's own update
 * works without the download, so it is never refused here.
 */
export function serverUpdateUnavailable(
  selfUpdate: ServerSelfUpdateCapability | null | undefined,
  published: boolean = SERVER_DOWNLOADS_PUBLISHED,
): string | null {
  return selfUpdate === "boot-service" || selfUpdate === "respawn"
    ? serverDownloadsUnavailable(published)
    : null;
}

/** Overrides the download origin for mirrors and air-gapped installs (HTTPS only). */
export const CLI_RELEASE_BASE_URL_ENV = "T3CODE_RELEASE_BASE_URL";
/**
 * Explicit operator-controlled SHA-256 digest pin(s) for offline/mirror CLI
 * archive installs. Accepts either a single 64-hex SHA-256 digest or
 * comma/newline-separated `<platform-key>=<64-hex>` pairs (e.g.
 * `linux-x64=<64-hex>,linux-arm64=<64-hex>,darwin-arm64=<64-hex>`).
 */
export const CLI_RELEASE_ARCHIVE_SHA256_ENV = "T3CODE_RELEASE_ARCHIVE_SHA256";
/**
 * Explicit operator-controlled Ed25519 SPKI PEM public key(s) for verifying
 * `SHA256SUMS.sig` on custom or air-gapped HTTPS mirrors. Supports literal
 * `\n` escapes. Cannot override compiled-in `CLI_RELEASE_TRUSTED_PUBLIC_KEYS`
 * on the official GitHub release origin.
 */
export const CLI_RELEASE_PUBLIC_KEY_ENV = "T3CODE_RELEASE_PUBLIC_KEY";
export const CLI_RELEASE_DEFAULT_BASE_URL = `https://github.com/${CLI_RELEASE_REPOSITORY}/releases/download`;
export const CLI_RELEASE_OFFICIAL_API_ORIGIN = "https://api.github.com";
export const CLI_RELEASE_MAX_REDIRECTS = 5;

/**
 * Exact HTTPS hosts that official GitHub Release asset downloads may redirect to.
 * Wildcard `*.githubusercontent.com` is intentionally avoided so user-controlled
 * content origins (such as `raw.githubusercontent.com`) are never accepted.
 */
export const CLI_RELEASE_OFFICIAL_REDIRECT_HOSTS = [
  "github.com",
  "objects.githubusercontent.com",
  "release-assets.githubusercontent.com",
  "github-releases.githubusercontent.com",
] as const;

/**
 * Compiled-in Ed25519 SPKI PEM public keys trusted to sign `SHA256SUMS.sig`.
 * Empty until the release pipeline signs `SHA256SUMS` with a dedicated publisher
 * keypair; until populated, installers verify archives against explicit pins,
 * caller-provided keys, or GitHub's independent Releases API asset digests and
 * never fall back to unsigned same-origin `SHA256SUMS`.
 */
export const CLI_RELEASE_TRUSTED_PUBLIC_KEYS: ReadonlyArray<string> = [];

const EXACT_CLI_RELEASE_VERSION =
  /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/u;
const SHA256_HEX = /^[0-9a-fA-F]{64}$/u;
const GITHUB_SHA256_DIGEST = /^sha256:([0-9a-fA-F]{64})$/u;
const RAW_PATH_TRAVERSAL = /(?:^|\/)\.\.?(?:\/|$)|%2e|%2f|%5c|\\/iu;

function hasControlOrSpace(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x20 || code === 0x7f) return true;
  }
  return false;
}
// ASN.1 DER SubjectPublicKeyInfo header for OID 1.3.101.112 (id-Ed25519) + 32-byte key.
const ED25519_SPKI_PREFIX = new Uint8Array([
  0x30, 0x2a, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x03, 0x21, 0x00,
]);
const ED25519_SPKI_DER_LENGTH = ED25519_SPKI_PREFIX.length + 32;

export class CliReleaseOriginError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CliReleaseOriginError";
  }
}

export function isExactCliReleaseVersion(version: string): boolean {
  return EXACT_CLI_RELEASE_VERSION.test(version);
}

export function normalizeSha256Hex(value: string): string | null {
  const trimmed = value.trim();
  return SHA256_HEX.test(trimmed) ? trimmed.toLowerCase() : null;
}

export function parseGitHubAssetSha256Digest(digest: unknown): string | null {
  if (typeof digest !== "string") return null;
  const match = GITHUB_SHA256_DIGEST.exec(digest.trim());
  return match?.[1]?.toLowerCase() ?? null;
}

function decodeStrictBase64(value: string): Uint8Array<ArrayBuffer> | null {
  const compact = value.replace(/\s+/gu, "");
  if (
    compact.length === 0 ||
    compact.length % 4 !== 0 ||
    !/^[A-Za-z0-9+/]*={0,2}$/u.test(compact)
  ) {
    return null;
  }
  try {
    const binary = atob(compact);
    const bytes = new Uint8Array(new ArrayBuffer(binary.length));
    for (let i = 0; i < binary.length; i += 1) {
      bytes[i] = binary.charCodeAt(i);
    }
    return bytes;
  } catch {
    return null;
  }
}

/**
 * Validates and canonicalizes an Ed25519 SPKI PEM public key.
 * Rejects non-Ed25519 keys, private keys, and malformed PEM envelopes.
 */
export function parseEd25519PublicKeyPem(
  pem: string,
): { readonly pem: string; readonly der: Uint8Array<ArrayBuffer> } | null {
  const trimmed = pem.trim();
  const match =
    /^-----BEGIN PUBLIC KEY-----\r?\n([A-Za-z0-9+/=\r\n]+)\r?\n-----END PUBLIC KEY-----$/u.exec(
      trimmed,
    );
  const body = match?.[1];
  if (body === undefined) return null;
  const der = decodeStrictBase64(body);
  if (der === null || der.length !== ED25519_SPKI_DER_LENGTH) return null;
  for (let i = 0; i < ED25519_SPKI_PREFIX.length; i += 1) {
    if (der[i] !== ED25519_SPKI_PREFIX[i]) return null;
  }
  const canonicalBody = body.replace(/\s+/gu, "");
  return {
    pem: `-----BEGIN PUBLIC KEY-----\n${canonicalBody}\n-----END PUBLIC KEY-----\n`,
    der,
  };
}

/**
 * Decodes a detached 64-byte Ed25519 signature from raw bytes, base64 text, or
 * 128-char hex text.
 */
export function decodeCliReleaseSignature(raw: Uint8Array): Uint8Array<ArrayBuffer> | null {
  if (raw.byteLength === 64) {
    const copy = new Uint8Array(new ArrayBuffer(64));
    copy.set(raw);
    return copy;
  }
  const text = new TextDecoder().decode(raw).trim();
  if (/^[0-9a-fA-F]{128}$/u.test(text)) {
    const bytes = new Uint8Array(new ArrayBuffer(64));
    for (let i = 0; i < 64; i += 1) {
      bytes[i] = Number.parseInt(text.slice(i * 2, i * 2 + 2), 16);
    }
    return bytes;
  }
  const decoded = decodeStrictBase64(text);
  return decoded !== null && decoded.byteLength === 64 ? decoded : null;
}

/**
 * Verifies a detached Ed25519 signature over the exact `SHA256SUMS` bytes
 * against at least one trusted publisher public key.
 */
export async function verifyCliReleaseChecksumsSignature(input: {
  readonly checksumsBytes: Uint8Array;
  readonly signatureBytes: Uint8Array;
  readonly trustedPublicKeys: ReadonlyArray<string>;
}): Promise<boolean> {
  if (input.trustedPublicKeys.length === 0) return false;
  const signature = decodeCliReleaseSignature(input.signatureBytes);
  if (signature === null) return false;
  const message = new Uint8Array(new ArrayBuffer(input.checksumsBytes.byteLength));
  message.set(input.checksumsBytes);

  for (const pem of input.trustedPublicKeys) {
    const parsed = parseEd25519PublicKeyPem(pem);
    if (parsed === null) continue;
    try {
      const key = await crypto.subtle.importKey("spki", parsed.der, { name: "Ed25519" }, false, [
        "verify",
      ]);
      const verified = await crypto.subtle.verify("Ed25519", key, signature, message);
      if (verified) return true;
    } catch {
      // Try remaining trusted keys; fail closed if none verify.
    }
  }
  return false;
}

/**
 * The archives a release attaches. Kept in step with the build_linux_cli
 * matrix, build_windows_arm64_cli, and the `cli_archive` rows in
 * .github/workflows/release.yml: a key here without a build there produces
 * download URLs that 404, and a build there without a key here is
 * unreachable from every installer.
 */
// No darwin-x64: Node single-executables are unsupported on x64 macOS (the
// SEA docs list macOS as arm64 only) and the binary segfaults on start.
export const CLI_ARCHIVE_PLATFORM_KEYS = [
  "darwin-arm64",
  "linux-arm64",
  "linux-x64",
  "win32-arm64",
  "win32-x64",
] as const;
export type CliArchivePlatformKey = (typeof CLI_ARCHIVE_PLATFORM_KEYS)[number];

export function cliArchivePlatformKey(
  platform: string,
  arch: string,
): CliArchivePlatformKey | undefined {
  const key = `${platform}-${arch}`;
  return CLI_ARCHIVE_PLATFORM_KEYS.find((candidate) => candidate === key);
}

/**
 * The tar to extract a release archive with. Windows ships bsdtar in
 * System32, which reads both formats; a Git-for-Windows GNU tar earlier on
 * PATH cannot open the zip, so the system copy is named by absolute path.
 */
export function cliArchiveTarCommand(
  platform: string,
  env: Readonly<Record<string, string | undefined>>,
): string {
  if (platform !== "win32") return "tar";
  const systemRoot = env["SystemRoot"] ?? env["windir"] ?? "C:\\Windows";
  return `${systemRoot}\\System32\\tar.exe`;
}

export function cliArchiveFileName(version: string, platformKey: CliArchivePlatformKey): string {
  return `t3-${version}-${platformKey}.${platformKey.startsWith("win32") ? "zip" : "tar.gz"}`;
}

/**
 * Validates and normalizes a release download base URL (such as
 * `T3CODE_RELEASE_BASE_URL`). Enforces HTTPS with no embedded credentials,
 * query string, fragment, control characters, or path traversal.
 */
export function normalizeCliReleaseBaseUrl(baseUrl?: string | null): string {
  const trimmed = baseUrl?.trim() ?? "";
  if (trimmed.length === 0) return CLI_RELEASE_DEFAULT_BASE_URL;
  if (hasControlOrSpace(trimmed)) {
    throw new CliReleaseOriginError(
      "Release base URL must not contain whitespace or control characters.",
    );
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new CliReleaseOriginError("Release base URL is not a valid URL.");
  }
  if (parsed.protocol !== "https:") {
    throw new CliReleaseOriginError("Release base URL must use the https:// scheme.");
  }
  if (parsed.username.length > 0 || parsed.password.length > 0) {
    throw new CliReleaseOriginError("Release base URL must not include embedded credentials.");
  }
  if (parsed.search.length > 0 || parsed.hash.length > 0) {
    throw new CliReleaseOriginError(
      "Release base URL must not include query parameters or fragments.",
    );
  }
  if (parsed.hostname.length === 0) {
    throw new CliReleaseOriginError("Release base URL must specify a host.");
  }
  const rawAfterScheme = trimmed.slice("https://".length);
  const slashIndex = rawAfterScheme.indexOf("/");
  const rawAuthority = slashIndex === -1 ? rawAfterScheme : rawAfterScheme.slice(0, slashIndex);
  const rawPath = slashIndex === -1 ? "" : rawAfterScheme.slice(slashIndex);
  if (rawAuthority.includes("\\") || RAW_PATH_TRAVERSAL.test(rawPath)) {
    throw new CliReleaseOriginError("Release base URL must not contain path traversal segments.");
  }
  const normalizedPath = parsed.pathname.replace(/\/+$/u, "");
  return `${parsed.origin}${normalizedPath}`;
}

export type CliReleaseArchiveDigestPin =
  | { readonly kind: "single"; readonly sha256: string }
  | {
      readonly kind: "by-platform";
      readonly digests: Readonly<Partial<Record<CliArchivePlatformKey, string>>>;
    };

/**
 * Parses `T3CODE_RELEASE_ARCHIVE_SHA256`. Accepts either a bare 64-hex SHA-256
 * digest (single-target pin) or comma/semicolon/newline-separated
 * `<platform-key>=<64-hex>` pairs for multi-platform installs such as Desktop
 * SSH. Fails closed on malformed entries or conflicting duplicate keys.
 */
export function parseCliReleaseArchiveSha256Env(
  raw: string | undefined | null,
): CliReleaseArchiveDigestPin | undefined {
  const trimmed = raw?.trim() ?? "";
  if (trimmed.length === 0) return undefined;
  const bare = normalizeSha256Hex(trimmed);
  if (bare !== null) {
    return { kind: "single", sha256: bare };
  }
  const digests: Partial<Record<CliArchivePlatformKey, string>> = {};
  const entries = trimmed
    .split(/[,;\r\n]+/u)
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
  if (entries.length === 0) {
    throw new CliReleaseOriginError(
      `${CLI_RELEASE_ARCHIVE_SHA256_ENV} must be a 64-hex SHA-256 digest or <platform-key>=<64-hex> pairs.`,
    );
  }
  for (const entry of entries) {
    const eqIndex = entry.indexOf("=");
    if (eqIndex <= 0 || eqIndex !== entry.lastIndexOf("=")) {
      throw new CliReleaseOriginError(
        `Invalid ${CLI_RELEASE_ARCHIVE_SHA256_ENV} entry '${entry}': expected <platform-key>=<64-hex>.`,
      );
    }
    const platformKey = entry.slice(0, eqIndex).trim();
    const rawDigest = entry.slice(eqIndex + 1).trim();
    if (!(CLI_ARCHIVE_PLATFORM_KEYS as ReadonlyArray<string>).includes(platformKey)) {
      throw new CliReleaseOriginError(
        `Unknown platform key '${platformKey}' in ${CLI_RELEASE_ARCHIVE_SHA256_ENV}.`,
      );
    }
    const normalized = normalizeSha256Hex(rawDigest);
    if (normalized === null) {
      throw new CliReleaseOriginError(
        `Invalid SHA-256 digest for '${platformKey}' in ${CLI_RELEASE_ARCHIVE_SHA256_ENV}.`,
      );
    }
    const typedKey = platformKey as CliArchivePlatformKey;
    const existing = digests[typedKey];
    if (existing !== undefined && existing !== normalized) {
      throw new CliReleaseOriginError(
        `Conflicting SHA-256 digests for '${platformKey}' in ${CLI_RELEASE_ARCHIVE_SHA256_ENV}.`,
      );
    }
    digests[typedKey] = normalized;
  }
  return { kind: "by-platform", digests };
}

export function resolveCliReleaseArchiveSha256ForPlatform(
  pin: CliReleaseArchiveDigestPin,
  platformKey: CliArchivePlatformKey,
): string | undefined {
  return pin.kind === "single" ? pin.sha256 : pin.digests[platformKey];
}

/**
 * Parses `T3CODE_RELEASE_PUBLIC_KEY` containing one or more Ed25519 SPKI PEM
 * blocks (literal `\n` escapes allowed). Fails closed on any non-Ed25519 key
 * or trailing non-PEM text.
 */
export function parseCliReleasePublicKeyEnv(
  raw: string | undefined | null,
): ReadonlyArray<string> | undefined {
  const trimmed = raw?.trim() ?? "";
  if (trimmed.length === 0) return undefined;
  const normalized = trimmed.replaceAll("\\n", "\n");
  const pemBlockPattern =
    /-----BEGIN PUBLIC KEY-----\r?\n[A-Za-z0-9+/=\r\n]+\r?\n-----END PUBLIC KEY-----/gu;
  const matches = normalized.match(pemBlockPattern);
  if (matches === null || matches.length === 0) {
    throw new CliReleaseOriginError(
      `${CLI_RELEASE_PUBLIC_KEY_ENV} must contain valid Ed25519 SPKI PEM public key(s).`,
    );
  }
  const remainder = normalized.replace(pemBlockPattern, "").trim();
  if (remainder.length > 0) {
    throw new CliReleaseOriginError(
      `${CLI_RELEASE_PUBLIC_KEY_ENV} contains unexpected content outside Ed25519 PEM blocks.`,
    );
  }
  const canonicalKeys: Array<string> = [];
  for (const block of matches) {
    const parsed = parseEd25519PublicKeyPem(block);
    if (parsed === null) {
      throw new CliReleaseOriginError(
        `${CLI_RELEASE_PUBLIC_KEY_ENV} contains an invalid or non-Ed25519 public key.`,
      );
    }
    canonicalKeys.push(parsed.pem);
  }
  return canonicalKeys;
}

/**
 * Resolves the trusted Ed25519 public keys for a release download.
 * Explicit caller keys win; on the official GitHub origin, compiled-in
 * `CLI_RELEASE_TRUSTED_PUBLIC_KEYS` cannot be replaced by environment variables.
 */
export function resolveEffectiveCliReleasePublicKeys(input: {
  readonly normalizedBaseUrl: string;
  readonly explicitPublicKeys?: ReadonlyArray<string> | null | undefined;
  readonly envPublicKeyRaw?: string | undefined;
  readonly compiledPublicKeys?: ReadonlyArray<string> | undefined;
}): ReadonlyArray<string> {
  if (input.explicitPublicKeys !== undefined && input.explicitPublicKeys !== null) {
    return input.explicitPublicKeys;
  }
  const compiled = input.compiledPublicKeys ?? CLI_RELEASE_TRUSTED_PUBLIC_KEYS;
  if (isOfficialCliReleaseBaseUrl(input.normalizedBaseUrl) && compiled.length > 0) {
    return compiled;
  }
  const envKeys = parseCliReleasePublicKeyEnv(input.envPublicKeyRaw);
  if (envKeys !== undefined) {
    return envKeys;
  }
  return compiled;
}

export function isOfficialCliReleaseBaseUrl(baseUrl: string): boolean {
  return normalizeCliReleaseBaseUrl(baseUrl) === CLI_RELEASE_DEFAULT_BASE_URL;
}

export function isGitHubCliReleaseBaseUrl(baseUrl: string): boolean {
  return new URL(normalizeCliReleaseBaseUrl(baseUrl)).origin === "https://github.com";
}

/**
 * Validates a redirect `Location` target for a CLI release download or
 * publisher metadata request. Fails closed on protocol downgrades, embedded
 * credentials, and disallowed origins.
 */
export function validateCliReleaseRedirectUrl(input: {
  readonly currentUrl: string;
  readonly location: string;
  readonly initialBaseUrl: string;
  readonly mode: "download" | "metadata";
}): string {
  const location = input.location.trim();
  if (location.length === 0 || hasControlOrSpace(location)) {
    throw new CliReleaseOriginError("Redirect location is empty or contains invalid characters.");
  }
  let next: URL;
  try {
    next = new URL(location, input.currentUrl);
  } catch {
    throw new CliReleaseOriginError("Redirect location is not a valid URL.");
  }
  if (next.protocol !== "https:") {
    throw new CliReleaseOriginError("Refusing redirect to a non-HTTPS origin.");
  }
  if (next.username.length > 0 || next.password.length > 0) {
    throw new CliReleaseOriginError("Refusing redirect with embedded credentials.");
  }
  if (next.hash.length > 0) {
    throw new CliReleaseOriginError("Refusing redirect with a URL fragment.");
  }
  if (input.mode === "metadata") {
    if (next.origin !== CLI_RELEASE_OFFICIAL_API_ORIGIN) {
      throw new CliReleaseOriginError(
        `Refusing metadata redirect to untrusted origin ${next.origin}.`,
      );
    }
    return next.toString();
  }
  const normalizedBase = normalizeCliReleaseBaseUrl(input.initialBaseUrl);
  if (isGitHubCliReleaseBaseUrl(normalizedBase)) {
    const host = next.hostname.toLowerCase();
    const allowedHost = (CLI_RELEASE_OFFICIAL_REDIRECT_HOSTS as ReadonlyArray<string>).includes(
      host,
    );
    const defaultHttpsPort = next.port === "" || next.port === "443";
    if (!allowedHost || !defaultHttpsPort) {
      throw new CliReleaseOriginError(
        `Refusing release redirect to untrusted origin ${next.origin}.`,
      );
    }
    return next.toString();
  }
  const allowedOrigin = new URL(normalizedBase).origin;
  if (next.origin !== allowedOrigin) {
    throw new CliReleaseOriginError(
      `Refusing cross-origin mirror redirect from ${allowedOrigin} to ${next.origin}.`,
    );
  }
  return next.toString();
}

/** Directory that `releases/download/<tag>/<asset>` lives under. */
export function cliReleaseDownloadBaseUrl(
  version: string,
  baseUrl: string | undefined = CLI_RELEASE_DEFAULT_BASE_URL,
): string {
  if (!isExactCliReleaseVersion(version)) {
    throw new CliReleaseOriginError(`'${version}' is not an exact t3 release version.`);
  }
  return `${normalizeCliReleaseBaseUrl(baseUrl)}/v${version}`;
}

/**
 * Parses the `sha256sum` style checksum file attached to each release.
 * Lines are `<hex>  <file>`; a leading `*` marks binary mode and is ignored.
 * Conflicting duplicate entries for the same file name are rejected.
 */
export function parseChecksums(text: string): ReadonlyMap<string, string> {
  const checksums = new Map<string, string>();
  const conflicted = new Set<string>();
  for (const line of text.split(/\r?\n/)) {
    const match = /^([0-9a-fA-F]{64})\s+\*?(\S.*)$/.exec(line.trim());
    if (match?.[1] !== undefined && match[2] !== undefined) {
      const file = match[2];
      const digest = match[1].toLowerCase();
      const existing = checksums.get(file);
      if (existing !== undefined && existing !== digest) {
        conflicted.add(file);
        checksums.delete(file);
      } else if (!conflicted.has(file)) {
        checksums.set(file, digest);
      }
    }
  }
  return checksums;
}

/**
 * Extracts verified SHA-256 asset digests from a GitHub Releases API tag record
 * (`GET /repos/{owner}/{repo}/releases/tags/v{version}`). Draft releases,
 * mismatched tags, and conflicting asset entries are rejected.
 */
export function parseCliReleaseMetadataDigests(
  payload: unknown,
  expectedVersion: string,
): ReadonlyMap<string, string> {
  if (typeof payload !== "object" || payload === null || Array.isArray(payload)) {
    return new Map();
  }
  const record = payload as Record<string, unknown>;
  if (record["draft"] === true) return new Map();
  if (record["tag_name"] !== `v${expectedVersion}`) return new Map();
  const assets = record["assets"];
  if (!Array.isArray(assets)) return new Map();

  const digests = new Map<string, string>();
  const conflicted = new Set<string>();
  for (const entry of assets) {
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) continue;
    const asset = entry as Record<string, unknown>;
    const name = asset["name"];
    const digest = parseGitHubAssetSha256Digest(asset["digest"]);
    if (typeof name !== "string" || name.length === 0 || digest === null) continue;
    const existing = digests.get(name);
    if (existing !== undefined && existing !== digest) {
      conflicted.add(name);
      digests.delete(name);
    } else if (!conflicted.has(name)) {
      digests.set(name, digest);
    }
  }
  return digests;
}

export type CliReleaseChannel = "stable" | "nightly" | "preview";
export const CLI_RELEASE_CHANNELS: ReadonlyArray<CliReleaseChannel> = [
  "stable",
  "nightly",
  "preview",
];

/** The release train a version was published on, derived from its prerelease tag. */
export function cliReleaseChannelOf(version: string): CliReleaseChannel {
  const channel = /^[^-+]+-(nightly|preview)\.\d{8}\.\d+$/.exec(version)?.[1];
  return channel === "nightly" || channel === "preview" ? channel : "stable";
}

/**
 * One page of GitHub's list-releases endpoint, newest first. Callers walk pages
 * until a channel match turns up; a busy nightly train can push the newest
 * preview or stable release past any single page.
 */
export function cliReleaseIndexPageUrl(page: number): string {
  return `https://api.github.com/repos/${CLI_RELEASE_REPOSITORY}/releases?per_page=100&page=${page}`;
}

/**
 * GitHub's record of one release, listing its assets. Drafts are not visible
 * here without credentials, so an unpublished release reads as missing.
 */
export function cliReleaseTagUrl(version: string): string {
  return `https://api.github.com/repos/${CLI_RELEASE_REPOSITORY}/releases/tags/v${encodeURIComponent(version)}`;
}

/**
 * Picks the newest version on a channel from the release index. Tags are
 * `v<version>`; the channel is decided by the same rule the runtime uses, so
 * a preview tag never satisfies a nightly lookup and vice versa. Drafts are
 * skipped because their assets are not downloadable.
 */
export function newestCliReleaseVersion(
  releases: ReadonlyArray<{
    readonly tag_name: string;
    readonly draft?: boolean | undefined;
  }>,
  channel: CliReleaseChannel,
): string | undefined {
  for (const release of releases) {
    if (release.draft) continue;
    const version = /^v(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)$/.exec(release.tag_name)?.[1];
    if (version === undefined) continue;
    if (cliReleaseChannelOf(version) === channel) return version;
  }
  return undefined;
}
