/**
 * Merging the choices a person's devices share (`sharedChoices` in server settings).
 *
 * Phone, Mac and every server each hold a copy. The merge gives the same result in any order and
 * any number of times, so copies that keep merging settle on one answer: the newest choice.
 */
import type { SharedChoices } from "@t3tools/contracts/settings";

/** Overview offers remembered as done; older ones have long left the page. */
export const OVERVIEW_DONE_LIMIT = 200;

type Rings = NonNullable<SharedChoices["usageRings"]>;

function newest<T extends { readonly at: number }>(
  first: T | undefined,
  second: T | undefined,
  // Two choices from the same moment: any order works as long as every copy uses it.
  orderOf: (choice: T) => string,
): T | undefined {
  if (first === undefined || second === undefined) return first ?? second;
  if (first.at !== second.at) return first.at > second.at ? first : second;
  return orderOf(first) >= orderOf(second) ? first : second;
}

const byKey = ([first]: readonly [string, unknown], [second]: readonly [string, unknown]) =>
  first < second ? -1 : first > second ? 1 : 0;

const ringsOrder = (rings: Rings) =>
  JSON.stringify([Object.entries(rings.shown).sort(byKey), rings.combined]);

function mergeDone(
  first: SharedChoices["overviewDone"],
  second: SharedChoices["overviewDone"],
): SharedChoices["overviewDone"] {
  if (first === undefined || second === undefined) return first ?? second;
  const merged = new Map(Object.entries(first));
  for (const [id, at] of Object.entries(second)) merged.set(id, Math.max(at, merged.get(id) ?? at));
  const entries = [...merged];
  if (entries.length <= OVERVIEW_DONE_LIMIT) return Object.fromEntries(entries);
  return Object.fromEntries(
    entries
      .sort((left, right) => right[1] - left[1] || byKey(left, right))
      .slice(0, OVERVIEW_DONE_LIMIT),
  );
}

export function mergeSharedChoices(first: SharedChoices, second: SharedChoices): SharedChoices {
  const followUp = newest(first.followUp, second.followUp, (choice) => choice.value);
  const usageRings = newest(first.usageRings, second.usageRings, ringsOrder);
  const usageShownAs = newest(first.usageShownAs, second.usageShownAs, (choice) => choice.value);
  const overviewDone = mergeDone(first.overviewDone, second.overviewDone);
  return {
    ...(followUp === undefined ? {} : { followUp }),
    ...(usageRings === undefined ? {} : { usageRings }),
    ...(usageShownAs === undefined ? {} : { usageShownAs }),
    ...(overviewDone === undefined ? {} : { overviewDone }),
  };
}
