import { createContext, useContext, useRef, useState, type ReactNode } from "react";

const emptyDrafts: ReadonlyMap<string, string> = new Map();

function useDrafts() {
  const texts = useState(emptyDrafts);
  const pending = useRef(new Map<string, symbol>());
  return [texts, pending] as const;
}

const RefusedTextContext = createContext<ReturnType<typeof useDrafts> | null>(null);

/** Keep corrections across a settings scope remount, only until the person leaves Settings. */
export function RefusedSettings({ children }: { children: ReactNode }) {
  const drafts = useDrafts();
  return <RefusedTextContext value={drafts}>{children}</RefusedTextContext>;
}

export function useRefusedText(key: string, localOnly = false) {
  const page = useContext(RefusedTextContext);
  const local = useDrafts();
  const [[drafts, setDrafts], pending] = !localOnly && page ? page : local;
  const setText = (text: string | null) => {
    pending.current.delete(key);
    setDrafts((previous) => {
      if ((previous.get(key) ?? null) === text) return previous;
      const next = new Map(previous);
      if (text === null) next.delete(key);
      else next.set(key, text);
      return next;
    });
  };
  // A newer edit wins, even if switching computers remounted the field before the reply.
  const keepIfUnsaved = async (text: string, result: void | boolean | Promise<void | boolean>) => {
    setText(null);
    if (result === undefined) return;
    const edit = Symbol();
    pending.current.set(key, edit);
    const saved = await result;
    if (pending.current.get(key) === edit) setText(saved === false ? text : null);
  };
  return [drafts.get(key) ?? null, setText, keepIfUnsaved] as const;
}
