import { agentExit } from "@t3tools/client-runtime/state/provider-error-presentation";

/**
 * The chat's own error, above its messages. An agent that ended between turns interrupted nothing,
 * so there is nothing to try again.
 */
export function threadErrorText(error: string): string {
  const exit = agentExit(error);
  return exit ? `${exit} Your next message starts it again.` : error;
}
