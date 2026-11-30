import { bytesToHex } from "@noble/hashes/utils";
import { describe, expect, it } from "vite-plus/test";

import {
  deriveEnrollmentPsk,
  encodeEnrollmentCode,
  encodeEnrollmentToken,
  generateEnrollmentCode,
  generateEnrollmentToken,
  parseEnrollmentCode,
  parseEnrollmentQr,
  parseEnrollmentToken,
} from "./enrollment.ts";
import { fakeNoisePrimitives } from "./fixtures.ts";
import { nodeNoisePrimitives } from "./node.ts";
import { sshCodeNoisePrologue } from "./noise.ts";

const bytes = Uint8Array.from({ length: 16 }, (_, index) => index);
const code = "000G-40R4-0M30-E209-Y";
const token = "AAECAwQFBgcICQoLDA0ODw";

describe("enrollment secrets", () => {
  it("uses canonical unpadded base64url for 128-bit QR tokens", () => {
    expect(encodeEnrollmentToken(bytes)).toBe(token);
    expect(parseEnrollmentToken(token).bytes).toEqual(bytes);
    expect(
      parseEnrollmentToken(generateEnrollmentToken(fakeNoisePrimitives(1))).bytes,
    ).toHaveLength(16);
    for (const invalid of [
      token + "=",
      token.slice(1),
      token.slice(0, -1) + "x",
      token.slice(0, -1) + "/",
    ]) {
      expect(() => parseEnrollmentToken(invalid)).toThrow();
    }
    expect(() => encodeEnrollmentToken(bytes.subarray(1))).toThrow();
  });

  it("encodes 80 bits with a Crockford mod-37 check character", () => {
    expect(encodeEnrollmentCode(bytes.subarray(0, 10))).toBe(code);
    expect(parseEnrollmentCode(code.toLowerCase()).bytes).toEqual(bytes.subarray(0, 10));
    expect(parseEnrollmentCode(code.replaceAll("-", "")).bytes).toEqual(bytes.subarray(0, 10));
    expect(parseEnrollmentCode(generateEnrollmentCode(fakeNoisePrimitives(1))).bytes).toHaveLength(
      10,
    );
  });

  it("round-trips seeded random codes and rejects a changed check character", () => {
    const rng = fakeNoisePrimitives(42);
    for (let i = 0; i < 64; i++) {
      const raw = rng.randomBytes(10);
      const encoded = encodeEnrollmentCode(raw);
      expect(parseEnrollmentCode(encoded).bytes).toEqual(raw);
      const invalid = encoded.slice(0, -1) + (encoded.endsWith("0") ? "1" : "0");
      expect(() => parseEnrollmentCode(invalid)).toThrow("Invalid enrollment code checksum");
    }
  });

  it("rejects all single-symbol substitutions and nonidentical adjacent swaps", () => {
    const alphabet = "0123456789ABCDEFGHJKMNPQRSTVWXYZ*~$=U";
    const compact = code.replaceAll("-", "");
    for (const [index, digit] of [...compact].entries()) {
      for (const replacement of alphabet) {
        if (replacement !== digit) {
          expect(() =>
            parseEnrollmentCode(compact.slice(0, index) + replacement + compact.slice(index + 1)),
          ).toThrow();
        }
      }
      const next = compact[index + 1];
      if (next !== undefined && next !== digit) {
        expect(() =>
          parseEnrollmentCode(compact.slice(0, index) + next + digit + compact.slice(index + 2)),
        ).toThrow();
      }
    }
    for (const invalid of [
      "O" + code.slice(1),
      "I" + code.slice(1),
      "L" + code.slice(1),
      code + "\n",
      code.replace("-", ""),
    ]) {
      expect(() => parseEnrollmentCode(invalid)).toThrow();
    }
  });

  it("derives environment-bound PSKs matching independent HMAC-SHA256 calculations", () => {
    const tokenSecret = parseEnrollmentToken(token);
    const codeSecret = parseEnrollmentCode(code);
    const derive = (secret: typeof tokenSecret, id: string) =>
      bytesToHex(deriveEnrollmentPsk(nodeNoisePrimitives, secret, id));
    expect(derive(tokenSecret, "test-id")).toBe(
      "175f1050c69e46f4372b51ad11369ac7a62a608aef6a992aa24b878cc3904408",
    );
    expect(derive(codeSecret, "test-id")).toBe(
      "1c011b15f131891b701f6b210c86f19cccbd064f35d2e1b8f2c99d19776a07f3",
    );
    expect(derive(tokenSecret, "other-id")).not.toBe(derive(tokenSecret, "test-id"));
    expect(() => derive({ kind: "token", bytes: new Uint8Array(10) }, "test-id")).toThrow();
  });

  it("binds the mode and byte length in the SSHCode prologue", () => {
    expect(bytesToHex(sshCodeNoisePrologue("XX", "\u03b1"))).toBe("74332d6532652f3100010002ceb1");
    expect(bytesToHex(sshCodeNoisePrologue("XXpsk3", "\u03b1"))).toBe(
      "74332d6532652f3100020002ceb1",
    );
    expect(() => sshCodeNoisePrologue("XX", "a".repeat(65_536))).toThrow();
  });
});

function scannerPayload(raw: Uint8Array): string {
  const alphabet = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
  const bits = Array.from(raw, (byte) => byte.toString(2).padStart(8, "0")).join("");
  return (
    "T3E2E1:" +
    (bits.match(/.{1,5}/g) ?? [])
      .map((chunk) => alphabet[Number.parseInt(chunk.padEnd(5, "0"), 2)])
      .join("")
  );
}

describe("enrollment QR payload", () => {
  const encode = (value: string) => new TextEncoder().encode(value);
  const id = encode("mac-α");
  const expectedKey = new Uint8Array(32).fill(3);
  const fixtureSecret = new Uint8Array(16).fill(4);
  const host = encode("[::1]:8000");
  const fixture = Uint8Array.of(
    1,
    id.length,
    ...id,
    ...expectedKey,
    ...fixtureSecret,
    1,
    3,
    host.length,
    ...host,
  );

  it("reads the server layout with a UTF-8 environment ID and untrusted route hints", () => {
    const qr = parseEnrollmentQr(scannerPayload(fixture));
    expect(qr.environmentId).toBe("mac-α");
    expect(qr.hints).toEqual([{ kind: "lan", host: "[::1]:8000" }]);
    expect(qr.secret.kind).toBe("token");
    expect(nodeNoisePrimitives.equal(qr.expectedRemoteStaticKey, expectedKey)).toBe(true);
    expect(nodeNoisePrimitives.equal(qr.secret.bytes, fixtureSecret)).toBe(true);
    qr.secret.bytes.fill(0);
  });

  it("rejects invalid UTF-8, truncation, unsupported routes, and trailing data without exposing payload", () => {
    const invalidUtf8 = fixture.slice();
    invalidUtf8[2] = 0xff;
    const invalidRoute = fixture.slice();
    invalidRoute[2 + id.length + 32 + 16 + 1] = 4;
    for (const bytes of [
      invalidUtf8,
      invalidRoute,
      fixture.slice(0, -1),
      Uint8Array.of(...fixture, 0),
    ]) {
      expect(() => parseEnrollmentQr(scannerPayload(bytes))).toThrow("Invalid E2E enrollment QR");
    }
    expect(() => parseEnrollmentQr(scannerPayload(fixture).toLowerCase())).toThrow(
      "Invalid E2E enrollment QR",
    );
  });
});
