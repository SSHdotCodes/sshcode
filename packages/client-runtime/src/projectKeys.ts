import { localDateTimeFormatter } from "@t3tools/shared/dayTime";
import {
  assignedProjectKey,
  conflictsWithProjectProvider,
  keyDestination,
  projectProvider,
  projectProviders,
  MODAL_ID,
  MODAL_SECRET,
  isModalPart,
  ProjectKey,
  type ApiKeyMetadata,
  type ApiKeyManageInput,
  type EnvironmentId,
  type ProjectProvider,
  type ProjectKeyUsage,
} from "@t3tools/contracts";
import * as Redacted from "effect/Redacted";
import * as Equal from "effect/Equal";
import * as Schema from "effect/Schema";

export const projectKeyIntro =
  "Agents use these keys in your projects. Your agents run on your subscriptions.";

// Older keys have a read-only copy on Remote. Offer the owner's Mac record only
// when an authenticated list from exactly one Mac confirms that same copy.
// This never changes where the caller pastes a new value.
export function projectPickerSource(
  keys: readonly ApiKeyMetadata[],
  peers: readonly { environmentId: EnvironmentId; data: readonly ApiKeyMetadata[] | null }[],
): { keys: readonly ApiKeyMetadata[]; mac?: EnvironmentId } {
  const copies = keys.filter(
    (row) =>
      row.macManaged && row.originalMacCopy && row.storedOn === "Remote" && row.scope === "all",
  );
  if (!copies.length) return { keys };
  const candidates = peers.flatMap((host) => {
    const matched = new Map<string, ApiKeyMetadata>();
    for (const row of host.data ?? []) {
      if (row.storedOn !== "Mac" || !row.macManaged || row.originalMacCopy || row.scope !== "all")
        continue;
      if (
        copies.some(
          (copy) =>
            copy.id === row.id &&
            copy.name === row.name &&
            copy.createdAt === row.createdAt &&
            copy.expiresAt === row.expiresAt &&
            Equal.equals(copy.projectKey, row.projectKey) &&
            Equal.equals(copy.connections ?? [], row.connections ?? []),
        )
      )
        matched.set(row.id, row);
    }
    return matched.size ? [{ mac: host.environmentId, matched }] : [];
  });
  const source = candidates[0];
  if (!source || candidates.length !== 1) return { keys };
  return {
    mac: source.mac,
    keys: keys.map((key) => {
      const original = source.matched.get(key.id);
      if (!original) return key;
      // The Mac keeps the approvals of a default. Those of any other key stay on the computer
      // where the owner gave them.
      if (original.projectKey && !original.projectKey.account) return original;
      const { projectPermissions: _, ...record } = original;
      return {
        ...record,
        ...(key.projectPermissions ? { projectPermissions: key.projectPermissions } : {}),
      };
    }),
  };
}

export const projectMacNotice =
  "This key is managed on Mac. Your choice and expiry will save there and sync to Remote.";
export const projectMacPasteNotice =
  "Clear the Mac-managed default first, or paste its replacement on Mac.";
export interface ProjectKeyRowView {
  readonly provider: ProjectProvider;
  readonly item?: ApiKeyMetadata | undefined;
  readonly key: ProjectKey;
  readonly title: string;
  readonly warning: boolean;
  readonly expiry: string;
  readonly conflict: boolean;
  readonly tokenId?: ApiKeyMetadata | undefined;
  readonly incomplete?: boolean | undefined;
}
export const addProvider: ProjectProvider = { title: "", provider: "", origin: "" };
const expires = localDateTimeFormatter(undefined, {
  month: "short",
  day: "numeric",
  hour: "numeric",
  minute: "2-digit",
});
const expiresWithYear = localDateTimeFormatter(undefined, {
  month: "short",
  day: "numeric",
  year: "numeric",
  hour: "numeric",
  minute: "2-digit",
});
export function projectExpiry(item: ApiKeyMetadata, now: number) {
  const at = item.expiresAt;
  if (at === null) return { warning: false, expiry: "Never expires" };
  const formatter =
    // @effect-diagnostics-next-line globalDate:off -- Match the calendar year in the local expiry picker.
    new Date(at).getFullYear() === new Date(now).getFullYear() ? expires : expiresWithYear;
  return {
    warning: at - now <= 7 * 86400000,
    expiry: (now >= at ? "Expired " : "Expires ") + formatter.format(at),
  };
}

