import { sha256 } from "@noble/hashes/sha2";
import * as Hex from "effect/encoding/Hex";

/** Content-based compare-and-set works across restarts and disagreeing device clocks.
 * Empty text is absence, including after a successful send. */
export function draftFingerprint(text: string): string {
  return text === "" ? "" : Hex.encode(sha256(new TextEncoder().encode(text)));
}
