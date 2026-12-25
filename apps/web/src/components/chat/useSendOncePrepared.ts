import { type RefObject, useEffect } from "react";

import { useStableCallback } from "../../hooks/useStableCallback";
import { stripInlineContextReferences } from "../../lib/composerContextReferences";
import { toastManager } from "../ui/toast";

/** A send pressed while a picture was still being prepared, with how it was pressed. */
export interface HeldSend<Args> {
  /** The draft the picture belongs to. */
  readonly targetKey: string;
  readonly words: string;
  readonly args: Args;
}

/** What the person wrote. A picture that is ready adds its own chip to the text meanwhile. */
const wordsOf = (prompt: string) =>
  stripInlineContextReferences(prompt).replace(/\s+/g, " ").trim();

const sayNotSent = (description: string) =>
  toastManager.add({ type: "info", title: "Message not sent yet.", description });

export function holdSend<Args>(
  held: RefObject<HeldSend<Args> | null>,
  press: { readonly targetKey: string; readonly prompt: string; readonly args: Args },
): void {
  if (held.current !== null) {
    toastManager.add({ type: "info", title: "Sending as soon as the picture is ready." });
  }
  held.current = { targetKey: press.targetKey, words: wordsOf(press.prompt), args: press.args };
}

/**
 * The held message goes by itself once the picture is in it, instead of asking for a second
 * press. Clear `held` when the picture does not make it: the message must not go without it.
 */
export function useSendOncePrepared<Args>(input: {
  readonly held: RefObject<HeldSend<Args> | null>;
  readonly targetKey: string;
  readonly isPreparing: boolean;
  readonly readPrompt: () => string;
  readonly send: (args: Args) => void;
}): void {
  const { held, targetKey, isPreparing } = input;
  const readPrompt = useStableCallback(input.readPrompt);
  const send = useStableCallback(input.send);

  useEffect(() => {
    if (held.current === null || isPreparing) return;
    // The picture joins the draft first and gets its chip right after, so let that finish.
    const timer = setTimeout(() => {
      if (held.current === null) return;
      const { words, args } = held.current;
      held.current = null;
      // Writing on gives the press up: the message is no longer the one it was pressed for.
      if (wordsOf(readPrompt()) === words) send(args);
      else sayNotSent("You wrote more while its picture was being prepared.");
    }, 0);
    return () => clearTimeout(timer);
  }, [held, isPreparing, readPrompt, send]);

  useEffect(
    () => () => {
      if (held.current?.targetKey !== targetKey) return;
      held.current = null;
      sayNotSent("You left the chat while its picture was being prepared.");
    },
    [held, targetKey],
  );
}
