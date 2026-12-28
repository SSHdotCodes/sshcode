import { useAtomValue } from "@effect/atom-react";
import { createContext, use, type ReactNode } from "react";
import type { PullRequestAction } from "@t3tools/contracts";
import { useShortcutModifierState } from "~/shortcutModifierState";
import { pullRequestEnvironment } from "~/state/pullRequests";
import { useUiStateStore } from "~/uiStateStore";
import { Button } from "../ui/button";
import { Spinner } from "../ui/spinner";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { resolvePullRequestMergeMethod } from "./pullRequestDetail.logic";
import { PullRequestGlyph } from "./pullRequestIcons";
import { pullRequestQuickActions, type EnvironmentPullRequestEntry } from "./pullRequestList.logic";
import {
  usePullRequestActionRunner,
  usePullRequestDefaultMergeMethodResolver,
} from "./usePullRequestActions";

type PullRequestSpeedActionEntry = Pick<
  EnvironmentPullRequestEntry,
  "environmentId" | "projectId" | "host" | "repository" | "number" | "state" | "isDraft"
> & { readonly stack?: object | undefined };

export interface PullRequestSpeedActionResult<Entry = EnvironmentPullRequestEntry> {
  readonly entry: Entry;
  readonly action: PullRequestAction;
}

const SpeedMode = createContext(false);

/** Shift changes only the action strips. Keep the page and row contents out of that update. */
export function PullRequestSpeedMode({ children }: { children: ReactNode }) {
  const modifiers = useShortcutModifierState(true);
  const visible =
    modifiers.shiftKey && !modifiers.metaKey && !modifiers.ctrlKey && !modifiers.altKey;
  return <SpeedMode value={visible}>{children}</SpeedMode>;
}

/** No detail or stack reads until a merge is clicked, even on a long list. */
export function PullRequestSpeedActions<Entry extends PullRequestSpeedActionEntry>({
  entry,
  hostActions,
  visible: showInPanel,
  onActed,
  closing = false,
  sweeping = false,
  onCloseSweepStart,
}: {
  entry: Entry;
  /** What the row's host can do; actions it cannot are not offered. */
  hostActions: ReadonlySet<PullRequestAction>;
  /** Thread panels track their own Shift state. The page shares one across its rows. */
  visible?: boolean;
  onActed?: (result: PullRequestSpeedActionResult<Entry>) => void;
  closing?: boolean;
  sweeping?: boolean;
  onCloseSweepStart?: (entry: Entry, event: PointerEvent) => void;
}) {
  const visible = showInPanel ?? use(SpeedMode);
  const canWrite = useAtomValue(
    pullRequestEnvironment.runAction.permissionAtom(entry.environmentId),
  );
  const resolveProjectDefault = usePullRequestDefaultMergeMethodResolver(
    entry.environmentId,
    entry.projectId,
  );
  const reference = {
    projectId: entry.projectId,
    host: entry.host,
    repository: entry.repository,
    number: entry.number,
  };
  const { actionPending, perform } = usePullRequestActionRunner({
    environmentId: entry.environmentId,
    reference,
    onSuccess: (action) => onActed?.({ entry, action }),
    resolveMergeMethod: (detail) => {
      const allowed = detail.capabilities.mergeMethods.filter(
        (method) => detail.mergeCapabilities[method],
      );
      if (allowed.length === 0)
        throw new Error("No merge method is available for this repository.");
      return resolvePullRequestMergeMethod(
        allowed,
        null,
        resolveProjectDefault(),
        useUiStateStore.getState().pullRequestMergeMethod,
      );
    },
  });
  const busy = actionPending || closing || sweeping;
  // Keep the runner through a Shift release. Build buttons and tooltips only
  // when visible or while an action is finishing.
  if (!visible && !busy) return null;
  const actions = pullRequestQuickActions(entry, hostActions);
  if (actions.length === 0) return null;
  // In the narrow list, borrow the metadata line. Shrinking the title to fit these
  // buttons can hide which change would be closed, and reflow moves the drag targets.
  return (
    <div
      className="flex shrink-0 items-center gap-1 pr-3 @max-[36rem]/pr-list:absolute @max-[36rem]/pr-list:right-0 @max-[36rem]/pr-list:bottom-0.5"
      data-quick-actions-visible
      role="group"
      aria-label={`Quick actions for pull request #${entry.number}`}
      data-pull-request-action-pending={actionPending || closing}
    >
      {actions.map((action) => {
        const label = ACTIONS[action].label;
        const Icon = ACTIONS[action].Icon;
        return (
          <Tooltip key={action}>
            <TooltipTrigger
              render={
                <Button
                  variant={action === "close" ? "destructive-outline" : "outline"}
                  size="xs"
                  disabled={!canWrite || busy || (action === "merge" && entry.stack !== undefined)}
                  aria-label={`${label} #${entry.number}`}
                  onClick={() => void perform(action)}
                  onPointerDown={(event) => {
                    if (action !== "close" || !event.isPrimary || event.button !== 0) return;
                    event.stopPropagation();
                    onCloseSweepStart?.(entry, event.nativeEvent);
                  }}
                />
              }
            >
              {busy ? <Spinner size="xs" /> : <Icon aria-hidden className="size-3" />}
              <span className="@max-[17rem]/pr-list:sr-only">{label}</span>
            </TooltipTrigger>
            <TooltipPopup>
              {action === "merge" && entry.stack
                ? "Open this pull request to merge its stack"
                : action === "close" && onCloseSweepStart
                  ? "Close immediately, or drag across rows to close several"
                  : `${label} immediately`}
            </TooltipPopup>
          </Tooltip>
        );
      })}
    </div>
  );
}

const ACTIONS = {
  close: { label: "Close", Icon: PullRequestGlyph.closed },
  merge: { label: "Merge", Icon: PullRequestGlyph.merged },
  ready: { label: "Ready for review", Icon: PullRequestGlyph.pullRequest },
  reopen: { label: "Reopen", Icon: PullRequestGlyph.reopen },
} as const;
