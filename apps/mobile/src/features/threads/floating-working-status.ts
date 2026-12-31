import type {
  EnvironmentId,
  OrchestrationV2LiveProgress,
  OrchestrationV2ProviderTurnGeneration,
} from "@t3tools/contracts";
import {
  connectionRecovery,
  type ConnectionRecoveryKind,
  type EnvironmentConnectionPhase,
} from "@t3tools/client-runtime/connection";
import type { PendingBackgroundWorkItem } from "@t3tools/client-runtime/state/thread-execution";
import { turnWait, type TurnWait } from "@t3tools/shared/chatControls";

/**
 * What the floating pill says. Connection, syncing, and working share one
 * element so the label swaps in place instead of one pill fading out for
 * another. The connection variant is tappable and triggers a reconnect.
 */
export type FloatingWorkingStatus =
  | {
      readonly kind: "working";
      readonly startedAt: string;
      /** The running turn's output speed, once a reply was timed. */
      readonly generation?: OrchestrationV2ProviderTurnGeneration;
      /**
       * A tap opens the recorded work. High token use also supplies a
       * progress bar and a time estimate.
       */
      readonly progress?: {
        readonly value: OrchestrationV2LiveProgress | undefined;
        readonly onPress: () => void;
      };
    }
  // The running turn only waits (a sleep, or other chats): calm, with the wait's own clock.
  | {
      readonly kind: "waiting";
      readonly wait: TurnWait;
      /** Opens the Agents sheet when it waits on subagents. */
      readonly onPress?: () => void;
    }
  | { readonly kind: "syncing"; readonly label: string; readonly showSpinner: boolean }
  | { readonly kind: "compacting" }
  | {
      readonly kind: "child-input";
      readonly label: string;
      readonly accessibilityLabel: string;
      readonly onPress: () => void;
    }
  // The turn settled while background work it started still runs. `waiting`
  // is false when only commands remain, such as a dev server: the agent is done.
  | {
      readonly kind: "background";
      readonly label: string;
      readonly accessibilityLabel: string;
      readonly waiting: boolean;
      readonly running: boolean;
      readonly held?: {
        readonly environmentId: EnvironmentId;
        readonly item: PendingBackgroundWorkItem;
      };
      /**
       * Opens the Agents sheet, which also lists monitors with their Stop buttons.
       * Absent when the sheet has no row for the roster (commands, background
       * tasks): the pill then stays informational, as its label already names them.
       */
      readonly onPress?: () => void;
    }
  // A native /goal on an idle thread: paused, blocked, complete, or set.
  | { readonly kind: "goal"; readonly label: string; readonly accessibilityLabel: string }
  // A task whose thread the server has not created yet: the worktree may
  // still be checking out, so there is no turn to time.
  | { readonly kind: "preparing"; readonly label: string }
  | {
      readonly kind: "connection";
      readonly tone: ConnectionRecoveryKind;
      readonly label: string;
      readonly onPress: () => void;
    };

/**
 * The pill for a running turn that only waits, or null while it works. Waiting on subagents,
 * a tap opens the Agents sheet that lists them.
 */
export function turnWaitFloatingStatus(
  shell: Parameters<typeof turnWait>[0],
  openAgentsSheet: () => void,
): FloatingWorkingStatus | null {
  const wait = turnWait(shell);
  if (wait === null) return null;
  return { kind: "waiting", wait, ...(wait.subagents > 0 ? { onPress: openAgentsSheet } : {}) };
}

/**
 * Whether the Agents sheet has a row for at least one roster entry: it lists
 * turn subagents and monitors, while commands and background tasks are work it
 * can neither show nor stop, so a roster of just those stays informational.
 */
export function backgroundWorkHasAgentsSheetRows(
  items: ReadonlyArray<PendingBackgroundWorkItem>,
): boolean {
  return items.some((item) => item.kind === "subagent" || item.kind === "monitor");
}

/**
 * The pill's connection variant, or null once the environment is connected and
 * the pill is free to report sync and working state instead. It carries the same
 * cause the web composer shows; a raw failure is too long for one line and stays
 * in Connections.
 */
export function connectionFloatingStatus(input: {
  readonly relayOutage?: true | undefined;
  readonly connectionError: string | null;
  readonly connectionState: EnvironmentConnectionPhase;
  readonly environmentLabel: string | null;
  readonly onReconnect: () => void;
}): FloatingWorkingStatus | null {
  const recovery = connectionRecovery(
    {
      phase: input.connectionState,
      error: input.connectionError,
      ...(input.relayOutage && input.connectionError !== null ? { relayOutage: true } : {}),
    },
    input.environmentLabel ?? "Environment",
  );
  return recovery === null
    ? null
    : {
        kind: "connection",
        tone: recovery.kind,
        label: recovery.title,
        onPress: input.onReconnect,
      };
}
