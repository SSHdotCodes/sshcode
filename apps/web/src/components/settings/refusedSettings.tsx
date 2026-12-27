import { createContext, useContext, useState, type ReactNode } from "react";

const emptyDrafts: ReadonlyMap<string, string> = new Map();

function useDrafts() {
  return useState(emptyDrafts);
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
  const [drafts, setDrafts] = !localOnly && page ? page : local;
  const setText = (text: string | null) =>
    setDrafts((previous) => {
      if ((previous.get(key) ?? null) === text) return previous;
      const next = new Map(previous);
      if (text === null) next.delete(key);
      else next.set(key, text);
      return next;
    });
  return [drafts.get(key) ?? null, setText] as const;
}
