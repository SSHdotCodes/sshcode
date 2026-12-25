const listeners = new Set<() => void>();

/** Called whenever a tool switch changed, so that open agents can be told. Returns the way out. */
export const onToolSwitched = (listener: () => void): (() => void) => {
  listeners.add(listener);
  return () => void listeners.delete(listener);
};

/**
 * A setting that decides whether agents see a tool. Tool visibility is a synchronous check on
 * every tool list and call, so the live value sits here rather than behind an Effect service.
 */
export const makeToolSwitch = (initial: boolean) => {
  let on = initial;
  return {
    isOn: () => on,
    set: (next: boolean) => {
      if (next === on) return;
      on = next;
      for (const listener of listeners) listener();
    },
  };
};
