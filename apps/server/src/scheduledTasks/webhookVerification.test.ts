// @effect-diagnostics-next-line nodeBuiltinImport:off -- Effect's Crypto has no createHmac.
import * as NodeCrypto from "node:crypto";

import { assert, describe, it } from "@effect/vitest";

import {
  verifyWebhookSignature,
  verifyWebhookSignatureMac,
  webhookSignatureDedupeKey,
} from "./webhookVerification.ts";

const body = new TextEncoder().encode('{"action":"opened"}');
const secret = "shared-secret";
const hmac = () => NodeCrypto.createHmac("sha256", secret).update(body);

describe("verifyWebhookSignature", () => {
  const github = { header: "x-hub-signature-256", encoding: "hex", prefix: "sha256=" } as const;

  it("accepts a GitHub-style hex signature with prefix", () => {
    const headers = { "x-hub-signature-256": `sha256=${hmac().digest("hex")}` };
    assert.isTrue(verifyWebhookSignature({ signature: github, secret, headers, body }));
  });

  it("rejects a tampered body, a wrong secret, a missing header and a missing prefix", () => {
    const valid = `sha256=${hmac().digest("hex")}`;
    const tampered = new TextEncoder().encode('{"action":"closed"}');
    assert.isFalse(
      verifyWebhookSignature({
        signature: github,
        secret,
        headers: { "x-hub-signature-256": valid },
        body: tampered,
      }),
    );
    assert.isFalse(
      verifyWebhookSignature({
        signature: github,
        secret: "other",
        headers: { "x-hub-signature-256": valid },
        body,
      }),
    );
    assert.isFalse(verifyWebhookSignature({ signature: github, secret, headers: {}, body }));
    assert.isFalse(
      verifyWebhookSignature({
        signature: github,
        secret,
        headers: { "x-hub-signature-256": hmac().digest("hex") },
        body,
      }),
    );
  });

  it("accepts a base64 signature without prefix", () => {
    assert.isTrue(
      verifyWebhookSignature({
        signature: { header: "X-Signature", encoding: "base64", prefix: "" },
        secret,
        headers: { "x-signature": hmac().digest("base64") },
        body,
      }),
    );
  });

  // Attack: relay replays a verified signature with upper-cased hex, upper-cased prefix, or whitespace.
  it("produces one canonical sig: key across case, prefix, and whitespace variants and changes on secret change", () => {
    const hex = hmac().digest("hex");
    const variants = [
      `sha256=${hex}`,
      `sha256=${hex.toUpperCase()}`,
      `SHA256=${hex}`,
      `  SHA256=${hex.toUpperCase()}  \t`,
    ];
    const keys = variants.map((value) => {
      const mac = verifyWebhookSignatureMac({
        signature: github,
        secret,
        headers: { "x-hub-signature-256": value },
        body,
      });
      assert.isNotNull(mac);
      return webhookSignatureDedupeKey({ taskId: "task-1", mac: mac!, body });
    });
    assert.equal(new Set(keys).size, 1);
    assert.isTrue(keys[0]!.startsWith("sig:"));

    // Different secret produces a different mac and therefore a different sig: key.
    const otherSecretMac = verifyWebhookSignatureMac({
      signature: github,
      secret: "rotated-secret",
      headers: {
        "x-hub-signature-256": `sha256=${NodeCrypto.createHmac("sha256", "rotated-secret").update(body).digest("hex")}`,
      },
      body,
    });
    assert.isNotNull(otherSecretMac);
    assert.notEqual(
      webhookSignatureDedupeKey({ taskId: "task-1", mac: otherSecretMac!, body }),
      keys[0],
    );
  });
});
