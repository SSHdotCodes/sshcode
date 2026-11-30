import { describe, expect, it } from "vite-plus/test";
import { sha256 } from "@noble/hashes/sha2";

import { pseudoOrigin, pseudoOriginLabel, pseudoOriginTarget } from "./pseudoOrigin.ts";

const hex = (bytes: Uint8Array) =>
  Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");

describe("pseudo-origin labels (§8.4)", () => {
  it("lowercases ids that are DNS labels and hashes every other form", () => {
    expect(pseudoOriginLabel("Mac-Studio-01")).toBe("mac-studio-01");
    expect(pseudoOriginLabel("0f1e2d3c-4b5a-6978-8796-a5b4c3d2e1f0")).toBe(
      "0f1e2d3c-4b5a-6978-8796-a5b4c3d2e1f0",
    );
    expect(pseudoOriginLabel("a".repeat(63))).toBe("a".repeat(63));
    // Odd ids: too long, empty, dots or underscores, non-ASCII. Same rule as the server (E6).
    for (const id of ["a".repeat(64), "", "mac.local", "mac_studio", "source-بيئة"]) {
      const expected = `e-${hex(sha256(new TextEncoder().encode(id))).slice(0, 32)}`;
      expect(pseudoOriginLabel(id)).toBe(expected);
    }
  });

  it("builds the https origin and maps it back to its label", () => {
    expect(pseudoOrigin("Mac")).toBe("https://mac.e2e.invalid");
    expect(pseudoOriginTarget("https://mac.e2e.invalid/api/x?y=1")).toEqual({
      label: "mac",
      secure: true,
    });
    expect(pseudoOriginTarget("HTTPS://MAC.E2E.INVALID/a")).toEqual({ label: "mac", secure: true });
  });

  it("flags the plaintext form so callers can refuse it (bug: a missed call site over http://)", () => {
    expect(pseudoOriginTarget("http://mac.e2e.invalid/a")).toEqual({ label: "mac", secure: false });
    expect(pseudoOriginTarget("ws://mac.e2e.invalid/a")).toEqual({ label: "mac", secure: false });
    expect(pseudoOriginTarget("https://mac.e2e.invalid:8443/a")).toEqual({
      label: "mac",
      secure: false,
    });
  });

  it("is not fooled by look-alike hosts", () => {
    for (const url of [
      "https://mac.e2e.invalid.example.com/",
      "https://e2e.invalid/",
      "https://a.b.e2e.invalid/",
      "https://user@mac.e2e.invalid/",
      "https://mac.example.com/?h=x.e2e.invalid",
      "not a url",
    ]) {
      const target = pseudoOriginTarget(url);
      if (
        url.startsWith("https://user@") ||
        url === "https://a.b.e2e.invalid/" ||
        // The bare domain names the pseudo-origin too (review-1 H2).
        url === "https://e2e.invalid/"
      ) {
        // Under the pseudo-origin's domain but not a valid form: refused, never sent elsewhere.
        expect(target).toEqual({ label: null, secure: false });
      } else expect(target).toBeNull();
    }
  });
});
