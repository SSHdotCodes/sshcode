import {
  projectProvider,
  type ApiKeyMetadata,
  type EnvironmentId,
  type ProjectKeyAccess,
  type ProjectPermission,
} from "@t3tools/contracts";

import { displayThreadTitle } from "./privacy.ts";

export type AccessScope = "chat" | "repo";
export function accessDetails(access: ProjectKeyAccess, scope: AccessScope) {
  const env = access.keys.some((k) => k.endpoint === null);
  const { repo } = access;
  const paths = repo
    ? [
        access.chat.device + " · " + repo.root,
        ...(repo.otherRoot
          ? [(access.chat.device === "Mac" ? "Remote" : "Mac") + " · " + repo.otherRoot]
          : []),
      ]
    : [];
  return {
    heading: "Allow key access?",
    rows: access.keys.map((k) => ({
      id: k.id,
      label: k.title,
      detail: k.savedAs + (k.endpoint ? " · " + k.endpoint : " · environment"),
    })),
    repo,
    paths,
    summary:
      scope === "repo" && repo
        ? "Any command in these repo chats can use them until you revoke access in Settings."
        : "Any command in this chat and its subagents can use them until you revoke access in Settings.",
    notice: env
      ? "Modal reads its ID and secret from the command’s environment. Only run code you trust."
      : undefined,
    confirm: scope === "repo" && repo ? "Allow for this repo" : "Allow for this chat",
  };
}

export function activeKeyApprovals(keys: readonly ApiKeyMetadata[], now: number) {
  const groups = new Map<
    string,
    { grant: ProjectPermission; providers: Set<string>; onMac: boolean; copied: boolean }
  >();
  for (const key of keys) {
    if (key.expiresAt !== null && key.expiresAt <= now) continue;
    for (const grant of key.projectPermissions ?? []) {
      if (key.projectKey && grant.provider !== key.projectKey.provider) continue;
      if (
        grant.partnerId &&
        !keys.some(
          (other) =>
            other.id === grant.partnerId &&
            other.projectKey?.pairId === key.projectKey?.pairId &&
            (other.expiresAt === null || other.expiresAt > now),
        )
      )
        continue;
      const group = groups.get(grant.id) ?? {
        grant,
        providers: new Set<string>(),
        onMac: false,
        copied: false,
      };
      if (key.macManaged && key.projectKey && !key.projectKey.account) {
        group.onMac = true;
        group.copied ||= !!key.originalMacCopy;
      }
      const provider = key.projectKey && projectProvider(key.projectKey);
      group.providers.add((!key.projectKey?.account && provider?.title) || key.name);
      groups.set(grant.id, group);
    }
  }
  return [...groups.values()]
    .sort((a, b) => b.grant.at - a.grant.at)
    .map(({ grant, providers, onMac, copied }) => {
      const date = new Intl.DateTimeFormat(undefined, {
        month: "short",
        day: "numeric",
        year: "numeric",
        hour: "numeric",
        minute: "2-digit",
      }).format(grant.at);
      return {
        id: grant.id,
        title: grant.repo?.name ?? displayThreadTitle(grant.chat.title),
        scope: grant.repo ? "All chats in repo" : "Chat",
        date,
        onMac,
        copied,
        keys: [...providers].join(", "),
        paths: grant.repo
          ? [grant.repo.root, ...(grant.repo.otherRoot ? [grant.repo.otherRoot] : [])]
          : [],
      };
    });
}

/** The computer that can revoke an approval. The Mac owns those of its default keys; without a
 * connection to it, a copy of one has none. */
export const approvalHost = (
  approval: { readonly onMac: boolean; readonly copied: boolean },
  environmentId: EnvironmentId,
  mac: EnvironmentId | undefined,
) => (approval.onMac ? (mac ?? (approval.copied ? undefined : environmentId)) : environmentId);