export function projectKeyRows(keys: readonly ApiKeyMetadata[], now: number) {
  const providers = new Map(projectProviders.map((p) => [p.provider, p]));
  const grouped = new Map<string, ApiKeyMetadata[]>();
  const other: ApiKeyMetadata[] = [];
  const tokenIds = new Map<string, ApiKeyMetadata>();
  for (const item of keys) {
    const key = assignedProjectKey(item);
    if (key?.provider === MODAL_ID && key.pairId) tokenIds.set(key.pairId, item);
  }
  const pairs = new Set(
    keys.flatMap((item) => {
      const key = assignedProjectKey(item);
      return key?.provider === MODAL_SECRET && key.pairId ? [key.pairId] : [];
    }),
  );
  for (const item of keys) {
    const binding = assignedProjectKey(item);
    const provider = binding && projectProvider(binding);
    if (!provider || !binding) {
      other.push(item);
      continue;
    }
    if (binding.provider === MODAL_ID && binding.pairId && pairs.has(binding.pairId)) continue;
    const group = binding.provider === MODAL_ID ? MODAL_SECRET : provider.provider;
    if (group === provider.provider) providers.set(group, provider);
    const list = grouped.get(group) ?? [];
    list.push(item);
    grouped.set(group, list);
  }
  const rows: ProjectKeyRowView[] = [];
  for (const provider of providers.values()) {
    const saved = grouped.get(provider.provider) ?? [];
    const defaults = saved.filter((item) => !assignedProjectKey(item)?.account);
    const add = (item?: ApiKeyMetadata) => {
      const key = (item && assignedProjectKey(item)) ?? {
        provider: provider.provider,
        ...(!projectProviders.some((x) => x.provider === provider.provider)
          ? { custom: { title: provider.title, origin: provider.origin } }
          : {}),
      };
      const tokenId = key.pairId ? tokenIds.get(key.pairId) : undefined;
      const incomplete =
        !!item && isModalPart(key.provider) && (!tokenId || key.provider === MODAL_ID);
      const conflict =
        !!item &&
        saved.filter(
          (k) => assignedProjectKey(k)?.account?.toLowerCase() === key.account?.toLowerCase(),
        ).length > 1;
      const earliest =
        tokenId && (tokenId.expiresAt ?? Infinity) < (item?.expiresAt ?? Infinity) ? tokenId : item;
      rows.push({
        item,
        key,
        provider: key.provider === MODAL_ID ? provider : (projectProvider(key) ?? provider),
        title: provider.title + (key.account ? " · " + key.account : ""),
        conflict,
        tokenId,
        incomplete,
        ...(earliest ? projectExpiry(earliest, now) : { warning: false, expiry: "" }),
      });
    };
    if (!defaults.length) add();
    for (const item of defaults) add(item);
    for (const item of saved) if (assignedProjectKey(item)?.account) add(item);
  }
  return { rows, other };
}

export function providerSections(rows: readonly ProjectKeyRowView[]) {
  return { chosen: rows.filter((r) => r.item), more: rows.filter((r) => !r.item) };
}

export function projectKeyLabel(row: ProjectKeyRowView) {
  if (row.incomplete) return "Missing part of the Modal pair";
  if (!row.tokenId) return row.item?.name;
  if (
    /^MODAL_TOKEN_ID_[A-F0-9]{10}$/.test(row.tokenId.name) &&
    /^MODAL_TOKEN_SECRET_[A-F0-9]{10}$/.test(row.item?.name ?? "")
  )
    return "Token ID and secret";
  return row.tokenId.name + " + " + row.item?.name;
}

export function keyUsageLines(item: ApiKeyMetadata) {
  return (item.projectUsage ?? []).map((p) => {
    const count = p.requests === 1 ? "1 request" : p.requests.toLocaleString() + " requests";
    const amount =
      p.costUsd > 0 && p.costUsd < 0.0001
        ? "< $0.0001"
        : new Intl.NumberFormat("en-US", {
            style: "currency",
            currency: "USD",
            maximumFractionDigits: 4,
          }).format(p.costUsd);
    const cost = p.charged
      ? amount + (p.charged === p.requests ? "" : " on " + p.charged + " priced")
      : "Cost unavailable";
    return {
      id: p.projectId,
      line: [
        p.name,
        !p.launches || p.requests ? count : null,
        p.launches === 1
          ? "1 command"
          : p.launches
            ? p.launches.toLocaleString() + " commands"
            : null,
        p.failed ? p.failed + " failed" : null,
        cost,
      ]
        .filter(Boolean)
        .join(" · "),
    };
  });
}

