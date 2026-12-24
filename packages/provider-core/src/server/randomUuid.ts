import * as Effect from "effect/Effect";
import * as Random from "effect/Random";

/**
 * Every stored provider event takes an id, so this draws its 16 bytes in one step. The draws are
 * the ones `Random.nextIntBetween(0, 256, { halfOpen: true })` makes: a seeded `Random` gives
 * the same ids.
 */
export const randomUuidV4 = Effect.map(Random.Random, (random) => {
  let uuid = "";
  for (let index = 0; index < 16; index += 1) {
    let byte = Math.floor(random.nextDoubleUnsafe() * 256);
    if (index === 6) byte = (byte & 0x0f) | 0x40;
    if (index === 8) byte = (byte & 0x3f) | 0x80;
    if (index === 4 || index === 6 || index === 8 || index === 10) uuid += "-";
    uuid += byte < 16 ? `0${byte.toString(16)}` : byte.toString(16);
  }
  return uuid;
});
