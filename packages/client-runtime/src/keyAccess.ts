import {
  projectProvider,
  type ApiKeyMetadata,
  type ProjectKeyAccess,
  type ProjectPermission,
} from "@t3tools/contracts";

export type AccessScope = "chat" | "repo";
export function accessDetails(access: ProjectKeyAccess, scope: AccessScope) {
  const defaults = access.keys.some((k) => !k.once);
  const once = access.keys.some((k) => k.once);
  const env = access.keys.some((k) => k.endpoint === null);
  const repo = defaults ? access.repo : undefined;
  const paths = repo
    ? [
        access.chat.device + " · " + repo.root,
        ...(repo.otherRoot
          ? [(access.chat.device === "Mac" ? "Remote" : "Mac") + " · " + repo.otherRoot]
          : []),
      ]
    : [];
  return {
    heading: defaults ? "Allow key access?" : "Allow one command?",
    rows: access.keys.map((k) => ({
      id: k.id,
      label: k.title,
      detail:
        (k.once ? k.savedAs + " · once" : "Default") +
        (k.endpoint ? " · " + k.endpoint : " · environment"),
    })),
    repo,
    paths,
    summary: defaults
      ? scope === "repo" && repo
        ? "Any command in these repo chats can use the defaults until you revoke access in Settings."
        : "This chat and its subagents on Mac and Remote can use the defaults in any command until you revoke access in Settings."
      : "Only the next command in this chat can use these keys.",
    notice: env
      ? "Modal reads its ID and secret from the command’s environment. Only run code you trust."
      : undefined,
    onceNote: once && defaults ? "Other keys apply to one command in this chat only." : undefined,
    confirm: defaults ? "Allow access" : "Allow once",
  };
}

export function activeKeyApprovals(keys: readonly ApiKeyMetadata[], now: number) {
  const groups = new Map<string, { grant: ProjectPermission; providers: Set<string> }>();
  for (const key of keys) {
    if (key.expiresAt !== null && key.expiresAt <= now) continue;
    for (const grant of key.projectPermissions ?? []) {
      if (!key.projectKey || grant.provider !== key.projectKey.provider) continue;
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
      const group = groups.get(grant.id) ?? { grant, providers: new Set<string>() };
      group.providers.add(projectProvider(key.projectKey)?.title ?? key.name);
      groups.set(grant.id, group);
    }
  }
  return [...groups.values()]
    .sort((a, b) => b.grant.at - a.grant.at)
    .map(({ grant, providers }) => {
      const date = new Intl.DateTimeFormat(undefined, {
        month: "short",
        day: "numeric",
        year: "numeric",
        hour: "numeric",
        minute: "2-digit",
      }).format(grant.at);
      return {
        id: grant.id,
        title: grant.repo?.name ?? grant.chat.title,
        scope: grant.repo ? "All chats in repo" : "Chat",
        date,
        keys: [...providers].join(", "),
        paths: grant.repo
          ? [grant.repo.root, ...(grant.repo.otherRoot ? [grant.repo.otherRoot] : [])]
          : [],
      };
    });
}
