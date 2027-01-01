import { AuthSettingsWriteScope, EnvironmentAuthorizationError } from "@t3tools/contracts";
import { readEnvironmentScope } from "../../state/session";
import type { AtomCommandResult } from "@t3tools/client-runtime/state/runtime";
import {
  type EnvironmentId,
  type ProjectId,
  type ProjectScript,
  type ResolvedKeybindingsConfig,
  type ServerSettings,
} from "@t3tools/contracts";
import { resolveProjectScripts } from "@t3tools/shared/projectScripts";
import { clearProjectSettingsOverrides } from "@t3tools/shared/projectSettings";
import * as Cause from "effect/Cause";
import * as Equal from "effect/Equal";
import { AsyncResult } from "effect/reactivity";
import { useRef, useState } from "react";

import {
  decodeProjectScriptKeybindingRule,
  keybindingValueForCommand,
} from "../../lib/projectScriptKeybindings";
import {
  buildProjectScript,
  commandForProjectScript,
  nextProjectScriptId,
  releaseClaimedRoles,
} from "../../projectScripts";
import { useProjects } from "../../state/entities";
import { serverEnvironment } from "../../state/server";
import { settingSaveFailure } from "../../state/settingSaveNotice";
import { useAtomCommand } from "../../state/use-atom-command";
import type { NewProjectScriptInput, ProjectScriptEditorRequest } from "../projectScriptEditor";
import { toastManager } from "../ui/toast";

function reportScriptFailure(
  cause: unknown,
  computer?: string,
  saved: readonly string[] = [],
  shortcut = false,
): AtomCommandResult<void, unknown> {
  const reason = settingSaveFailure(cause);
  const title = shortcut
    ? reason === null
      ? "Actions saved, shortcut not confirmed"
      : "Actions saved, shortcut not saved"
    : reason === null
      ? "Action save not confirmed"
      : saved.length > 0
        ? "Actions saved on some computers"
        : "Could not save project actions";
  const description = [
    (computer ? `${computer}: ` : "") + (reason ?? "Check before trying again."),
    saved.length ? `Actions saved on ${saved.join(", ")}.` : "",
  ]
    .filter(Boolean)
    .join(" ");
  toastManager.add({
    type: "error",
    title,
    description,
    data: { whenNamesHidden: { description: "Check your project actions before trying again." } },
  });
  return AsyncResult.failure(Cause.fail(new Error(`${title}. ${description}`)));
}

interface ActionTarget {
  environmentId: EnvironmentId;
  label: string;
  settings: ServerSettings;
  keybindings: ResolvedKeybindingsConfig;
  project?: { id: ProjectId; scripts: readonly ProjectScript[] };
}

function currentScripts({ settings, project }: ActionTarget) {
  return project ? resolveProjectScripts(settings, project) : settings.defaultProjectScripts;
}

/**
 * Edits the action list on every target: the environment default when there is
 * no project, else that project's override entry, then saves changed shortcuts.
 */
