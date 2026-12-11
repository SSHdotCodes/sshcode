import { describe, expect, it } from "vite-plus/test";

import { type ClientTrustStorage, createClientTrustStore } from "./trustStore.ts";

function memoryTrust() {
  const items = new Map<string, string | Uint8Array>();
  const storage: ClientTrustStorage = {
    keyFormat: "bytes",
    transact: async (_keys, _mode, operation) =>
      operation({
        get: (key) => items.get(key),
        set: (key, value) => {
          items.set(key, typeof value === "string" ? value : value.slice());
        },
        delete: (key) => {
          items.delete(key);
        },
      }),
    announcePinChange: () => {},
    watchPin: () => () => {},
  };
  return createClientTrustStore(storage);
}

const key = (fill: number) => new Uint8Array(32).fill(fill);
const tower = (fill: number) => ({ environmentId: "tower", publicKey: key(fill), label: "Tower" });
const ids = (entries: ReadonlyArray<{ readonly environmentId: string }>) =>
  entries.map((entry) => entry.environmentId);

describe("introductions in the trust store", () => {
  it("ignores a server introducing itself", async () => {
    const trust = memoryTrust();
    await trust.replaceIntroductions("mac", [{ ...tower(7), environmentId: "mac" }, tower(7)]);
    expect(ids(await trust.readIntroductions())).toEqual(["tower"]);
    expect(await trust.readAdditionKey("mac")).toBeUndefined();
  });

  it("keeps at most eight computers per introducer", async () => {
    const trust = memoryTrust();
    await trust.replaceIntroductions(
      "mac",
      Array.from({ length: 12 }, (_, index) => ({ ...tower(7), environmentId: `pc-${index}` })),
    );
    expect(await trust.readIntroductions()).toHaveLength(8);
    expect(await trust.readAdditionKey("pc-8")).toBeUndefined();
  });

  it("skips invalid keys and empty labels", async () => {
    const trust = memoryTrust();
    await trust.replaceIntroductions("mac", [
      { ...tower(7), environmentId: "short", publicKey: new Uint8Array(16).fill(7) },
      { ...tower(7), environmentId: "zero", publicKey: key(0) },
      { ...tower(7), environmentId: "unnamed", label: "" },
      tower(7),
    ]);
    expect(ids(await trust.readIntroductions())).toEqual(["tower"]);
  });

  it("takes neither of two introducers that disagree, and names both", async () => {
    const trust = memoryTrust();
    expect(await trust.replaceIntroductions("mac", [tower(7)])).toEqual([]);
    expect(await trust.readAdditionKey("tower")).toMatchObject({ source: "introduced" });
    expect(await trust.replaceIntroductions("laptop", [tower(9)])).toEqual([
      {
        environmentId: "tower",
        label: "Tower",
        introducedBy: "laptop",
        keepsRememberedKey: false,
        disagreesWith: "mac",
      },
    ]);
    expect(await trust.readAdditionKey("tower")).toBeUndefined();
    expect(await trust.readIntroductions()).toEqual([]);
    // Reported once; the other introducer leaving settles it.
    expect(await trust.replaceIntroductions("laptop", [tower(9)])).toEqual([]);
    await trust.replaceIntroductions("mac", []);
    expect(await trust.readAdditionKey("tower")).toEqual({
      publicKey: key(9),
      source: "introduced",
    });
  });

  it("with a remembered key, blames only the introducer that disagrees with it", async () => {
    const trust = memoryTrust();
    await trust.rememberServerKey("tower", key(5), "2026-12-01");
    expect(await trust.replaceIntroductions("mac", [tower(9)])).toEqual([
      { environmentId: "tower", label: "Tower", introducedBy: "mac", keepsRememberedKey: true },
    ]);
    // A second introducer naming the key this device trusts is not the one at fault.
    expect(await trust.replaceIntroductions("laptop", [tower(5)])).toEqual([]);
    expect(await trust.readAdditionKey("tower")).toEqual({
      publicKey: key(5),
      source: "remembered",
    });
  });

  it("cuts an introduced computer's label to 64 characters", async () => {
    const trust = memoryTrust();
    await trust.replaceIntroductions("mac", [{ ...tower(7), label: "V".repeat(500) }]);
    expect((await trust.readIntroductions())[0]?.label).toBe("V".repeat(64));
    await trust.rememberServerKey("pc", key(5), "2026-12-01");
    const [conflict] = await trust.replaceIntroductions("mac", [
      { ...tower(7), environmentId: "pc", label: "P".repeat(500) },
    ]);
    expect(conflict?.label).toBe("P".repeat(64));
  });

  it("forgets what a server vouched for when it leaves", async () => {
    const trust = memoryTrust();
    await trust.replaceIntroductions("mac", [tower(7)]);
    await trust.replaceIntroductions("mac", []);
    expect(await trust.readIntroductions()).toEqual([]);
    expect(await trust.readAdditionKey("tower")).toBeUndefined();
  });

  it("applies a kept introduction again once the remembered key is forgotten", async () => {
    const trust = memoryTrust();
    await trust.rememberServerKey("tower", key(5), "2026-12-01");
    expect(await trust.replaceIntroductions("mac", [tower(9)])).toEqual([
      { environmentId: "tower", label: "Tower", introducedBy: "mac", keepsRememberedKey: true },
    ]);
    expect(await trust.readAdditionKey("tower")).toEqual({
      publicKey: key(5),
      source: "remembered",
    });
    expect(await trust.readIntroductions()).toEqual([]);
    await trust.forgetServerKey("tower");
    expect(await trust.readAdditionKey("tower")).toEqual({
      publicKey: key(9),
      source: "introduced",
    });
    expect(ids(await trust.readIntroductions())).toEqual(["tower"]);
  });
});
