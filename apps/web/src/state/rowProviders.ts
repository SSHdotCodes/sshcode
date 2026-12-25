import * as Option from "effect/Option";
import { Atom } from "effect/reactivity";

import {
  deriveProviderEntriesByEnvironment,
  type ProviderInstanceEntry,
} from "../providerInstances";
import { environmentServerConfigsAtom } from "./server";

/** What a chat row reads of an agent: its name, logo and models, and all the badge rule asks for. */
const ROW_FIELDS = [
  "instanceId",
  "driverKind",
  "displayName",
  "accentColor",
  "acpRegistryAgentId",
  "acpRegistryIconUrl",
  "continuationGroupKey",
  "enabled",
  "installed",
  "models",
] as const satisfies ReadonlyArray<keyof ProviderInstanceEntry>;

export type RowProviderEntry = Pick<ProviderInstanceEntry, (typeof ROW_FIELDS)[number]>;
type RowProviderEntries = ReadonlyMap<string, RowProviderEntry>;

function sameEntries(left: RowProviderEntries, right: RowProviderEntries): boolean {
  if (left.size !== right.size) return false;
  // In order too: the badge rule walks them in the server's order.
  const others = left.entries();
  for (const [id, entry] of right) {
    const [otherId, other] = others.next().value!;
    if (id !== otherId || !ROW_FIELDS.every((field) => entry[field] === other[field])) return false;
  }
  return true;
}

/**
 * Each computer's agents as the chat rows show them. A computer's entry stays the same object
 * while only limits, health or settings change, which happens all day and would otherwise draw
 * every row again.
 */
export const rowProviderEntriesAtom = Atom.make((get) => {
  const derived: ReadonlyMap<string, RowProviderEntries> = deriveProviderEntriesByEnvironment(
    [...get(environmentServerConfigsAtom)].map(
      ([environmentId, config]) => [environmentId, config.providers, config.settings] as const,
    ),
  );
  const previous = Option.getOrNull(get.self<ReadonlyMap<string, RowProviderEntries>>());
  if (previous === null) return derived;
  const next = new Map<string, RowProviderEntries>();
  let changed = previous.size !== derived.size;
  for (const [environmentId, entries] of derived) {
    const before = previous.get(environmentId);
    const kept = before !== undefined && sameEntries(before, entries) ? before : entries;
    if (kept !== before) changed = true;
    next.set(environmentId, kept);
  }
  return changed ? next : previous;
}).pipe(Atom.withLabel("chat-row-provider-entries"));
