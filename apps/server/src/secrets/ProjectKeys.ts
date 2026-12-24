import {
  assignedProjectKey,
  isModalPart,
  MODAL_ID,
  MODAL_SECRET,
  conflictsWithProjectProvider,
  defaultApiKeyOrigin,
  keyDestination,
  projectProvider,
  projectProviders,
  requestedKeyProvider,
  sameProjectSlot,
  type ApiKeyDevice,
  type ApiKeyManageInput,
  type ApiKeyMetadata,
  type ProjectKey,
} from "@t3tools/contracts";
import * as Equal from "effect/Equal";
import {
  active,
  revised,
  safeForOneUse,
  validateConnection,
  validEndpoint,
  type StoredKey,
} from "./ApiKeyLedger.ts";
import { apiKeyProvider } from "./ApiKeyProvider.ts";

type Assignment = Extract<ApiKeyManageInput, { action: "assign" }>;

export function allowedProjectKey(item: ApiKeyMetadata, key: ProjectKey) {
  const provider = projectProvider(key);
  if (
    !provider ||
    isModalPart(key.provider) !== !!key.pairId ||
    (isModalPart(key.provider) && item.connections?.some((c) => c.kind === "api")) ||
    !safeForOneUse(key.provider) ||
    !safeForOneUse(item.name) ||
    item.scope !== "all" ||
    item.threadId !== null ||
    item.originalMacCopy ||
    item.connections?.some((c) => c.kind === "harness") ||
    !validEndpoint(provider.origin) ||
    (key.account !== undefined && (!key.account.trim() || key.account.trim() !== key.account)) ||
    (key.note !== undefined && !key.note.trim())
  )
    return false;
  if (conflictsWithProjectProvider(item.name, provider)) return false;
  if (key.custom && (defaultApiKeyOrigin(key.provider) || key.provider === "GEMINI_API_KEY_AUTO"))
    return false;
  // A provider recorded from the request card is the key's issuer, like a standard name.
  if (item.provider !== undefined && !keyDestination(item)) return false;
  const known =
    projectProviders.find((p) => p.provider === item.name)?.origin ?? keyDestination(item);
  // Neither naming a default nor rotating it can change an existing issuer or proxy.
  return (
    (!known || new URL(known).origin === new URL(provider.origin).origin) &&
    !item.connections?.some(
      (c) =>
        c.kind === "api" &&
        !c.providerProxy &&
        URL.parse(c.target)?.origin !== new URL(provider.origin).origin,
    )
  );
}

// Compare both the selected key and the previous occupant. One commit replaces both, so
// two owner devices cannot silently overwrite a choice after a stale menu was opened.
export function assignProjectKey(
  rows: readonly StoredKey[],
  input: Assignment,
  machine: ApiKeyDevice | undefined,
  now: number,
) {
  const selected = rows.find((r) => r.id === input.id && active(r) && r.scope === "all");
  if (!selected || !Equal.equals(assignedProjectKey(selected) ?? null, input.previous)) return;
  const key = input.projectKey;
  if (key?.pairId || input.previous?.pairId || (key && isModalPart(key.provider))) return;
  if (key && !allowedProjectKey(selected, key)) return;
  // A stale chooser must not lengthen an expiry another owner device just shortened.
  if (input.expiry && (!key || selected.expiresAt !== input.expiry.previous)) return;
  const replaced = key
    ? rows.filter((r) => {
        if (!active(r) || r.id === selected.id) return false;
        const other = assignedProjectKey(r);
        return other && sameProjectSlot(other, key);
      })
    : [];
  if (replaced.length > 1 || (replaced[0]?.id ?? null) !== input.replaceId) return;
  if (machine === "Remote" && (selected.macManaged || replaced[0]?.macManaged)) return;
  if (
    key &&
    rows.some((r) => {
      if (!active(r) || r.id === selected.id || r.id === input.replaceId) return false;
      const other = assignedProjectKey(r);
      return other?.provider === key.provider && !Equal.equals(other.custom, key.custom);
    })
  )
    return;
  return rows.map((row) => {
    if (row !== selected && row !== replaced[0]) return row;
    const next = {
      ...row,
      projectKey: row === selected ? key : null,
      // Clearing the slot must not leave a grant that wakes up if it is reused.
      projectPermissions:
        row === selected &&
        key &&
        !key.account &&
        input.previous?.provider === key.provider &&
        !input.previous.account &&
        Equal.equals(input.previous.custom, key.custom)
          ? row.projectPermissions
          : undefined,
      ...(row === selected && input.expiry ? { expiresAt: input.expiry.expiresAt } : {}),
    };
    return machine && row.revision ? revised(next, machine, now) : next;
  });
}

