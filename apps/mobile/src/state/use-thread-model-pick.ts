import { isPersonalPickerThread } from "@t3tools/shared/harnessDefaults";
import type { ModelPickerChoice } from "@t3tools/contracts";
import { findAcpApprovalModes } from "@t3tools/shared/acpComposer";
import {
  compatibleRuntimeModeForChoices,
  runtimeModeChoicesForSupportedModes,
} from "../features/threads/thread-settings-options";
import { resolveProviderOptionDescriptors } from "../lib/providerOptions";
import { useCallback } from "react";
import {
  AuthOrchestrationOperateScope,
  type ServerConfig,
  type ModelSelection,
  type RuntimeMode,
  type ServerProvider,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { findCatalogModel } from "@t3tools/client-runtime/new-chat-model";
import { modelSelectionForDispatch } from "../lib/modelOptions";
import { readEnvironmentScope } from "./session";
import { environmentServerConfigsAtom } from "./server";
import { appAtomRegistry } from "./atom-registry";
import { environmentThreadShells, threadEnvironment } from "./threads";
import { useAtomCommand } from "./use-atom-command";
import { setStickyComposerModelSelection } from "./use-composer-drafts";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";

function fallbackForPick(
  provider: ServerProvider | undefined,
  selection: ModelSelection,
  current: RuntimeMode,
) {
  if (!provider?.supportedRuntimeModes?.length) return undefined;
  const approvalModes = findAcpApprovalModes(
    resolveProviderOptionDescriptors({
      capabilities: findCatalogModel(provider, selection.model)?.capabilities,
      selections: selection.options,
    }),
  );
  const choices = runtimeModeChoicesForSupportedModes(
    provider.supportedRuntimeModes,
    provider.driver,
    approvalModes,
  );
  const compatible = compatibleRuntimeModeForChoices(current, choices);
  return compatible === current ? undefined : compatible;
}

const pendingCatalogChecks = new WeakMap<
  ReturnType<typeof environmentThreadShells.threadShellAtom>,
  () => void
>();

// A catalog can arrive after the user leaves the chat. Watch only until this
// pick has known modes or another thread setting supersedes it.
function reconcileWhenModesLoad(
  ref: ScopedThreadRef,
  selection: ModelSelection,
  current: RuntimeMode,
  apply: (mode: RuntimeMode) => void,
) {
  const shell = environmentThreadShells.threadShellAtom(ref);
  pendingCatalogChecks.get(shell)?.();
  function check() {
    if (pendingCatalogChecks.get(shell) !== stop) return;
    const thread = appAtomRegistry.get(shell);
    if (
      !thread ||
      thread.modelSelection.instanceId !== selection.instanceId ||
      thread.modelSelection.model !== selection.model ||
      thread.runtimeMode !== current
    ) {
      stop();
      return;
    }
    const provider = appAtomRegistry
      .get(environmentServerConfigsAtom)
      .get(ref.environmentId)
      ?.providers.find((candidate) => candidate.instanceId === selection.instanceId);
    if (!provider?.supportedRuntimeModes?.length) return;
    stop();
    const fallback = fallbackForPick(provider, thread.modelSelection, current);
    if (fallback && readEnvironmentScope(ref.environmentId, AuthOrchestrationOperateScope))
      apply(fallback);
  }
  const releaseShell = appAtomRegistry.subscribe(shell, check);
  const releaseConfig = appAtomRegistry.subscribe(environmentServerConfigsAtom, check);
  function stop() {
    pendingCatalogChecks.delete(shell);
    releaseShell();
    releaseConfig();
  }
  pendingCatalogChecks.set(shell, stop);
  check();
}

export function useThreadModelPick(
  selectedThread: Pick<
    EnvironmentThreadShell,
    "id" | "environmentId" | "modelSelection" | "runtimeMode" | "interactionMode" | "source"
  > | null,
  serverConfig: ServerConfig | null | undefined,
) {
  const pickThreadModel = useAtomCommand(threadEnvironment.updateMetadata);
  const pickThreadInteractionMode = useAtomCommand(threadEnvironment.setInteractionMode);
  const pickRuntime = useAtomCommand(threadEnvironment.setRuntimeMode);
  // Existing chat picks are thread commands, independent of the text draft.
  // The shared command scheduler orders a pick before a subsequent send.
  return useCallback(
    (value: ModelSelection, options?: { remember?: boolean; modelPick?: ModelPickerChoice }) => {
      if (
        !selectedThread ||
        !readEnvironmentScope(selectedThread.environmentId, AuthOrchestrationOperateScope)
      )
        return;
      const provider = serverConfig?.providers.find(
        (candidate) => candidate.instanceId === value.instanceId,
      );
      const changed =
        value.model !== selectedThread.modelSelection.model ||
        value.instanceId !== selectedThread.modelSelection.instanceId;
      const fallbackRuntimeMode = changed
        ? fallbackForPick(provider, value, selectedThread.runtimeMode)
        : undefined;
      const remember = options?.remember !== false && isPersonalPickerThread(selectedThread.source);
      const published = pickThreadModel({
        environmentId: selectedThread.environmentId,
        input: {
          threadId: selectedThread.id,
          ...(fallbackRuntimeMode && { fallbackRuntimeMode }),
          modelSelection: modelSelectionForDispatch(serverConfig, value),
          ...(options?.modelPick && remember && { modelPick: options.modelPick }),
        },
      });
      if (changed && !provider?.supportedRuntimeModes?.length) {
        const { environmentId, id: threadId, runtimeMode } = selectedThread;
        void published.then((result) => {
          if (result._tag === "Success") {
            reconcileWhenModesLoad(
              { environmentId, threadId },
              value,
              runtimeMode,
              (mode) => void pickRuntime({ environmentId, input: { threadId, runtimeMode: mode } }),
            );
          }
        });
      }
      if (
        provider?.showInteractionModeToggle === false &&
        selectedThread.interactionMode !== "default"
      ) {
        void pickThreadInteractionMode({
          environmentId: selectedThread.environmentId,
          input: { threadId: selectedThread.id, interactionMode: "default" },
        });
      }
      if (remember) setStickyComposerModelSelection(value);
    },
    [pickThreadModel, pickThreadInteractionMode, pickRuntime, serverConfig, selectedThread],
  );
}
