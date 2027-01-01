import { failureMessage, gotNoAnswer } from "@t3tools/client-runtime/errors";
import { privacyLabel } from "@t3tools/client-runtime/privacy";
import * as Cause from "effect/Cause";

type Computer = { readonly environmentId: string; readonly label: string };

/** Null means we have no answer, so the setting could already be saved. */
export function settingSaveFailure(cause: unknown): string | null {
  return commandFailureMessage(cause, "The save failed. Try reconnecting and saving again.");
}

/** A lost reply leaves the outcome unknown, even for an action that cannot be undone. */
export function commandFailureMessage(cause: unknown, fallback: string): string | null {
  if (Cause.isCause(cause) && Cause.hasInterruptsOnly(cause)) return null;
  const error = Cause.isCause(cause) ? Cause.squash(cause) : cause;
  const sent = !(typeof error === "object" && error !== null && "notSent" in error);
  return sent && gotNoAnswer(error) ? null : failureMessage(error, fallback);
}

/** A single notice for a change, including the computers that did confirm it. */
export function settingSaveNotice(
  failed: readonly (Computer & { readonly message: string | null })[],
  saved: readonly Computer[] = [],
) {
  const unconfirmed = failed.filter((computer) => computer.message === null);
  const describe = (hidden: boolean) => {
    const shown = (computer: Computer) =>
      privacyLabel(hidden, "Computer", computer.environmentId, computer.label);
    const lines = [];
    if (unconfirmed.length > 0) {
      const names = new Intl.ListFormat("en").format(unconfirmed.map(shown));
      lines.push(`Check the setting on ${names} before trying again.`);
    }
    for (const computer of failed) {
      if (computer.message === null) continue;
      // Refusals can quote a path or computer name.
      lines.push(
        `Could not save on ${shown(computer)}${hidden ? ". Try reconnecting and saving again." : `: ${computer.message}`}`,
      );
    }
    if (saved.length > 0) lines.push(`Saved on ${saved.map(shown).join(", ")}.`);
    return lines.join("\n");
  };
  return {
    type: "error" as const,
    title:
      unconfirmed.length > 0
        ? "Save not confirmed"
        : saved.length > 0
          ? "Setting saved on some computers"
          : "Setting not saved",
    description: describe(false),
    data: { whenNamesHidden: { description: describe(true) } },
  };
}
