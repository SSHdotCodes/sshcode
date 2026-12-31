export function displayThreadTitle(title: string): string {
  return title === "New thread" ? "New chat" : title;
}

/** Stable display aliases only. Never use these labels as persisted names or operation targets. */
export function privacyLabel(
  enabled: boolean,
  kind:
    | "Chat"
    | "Project"
    | "Computer"
    | "Tab"
    | "Branch"
    | "Folder"
    | "Site"
    | "Bot"
    | "Task"
    | "File"
    | "Account"
    | "PR"
    | "Person"
    | "Tag"
    | "Tool"
    | "Key"
    | "Theme",
  identity: string,
  label: string,
): string {
  if (!enabled) return kind === "Chat" ? displayThreadTitle(label) : label;
  // A public forge is common to all its users. A repository path or a custom host isn't.
  if (
    kind === "Site" &&
    /^(?:https:\/\/)?(?:github\.com|gitlab\.com|bitbucket\.org|codeberg\.org)\/?$/i.test(label)
  )
    return label;
  let hash = 2166136261;
  for (const character of `${kind}:${identity}`) {
    hash = Math.imul(hash ^ character.charCodeAt(0), 16777619);
  }
  return `${kind} ${(hash >>> 0).toString(36).padStart(7, "0")}`;
}