// A list response reports this machine's own requests. Combine by durable project ID,
// once per host. A new key with the same name has a different ID and starts at zero.
export function mergeKeyUsage(
  item: ApiKeyMetadata,
  copies: readonly ApiKeyMetadata[],
): ApiKeyMetadata {
  const entries = new Map<string, ProjectKeyUsage>();
  const hosts = new Set<string>();
  let missing = false;
  for (const x of copies) {
    if (x.id !== item.id || (x.storedOn && hosts.has(x.storedOn))) continue;
    if (x.storedOn) hosts.add(x.storedOn);
    missing ||= !!x.projectUsageUnavailable;
    for (const row of x.projectUsage ?? []) {
      const was = entries.get(row.projectId);
      entries.set(
        row.projectId,
        was
          ? {
              ...(was.lastAt > row.lastAt ? was : row),
              requests: was.requests + row.requests,
              ...(was.launches || row.launches
                ? { launches: (was.launches ?? 0) + (row.launches ?? 0) }
                : {}),
              failed: was.failed + row.failed,
              charged: was.charged + row.charged,
              costUsd: was.costUsd + row.costUsd,
            }
          : row,
      );
    }
  }
  return {
    ...item,
    ...(entries.size
      ? { projectUsage: [...entries.values()].sort((a, b) => b.lastAt - a.lastAt) }
      : {}),
    ...(missing ? { projectUsageUnavailable: true as const } : {}),
  };
}

export type KeyDraft = {
  provider: ProjectProvider;
  kind: "saved" | "paste";
  account: string;
  extra: boolean;
  selected: string;
  selectedTokenId: string;
  name: string;
  original: ApiKeyMetadata | undefined;
  expiry?: { previous: number | null; expiresAt: number | null } | undefined;
  custom: boolean;
};

export function projectDraft(
  row: ProjectKeyRowView | undefined,
  keys: readonly ApiKeyMetadata[],
  addAccount = false,
): KeyDraft {
  const provider = row?.provider ?? addProvider;
  const original = addAccount ? undefined : row?.item;
  const saved = original && assignedProjectKey(original);
  let number = 2;
  const extras = keys.map(assignedProjectKey).filter((x) => x?.provider === provider.provider);
  while (extras.some((x) => x?.account?.toLowerCase() === "account " + number)) number++;
  const extra = addAccount || !!saved?.account;
  const suggestedName =
    (provider.provider === "FAL_KEY" ? "FAL_PROJECT_KEY" : provider.provider) +
    (extra ? "_" + number : "");
  return {
    provider,
    original,
    custom: !row,
    extra,
    account: saved?.account ?? (addAccount ? "Account " + number : ""),
    kind: "saved",
    selected: saved?.provider === MODAL_ID ? "" : (original?.id ?? ""),
    selectedTokenId: addAccount ? "" : (row?.tokenId?.id ?? ""),
    name: keys.some((x) => x.name === suggestedName) ? suggestedName + "_NEW" : suggestedName,
  };
}

export function availableProjectKeys(
  keys: readonly ApiKeyMetadata[],
  draft: KeyDraft,
  modalId = false,
) {
  const modal = draft.provider.provider === MODAL_SECRET && !draft.custom;
  const provider = modal && modalId ? { ...draft.provider, provider: MODAL_ID } : draft.provider;
  return keys.filter((item) => {
    if (
      item.scope !== "all" ||
      item.originalMacCopy ||
      item.connections?.some((c) => c.kind === "harness")
    )
      return false;
    if (modal) {
      if (
        (item.storedOn === "Remote" && !item.devices) ||
        item.macManaged ||
        item.connections?.some((c) => c.kind === "api")
      )
        return false;
      if (item.projectKey?.pairId && item.projectKey.pairId === draft.original?.projectKey?.pairId)
        return item.projectKey.provider === provider.provider;
    } else if (item.id === draft.original?.id) return true;
    if (assignedProjectKey(item)) return false;
    if (conflictsWithProjectProvider(item.name, provider)) return false;
    if (item.provider !== undefined && !keyDestination(item)) return false;
    const known =
      projectProviders.find((p) => p.provider === item.name)?.origin ?? keyDestination(item);
    return !known || known === draft.provider.origin;
  });
}

export function projectDraftKey(draft: KeyDraft): ProjectKey {
  const p = draft.provider;
  return {
    provider: p.provider.trim(),
    ...(draft.extra ? { account: draft.account.trim() } : {}),
    ...(!projectProviders.some((x) => x.provider === p.provider) || draft.custom
      ? { custom: { title: p.title.trim(), origin: p.origin.trim().replace(/\/$/, "") } }
      : {}),
  };
}

