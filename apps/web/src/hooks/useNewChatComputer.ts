import { EnvironmentId } from "@t3tools/contracts";
import type { EnvironmentConnectionPhase } from "@t3tools/client-runtime/connection";
import * as Schema from "effect/Schema";

import { useLocalStorage } from "./useLocalStorage";

const NEW_CHAT_COMPUTER_KEY = "t3code:new-chat-computer";
const StoredComputer = Schema.NullOr(EnvironmentId);

export function useNewChatComputerPreference() {
  return useLocalStorage(NEW_CHAT_COMPUTER_KEY, null, StoredComputer);
}

export function resolveRememberedNewChatComputer(
  remembered: EnvironmentId | null,
  environments: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly connection: { readonly phase: EnvironmentConnectionPhase };
  }>,
): EnvironmentId | null {
  return environments.some(
    ({ environmentId, connection }) =>
      environmentId === remembered && connection.phase === "connected",
  )
    ? remembered
    : null;
}
