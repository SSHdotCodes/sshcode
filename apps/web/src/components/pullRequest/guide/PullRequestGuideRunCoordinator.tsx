import { privateNameNow } from "~/hooks/usePrivacyMode";
import { useNavigate } from "@tanstack/react-router";
import { CircleAlertIcon, CircleCheckIcon } from "lucide-react";
import { useEffect, useRef } from "react";

import { getClientSettings } from "~/hooks/useSettings";
import { pullRequestEnvironment } from "~/state/pullRequests";
import { useEnvironmentQuery } from "~/state/query";
import {
  hasDesktopNotifications,
  notificationSoundPlays,
  playNotificationSound,
} from "~/threadNotifications";

import { toastManager } from "../../ui/toast";
import { readPullRequestListPreferences } from "../pullRequestListPreferences";
import { guideRunEnd, useGuideRunStore, type GuideRunWatch } from "./guideRunStore";

/** How often a watched run is re-read. A run takes minutes, not seconds. */
const RUN_POLL_MS = 5_000;

/**
 * Watches the guide runs this tab is waiting on and says when each ends, so the reader can leave
 * the Guide tab, or the pull request page, while one is written.
 */
export function PullRequestGuideRunCoordinator() {
  const watches = useGuideRunStore((state) => state.watches);
  return Object.entries(watches).map(([key, watch]) => (
    <GuideRunWatcher key={key} runKey={key} watch={watch} />
  ));
}

function GuideRunWatcher({ runKey, watch }: { runKey: string; watch: GuideRunWatch }) {
  const query = useEnvironmentQuery(
    pullRequestEnvironment.reviewGuide({
      environmentId: watch.environmentId,
      input: watch.reference,
    }),
  );
  const navigate = useNavigate();
  const refresh = query.refresh;
  useEffect(() => {
    const timer = setInterval(refresh, RUN_POLL_MS);
    return () => clearInterval(timer);
  }, [refresh]);

  const data = query.data;
  const sawRunning = useRef(false);
  useEffect(() => {
    if (data === null) return;
    if (data.run?._tag === "Running") {
      sawRunning.current = true;
      return;
    }
    const end = guideRunEnd(data, watch, sawRunning.current, Date.now());
    if (end === null) return;
    const store = useGuideRunStore.getState();
    store.settle(runKey);
    if (end.kind === "unseen") return;
    const looking = document.visibilityState === "visible" && document.hasFocus();
    // The open guide shows how its run ended, except one that is just gone.
    if (looking && store.shownKey === runKey && end.kind !== "dropped") return;
    const failure = "detail" in end ? end.detail : null;

    const title = failure === null ? "Review guide ready" : "Review guide failed";
    const body = privateNameNow(
      "PR",
      runKey,
      watch.title ?? `${watch.reference.repository} #${watch.reference.number}`,
    );
    const open = () => {
      useGuideRunStore.getState().requestOpen(runKey);
      void navigate({
        to: "/pull-requests",
        search: {
          ...readPullRequestListPreferences(),
          repository: watch.reference.repository,
          number: watch.reference.number,
          ...(watch.reference.projectId === undefined
            ? {}
            : { selectedProjectId: watch.reference.projectId }),
          selectedEnvironmentId: watch.environmentId,
          ...(watch.reference.host === undefined ? {} : { selectedHost: watch.reference.host }),
        },
      });
    };
    const mode = getClientSettings().notificationMode;
    const soundKind = failure === null ? "completion" : "input";
    if (notificationSoundPlays(getClientSettings(), soundKind)) {
      void playNotificationSound(soundKind, () =>
        notificationSoundPlays(getClientSettings(), soundKind),
      );
    }
    if (looking) {
      const toastId = toastManager.add({
        type: failure === null ? "success" : "error",
        title,
        description: failure === null ? body : `${body}: ${failure}`,
        data: {
          hideCopyButton: true,
          leadingIcon:
            failure === null ? (
              <CircleCheckIcon aria-hidden className="size-4 text-success-foreground" />
            ) : (
              <CircleAlertIcon aria-hidden className="size-4 text-destructive-foreground" />
            ),
        },
        actionProps: {
          children: "Open guide",
          onClick: () => {
            toastManager.close(toastId);
            open();
          },
        },
      });
      return;
    }
    if (
      !hasDesktopNotifications(mode) ||
      typeof Notification === "undefined" ||
      Notification.permission !== "granted"
    )
      return;
    try {
      const notification = new Notification(title, { body, tag: `guide:${runKey}`, silent: true });
      notification.addEventListener("click", () => {
        notification.close();
        window.focus();
        open();
      });
    } catch {
      // Some browsers expose Notification but reject desktop presentation.
    }
  }, [data, navigate, runKey, watch]);

  return null;
}