const validKey = Schema.is(ProjectKey);
type KeyEdit = Extract<ApiKeyManageInput, { action: "assign" | "add-project" | "modal-default" }>;
export function wipeKeyEdit(input: KeyEdit) {
  if (input.action === "add-project") Redacted.wipeUnsafe(input.secret);
  if (input.action === "modal-default" && input.selection.kind === "paste") {
    Redacted.wipeUnsafe(input.selection.tokenId);
    Redacted.wipeUnsafe(input.selection.tokenSecret);
  }
}
export function modalExpiry(first: ApiKeyMetadata | undefined, second: ApiKeyMetadata | undefined) {
  const value = Math.min(first?.expiresAt ?? Infinity, second?.expiresAt ?? Infinity);
  return Number.isFinite(value) ? value : null;
}
export function projectEdit(
  draft: KeyDraft,
  keys: readonly ApiKeyMetadata[],
  value: string,
  remove = false,
  tokenIdValue = "",
): KeyEdit | string {
  const old = draft.original;
  const previous = (old && assignedProjectKey(old)) ?? null;
  if (!draft.custom && draft.provider.provider === MODAL_SECRET) {
    const current = previous?.pairId ?? null;
    if (remove)
      return current
        ? { action: "modal-default", previous: current, selection: { kind: "clear" } }
        : "Select a saved pair.";
    const account = draft.extra ? draft.account.trim() : undefined;
    if (draft.extra && !account) return "Name this account.";
    const base = {
      action: "modal-default" as const,
      previous: current,
      ...(account ? { account } : {}),
    };
    if (draft.kind === "paste") {
      const tokenId = tokenIdValue.trim(),
        tokenSecret = value.trim();
      if (
        !tokenId ||
        !tokenSecret ||
        tokenId === tokenSecret ||
        [tokenId, tokenSecret].some(
          (t) => t.length > 16384 || /[\r\n\0]/.test(t) || account?.includes(t),
        )
      )
        return "Paste both parts of one Modal token.";
      return {
        ...base,
        selection: {
          kind: "paste",
          tokenId: Redacted.make(tokenId),
          tokenSecret: Redacted.make(tokenSecret),
          expiresAt: draft.expiry?.expiresAt ?? null,
        },
      };
    }
    const id = availableProjectKeys(keys, draft, true).find((x) => x.id === draft.selectedTokenId);
    const secret = availableProjectKeys(keys, draft).find((x) => x.id === draft.selected);
    if (!id || !secret || id.id === secret.id)
      return "Choose two separate saved keys for this Modal account.";
    if (draft.expiry && draft.expiry.previous !== modalExpiry(id, secret))
      return "The expiry changed. Reopen this row.";
    const ref = (x: ApiKeyMetadata) => ({ id: x.id, expiresAt: x.expiresAt });
    return {
      ...base,
      selection: {
        kind: "saved",
        tokenId: ref(id),
        tokenSecret: ref(secret),
        ...(draft.expiry ? { expiresAt: draft.expiry.expiresAt } : {}),
      },
    };
  }
  if (remove)
    return old && previous
      ? { action: "assign", id: old.id, previous, projectKey: null, replaceId: null }
      : "Select a saved key.";
  const key = projectDraftKey(draft);
  if (!validKey(key) || !projectProvider(key))
    return "Check the provider name, HTTPS origin and standard key name ending in _API_KEY or _TOKEN.";
  if (draft.extra && !key.account) return "Name this account.";
  const busy = keys.find((item) => {
    const k = assignedProjectKey(item);
    return (
      k &&
      item.id !== old?.id &&
      k.provider === key.provider &&
      k.account?.toLowerCase() === key.account?.toLowerCase()
    );
  });
  if (busy) return "That account is already in use. Choose another name or refresh the list.";
  const replaceId = old?.id ?? null;
  if (draft.kind === "paste") {
    const name = draft.name.trim(),
      secret = value.trim();
    if (
      !/^[A-Z_][A-Z0-9_]{0,127}$/.test(name) ||
      !secret ||
      secret === name ||
      secret.length > 16384 ||
      secret.includes("\0")
    )
      return "Enter a saved name and paste a different, nonempty key.";
    if (keys.some((x) => x.scope === "all" && x.name === name))
      return "That key name is saved. Pick it from the list or use another name.";
    return {
      action: "add-project",
      expiresAt: draft.expiry?.expiresAt ?? null,
      name,
      secret: Redacted.make(secret),
      projectKey: key,
      replaceId,
    };
  }
  const item = availableProjectKeys(keys, draft).find((x) => x.id === draft.selected);
  if (!item) return "Choose an available all-chat key or paste a new one.";
  if (draft.expiry && item.expiresAt !== draft.expiry.previous)
    return "The expiry changed. Reopen this row to check the new date.";
  return {
    action: "assign",
    id: item.id,
    ...(draft.expiry && draft.expiry.expiresAt !== item.expiresAt ? { expiry: draft.expiry } : {}),
    projectKey: key,
    replaceId: item.id === replaceId ? null : replaceId,
    previous: item.id === replaceId ? previous : null,
  };
}
