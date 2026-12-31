import type { EnvironmentId, ScheduledTask } from "@t3tools/contracts";
import { randomUUID } from "../../lib/utils";

declare module "@tanstack/react-router" {
  interface HistoryState {
    repeatedMessageId?: string;
  }
}

/** A chat's message that is to go out again and again. */
export interface RepeatedMessage extends Pick<
  ScheduledTask,
  | "prompt"
  | "projectId"
  | "threadId"
  | "workspaceStrategy"
  | "modelSelection"
  | "accountPinned"
  | "runtimeMode"
  | "interactionMode"
> {
  readonly environmentId: EnvironmentId;
  /** "09:00" */
  readonly timeOfDay: string;
}

let repeated: { id: string; message: RepeatedMessage } | null = null;

/** Only the navigation id goes in history. The words stay in this window. */
export function setRepeatedMessage(message: RepeatedMessage): string {
  repeated = { id: randomUUID(), message };
  return repeated.id;
}

export function getRepeatedMessage(id: string | undefined): RepeatedMessage | null {
  return repeated && repeated.id === id ? repeated.message : null;
}

export function clearRepeatedMessage() {
  repeated = null;
}
