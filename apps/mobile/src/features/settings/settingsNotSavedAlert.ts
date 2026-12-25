import {
  type AtomCommandResult,
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { Alert } from "react-native";

/** Says which computers refused a setting and why; without it a switch just springs back. */
export function alertSettingsNotSaved(
  saves: ReadonlyArray<{
    readonly label: string;
    readonly result: AtomCommandResult<unknown, unknown>;
  }>,
): void {
  const reasons = saves.flatMap(({ label, result }) => {
    if (result._tag === "Success" || isAtomCommandInterrupted(result)) return [];
    const error = squashAtomCommandFailure(result);
    return [`${label}: ${error instanceof Error ? error.message : "Try again."}`];
  });
  if (reasons.length === 0) return;
  Alert.alert(
    reasons.length < saves.length ? "Setting saved on some computers" : "Setting not saved",
    reasons.join("\n\n"),
  );
}
