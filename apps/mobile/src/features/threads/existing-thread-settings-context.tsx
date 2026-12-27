import type { ModelPickerChoice } from "@t3tools/contracts";
import type {
  EnvironmentId,
  ModelSelection,
  ProjectId,
  ProviderInstanceId,
  ProviderInteractionMode,
  ProviderOptionDescriptor,
  ProviderOptionSelection,
  RuntimeMode,
} from "@t3tools/contracts";
import { createContext, use, useCallback, useMemo, useState, type ReactNode } from "react";

import type { ModelOption, ProviderGroup } from "../../lib/modelOptions";

export type ThreadSettingsSessionProps = {
  readonly environmentId: EnvironmentId | null;
  readonly projectId: ProjectId | null;
  readonly providerInstanceId?: ProviderInstanceId;
  /** A turn is running: the sheet says a pick does not change it. */
  readonly turnRunning?: boolean;
  /** Only existing chats pin model changes to their current account. */
  readonly currentThreadInstanceId?: ProviderInstanceId | undefined;
  /** The accounts an existing chat has a conversation on, the latest first (`chatAccounts`). */
  readonly usedInstanceIds?: ReadonlyArray<string> | undefined;
  /** Only the new-chat picker or a user-created chat updates device memory. */
  readonly rememberModelPicks?: boolean;
  /** The user picked a new chat's account by name: it is kept while other models are tried. */
  readonly accountPinned?: boolean | undefined;
  readonly lockedProviderInstanceId?: ProviderInstanceId;
  readonly providerGroups: ReadonlyArray<ProviderGroup>;
  readonly selectedModel: ModelSelection | null;
  readonly reportedModelSelection?: ModelSelection | null;
  readonly sessionDetails?:
    | import("@t3tools/client-runtime/state/harness-comparison").SessionConfiguration
    | null;
  /** `accountPinned`: the account was picked by name under Runs in. */
  readonly onSelectModel: (
    option: ModelOption,
    accountPinned: boolean,
    modelPick?: ModelPickerChoice,
  ) => void;
  readonly optionDescriptors: ReadonlyArray<ProviderOptionDescriptor>;
  readonly onUpdateOptionSelections: (
    selections: ReadonlyArray<ProviderOptionSelection>,
    modelPick?: ModelPickerChoice,
  ) => void;
  readonly runtimeMode: RuntimeMode;
  readonly interactionMode?: ProviderInteractionMode;
  readonly onUpdateInteractionMode?: (mode: ProviderInteractionMode) => void;
  readonly onUpdateRuntimeMode: (
    mode: RuntimeMode,
    options?: { readonly remember?: boolean },
  ) => void;
  /** A subagent works with its lead chat's access: the picker offers no runtime of its own. */
  readonly runtimeHidden?: boolean | undefined;
  readonly prompt?: string | undefined;
  readonly onPromptChange?: ((prompt: string) => void) | undefined;
};

export type ExistingThreadSettingsRouteSession = ThreadSettingsSessionProps & {
  readonly ownerId: string;
};

type ExistingThreadSettingsRouteContextValue = {
  readonly session: ExistingThreadSettingsRouteSession | null;
  readonly present: (session: ExistingThreadSettingsRouteSession) => void;
  readonly clear: (ownerId: string) => void;
};

const ExistingThreadSettingsRouteContext =
  createContext<ExistingThreadSettingsRouteContextValue | null>(null);

/**
 * Bridges the active thread's settings state into the root native sheet route.
 * Kept in its own leaf module so Stack.tsx does not evaluate ThreadSettingsSheet
 * (and its model picker / markdown dependencies) during cold launch.
 */
export function ExistingThreadSettingsRouteProvider(props: { readonly children: ReactNode }) {
  const [session, setSession] = useState<ExistingThreadSettingsRouteSession | null>(null);
  const present = useCallback((nextSession: ExistingThreadSettingsRouteSession) => {
    setSession(nextSession);
  }, []);
  const clear = useCallback((ownerId: string) => {
    setSession((current) => (current?.ownerId === ownerId ? null : current));
  }, []);
  const value = useMemo(() => ({ session, present, clear }), [clear, present, session]);

  return (
    <ExistingThreadSettingsRouteContext.Provider value={value}>
      {props.children}
    </ExistingThreadSettingsRouteContext.Provider>
  );
}

export function useExistingThreadSettingsRoutePresentation() {
  const value = use(ExistingThreadSettingsRouteContext);
  if (!value) {
    throw new Error(
      "useExistingThreadSettingsRoutePresentation must be used inside ExistingThreadSettingsRouteProvider.",
    );
  }
  return value;
}
