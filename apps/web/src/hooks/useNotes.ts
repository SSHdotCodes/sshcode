import type { AtomCommandResult } from "@t3tools/client-runtime/state/runtime";
import { NoteId, type EnvironmentId, type NoteOperation } from "@t3tools/contracts";
import { beginIdea, confirmIdeas } from "../components/notes/pendingIdeas";
import { sendOnceWithinMinutes } from "../state/sendOnce";
import { serverEnvironment } from "../state/server";
import { useAtomCommand } from "../state/use-atom-command";
import { useKeptState } from "./useKeptState";

export function useNotesComputer() {
  return useKeptState<EnvironmentId | null>("notes-computer", null);
}

/** A retry after a dropped connection can come from either the chat or Notes. */
export function useAddNote(
  environmentId: EnvironmentId,
  onResult?: (result: AtomCommandResult<unknown, unknown>, operation: NoteOperation) => void,
) {
  const mutate = useAtomCommand(serverEnvironment.mutateNotes, { reportFailure: false });
  return (text: string, source: "selection" | "draft" = "selection") =>
    sendOnceWithinMinutes(["idea", environmentId, text], async (key) => {
      const id = NoteId.make(key);
      const restore = source === "draft" ? beginIdea(environmentId, id, text) : null;
      const input = { type: "add", id, text } as const;
      const result = await mutate({ environmentId, input });
      if (result._tag === "Success") confirmIdeas(environmentId, new Set([id]));
      else restore?.();
      onResult?.(result, input);
      return result;
    });
}
