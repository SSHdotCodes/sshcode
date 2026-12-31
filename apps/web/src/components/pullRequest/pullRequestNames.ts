import type { PullRequestActor, PullRequestSummary } from "@t3tools/contracts";
import { usePrivacyLabel, usePrivacyMode } from "~/hooks/usePrivacyMode";

/** Display strings only. The original request still owns links, edits, checkouts and replies. */
export function usePullRequestNames(
  request:
    | Pick<PullRequestSummary, "title" | "url" | "repository" | "baseBranch" | "headBranch">
    | null
    | undefined,
) {
  const label = usePrivacyLabel();
  return {
    title: request ? label("PR", request.url, request.title) : "",
    repository: request ? label("Project", request.repository, request.repository) : "",
    base: request ? label("Branch", request.baseBranch, request.baseBranch) : "",
    head: request ? label("Branch", request.headBranch, request.headBranch) : "",
  };
}

export function usePullRequestPerson(actor: PullRequestActor | null) {
  const label = usePrivacyLabel();
  const hidden = usePrivacyMode();
  const login = actor ? label("Person", actor.login.toLowerCase(), actor.login) : "ghost";
  return {
    login,
    tooltip: !hidden && actor?.name && actor.name !== login ? `${actor.name} (@${login})` : login,
    avatarUrl: hidden ? null : (actor?.avatarUrl ?? null),
  };
}
