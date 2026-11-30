// @effect-diagnostics-next-line nodeBuiltinImport:off -- Effect's Crypto has no createHmac or timingSafeEqual.
import * as NodeCrypto from "node:crypto";

import type { ScheduledTaskWebhookSignature } from "@t3tools/contracts";

/** Constant-time string comparison that does not leak length through timing. */
export function constantTimeEquals(a: string, b: string): boolean {
  const digestA = NodeCrypto.createHash("sha256").update(a).digest();
  const digestB = NodeCrypto.createHash("sha256").update(b).digest();
  return NodeCrypto.timingSafeEqual(digestA, digestB);
}

/**
 * Checks an HMAC-SHA256 signature over the raw body bytes and returns the
 * verified 32-byte digest so callers can build a canonical dedupe key from
 * the decoded bytes rather than the header's spelling.
 */
export function verifyWebhookSignatureMac(input: {
  readonly signature: ScheduledTaskWebhookSignature;
  readonly secret: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: Uint8Array;
}): Uint8Array | null {
  const received = input.headers[input.signature.header.toLowerCase()];
  if (received === undefined) return null;
  const value = received.trim();
  const prefix = input.signature.prefix;
  if (prefix !== "" && !value.toLowerCase().startsWith(prefix.toLowerCase())) return null;
  const digest = NodeCrypto.createHmac("sha256", input.secret).update(input.body).digest();
  const expected =
    input.signature.encoding === "hex" ? digest.toString("hex") : digest.toString("base64");
  const candidate = value.slice(prefix.length);
  const matched = constantTimeEquals(
    input.signature.encoding === "hex" ? candidate.toLowerCase() : candidate,
    expected,
  );
  return matched ? new Uint8Array(digest.buffer, digest.byteOffset, digest.byteLength) : null;
}

/**
 * Checks an HMAC-SHA256 signature over the raw body bytes, as GitHub, Linear,
 * Shopify and most other signing senders do. The header value is
 * `<prefix><digest>`, with the digest hex- or base64-encoded.
 */
export function verifyWebhookSignature(input: {
  readonly signature: ScheduledTaskWebhookSignature;
  readonly secret: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: Uint8Array;
}): boolean {
  return verifyWebhookSignatureMac(input) !== null;
}

/**
 * Canonical dedupe key for a verified body-signed webhook under required E2E
 * encryption (design-v3 amendments A-E7b.1.4):
 * `sig:` + hex SHA-256("t3-hook/1" || 0x00 || taskId || 0x00 || mac || body).
 */
export function webhookSignatureDedupeKey(input: {
  readonly taskId: string;
  readonly mac: Uint8Array;
  readonly body: Uint8Array;
}): string {
  const hash = NodeCrypto.createHash("sha256");
  hash.update("t3-hook/1", "utf8");
  hash.update(Uint8Array.of(0));
  hash.update(input.taskId, "utf8");
  hash.update(Uint8Array.of(0));
  hash.update(input.mac);
  hash.update(input.body);
  return `sig:${hash.digest("hex")}`;
}
