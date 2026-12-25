import { useCallback, useState } from "react";

const choices = new Map<string, { readonly value: boolean; readonly setting: boolean }>();

/**
 * A switch in a panel that starts as the setting says and is not saved. What was chosen stays while
 * another tab or chat takes the panel's place, until the app is closed or the setting is changed.
 */
export function useSessionChoice(key: string, setting: boolean) {
  const [value, setValue] = useState(() => {
    const chosen = choices.get(key);
    return chosen?.setting === setting ? chosen.value : setting;
  });
  const choose = useCallback(
    (next: boolean) => {
      choices.set(key, { value: next, setting });
      setValue(next);
    },
    [key, setting],
  );
  return [value, choose] as const;
}
