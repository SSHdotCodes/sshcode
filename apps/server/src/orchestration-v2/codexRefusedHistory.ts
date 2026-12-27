import type { OrchestrationV2ProviderFailure } from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

/** OpenAI's code for a saved conversation it cannot read, as after a change of account. */
export const CODEX_HISTORY_REFUSED = "invalid_encrypted_content";

const decodeRefusal = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({ error: Schema.Struct({ code: Schema.Literal(CODEX_HISTORY_REFUSED) }) }),
  ),
);

/** A match retires the session. Trust the API error code, never a mention in another error. */
export function codexHistoryRefused(
  failure: Pick<OrchestrationV2ProviderFailure, "code" | "message">,
): boolean {
  if (failure.code === CODEX_HISTORY_REFUSED) return true;
  // Older builds stored the raw API response under Codex's generic error code.
  return (
    (failure.code === "other" || failure.code === "badRequest" || failure.code === null) &&
    failure.message.includes(CODEX_HISTORY_REFUSED) &&
    Option.isSome(decodeRefusal(failure.message))
  );
}
