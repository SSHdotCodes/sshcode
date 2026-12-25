import { expect, it } from "vite-plus/test";

import { encryptedOnlyDescription, encryptedOnlyOnPhone } from "./encryptedOnly.ts";

// A reset forgets every phone, and after a save that failed a restart is enough.
it("asks for a restart before a reset when the encryption keys can't be read", () => {
  const texts = [
    encryptedOnlyDescription({ state: "locked", canEnable: false }),
    encryptedOnlyOnPhone("locked", false).description,
  ];
  for (const text of texts) {
    expect(text).toContain("Restart SSHCode on it. If that doesn't help, ");
    expect(text.indexOf("Restart")).toBeLessThan(text.indexOf("Reset"));
  }
});
