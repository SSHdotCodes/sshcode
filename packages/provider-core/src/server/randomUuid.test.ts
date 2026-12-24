import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Random from "effect/Random";

import { randomUuidV4 } from "./randomUuid.ts";

// The definition stored ids were always drawn with, one Random call per byte.
const uuidByteByByte = Effect.all(
  Array.from({ length: 16 }, () => Random.nextIntBetween(0, 256, { halfOpen: true })),
).pipe(
  Effect.map((bytes) => {
    bytes[6] = (bytes[6]! & 0x0f) | 0x40;
    bytes[8] = (bytes[8]! & 0x3f) | 0x80;
    const hex = bytes.map((byte) => byte.toString(16).padStart(2, "0")).join("");
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
  }),
);

it.effect("draws the same ids from a seeded Random as one call per byte", () =>
  Effect.gen(function* () {
    const draw = (uuid: typeof randomUuidV4) =>
      Effect.replicateEffect(uuid, 50).pipe(Random.withSeed("stored ids"));
    const ids = yield* draw(randomUuidV4);
    assert.deepStrictEqual(ids, yield* draw(uuidByteByByte));
    assert.isTrue(
      ids.every((id) =>
        /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(id),
      ),
    );
  }),
);
