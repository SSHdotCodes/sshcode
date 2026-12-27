import {
  activeProviderFailure,
  type ModelSelection,
  OrchestratorMcpFailure,
  type OrchestratorMcpTarget,
  type ProviderInstanceId,
  type ServerProvider,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import type * as Option from "effect/Option";

import { invalidOptionSelections } from "../mcp/agentEffort.ts";
import { accountUnavailable, heldAsBackup } from "./accountAvailability.ts";
import * as AccountLoadService from "./AccountLoadService.ts";
import { accountRefusal } from "./accountRefusal.ts";

/**
 * The user's other account that should start a subagent in place of the one its target resolved
 * to, and why; undefined to stay. Every delegate_task goes through here. Only accounts that share
 * their chats and take this very model with these options stand in for each other. Counts the
 * session as started on the account it goes to.
 *
 * Fails for a backup account that is held back. Any other refusal of `provider` is the caller's.
 */
export const pickDelegatedAccount = Effect.fnUntraced(function* (
  accountLoad: Option.Option<AccountLoadService.AccountLoadService["Service"]>,
  input: {
    /** The account asked for, inherited, or found for the harness. */
    readonly provider: ServerProvider;
    readonly modelSelection: ModelSelection;
    readonly target: OrchestratorMcpTarget | undefined;
    /** The model router named the account in `target`, not the agent. */
    readonly routed: boolean;
    readonly providers: ReadonlyArray<ServerProvider>;
    /** The user's `balanceAccounts` setting. */
    readonly balance: boolean;
    /** The inherited account hides this model. Only an eligible sibling can take it. */
    readonly excludeCurrent?: boolean;
    readonly acceptsModel: (provider: ServerProvider, model: string) => boolean;
    readonly rulesOut?: (model: string, instanceId: ProviderInstanceId) => boolean;
    readonly supportsOrchestrationV2: (instanceId: ProviderInstanceId) => boolean;
    readonly enabledForProject?: (instanceId: ProviderInstanceId) => Effect.Effect<boolean>;
  },
) {
  const { provider, providers, modelSelection, target } = input;
  const { model, options } = modelSelection;
  const now = yield* Clock.currentTimeMillis;
  const userNamedModel = target?.userNamedModel === true;
  const userNamedAccount = target?.userNamedAccount === true;
  const held = userNamedAccount ? undefined : heldAsBackup(provider, providers, now, model);
  if (held !== undefined)
    return yield* new OrchestratorMcpFailure({ code: "account_unavailable", message: held });

  const account = accountUnavailable(provider, now, model);
  const refusal = activeProviderFailure(provider, now, model)?.kind;
  // Running out of credit only warns, and what else an account refuses on is not its siblings'
  // to solve, but for a sign-out of one the agent did not name.
  const movable =
    account === undefined ||
    (account.recheckAt !== undefined && refusal === "usage_limit") ||
    (refusal === "authentication_error" && target?.providerInstanceId === undefined);
  const balance = input.balance && !userNamedAccount && movable;

  // Filter before asking for a pick, so an account that cannot take it cannot hide one that can
  // by having the most room.
  const group = provider.continuation?.groupKey;
  const siblings =
    balance && group !== undefined
      ? providers.filter(
          (candidate) =>
            candidate.instanceId !== provider.instanceId &&
            candidate.driver === provider.driver &&
            candidate.continuation?.groupKey === group,
        )
      : [];
  const candidates = yield* Effect.filter(siblings, (candidate) => {
    const { instanceId } = candidate;
    const refused = accountRefusal(candidate, model, {
      now,
      supportsOrchestrationV2: input.supportsOrchestrationV2(instanceId),
      acceptsModel: input.acceptsModel,
      providers,
      userNamedModel,
      // The same model on the same kind of account: the caller has already said that it may run.
      superseded: false,
    });
    const descriptors = candidate.models.find(({ slug }) => slug === model)?.capabilities
      ?.optionDescriptors;
    return refused !== undefined ||
      (!userNamedModel && input.rulesOut?.(model, instanceId) === true) ||
      (options !== undefined && invalidOptionSelections(options, descriptors).length > 0)
      ? Effect.succeed(false)
      : (input.enabledForProject?.(instanceId) ?? Effect.succeed(true));
  });
  if (input.excludeCurrent && candidates.length === 0) return undefined;
  return yield* AccountLoadService.pickAccount(accountLoad, {
    current: provider,
    candidates,
    ...(input.excludeCurrent && {
      accepts: (candidate) => candidate.instanceId !== provider.instanceId,
    }),
    model,
    options,
    limitReached: account !== undefined && refusal === "usage_limit",
    named: target?.providerInstanceId !== undefined && !input.routed,
    balance,
    now,
  });
});
