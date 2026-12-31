import type {
  EditorId,
  EnvironmentId,
  ProjectScript,
  ResolvedKeybindingsConfig,
  ThreadId,
} from "@t3tools/contracts";

import type { DraftId } from "../../composerDraftStore";
import { usePrivacyLabel } from "../../hooks/usePrivacyMode";
import { useT3ProjectFileScripts } from "../../hooks/useT3ProjectFileScripts";
import { type EnvMode, type EnvironmentOption } from "../BranchToolbar.logic";
import { BranchToolbar } from "../BranchToolbar";
import BaseGitActionsControl from "../GitActionsControl";
import ProjectScriptsControl, {
  type NewProjectScriptInput,
  type ProjectScriptActionResult,
} from "../ProjectScriptsControl";
import { LinkIcon } from "lucide-react";
import { memo, type ComponentProps } from "react";
import type { SessionConfiguration } from "@t3tools/client-runtime/state/harness-comparison";
import { ThreadDetailsCard } from "./ThreadDetailsCard";
import { ThreadDetailsControl } from "./ThreadDetailsControl";
import { OpenInPicker } from "./OpenInPicker";
import {
  THREAD_DETAILS_PANEL_ICON_CLASS,
  THREAD_DETAILS_PANEL_LABEL_CLASS,
} from "./threadDetailsPanelStyles";
import { ThreadDetailsSection } from "./ThreadDetailsSection";
import { ThreadAutomationsPanel } from "./ThreadAutomationsPanel";
import { ThreadRelationshipsPanel } from "./ThreadRelationshipsControl";
import {
  ThreadDetailsAccountNotice,
  ThreadDetailsUsage,
  type ThreadDetailsUsageInput,
} from "./ThreadDetailsUsage";

const GitActionsControl = memo(BaseGitActionsControl);

export interface ThreadDetailsPanelProps extends Pick<
  ComponentProps<typeof ThreadDetailsCard>,
  "anchor" | "handle" | "onPresentationChange" | "defaultInlineOpen"
> {
  /** Shown as the card's first line when two chats are open so the user knows which chat it describes. */
  chatTitle?: string | undefined;
  forceNewWorktree?: boolean;
  environmentId: EnvironmentId;
  threadId: ThreadId;
  draftId?: DraftId;
  activeProjectName: string | undefined;
  activeProjectScripts: ReadonlyArray<ProjectScript> | undefined;
  preferredScriptId: string | null;
  keybindings: ResolvedKeybindingsConfig;
  availableEditors: ReadonlyArray<EditorId>;
  showOpenInPicker: boolean;
  gitCwd: string | null;
  isGitRepo: boolean;
  envLocked: boolean;
  availableEnvironments: readonly EnvironmentOption[];
  autoEnvironmentLabel?: string | undefined;
  onAutoEnvironment?: (() => void) | undefined;
  onEnvironmentChange: (environmentId: EnvironmentId) => void;
  onEnvModeChange: (mode: EnvMode) => void;
  /** The thread's env mode as ChatView resolves it. */
  envMode: EnvMode;
  activeThreadBranchOverride?: string | null;
  onActiveThreadBranchOverrideChange?: (branch: string | null) => void;
  startFromOrigin: boolean;
  onStartFromOriginChange: (startFromOrigin: boolean) => void;
  onCheckoutPullRequestRequest?: (reference: string) => void;
  onComposerFocusRequest: () => void;
  onOpenChanges?: () => void;
  /** Lists the web addresses written in the chat. */
  onOpenLinks?: () => void;
  onRunProjectScript: (script: ProjectScript) => void;
  onAddProjectScript: (input: NewProjectScriptInput) => Promise<ProjectScriptActionResult>;
  onUpdateProjectScript: (
    scriptId: string,
    input: NewProjectScriptInput,
  ) => Promise<ProjectScriptActionResult>;
  onDeleteProjectScript: (scriptId: string) => Promise<ProjectScriptActionResult>;
  /** Usage limits and context for the chat's provider. */
  sessionDetails?: SessionConfiguration | null;
  usage?: ThreadDetailsUsageInput | undefined;
}

