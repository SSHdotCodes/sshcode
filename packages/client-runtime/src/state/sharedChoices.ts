/**
 * The choices a person's devices share, on a device: which usage rings show and whether a
 * computer draws them as bars, whether a message sent while the agent works steers or waits, and which Overview offers were already acted on.
 *
 * The device keeps its own copy, so screens read it at once and offline. One component merges it
 * with every connected server's copy and sends the result to servers that are behind.
 */
import type { ServerSettingsPatch } from "@t3tools/contracts";
import type { SharedChoices } from "@t3tools/contracts/settings";
import { mergeSharedChoices } from "@t3tools/shared/sharedChoices";
import * as Equal from "effect/Equal";

export type FollowUpChoice = NonNullable<SharedChoices["followUp"]>["value"];
export type UsageShownAs = NonNullable<SharedChoices["usageShownAs"]>["value"];

/** A choice from before choices were shared: it fills an empty server, never beats a dated one. */
const BEFORE_SHARING = 1;

/** Later than the choice it replaces, even when that one came from a device with a fast clock. */
const stamp = (now: number, replaced: { readonly at: number } | undefined) =>
  Math.max(now, (replaced?.at ?? 0) + 1);

export function chooseFollowUp(
  choices: SharedChoices,
  value: FollowUpChoice,
  now: number,
): SharedChoices {
  return { ...choices, followUp: { value, at: stamp(now, choices.followUp) } };
}

/** Shows or hides one ring, or draws a provider's plans as one ring or apart. */
export function chooseUsageRing(
  choices: SharedChoices,
  change:
    | { readonly ring: string; readonly shown: boolean }
    | { readonly driver: string; readonly combined: boolean },
  now: number,
): SharedChoices {
  const { shown = {}, combined = [] } = choices.usageRings ?? {};
  return {
    ...choices,
    usageRings: {
      ...("ring" in change
        ? { shown: { ...shown, [change.ring]: change.shown }, combined }
        : {
            shown,
            combined: [
              ...combined.filter((driver) => driver !== change.driver),
              ...(change.combined ? [change.driver] : []),
            ],
          }),
      at: stamp(now, choices.usageRings),
    },
  };
}

/** Draws the sidebar's plans as rings or as bars; phones keep their rings. */
export function chooseUsageShownAs(
  choices: SharedChoices,
  value: UsageShownAs,
  now: number,
): SharedChoices {
  return { ...choices, usageShownAs: { value, at: stamp(now, choices.usageShownAs) } };
}

export function markOverviewDone(choices: SharedChoices, offer: string, now: number) {
  return mergeSharedChoices(choices, { overviewDone: { [offer]: now } });
}

/** Adds what this device chose before choices were shared, where nothing newer is known. */
export function seedSharedChoices(
  choices: SharedChoices,
  earlier: {
    readonly followUp?: FollowUpChoice | undefined;
    readonly rings?: Readonly<Record<string, boolean>> | undefined;
    readonly combinedRings?: ReadonlyArray<string> | undefined;
  },
): SharedChoices {
  const { followUp, rings = {}, combinedRings = [] } = earlier;
  return {
    ...choices,
    ...(choices.followUp === undefined && followUp !== undefined
      ? { followUp: { value: followUp, at: BEFORE_SHARING } }
      : {}),
    ...(choices.usageRings === undefined &&
    (Object.keys(rings).length > 0 || combinedRings.length > 0)
      ? { usageRings: { shown: { ...rings }, combined: [...combinedRings], at: BEFORE_SHARING } }
      : {}),
  };
}

interface SharedChoicesServer {
  readonly settings: { readonly sharedChoices: SharedChoices };
  readonly environment: { readonly capabilities: { readonly sharedChoices?: boolean } };
}

/**
 * This device's copy merged with every server's, and the servers that lack part of it. Servers
 * that predate shared choices are left out. `choices` is the same object when nothing changed.
 */
export function reconcileSharedChoices<Id extends string>(
  saved: SharedChoices,
  servers: ReadonlyMap<Id, SharedChoicesServer>,
): { readonly choices: SharedChoices; readonly behind: ReadonlyArray<Id> } {
  const holders = [...servers].filter(
    ([, server]) => server.environment.capabilities.sharedChoices === true,
  );
  const merged = holders.reduce(
    (choices, [, server]) => mergeSharedChoices(choices, server.settings.sharedChoices),
    saved,
  );
  const choices = Equal.equals(merged, saved) ? saved : merged;
  return {
    choices,
    behind: holders.flatMap(([id, server]) =>
      Equal.equals(
        mergeSharedChoices(server.settings.sharedChoices, choices),
        server.settings.sharedChoices,
      )
        ? []
        : [id],
    ),
  };
}

export const sharedChoicesPatch = (choices: SharedChoices): ServerSettingsPatch => ({
  sharedChoices: choices,
});
