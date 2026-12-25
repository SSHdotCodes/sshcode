/** Why an account cannot take new work, and what is left of the catalog once those are gone. */
import {
  isProviderAvailable,
  type ProjectId,
  type ServerProvider,
  type ServerSettings,
} from "@t3tools/contracts";
import { accountAcceptsModel } from "@t3tools/shared/accountBalance";

import { accountUnavailable, heldAsBackup } from "./accountAvailability.ts";

/**
 * Whether its program takes work. One with a warning, such as a check that found nothing, does,
 * unless the warning is that nobody is signed in.
 */
export const providerTakesWork = (provider: ServerProvider) =>
  provider.enabled &&
  provider.installed &&
  (provider.status === "ready" ||
    (provider.status === "warning" && provider.auth.status !== "unauthenticated")) &&
  isProviderAvailable(provider);

export function providerConstraints(
  provider: ServerProvider | undefined,
  supportsOrchestrationV2: boolean,
): ReadonlyArray<string> {
  const constraints: Array<string> = [];
  if (!supportsOrchestrationV2) {
    constraints.push("No V2 provider adapter is registered.");
  }
  if (provider === undefined) return constraints;
  if (!provider.enabled) constraints.push("Provider instance is disabled.");
  if (!provider.installed) constraints.push("Provider executable is not installed.");
  if (!isProviderAvailable(provider)) {
    constraints.push(provider.unavailableReason ?? "Provider driver is unavailable.");
  }
  // How a person installs a missing program would only repeat the line above.
  if (provider.installed && (provider.status === "error" || provider.status === "disabled")) {
    constraints.push(provider.message ?? `Provider status is ${provider.status}.`);
  }
  if (provider.auth.status === "unauthenticated") {
    constraints.push("Provider is not authenticated.");
  }
  return constraints;
}

/**
 * Why an account cannot take a subagent task on `model` now, or undefined when it can: the check
 * delegate_task applies to every account it may hand a task to (not ready or signed out, at a
 * limit or failing, the model missing, hidden or disabled for the project, or gone, legacy or
 * superseded unless the user named it).
 */
export function accountRefusal(
  provider: ServerProvider,
  model: string,
  context: {
    readonly now: number;
    readonly supportsOrchestrationV2: boolean;
    readonly acceptsModel: (provider: ServerProvider, model: string) => boolean;
    readonly userNamedModel: boolean;
    readonly superseded: boolean;
    /** The whole catalog, so a backup account (`backupFor`) waits for the one it backs up. */
    readonly providers?: ReadonlyArray<ServerProvider>;
    /** The user named this account; a backup account then takes the task anyway. */
    readonly userNamedAccount?: boolean;
  },
): string | undefined {
  const constraints = providerConstraints(provider, context.supportsOrchestrationV2);
  if (constraints.length > 0)
    return `Provider ${provider.instanceId} cannot run a child task: ${constraints.join(" ")}`;
  const held =
    context.providers === undefined || context.userNamedAccount === true
      ? undefined
      : heldAsBackup(provider, context.providers, context.now, model);
  if (held !== undefined) return held;
  const account = accountUnavailable(provider, context.now, model);
  if (account !== undefined)
    return account.recheckAt === undefined
      ? account.reason
      : `${account.reason} Recheck ${account.recheckAt}.`;
  const advertised = provider.models.find((entry) => entry.slug === model);
  if (advertised === undefined) return `Model ${model} is unavailable on ${provider.instanceId}.`;
  if (!context.acceptsModel(provider, model))
    return `${model} is hidden or switched off for ${provider.instanceId}.`;
  if (!context.userNamedModel) {
    if (advertised.unavailableReason !== undefined)
      return `${model} on ${provider.instanceId} failed as gone: ${advertised.unavailableReason}`;
    if (advertised.isLegacy || context.superseded)
      return `${model} is not a current model on ${provider.instanceId}.`;
  }
  return undefined;
}

/**
 * The catalog cut down to the models a new session nobody named could start on now, by
 * `accountRefusal`'s rules. What the model router chooses from. Older releases are still in it:
 * the router leaves them out itself, by accounts that cannot start now as well.
 */
export function startableProviders(input: {
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly settings: Pick<
    ServerSettings,
    "providerInstances" | "projectSettingsOverrides" | "providerModelPreferences"
  >;
  readonly projectId: ProjectId | null;
  readonly now: number;
  /** Instances this server has an adapter for. Leave out for another computer's catalog. */
  readonly orchestrationCapableInstanceIds?: ReadonlySet<string> | undefined;
  /** A need of this session, such as reading images. */
  readonly accepts?: (provider: ServerProvider, model: ServerProvider["models"][number]) => boolean;
}): ReadonlyArray<ServerProvider> {
  const { providers, now } = input;
  const acceptsModel = accountAcceptsModel(input.settings, input.projectId);
  return providers.flatMap((provider) => {
    const { instanceId } = provider;
    const models = provider.models.filter(
      (model) =>
        input.accepts?.(provider, model) !== false &&
        accountRefusal(provider, model.slug, {
          now,
          providers,
          supportsOrchestrationV2: input.orchestrationCapableInstanceIds?.has(instanceId) ?? true,
          acceptsModel,
          userNamedModel: false,
          superseded: false,
        }) === undefined,
    );
    return models.length === 0 ? [] : [{ ...provider, models }];
  });
}
