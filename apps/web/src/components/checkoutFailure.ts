import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import type { AnyRouter } from "@tanstack/react-router";
import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { gitFailureDescription } from "@t3tools/client-runtime/state/vcs";
import {
  GitCommandError,
  GitManagerError,
  type EnvironmentId,
  type ThreadId,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { readProject, readThreadShells } from "../state/entities";
import { buildThreadRouteParams } from "../threadRoutes";

const isCheckoutError = Schema.is(Schema.Union([GitCommandError, GitManagerError]));

export function checkoutFailure(
  error: unknown,
  environmentId: EnvironmentId,
  current: ThreadId,
  router: Pick<AnyRouter, "navigate">,
) {
  const description = gitFailureDescription(error);
  const conflict = isCheckoutError(error) ? error.checkoutConflict : null;
  if (!conflict) return { description };

  // A project checkout can have chats from many branches. A linked worktree
  // has its own folder, even when the chat's last recorded branch is stale.
  const matches = (chat: EnvironmentThreadShell) =>
    chat.environmentId === environmentId &&
    chat.id !== current &&
    chat.archivedAt === null &&
    chat.deletedAt === null &&
    (chat.worktreePath !== null
      ? chat.worktreePath === conflict.path
      : chat.branch === conflict.branch &&
        readProject(scopeProjectRef(environmentId, chat.projectId))?.workspaceRoot ===
          conflict.path);
  let latest;
  for (const chat of readThreadShells()) {
    if (matches(chat) && (!latest || chat.updatedAt > latest.updatedAt)) latest = chat;
  }
  if (!latest) return { description };
  const id = latest.id;
  return {
    description,
    actionProps: {
      children: "Open chat",
      onClick: () => {
        if (!readThreadShells().some((chat) => chat.id === id && matches(chat))) return;
        void router.navigate({
          to: "/$environmentId/$threadId",
          params: buildThreadRouteParams(scopeThreadRef(environmentId, id)),
        });
      },
    },
  };
}
