import {
  projectProvider,
  type ApiKeyMetadata,
  type EnvironmentId,
  type ProjectKeyAccess,
  type ProjectPermission,
} from "@t3tools/contracts";

import { displayThreadTitle } from "./privacy.ts";

/** What every card says whose yes lets commands get a key that otherwise stays behind an address. */
export const KEY_ITSELF = "Commands in this chat can also get the key itself";

export type AccessScope = "chat" | "repo";
/** `alone`: the chat's computer has no second one, so a folder needs no computer's name. */
export function accessDetails(
  access: ProjectKeyAccess,
  scope: AccessScope,
  alone = false,
  itself = false,
) {
  // Keys that reach the command itself: a Modal pair, and any key without a known address.
  const direct = access.keys.filter((k) => k.endpoint === null);
  const { repo } = access;
  const [only, ...others] = access.keys;
  const where = scope === "repo" && repo ? "these repo chats" : "this chat and its subagents";
  const paths = !repo
    ? []
    : alone
      ? [repo.root]
      : [
          access.chat.device + " · " + repo.root,
          ...(repo.otherRoot
            ? [(access.chat.device === "Mac" ? "Remote" : "Mac") + " · " + repo.otherRoot]
            : []),
        ];
  return {
    heading:
      only && !others.length
        ? `Use your ${only.title} key in ${scope === "repo" && repo ? "this repo" : "this chat"}?`
        : "Allow key access?",
    rows: access.keys.map((k) => ({
      id: k.id,
      label: k.title,
      detail: k.savedAs + (k.endpoint ? " · " + k.endpoint : " · environment"),
    })),
    repo,
    paths,
    summary: `Any command in ${where} can use ${access.keys.length === 1 ? "it" : "them"} until you revoke access in Settings.`,
    notice: !direct.length
      ? itself
        ? `${KEY_ITSELF}. Only run code you trust.`
        : undefined
      : direct.every((k) => k.partnerId)
        ? "Modal reads its ID and secret from the command’s environment. Only run code you trust."
        : "SSHCode doesn’t know this provider, so each command gets the key itself. Only run code you trust.",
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
        scope: grant.repo
          ? "All chats in repo"
          : grant.itself
            ? "Chat, commands get the key"
            : "Chat",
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
