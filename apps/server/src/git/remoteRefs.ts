/** Parse the first fetch URL per remote from git config --null --get-regexp. */
export function parseConfiguredRemoteUrls(stdout: string): Map<string, string> {
  const remotes = new Map<string, string>();
  for (const entry of stdout.split("\0")) {
    const match = /^remote\.(.+)\.url\n([\s\S]+)$/.exec(entry);
    if (match && !remotes.has(match[1]!)) remotes.set(match[1]!, match[2]!);
  }
  return remotes;
}

export function parseRemoteNamesInGitOrder(stdout: string): ReadonlyArray<string> {
  const remoteNames: Array<string> = [];
  for (const line of stdout.split("\n")) {
    const remoteName = line.trim();
    if (remoteName.length > 0) {
      remoteNames.push(remoteName);
    }
  }
  return remoteNames;
}

export function parseRemoteNames(stdout: string): ReadonlyArray<string> {
  return parseRemoteNamesInGitOrder(stdout).toSorted((a, b) => b.length - a.length);
}

export function parseRemoteRefWithRemoteNames(
  ref: string,
  remoteNames: ReadonlyArray<string>,
): { remoteRef: string; remoteName: string; branchName: string } | null {
  const trimmedRef = ref.trim();
  if (trimmedRef.length === 0) {
    return null;
  }

  for (const remoteName of remoteNames) {
    const remotePrefix = `${remoteName}/`;
    if (!trimmedRef.startsWith(remotePrefix)) {
      continue;
    }
    const branchName = trimmedRef.slice(remotePrefix.length).trim();
    if (branchName.length === 0) {
      return null;
    }
    return {
      remoteRef: trimmedRef,
      remoteName,
      branchName,
    };
  }

  return null;
}

export function extractBranchNameFromRemoteRef(
  ref: string,
  options?: {
    remoteName?: string | null;
    remoteNames?: ReadonlyArray<string>;
  },
): string {
  const normalized = ref.trim();
  if (normalized.length === 0) {
    return "";
  }

  if (normalized.startsWith("refs/remotes/")) {
    return extractBranchNameFromRemoteRef(normalized.slice("refs/remotes/".length), options);
  }

  const remoteNames = options?.remoteName ? [options.remoteName] : (options?.remoteNames ?? []);
  const parsedRemoteRef = parseRemoteRefWithRemoteNames(normalized, remoteNames);
  if (parsedRemoteRef) {
    return parsedRemoteRef.branchName;
  }

  const firstSlash = normalized.indexOf("/");
  if (firstSlash === -1) {
    return normalized;
  }
  return normalized.slice(firstSlash + 1).trim();
}

/** The fetch URL of each remote, from `git remote -v`. */
export function parseRemoteFetchUrls(stdout: string): Map<string, string> {
  const remotes = new Map<string, string>();
  for (const line of stdout.split("\n")) {
    const trimmed = line.trim();
    if (trimmed.length === 0) continue;
    const match = /^(\S+)\s+(.+) \((fetch|push)\)(?: \[[^\]]*\])?$/.exec(trimmed);
    if (!match) continue;
    const [, remoteName = "", remoteUrl = "", direction = ""] = match;
    if (direction !== "fetch" || remoteName.length === 0 || remoteUrl.length === 0) {
      continue;
    }
    remotes.set(remoteName, remoteUrl);
  }
  return remotes;
}

/**
 * The URL clients see. A pasted `https://user:token@host/…` must not travel
 * back to every reader, neither with a clone nor with the project it becomes;
 * git still gets the original.
 */
export function redactRemoteUrl(remoteUrl: string): string {
  // Some credentials parse as a host, port, path or hash, so look at the raw text first.
  const userinfo = rawUserinfo(remoteUrl);
  if (userinfo !== undefined) return remoteUrl.replace(`${userinfo}@`, "").split(/[?#]/)[0]!;
  try {
    const url = new URL(remoteUrl);
    // Clone URLs have no legitimate query or fragment; when present it may carry a token.
    if (
      url.username.length === 0 &&
      url.password.length === 0 &&
      url.search.length === 0 &&
      url.hash.length === 0
    ) {
      return remoteUrl;
    }
    url.username = "";
    url.password = "";
    url.search = "";
    url.hash = "";
    return url.toString();
  } catch {
    return remoteUrl;
  }
}

/**
 * A clone URL's raw `user:password`, as git echoes it when a `/` or space in
 * the password keeps git from removing it. A raw `#`, `?` or `/` in a password
 * makes the URL unparseable, or parse with the secret in its host, port, path
 * or hash, so a `user:…@` shape counts even where the parser sees no password.
 * A plain URL with an `@` in its path (including `host:port/…/@…`) is left alone.
 */
export function rawUserinfo(remoteUrl: string): string | undefined {
  const parsed = URL.parse(remoteUrl);
  if (parsed && (parsed.username.length > 0 || parsed.password.length > 0)) {
    return /^[a-z][a-z0-9+.-]*:\/\/([^/?#]*)@/i.exec(remoteUrl)?.[1];
  }
  const raw = /^[a-z][a-z0-9+.-]*:\/\/([^]*)@/i.exec(remoteUrl)?.[1];
  if (raw === undefined) return undefined;
  if (!parsed) return raw;
  if (!raw.includes(":")) return undefined;
  const afterScheme = remoteUrl.slice(remoteUrl.indexOf("://") + 3);
  const afterAt = remoteUrl.slice(remoteUrl.indexOf(`${raw}@`) + raw.length + 1);
  const looksLikeHostAfterAt =
    /^(?:[a-z0-9.-]+\.[a-z]{2,}|(?:\d{1,3}\.){3}\d{1,3}|\[[0-9a-f:]+\]|localhost)(?::\d+)?\//i.test(
      afterAt,
    ) ||
    /^[a-z0-9-]+:\d+\//i.test(afterAt) ||
    (!raw.endsWith("/") && /^[a-z0-9-]+\/[^/]+\/[^/]+/i.test(afterAt));
  const pathHasAt =
    parsed.port.length > 0 &&
    (parsed.hostname.includes(".") ||
      parsed.hostname === "localhost" ||
      parsed.hostname.startsWith("[")) &&
    /^[^/?#]*\/.*@/.test(afterScheme) &&
    !looksLikeHostAfterAt;
  return pathHasAt ? undefined : raw;
}
