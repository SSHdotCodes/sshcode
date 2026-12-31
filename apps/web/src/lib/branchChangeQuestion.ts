import type { EnvironmentId } from "@t3tools/contracts";

import { privateNameNow } from "../hooks/usePrivacyMode";
import { readLocalApi } from "../localApi";
import { readProject, readThreadShells } from "../state/entities";

const withoutEndSlash = (path: string) => path.replace(/[\\/]+$/, "");

/** The titles of the chats whose agents are in a turn in this very folder. */
function agentsWorkingIn(environmentId: EnvironmentId, folder: string): ReadonlyArray<string> {
  const titles: Array<string> = [];
  for (const thread of readThreadShells()) {
    if (thread.environmentId !== environmentId) continue;
    const status = thread.runtime?.status;
    if (status !== "running" && status !== "starting" && status !== "waiting") continue;
    const path =
      thread.worktreePath ??
      readProject({ environmentId, projectId: thread.projectId })?.workspaceRoot;
    if (path === undefined || withoutEndSlash(path) !== withoutEndSlash(folder)) continue;
    titles.push(privateNameNow("Chat", thread.id, thread.title));
  }
  return titles;
}

/**
 * Runs `change`, which puts another branch into a folder. Where agents work in it, in this chat or
 * in others, asks first: the files change under them, and they go on writing on the other branch.
 */
export function beforeBranchChange(
  input: { readonly environmentId: EnvironmentId; readonly folder: string; readonly title: string },
  change: () => void | Promise<void>,
): void | Promise<void> {
  const [first, ...others] = agentsWorkingIn(input.environmentId, input.folder);
  const api = readLocalApi();
  if (first === undefined || api === undefined) return change();
  const more = others.length === 1 ? "1 more chat" : `${others.length} more chats`;
  return api.dialogs
    .confirm(
      [
        input.title,
        others.length === 0
          ? `The agent of “${first}” is working in this folder. The files change under it, and what it writes next lands on that branch.`
          : `The agents of “${first}” and ${more} are working in this folder. The files change under them, and what they write next lands on that branch.`,
      ].join("\n"),
    )
    .then((confirmed) => (confirmed ? change() : undefined));
}
