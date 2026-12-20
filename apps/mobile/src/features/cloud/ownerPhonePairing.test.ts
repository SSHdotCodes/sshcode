import * as NodeCrypto from "node:crypto";
import { describe, expect, it, vi } from "vite-plus/test";

vi.mock("expo-crypto", () => ({
  CryptoDigestAlgorithm: {},
  getRandomBytes: () => new Uint8Array(),
}));
vi.mock("expo-secure-store", () => ({ WHEN_UNLOCKED_THIS_DEVICE_ONLY: 5 }));
vi.mock("../../persistence/mobile-secure-storage", () => ({ deviceOnlySecureStoreOptions: {} }));

import { ownerPhoneLabel, ownerPhonePairingProof } from "./ownerPhonePairing";

const thumbprint = "phone-key-thumbprint-0000000000000000000000";

describe("ownerPhonePairingProof", () => {
  it("matches the server's HMAC for the same code and key, however the code is typed", () => {
    // Same as apps/server/src/auth/TrustedOwnerKeys.ts ownerPhonePairingProof.
    const expected = NodeCrypto.createHmac("sha256", "K7QM2XVD9F3PA1B2")
      .update("sshcode-owner-phone-v1:" + thumbprint)
      .digest("base64url");
    expect(ownerPhonePairingProof("K7QM-2XVD-9F3P-A1B2", thumbprint)).toBe(expected);
    expect(ownerPhonePairingProof(" k7qm 2xvd 9f3p a1b2 ", thumbprint)).toBe(expected);
    expect(
      ownerPhonePairingProof("K7QM-2XVD-9F3P-A1B2", "other-key-thumbprint-000000000000"),
    ).not.toBe(expected);
  });

  it("labels this phone the way the Mac lists it", () => {
    // Same as apps/server/src/auth/TrustedOwnerKeys.ts labelFor.
    const hex = NodeCrypto.createHash("sha256")
      .update(thumbprint)
      .digest("hex")
      .slice(0, 16)
      .toUpperCase();
    expect(ownerPhoneLabel(thumbprint)).toBe(`Phone ${hex.match(/.{4}/gu)!.join("-")}`);
  });
});
