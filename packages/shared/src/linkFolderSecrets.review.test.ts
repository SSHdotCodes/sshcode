import { describe, expect, it } from "vite-plus/test";

import { foldLinkPathSegment, linkPathIsSecret } from "./linkFolderSecrets.ts";

describe("linkFolderSecrets (security review failing tests)", () => {
  it("folds capital sharp S (ẞ, U+1E9E) to ss so .pgpaẞ matches .pgpass (idempotent case folding)", () => {
    // On macOS APFS, `.pgpaẞ` and `.pgpass` resolve to the same file.
    // `foldLinkPathSegment` currently does NFC -> toUpperCase() -> toLowerCase(),
    // which turns `ẞ` (U+1E9E) into `ß` instead of `ss`, leaving fold(fold(x)) !== fold(x).
    expect(foldLinkPathSegment(".pgpa\u1e9e")).toBe(foldLinkPathSegment(".pgpass"));
    expect(linkPathIsSecret([".pgpa\u1e9e"])).toBe(true);
    expect(linkPathIsSecret(["pa\u1e9ewords.txt"], ["passwords.txt"])).toBe(true);
  });
});
