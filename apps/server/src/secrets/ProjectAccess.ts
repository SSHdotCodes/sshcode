import {
  ApiKeyError,
  assignedProjectKey,
  MODAL_ID,
  projectProvider,
  projectProviders,
  ProjectKeyAccess,
  requestedKeyProvider,
  type ApiKeyMetadata,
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
export type CommandKey = ProjectKeyAccess["keys"][number];
export type CommandGrant = { readonly key: CommandKey; readonly approvalId?: string };
export const invalidProject = () => new ApiKeyError({ reason: "invalid_project" });

export function projectRows(rows: readonly StoredKey[], thread: ThreadId) {
  return rows.filter((row) => active(row) && (row.scope === "all" || row.threadId === thread));
}

const accessSchema = Schema.is(ProjectKeyAccess);

/** The server resolves every field of the owner card. Map both halves of
 * Modal to one capability, pinned to this exact pair. An account override
 * or a key which merely has the standard name is never a default. A key saved
 * with a provider on its card works like an extra account of that provider. */
export function describeCommand(
  rows: readonly ApiKeyMetadata[],
  workspace: ProjectScope,
  names: readonly string[],
): ProjectKeyAccess {
  const keys: CommandKey[] = [];

  for (const name of names) {
    let item = projectChoice(rows, name);
    if (!item || !safeForOneUse(name) || !safeForOneUse(item.name))
      throw new ApiKeyError({ reason: "unavailable" });
    if (item.projectKey?.provider === MODAL_ID) item = modalPartner(rows, item);
    if (!item) throw invalidProject();
    const assigned = assignedProjectKey(item);
    const recorded =
      assigned || item.provider === undefined
        ? undefined
        : requestedKeyProvider(item.name, item.provider);
    const variable = assigned?.provider ?? recorded?.provider ?? name;
    const pair = assigned?.pairId ? modalPartner(rows, item) : undefined;
    const target = projectTarget(item, workspace.chat.device);
    if (!target && !assigned && item.name !== "GEMINI_API_KEY_ULTRA")
      throw new ApiKeyError({ reason: "no_provider" });
    if (!target || !validEndpoint(target) || !safeForOneUse(variable))
      throw new ApiKeyError({ reason: "invalid_connection" });
    if (assigned?.pairId && (!pair || target !== "https://api.modal.com")) throw invalidProject();
    const endpoint = pair ? null : target;
    const provider = assigned
      ? projectProvider(assigned)
      : projectProviders.find((p) => p.provider === variable);
    const once =
      !assigned ||
      !!assigned.account ||
      projectChoice(rows, variable)?.id !== item.id ||
      (!!pair && projectChoice(rows, MODAL_ID)?.id !== pair.id);
    const key: CommandKey = {
      name: pair ? item.name : name,
      variable,
      savedAs: item.name,
      id: item.id,
      title: provider?.title ?? item.name,
      endpoint,
      ...(pair ? { partnerId: pair.id } : {}),
      once,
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

export function approvalFor(rows: readonly ApiKeyMetadata[], scope: ProjectScope, key: CommandKey) {
  const row = rows.find((r) => r.id === key.id);
  if (!row || key.once) return;
  return row.projectPermissions?.find(
    (grant) =>
      grant.provider === key.variable &&
      grant.partnerId === key.partnerId &&
      grant.endpoint === key.endpoint &&
      inScope(grant, scope),
  );
}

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
    const own = projectRows(rows, thread);
    const current = describeCommand(
      own,
      scope,
      grants.map(({ key }) => key.name),
    );
    return (
      current.keys.length === grants.length &&
      grants.every(
        ({ key, approvalId }, index) =>
          Equal.equals(key, current.keys[index]) &&
          (key.once || (!!approvalId && approvalFor(own, scope, key)?.id === approvalId)),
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
) {
  const own = projectRows(rows, thread);
  if (
    !accessSchema(access) ||
    access.chat.id !== thread ||
    access.chat.device !== machine ||
    (repo && !Equal.equals(repo, access.repo)) ||
    !Equal.equals(
      access,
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
    if (!key || key.once) return row;
    if ((machine === "Remote" && row.macManaged) || (repo?.otherRoot && !row.revision))
      throw invalidProject();
    if (approvalFor(own, access, key)) return row;
    const grants = row.projectPermissions ?? [];
    if (grants.length >= 64 || grants.some((g) => g.id === id)) throw invalidProject();
    const grant: ProjectPermission = {
      id,
      chat: access.chat,
      at: now,
      ...(repo ? { repo } : {}),
      provider: key.variable,
      endpoint: key.endpoint,
      ...(key.partnerId ? { partnerId: key.partnerId } : {}),
    };
    const next = { ...row, projectPermissions: [...grants, grant] };
    return row.revision ? revised(next, machine, now) : next;
  });
}

export function removeApprovals(
  rows: readonly StoredKey[],
  machine: Writer,
  id: string,
  now: number,
) {
  return rows.map((row) => {
    if (!active(row) || !row.projectPermissions?.some((p) => p.id === id)) return row;
    if (machine === "Remote" && row.macManaged) throw invalidProject();
    const next = { ...row, projectPermissions: row.projectPermissions.filter((p) => p.id !== id) };
    return row.revision ? revised(next, machine, now) : next;
  });
}
