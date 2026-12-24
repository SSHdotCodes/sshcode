import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import { savedDigest, schemaShape, usableDigest } from "./savedDigest.ts";

const shapeOf = (schema: Schema.Top) => schemaShape(schema.ast);

describe("saved digests", () => {
  it("counts a digest this app saved, and no other", () => {
    expect(usableDigest(savedDigest("sha256-one"))).toBe("sha256-one");
    expect(usableDigest(undefined)).toBeUndefined();
    // Saved before digests carried a shape, or by an app that knew other settings.
    expect(usableDigest("sha256-one")).toBeUndefined();
    expect(usableDigest("zz123:sha256-one")).toBeUndefined();
  });

  it("notices a new setting, a new choice and a changed type, however deep", () => {
    const settings = (inner: Schema.Top) =>
      shapeOf(Schema.Struct({ list: Schema.Array(Schema.Struct({ inner })) }));
    const before = settings(Schema.Struct({ side: Schema.Literals(["left", "right"]) }));
    expect(settings(Schema.Struct({ side: Schema.Literals(["left", "right"]) }))).toBe(before);
    const changed = [
      settings(Schema.Struct({ side: Schema.Literals(["left", "right", "top"]) })),
      settings(Schema.Struct({ side: Schema.String })),
      settings(
        Schema.Struct({
          side: Schema.Literals(["left", "right"]),
          size: Schema.optionalKey(Schema.Number),
        }),
      ),
    ];
    expect(new Set([before, ...changed]).size).toBe(4);
  });
});