export function useProjectScriptSettings(targets: readonly ActionTarget[]) {
  const projects = useProjects();
  const [saving, setSaving] = useState(false);
  const savingRef = useRef(false);
  const lastAdd = useRef<{
    request: ProjectScriptEditorRequest;
    id: string;
    /** Every version sent so far: a computer can have kept any of them. */
    sent: readonly ProjectScript[];
  } | null>(null);
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings, "project actions update");
  const upsertKeybinding = useAtomCommand(
    serverEnvironment.upsertKeybinding,
    "action shortcut update",
  );
  const removeKeybinding = useAtomCommand(
    serverEnvironment.removeKeybinding,
    "action shortcut removal",
  );

  async function persist(
    transform: (current: readonly ProjectScript[]) => readonly ProjectScript[] | null,
    scriptId?: string,
    keybinding?: string | null,
  ): Promise<AtomCommandResult<void, unknown>> {
    if (savingRef.current || targets.length === 0) {
      const message = "No available computer, or another action change is saving.";
      toastManager.add({ type: "error", title: "Actions not saved", description: message });
      return AsyncResult.failure(Cause.fail(new Error(message)));
    }
    if (
      targets.some(
        ({ environmentId }) => !readEnvironmentScope(environmentId, AuthSettingsWriteScope),
      )
    ) {
      return reportScriptFailure(
        new EnvironmentAuthorizationError({
          requiredScope: AuthSettingsWriteScope,
          message: "This connection cannot change this computer's settings.",
        }),
      );
    }
    savingRef.current = true;
    setSaving(true);
    try {
      const saved: string[] = [];
      for (const target of targets) {
        const { environmentId, settings, keybindings, project } = target;
        const current = currentScripts(target);
        const nextScripts = transform(current);
        const effectiveScripts = nextScripts ?? settings.defaultProjectScripts;
        const result = await updateSettings({
          environmentId,
          input: {
            patch: project
              ? {
                  projectSettingsOverrideKeys: ["defaultProjectScripts"],
                  projectSettingsOverrides: {
                    [project.id]:
                      nextScripts === null
                        ? clearProjectSettingsOverrides(settings, project.id, [
                            "defaultProjectScripts",
                          ])
                        : {
                            ...settings.projectSettingsOverrides[project.id],
                            defaultProjectScripts: nextScripts,
                          },
                  },
                }
              : { defaultProjectScripts: nextScripts ?? [] },
          },
        });
        if (result._tag === "Failure")
          return reportScriptFailure(result.cause, target.label, saved);
        saved.push(target.label);
        // Editing one action omits an untouched shortcut. Clearing it sends null.
        if (scriptId !== undefined && keybinding === undefined) continue;
        const changedIds = scriptId
          ? [scriptId]
          : current
              .filter((script) => !effectiveScripts.some((next) => next.id === script.id))
              .map((script) => script.id);
        for (const id of changedIds) {
          const command = commandForProjectScript(id);
          const previousValue = keybindingValueForCommand(keybindings, command);
          const previous = previousValue
            ? decodeProjectScriptKeybindingRule({ keybinding: previousValue, command })
            : null;
          const next = decodeProjectScriptKeybindingRule({ keybinding, command });
          const retainedElsewhere =
            !nextScripts?.some((script) => script.id === id) &&
            ((project && settings.defaultProjectScripts.some((script) => script.id === id)) ||
              Object.entries(settings.projectSettingsOverrides).some(
                ([projectId, entry]) =>
                  projectId !== project?.id &&
                  entry.defaultProjectScripts?.some((script) => script.id === id),
              ) ||
              projects.some(
                (other) =>
                  other.environmentId === environmentId &&
                  other.id !== project?.id &&
                  (project ? resolveProjectScripts(settings, other) : other.scripts).some(
                    (script) => script.id === id,
                  ),
              ));
          const bindingResult = next
            ? await upsertKeybinding({
                environmentId,
                input:
                  previous && previous.key !== next.key ? { ...next, replace: previous } : next,
              })
            : previous && !retainedElsewhere
              ? await removeKeybinding({ environmentId, input: previous })
              : null;
          if (bindingResult?._tag === "Failure")
            return reportScriptFailure(bindingResult.cause, target.label, saved, true);
        }
      }
      return AsyncResult.success(undefined);
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  }

  async function submit(
    scriptId: string | null,
    input: NewProjectScriptInput,
    request?: ProjectScriptEditorRequest | null,
  ) {
    // Check every computer before transferring a setup or settle role from another action.
    if (
      scriptId !== null &&
      targets.some((target) => !currentScripts(target).some((script) => script.id === scriptId))
    ) {
      return reportScriptFailure(
        new Error("This action is gone. Check the project actions and try again."),
      );
    }
    const existingIds = [
      ...projects.flatMap((project) => project.scripts.map((script) => script.id)),
      ...targets.flatMap(({ settings, project }) =>
        [
          ...settings.defaultProjectScripts,
          ...Object.values(settings.projectSettingsOverrides).flatMap(
            (entry) => entry.defaultProjectScripts ?? [],
          ),
          ...(project?.scripts ?? []),
        ].map((script) => script.id),
      ),
    ];
    // A shortcut or a later computer can fail after the action was already saved.
    // Retry that same Add, without taking over an action another window has changed.
    const retry = request && lastAdd.current?.request === request ? lastAdd.current : null;
    const id = scriptId ?? retry?.id ?? nextProjectScriptId(input.name, existingIds);
    const next = buildProjectScript(id, input);
    if (
      retry &&
      targets.some((target) =>
        currentScripts(target).some(
          (script) =>
            script.id === id &&
            !Equal.equals(script, next) &&
            !retry.sent.some((sent) => Equal.equals(script, sent)),
        ),
      )
    ) {
      return reportScriptFailure(new Error("This action changed. Reopen it before saving."));
    }
    if (scriptId === null && request && !savingRef.current)
      lastAdd.current = { request, id, sent: [...(retry?.sent ?? []), next] };
    const result = await persist(
      (current) => {
        const updated = current.map((script) =>
          script.id === id ? next : releaseClaimedRoles(script, input),
        );
        return scriptId === null && !current.some((script) => script.id === id)
          ? [...updated, next]
          : updated;
      },
      id,
      input.keybinding,
    );
    if (result._tag === "Success") lastAdd.current = null;
    return result;
  }

  return { saving, persist, submit };
}
