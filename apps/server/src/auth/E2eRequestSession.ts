import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import type { AuthenticatedSession } from "./EnvironmentAuth.ts";

/**
 * The end-to-end session a request runs inside (design v3 §8.1, §8.5).
 * Provided by the encrypted socket for its inner HTTP requests and its RPC
 * session; plaintext requests never have it. When present, authentication
 * returns this session and reads no header, cookie or query credential, and
 * bearer URLs minted under it carry a flag that only works under it again.
 */
export class E2eRequestSession extends Context.Service<
  E2eRequestSession,
  {
    readonly session: AuthenticatedSession;
    readonly devicePublicKey?: Uint8Array | undefined;
  }
>()("t3/auth/E2eRequestSession") {}

/** Whether the current request runs inside an end-to-end session. */
export const isInside = Effect.map(Effect.serviceOption(E2eRequestSession), Option.isSome);

/** Field set inside the signed payload of URLs minted inside a session (§8.5). */
const FLAG = "e2e";

/** Adds the session flag to a signed-URL payload's JSON when minted inside a session. */
export const flagPayload = (json: string, inside: boolean): string =>
  inside ? JSON.stringify({ ...JSON.parse(json), [FLAG]: true }) : json;

/** Whether a verified payload's JSON was minted inside a session. */
export const isFlagged = (json: string): boolean => {
  try {
    const parsed: unknown = JSON.parse(json);
    return typeof parsed === "object" && parsed !== null && FLAG in parsed;
  } catch {
    return true;
  }
};
