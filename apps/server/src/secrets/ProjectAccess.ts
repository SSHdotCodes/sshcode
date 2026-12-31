import {
  ApiKeyError,
  assignedProjectKey,
  isModalPart,
  MODAL_ID,
  projectProvider,
  projectProviders,
  ProjectKeyAccess,
  requestedKeyProvider,
  spokenKeyName,
  type ApiKeyMetadata,
  type KeyChat,
  type KeyRepo,
  type ProjectPermission,
  type ThreadId,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import * as Equal from "effect/Equal";
import {
  active,
  revised,
  safeForOneUse,
  syncsApprovals,
  type StoredKey,
  type Writer,
  validEndpoint,
} from "./ApiKeyLedger.ts";
import { projectChoice, modalPartner, projectTarget } from "./ProjectKeys.ts";

export type ProjectScope = Pick<ProjectKeyAccess, "chat" | "repo"> & {
  readonly ancestors?: readonly ThreadId[];
  readonly peerGrants?: readonly string[];
};

export function inScope(grant: ProjectPermission, scope: ProjectScope) {
  if (scope.peerGrants?.includes(grant.id)) return true;
  if (grant.repo) {
    const expected =
      scope.chat.device === grant.chat.device ? grant.repo.root : grant.repo.otherRoot;
    return !!expected && scope.repo?.root === expected;
  }
  return (
    scope.chat.device === grant.chat.device &&
    (scope.chat.id === grant.chat.id || !!scope.ancestors?.includes(grant.chat.id))
  );
}
/** The chat as an approval records it. */
export const keyChat = (device: KeyChat["device"], id: ThreadId, title: string): KeyChat => ({
  device,
  id,
  title:
    title
      .slice(0, 256)
      .replace(/\p{Cc}/gu, " ")
      .trim() || "Untitled chat",
});
export type CommandKey = ProjectKeyAccess["keys"][number];
export type CommandGrant = {
  readonly key: CommandKey;
  readonly approvalId?: string;
  /** The command gets a key that has an address as itself, which only a marked approval allows. */
  readonly itself?: true;
};
export const invalidProject = () => new ApiKeyError({ reason: "invalid_project" });

/**
 * The keys a chat finds among `rows`: those for all chats, its own, and those of the chats it is
 * a subagent of on this computer (`leads`, nearest first). A nearer chat's key hides a lead's key
 * of the same name. Not a fork's, a neighbour's or a subagent's.
 */
export function chatKeys<T extends Pick<ApiKeyMetadata, "scope" | "threadId" | "name">>(
  rows: readonly T[],
  thread: ThreadId,
  leads: readonly string[] = [],
) {
  const chats: readonly (string | null)[] = [thread, ...leads];
  const found = rows.filter((row) => row.scope === "all" || chats.includes(row.threadId));
  if (!leads.length) return found;
  const far = (row: T) => chats.indexOf(row.threadId);
  return found.filter(
    (row) =>
      row.scope === "all" ||
      !found.some(
        (other) => other.scope !== "all" && other.name === row.name && far(other) < far(row),
      ),
  );
}

export function projectRows(
  rows: readonly StoredKey[],
  thread: ThreadId,
  leads: readonly string[] = [],
) {
  return chatKeys(rows.filter(active), thread, leads);
}

/** The key this chat may use under a name it asked for, when nothing is saved as that name. Only
 * the approval ties the two together, so revoking it takes the name away too. */
export function choiceUnderName(
  rows: readonly ApiKeyMetadata[],
  scope: ProjectScope,
  name: string,
) {
  const at = (row: ApiKeyMetadata) =>
    Math.max(
      ...(row.projectPermissions ?? []).map((p) =>
        p.name === name && inScope(p, scope) ? p.at : -1,
      ),
    );
  // The owner's latest choice, should an earlier one still be approved.
  return rows.filter((row) => at(row) >= 0).toSorted((a, b) => at(b) - at(a))[0];
}

const accessSchema = Schema.is(ProjectKeyAccess);

/** The server resolves every field of the owner card. Map both halves of
 * Modal to one capability, pinned to this exact pair. An account override
 * or a key which merely has the standard name is never a default. A key saved
 * with a provider on its card works like an extra account of that provider.
 * SSHCode has no address for a key without one, so the command gets the key itself. */
export function describeCommand(
  rows: readonly ApiKeyMetadata[],
  workspace: ProjectScope,
  names: readonly string[],
): ProjectKeyAccess {
  const keys: CommandKey[] = [];

  for (const name of names) {
    let item = projectChoice(rows, name) ?? choiceUnderName(rows, workspace, name);
    if (!item) throw new ApiKeyError({ reason: "unavailable" });
    // A saved key that no command gets under this name: say so, another paste changes nothing.
    const setting = [name, item.name].find((n) => !safeForOneUse(n));
    if (setting !== undefined) throw new ApiKeyError({ reason: "unavailable", setting });
    if (item.projectKey?.provider === MODAL_ID) item = modalPartner(rows, item);
    if (!item) throw invalidProject();
    const assigned = assignedProjectKey(item);
    const recorded =
      assigned || item.provider === undefined
        ? undefined
        : requestedKeyProvider(item.name, item.provider);
    const variable = assigned?.provider ?? recorded?.provider ?? item.name;
    const pair = assigned?.pairId ? modalPartner(rows, item) : undefined;
    const target = projectTarget(item, workspace.chat.device);
    const unnamed = !target && !assigned && item.name !== "GEMINI_API_KEY_AUTO";
    // A Modal variable always needs the pair, including on a record from before project defaults.
    if (!pair && (isModalPart(name) || isModalPart(item.name))) throw invalidProject();
    const provider = assigned
      ? projectProvider(assigned)
      : projectProviders.find((p) => p.provider === variable);
    // Older keys named after known providers may still need the owner's choice of destination.
    // Neither those nor a contradictory record may fall back to the environment.
    if (unnamed && (provider || item.provider !== undefined))
      throw new ApiKeyError({ reason: "no_provider" });
    if ((!unnamed && (!target || !validEndpoint(target))) || !safeForOneUse(variable))
      throw new ApiKeyError({ reason: "invalid_connection" });
    if (assigned?.pairId && (!pair || target !== "https://api.modal.com")) throw invalidProject();
    const endpoint = pair || !target ? null : target;
    const key: CommandKey = {
      name: pair ? item.name : name,
      variable,
      savedAs: item.name,
      id: item.id,
      title: provider?.title ?? (unnamed ? spokenKeyName(item.name) : item.name),
      endpoint,
      ...(pair ? { partnerId: pair.id } : {}),
      once: false,
    };
    const same = keys.find((k) => k.variable === key.variable);
    if (same && same.id !== key.id) throw invalidProject();
    if (!same) keys.push(key);
  }
  const access = {
    chat: workspace.chat,
    ...(workspace.repo ? { repo: workspace.repo } : {}),
    keys,
  };
  if (!accessSchema(access)) throw invalidProject();
  return access;
}

/** Whether an approval was given in this very chat. */
const givenIn = (grant: ProjectPermission, chat: KeyChat) =>
  grant.chat.id === chat.id && grant.chat.device === chat.device;

/**
 * Whether an approval was given in this chat or one of its leads, on this computer. The other
 * chats of a repo and a subagent on the other computer are not: the key itself stays here.
 */
const givenHere = (grant: ProjectPermission, scope: ProjectScope) =>
  scope.chat.device === grant.chat.device &&
  (scope.chat.id === grant.chat.id || !!scope.ancestors?.includes(grant.chat.id));

/**
 * The approval that lets this chat use a key through its address. With `itself`, the one that
 * lets its commands get the key itself: only one the owner gave knowing that.
 */
export function approvalFor(
  rows: readonly ApiKeyMetadata[],
  scope: ProjectScope,
  key: CommandKey,
  itself = false,
) {
  const row = rows.find((r) => r.id === key.id);
  return row?.projectPermissions?.find(
    (grant) =>
      grant.provider === key.variable &&
      grant.partnerId === key.partnerId &&
      grant.endpoint === key.endpoint &&
      inScope(grant, scope) &&
      (!itself || (grant.itself === true && givenHere(grant, scope))),
  );
}

/** The owner typed a chat key in for this one chat, so it needs no second approval there, nor in
 * its subagents. `rows` come from `projectRows`, which leaves out every other chat's keys. */
export const savedForChat = (rows: readonly ApiKeyMetadata[], key: CommandKey) =>
  rows.some((row) => row.id === key.id && row.scope === "chat");

/** A ticket and all its HTTP requests are bound to the identities and
 * destination previewed on the card. Revoking then approving again issues
 * a new id, so an old running command never gets that new permission. */
export function validCommand(
  rows: readonly StoredKey[],
  thread: ThreadId,
  scope: ProjectScope,
  grants: readonly CommandGrant[],
) {
  try {
    const own = projectRows(rows, thread, scope.ancestors);
    const current = describeCommand(
      own,
      scope,
      grants.map(({ key }) => key.name),
    );
    return (
      current.keys.length === grants.length &&
      grants.every(
        ({ key, approvalId, itself }, index) =>
          Equal.equals(key, current.keys[index]) &&
          // Its own key reaches a chat through the address unasked, but not as itself.
          ((!itself && savedForChat(own, key)) ||
            (!!approvalId && approvalFor(own, scope, key, itself)?.id === approvalId)),
      )
    );
  } catch {
    return false;
  }
}

export function addApprovals(
  rows: readonly StoredKey[],
  thread: ThreadId,
  access: ProjectKeyAccess,
  repo: KeyRepo | undefined,
  machine: Writer,
  id: string,
  now: number,
  /** The name the chat asked for, when it differs from the saved one. */
  name?: string,
  /** The computer has no second one, so nothing it changes counts as news for another. */
  alone = false,
  /** The owner was told that commands of this chat get the key itself too. */
  itself = false,
  /** The chats this one is a subagent of on this computer: it finds their own keys too. */
  leads: readonly string[] = [],
) {
  const own = projectRows(rows, thread, leads);
  if (
    !accessSchema(access) ||
    access.chat.id !== thread ||
    access.chat.device !== machine ||
    (repo && !Equal.equals(repo, access.repo)) ||
    !Equal.equals(
      // A card from before approvals covered the whole chat may still say "once".
      { ...access, keys: access.keys.map((key) => ({ ...key, once: false })) },
      describeCommand(
        own,
        access,
        access.keys.map((key) => key.name),
      ),
    )
  )
    throw invalidProject();
  return rows.map((row) => {
    const key = access.keys.find((k) => k.id === row.id);
    if (!key) return row;
    const shared = !alone && !!row.revision && syncsApprovals(row);
    if (machine === "Remote" && row.macManaged && shared) throw invalidProject();
    // A key without an address is the key itself in every approval.
    const mark = itself && key.endpoint !== null;
    const all = row.projectPermissions ?? [];
    const covers = (grant: ProjectPermission) =>
      (name === undefined
        ? grant.provider === key.variable &&
          grant.partnerId === key.partnerId &&
          grant.endpoint === key.endpoint
        : grant.name === name) && inScope(grant, access);
    if (all.some((g) => covers(g) && (!mark || (g.itself === true && givenHere(g, access)))))
      return row;
    // What this chat was given on a card with narrower words gets the mark. A lead's stays as
    // it is: a subagent's yes is its own.
    const narrower = mark ? all.find((g) => covers(g) && givenIn(g, access.chat)) : undefined;
    // The oldest approval makes room, so that chat is asked again.
    const grants = all.slice(-63);
    if (grants.some((g) => g.id === id)) throw invalidProject();
    const grant: ProjectPermission = {
      id,
      chat: access.chat,
      ...(name === undefined ? {} : { name }),
      at: now,
      // A key kept on this computer never reaches the other one or its root.
      ...(repo ? { repo: shared ? repo : { root: repo.root, name: repo.name } } : {}),
      provider: key.variable,
      endpoint: key.endpoint,
      ...(key.partnerId ? { partnerId: key.partnerId } : {}),
      ...(mark ? { itself: true as const } : {}),
    };
    const next = {
      ...row,
      projectPermissions: narrower
        ? all.map((g) => (g === narrower ? { ...g, itself: true as const } : g))
        : [...grants, grant],
    };
    return shared ? revised(next, machine, now) : next;
  });
}

/**
 * Approves one key for a chat on its own: an all-chat key, or with `itself` also the chat's own,
 * which needs no approval for its address. Undefined when there is nothing to approve or the
 * saved name now selects another key; throws like `describeCommand` when the key has nowhere to go.
 */
export function addSavedApproval(
  rows: readonly StoredKey[],
  chat: KeyChat,
  keyId: string,
  machine: Writer,
  id: string,
  now: number,
  name?: string,
  alone = false,
  itself = false,
  leads: readonly string[] = [],
) {
  const own = projectRows(rows, chat.id, leads);
  const row = own.find((candidate) => candidate.id === keyId);
  if (!row || (row.scope !== "all" && !itself)) return;
  const access = describeCommand(own, { chat }, [row.name]);
  if (access.keys.length !== 1 || access.keys[0]!.id !== keyId) return;
  if (row.scope !== "all" && access.keys[0]!.endpoint === null) return;
  return addApprovals(
    rows,
    chat.id,
    access,
    undefined,
    machine,
    id,
    now,
    name === row.name ? undefined : name,
    alone,
    itself,
    leads,
  );
}

/**
 * Whether a yes to this all-chat key in a chat on this computer lets the chat's commands get the
 * key itself: one that SSHCode otherwise keeps behind an address, and that takes no partner.
 */
export function behindAddress(
  rows: readonly StoredKey[],
  chat: KeyChat,
  keyId: string,
  machine: Writer,
  alone = false,
) {
  const own = projectRows(rows, chat.id);
  const row = own.find((candidate) => candidate.id === keyId && candidate.scope === "all");
  if (!row || chat.device !== machine) return false;
  // The Mac gives the approvals of the keys it manages.
  if (!alone && machine === "Remote" && row.macManaged && row.revision && syncsApprovals(row))
    return false;
  const { keys } = describeCommand(own, { chat }, [row.name]);
  const key = keys[0];
  return keys.length === 1 && key?.id === keyId && !key.partnerId && key.endpoint !== null;
}

/** Takes the mark off an approval again: it covers the address as before. */
export function removeMark(
  rows: readonly StoredKey[],
  machine: Writer,
  id: string,
  now: number,
  alone = false,
) {
  return rows.map((row) => {
    if (!active(row) || !row.projectPermissions?.some((p) => p.id === id && p.itself)) return row;
    const shared = !alone && !!row.revision && syncsApprovals(row);
    if (machine === "Remote" && row.macManaged && shared) throw invalidProject();
    const next = {
      ...row,
      projectPermissions: row.projectPermissions.map((p) => {
        if (p.id !== id) return p;
        const { itself: _, ...address } = p;
        return address;
      }),
    };
    return shared ? revised(next, machine, now) : next;
  });
}

export function removeApprovals(
  rows: readonly StoredKey[],
  machine: Writer,
  id: string,
  now: number,
  alone = false,
) {
  return rows.map((row) => {
    if (!active(row) || !row.projectPermissions?.some((p) => p.id === id)) return row;
    const shared = !alone && !!row.revision && syncsApprovals(row);
    if (machine === "Remote" && row.macManaged && shared) throw invalidProject();
    const next = { ...row, projectPermissions: row.projectPermissions.filter((p) => p.id !== id) };
    return shared ? revised(next, machine, now) : next;
  });
}