export function modalPartner(rows: readonly ApiKeyMetadata[], item: ApiKeyMetadata) {
  const key = assignedProjectKey(item);
  if (!key?.pairId || !isModalPart(key.provider)) return;
  const parts = rows.filter((row) => assignedProjectKey(row)?.pairId === key.pairId);
  if (parts.length !== 2) return;
  const other = parts.find((row) => row.id !== item.id);
  const partner = other && assignedProjectKey(other);
  if (
    !other ||
    !partner ||
    partner.account !== key.account ||
    partner.provider !== (key.provider === MODAL_ID ? MODAL_SECRET : MODAL_ID) ||
    !allowedProjectKey(other, partner)
  )
    return;
  return other;
}

export function projectChoice(rows: readonly ApiKeyMetadata[], name: string) {
  // Keep a narrower chat grant ahead of a shared alias. Never guess between conflicting
  // offline assignments. Each saved name is still usable on its own.
  const chat = rows.find((r) => r.name === name && r.scope === "chat");
  if (chat) return chat;
  const choices = rows.filter((r) => {
    const key = assignedProjectKey(r);
    return key?.provider === name && !key.account && allowedProjectKey(r, key);
  });
  // A missing half must never silently select an unrelated local key with the same name.
  if (
    isModalPart(name) &&
    !choices.length &&
    rows.some((row) => {
      const key = assignedProjectKey(row);
      return key?.pairId && !key.account && isModalPart(key.provider);
    })
  )
    return;
  const selected =
    choices.length === 0
      ? rows.find((r) => r.scope === "all" && r.name === name)
      : choices.length === 1
        ? choices[0]
        : undefined;
  if (!selected) return;
  const key = assignedProjectKey(selected);
  if (key?.pairId && (!allowedProjectKey(selected, key) || !modalPartner(rows, selected))) return;
  return selected;
}

export function projectTarget(item: ApiKeyMetadata, device?: ApiKeyDevice) {
  const key = assignedProjectKey(item);
  if (!key) return apiKeyProvider(item, device);
  if (!allowedProjectKey(item, key)) return;
  // Only an owner-approved API connection can redirect a key to a proxy.
  if (item.connections?.some((c) => c.kind === "api" && c.device === device))
    return apiKeyProvider(item, device);
  return projectProvider(key)?.origin;
}

/** Whether a saved key lacks only its provider, so the owner can confirm one instead of pasting
 * again. A key with a tool the provider would rule out keeps that tool and gets the paste box. */
export const lacksOnlyProvider = (
  item: ApiKeyMetadata,
  provider: string,
  device: ApiKeyDevice | undefined,
) =>
  item.provider === undefined &&
  !assignedProjectKey(item) &&
  !projectTarget(item, device) &&
  !item.originalMacCopy &&
  !(device === "Remote" && item.macManaged) &&
  !!requestedKeyProvider(item.name, provider) &&
  (item.connections ?? []).every((c) => validateConnection(c, { name: item.name, provider }));

export function projectListing(rows: readonly ApiKeyMetadata[]) {
  const keys = new Map<
    string,
    {
      name: string;
      scope: ApiKeyMetadata["scope"];
      expiresAt: number | null;
      savedAs?: string;
      account?: string;
    }
  >();
  const add = (name: string) => {
    if (keys.has(name)) return;
    const item = projectChoice(rows, name);
    if (!item) return;
    const key = assignedProjectKey(item);
    keys.set(name, {
      name,
      scope: item.scope,
      expiresAt: item.expiresAt,
      ...(name === item.name ? {} : { savedAs: item.name }),
      ...(key?.account ? { account: key.account } : {}),
    });
  };
  for (const item of rows) {
    const key = assignedProjectKey(item);
    if (key && !key.account && projectChoice(rows, key.provider)?.id === item.id) add(key.provider);
  }
  for (const row of rows) add(row.name);
  return [...keys.values()];
}
