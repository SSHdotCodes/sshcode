import * as Context from "effect/Context";

/**
 * Set only around a command a user's own client sent over its connection: never an agent's, a
 * delegated or an automatic one.
 */
export const UserClientCommand = Context.Reference<boolean>(
  "t3/orchestration-v2/UserClientCommand",
  { defaultValue: () => false },
);
