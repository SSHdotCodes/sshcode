import {
  type CommandId,
  ProjectId,
  PROVIDER_DISPLAY_NAMES,
  type ProviderDriverKind,
  ProviderInstanceId,
  resolveProjectProviderInstanceEnabled,
  type ServerSettings,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

/** Only the command admitted through thread management checks its resolved run target.
 * A delegated request's first child message shares the parent command id.
 */
export const ProjectAdmissionCommandId = Context.Reference<CommandId | undefined>(
  "t3/orchestration-v2/ProjectAdmissionCommandId",
  { defaultValue: () => undefined },
);

export class ThreadManagementProviderInstanceDisabledError extends Schema.TaggedError<ThreadManagementProviderInstanceDisabledError>()(
  "ThreadManagementProviderInstanceDisabledError",
  { projectId: ProjectId, instanceId: ProviderInstanceId },
) {
  override get message(): string {
    const provider =
      PROVIDER_DISPLAY_NAMES[this.instanceId as string as ProviderDriverKind] ??
      `The provider "${this.instanceId}"`;
    return `${provider} is turned off for this project. Turn it on in Settings, or pick another model.`;
  }
}

/** The shared admission rule for messages, including answers dispatched inside a command. */
export const assertProviderInstanceEnabled = (
  settings: Pick<ServerSettings, "providerInstances" | "projectSettingsOverrides">,
  input: { readonly projectId: ProjectId; readonly instanceId: ProviderInstanceId },
) =>
  resolveProjectProviderInstanceEnabled(settings, input.projectId, input.instanceId)
    ? Effect.void
    : Effect.fail(new ThreadManagementProviderInstanceDisabledError(input));
