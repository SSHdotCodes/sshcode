// @effect-diagnostics-next-line nodeBuiltinImport:off -- Synchronous SHA-256 ETag hashing for HTTP conditional GETs.
import * as NodeCrypto from "node:crypto";

export function sha256EtagToken(data: Uint8Array | string): string {
  return NodeCrypto.createHash("sha256").update(data).digest("hex").slice(0, 32);
}

export function matchesIfNoneMatch(
  ifNoneMatch: string | undefined,
  etag: string | undefined,
): boolean {
  if (ifNoneMatch === undefined || etag === undefined) return false;
  const target = etag.trim().replace(/^W\//i, "");
  if (target.length === 0) return false;
  return ifNoneMatch.split(",").some((value) => {
    const candidate = value.trim();
    return candidate === "*" || candidate.replace(/^W\//i, "") === target;
  });
}

export function matchesConditionalHeaders(input: {
  readonly ifNoneMatch?: string | undefined;
  readonly ifModifiedSince?: string | undefined;
  readonly etag?: string | undefined;
  readonly lastModified?: string | undefined;
}): boolean {
  // RFC 9110 §13.1.3: If-None-Match takes precedence over If-Modified-Since.
  if (input.ifNoneMatch !== undefined) {
    return matchesIfNoneMatch(input.ifNoneMatch, input.etag);
  }
  if (input.ifModifiedSince === undefined || input.lastModified === undefined) {
    return false;
  }
  const modifiedAt = Date.parse(input.lastModified);
  const since = Date.parse(input.ifModifiedSince);
  return Number.isFinite(modifiedAt) && Number.isFinite(since) && modifiedAt <= since;
}

export function weakFileEtag(size: bigint, mtimeMs: bigint | number, prefix = ""): string {
  const mtimeHex = (typeof mtimeMs === "bigint" ? mtimeMs : Math.trunc(mtimeMs)).toString(16);
  return `W/"${prefix}${size.toString(16)}-${mtimeHex}"`;
}

/**
 * Validator for files that can change in place. Size and mtime alone miss a
 * same-size rewrite that restores mtime; ctime moves on every write and cannot
 * be set back, and the inode changes on an atomic replace.
 */
export function fileChangeEtag(stats: {
  readonly size: bigint;
  readonly mtimeNs: bigint;
  readonly ctimeNs: bigint;
  readonly ino: bigint;
}): string {
  return `W/"${[stats.size, stats.mtimeNs, stats.ctimeNs, stats.ino].map((value) => value.toString(16)).join("-")}"`;
}
