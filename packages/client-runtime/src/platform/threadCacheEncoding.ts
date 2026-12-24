/** Invalidate a yielding save when a newer save, removal, or environment clear begins. */
export function makeThreadCacheWriteOrder() {
  let latest = 0;
  const tickets = new Map<string, number>();
  const key = (environmentId: string, threadId: string) =>
    JSON.stringify([environmentId, threadId]);
  return {
    beginSave(environmentId: string, threadId: string) {
      const ticket = ++latest;
      tickets.set(key(environmentId, threadId), ticket);
      return () =>
        tickets.get(key(environmentId, threadId)) === ticket &&
        (tickets.get(environmentId) ?? 0) < ticket;
    },
    removeThread(environmentId: string, threadId: string) {
      tickets.set(key(environmentId, threadId), ++latest);
    },
    clearEnvironment(environmentId: string) {
      tickets.set(environmentId, ++latest);
    },
  };
}
