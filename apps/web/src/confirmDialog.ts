import type { ConfirmDialogOptions, ConfirmDialogVariant } from "@t3tools/contracts";

/** A button beside Cancel. Cancel and every other way of closing the dialog answer null. */
export type DialogChoice = {
  readonly id: string;
  readonly label: string;
  readonly variant: "outline" | ConfirmDialogVariant;
};

export type ConfirmDialogState =
  | { readonly status: "idle" }
  | {
      readonly status: "confirming";
      readonly message: string;
      readonly variant: ConfirmDialogVariant;
      readonly choices?: readonly DialogChoice[];
    }
  | {
      readonly status: "closing";
      readonly message: string;
      readonly variant: ConfirmDialogVariant;
      readonly choices?: readonly DialogChoice[];
    };

type PendingConfirmation = {
  readonly message: string;
  readonly variant: ConfirmDialogVariant;
  readonly choices?: readonly DialogChoice[];
  /** A boolean is the Confirm or Cancel button; a string is a choice's id. */
  readonly resolve: (answer: boolean | string) => void;
};

const idleState: ConfirmDialogState = { status: "idle" };
let state: ConfirmDialogState = idleState;
let activeConfirmation: PendingConfirmation | null = null;
let queuedConfirmations: PendingConfirmation[] = [];
let registeredHostCount = 0;
const listeners = new Set<() => void>();

function publish(next: ConfirmDialogState): void {
  state = next;
  for (const listener of listeners) {
    listener();
  }
}

function show({ resolve: _resolve, ...confirmation }: PendingConfirmation): void {
  publish({ status: "confirming", ...confirmation });
}

function resolvePendingConfirmations(confirmed: boolean): void {
  activeConfirmation?.resolve(confirmed);
  for (const confirmation of queuedConfirmations) {
    confirmation.resolve(confirmed);
  }
  activeConfirmation = null;
  queuedConfirmations = [];
}

export function readConfirmDialogState(): ConfirmDialogState {
  return state;
}

export function subscribeConfirmDialog(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/**
 * Registers the renderer host that can present themed confirmations. The
 * returned cleanup function also cancels any request left without a host.
 */
export function registerConfirmDialogHost(): () => void {
  registeredHostCount += 1;
  let registered = true;

  return () => {
    if (!registered) return;
    registered = false;
    registeredHostCount = Math.max(0, registeredHostCount - 1);

    if (registeredHostCount === 0) {
      resolvePendingConfirmations(false);
      publish(idleState);
    }
  };
}

/**
 * Requests a themed confirmation when a host is mounted. An undefined result
 * means no themed host is currently available.
 */
export function requestConfirmDialog(
  message: string,
  options?: ConfirmDialogOptions,
): Promise<boolean> | undefined {
  if (registeredHostCount === 0) return undefined;

  return new Promise<boolean>((resolve) => {
    enqueue({
      message,
      variant: options?.variant ?? "default",
      resolve: (answer) => resolve(answer === true),
    });
  });
}

/**
 * Asks a question with its own buttons in place of Confirm. Resolves the chosen
 * id, or null when cancelled. Undefined means no themed host is available.
 */
export function requestChoiceDialog(
  message: string,
  choices: readonly DialogChoice[],
): Promise<string | null> | undefined {
  if (registeredHostCount === 0) return undefined;

  return new Promise<string | null>((resolve) => {
    enqueue({
      message,
      variant: "default",
      choices,
      resolve: (answer) => resolve(typeof answer === "string" ? answer : null),
    });
  });
}

function enqueue(pending: PendingConfirmation): void {
  if (activeConfirmation || state.status === "closing") {
    queuedConfirmations.push(pending);
    return;
  }

  activeConfirmation = pending;
  show(pending);
}

/** True while a confirmation is shown, closing, or waiting to be shown. */
export function isConfirmDialogActive(): boolean {
  return state.status !== "idle" || activeConfirmation !== null || queuedConfirmations.length > 0;
}

export function respondToConfirmDialog(answer: boolean | string): void {
  if (state.status !== "confirming" || !activeConfirmation) return;

  const confirmation = activeConfirmation;
  activeConfirmation = null;
  confirmation.resolve(answer);
  publish({ ...state, status: "closing" });
}

export function completeConfirmDialogClose(): void {
  if (state.status !== "closing") return;

  const next = queuedConfirmations.shift();
  if (!next) {
    publish(idleState);
    return;
  }

  activeConfirmation = next;
  show(next);
}

export function resetConfirmDialogForTests(): void {
  resolvePendingConfirmations(false);
  registeredHostCount = 0;
  publish(idleState);
  listeners.clear();
}