/** Beside a chat that redraws with its streamed reply, so it redraws only for props of its own. */
export const ThreadDetailsPanel = memo(function ThreadDetailsPanel(props: ThreadDetailsPanelProps) {
  const privateLabel = usePrivacyLabel();
  const displayChatTitle = props.chatTitle
    ? privateLabel("Chat", props.threadId, props.chatTitle)
    : undefined;
  const fileScripts = useT3ProjectFileScripts(
    props.environmentId,
    props.activeProjectScripts ? props.gitCwd : null,
  );
  const activeThreadRef = { environmentId: props.environmentId, threadId: props.threadId };
  const branchToolbarProps = {
    showGitControls: props.isGitRepo,
    environmentId: props.environmentId,
    threadId: props.threadId,
    ...(props.draftId ? { draftId: props.draftId } : {}),
    onEnvModeChange: props.onEnvModeChange,
    startFromOrigin: props.startFromOrigin,
    onStartFromOriginChange: props.onStartFromOriginChange,
    envMode: props.envMode,
    ...(props.activeThreadBranchOverride !== undefined
      ? { activeThreadBranchOverride: props.activeThreadBranchOverride }
      : {}),
    ...(props.onActiveThreadBranchOverrideChange
      ? { onActiveThreadBranchOverrideChange: props.onActiveThreadBranchOverrideChange }
      : {}),
    envLocked: props.envLocked,
    forceNewWorktree: props.forceNewWorktree ?? false,
    onComposerFocusRequest: props.onComposerFocusRequest,
    ...(props.onCheckoutPullRequestRequest
      ? { onCheckoutPullRequestRequest: props.onCheckoutPullRequestRequest }
      : {}),
  };

  return (
    <ThreadDetailsCard
      threadRef={{ environmentId: props.environmentId, threadId: props.threadId }}
      anchor={props.anchor}
      handle={props.handle}
      onPresentationChange={props.onPresentationChange}
      defaultInlineOpen={props.defaultInlineOpen ?? true}
    >
      {(density) => (
        <>
          {displayChatTitle ? (
            <div
              data-thread-details-chat-title
              className="truncate border-b border-border/65 px-4.5 py-2.5 font-medium text-foreground text-xs"
            >
              {displayChatTitle}
            </div>
          ) : null}
          {/* What the owner must act on leads the card, then the computer, the work in
              flight, the next event, and what is left to spend. */}
          {props.usage ? (
            <ThreadDetailsAccountNotice
              providerInstanceId={props.usage.providerInstanceId}
              model={props.usage.model}
              providers={props.usage.providers}
              environmentId={props.environmentId}
            />
          ) : null}
          <ThreadDetailsSection
            headingId="thread-details-workspace-heading"
            title="Workspace"
            separated={false}
            showHeading={false}
          >
            <div className="flex flex-col">
              {density === "full" ? (
                <BranchToolbar
                  layout="panel"
                  panelSection="workspace"
                  availableEnvironments={props.availableEnvironments}
                  onEnvironmentChange={props.onEnvironmentChange}
                  autoEnvironmentLabel={props.autoEnvironmentLabel}
                  onAutoEnvironment={props.onAutoEnvironment}
                  {...branchToolbarProps}
                />
              ) : null}

              {density !== "essential" && props.showOpenInPicker ? (
                <OpenInPicker
                  keybindings={props.keybindings}
                  environmentId={props.environmentId}
                  availableEditors={props.availableEditors}
                  openInCwd={props.gitCwd}
                  displayMode="panel"
                />
              ) : null}

              {/* Scripts show once a project has some; adding one lives in project settings. */}
              {props.activeProjectScripts &&
              (props.activeProjectScripts.length > 0 || fileScripts.length > 0) ? (
                <ProjectScriptsControl
                  environmentId={props.environmentId}
                  displayMode="panel"
                  scripts={props.activeProjectScripts}
                  fileScripts={fileScripts}
                  preferredScriptId={props.preferredScriptId}
                  onRunScript={props.onRunProjectScript}
                  onAddScript={props.onAddProjectScript}
                  onUpdateScript={props.onUpdateProjectScript}
                  onDeleteScript={props.onDeleteProjectScript}
                />
              ) : null}

              {density !== "essential" && props.onOpenLinks ? (
                <ThreadDetailsControl onClick={props.onOpenLinks}>
                  <LinkIcon aria-hidden className={THREAD_DETAILS_PANEL_ICON_CLASS} />
                  <span className={THREAD_DETAILS_PANEL_LABEL_CLASS}>Links</span>
                </ThreadDetailsControl>
              ) : null}
            </div>
          </ThreadDetailsSection>

          {/* A folder without Git shows no Git section; "Initialize Git" is not a panel action. */}
          {props.gitCwd && props.isGitRepo ? (
            <ThreadDetailsSection
              headingId="thread-details-version-control-heading"
              title="Version Control"
              showHeading={false}
              separated={density === "full"}
            >
              <div className="flex flex-col">
                <BranchToolbar layout="panel" panelSection="branch" {...branchToolbarProps} />
                {props.activeProjectName ? (
                  <GitActionsControl
                    displayMode="panel"
                    compact={density !== "full"}
                    gitCwd={props.gitCwd}
                    activeThreadRef={activeThreadRef}
                    onComposerFocusRequest={props.onComposerFocusRequest}
                    {...(props.draftId ? { draftId: props.draftId } : {})}
                    {...(props.onOpenChanges ? { onOpenChanges: props.onOpenChanges } : {})}
                  />
                ) : null}
              </div>
            </ThreadDetailsSection>
          ) : null}

          {!props.draftId ? (
            <ThreadRelationshipsPanel
              environmentId={props.environmentId}
              threadId={props.threadId}
            />
          ) : null}

          {density === "full" && !props.draftId ? (
            <ThreadAutomationsPanel environmentId={props.environmentId} threadId={props.threadId} />
          ) : null}

          {props.usage ? (
            <ThreadDetailsUsage
              {...props.usage}
              environmentId={props.environmentId}
              threadId={props.draftId ? null : props.threadId}
              session={props.draftId ? null : props.sessionDetails}
            />
          ) : null}
        </>
      )}
    </ThreadDetailsCard>
  );
});
