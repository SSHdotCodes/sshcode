import { canPerformPullRequestAction } from "@t3tools/client-runtime/pull-request-actions";
import { useAtomRefresh } from "@effect/atom-react";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type {
  PullRequestAction,
  PullRequestDetail,
  PullRequestUpdateMethod,
} from "@t3tools/contracts";
import { useRef, useState } from "react";
import { Alert } from "react-native";
import { composerPullRequests } from "../../state/pull-requests";
import { sendOnce } from "../../state/sendOnce";
import { useAtomCommand } from "../../state/use-atom-command";
import { pullRequestTarget, type PullRequestParams } from "./usePullRequestDiff";
import { usePullRequestPermissions } from "./usePullRequestPermissions";
import { pullRequestFailureText } from "./pullRequestFailure";

/** Small row actions stay in place, preserving expanded rows and scroll position. */
export function usePullRequestAction(params: PullRequestParams, pr: PullRequestDetail | null) {
  const target = pullRequestTarget(params);
  const permissions = usePullRequestPermissions(params, pr);
  const run = useAtomCommand(composerPullRequests.runAction, { reportFailure: false });
  const refreshDetail = useAtomRefresh(composerPullRequests.detail(target));
  const refreshActivity = useAtomRefresh(composerPullRequests.activity(target));
  const pending = useRef(false);
  const [busy, setBusy] = useState(false);
  const available = (action: PullRequestAction) =>
    pr !== null && !busy && permissions.canWrite && canPerformPullRequestAction(pr, action);
  const perform = async (action: PullRequestAction, updateMethod?: PullRequestUpdateMethod) => {
    if (pending.current || !available(action)) return;
    pending.current = true;
    setBusy(true);
    try {
      const send = (clientRequestId?: string) =>
        run({
          ...target,
          input: {
            ...target.input,
            action,
            ...(clientRequestId === undefined ? {} : { clientRequestId }),
            ...(updateMethod ? { updateMethod } : {}),
            // A fork can push after the reader looked, and approving runs whatever is there.
            ...(action === "approve-workflows" && pr?.headSha
              ? { expectedHeadSha: pr.headSha }
              : {}),
          },
        });
      // A revert opens another pull request each time; tried again after a lost answer it is one.
      const response = await (action === "revert" ? sendOnce([action, target], send) : send());
      if (response._tag === "Failure") throw squashAtomCommandFailure(response);
      refreshDetail();
      refreshActivity();
    } catch (cause) {
      Alert.alert("Couldn't update this pull request", pullRequestFailureText(cause));
    } finally {
      pending.current = false;
      setBusy(false);
    }
  };
  const confirm = (action: PullRequestAction, title: string, message: string) =>
    Alert.alert(title, message, [
      { text: "Cancel", style: "cancel" },
      {
        text: title,
        style: action === "close" || action === "delete-branch" ? "destructive" : "default",
        onPress: () => void perform(action),
      },
    ]);
  return { available, perform, confirm, busy };
}
