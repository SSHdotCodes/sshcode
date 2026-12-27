/** Only background retries wait. Fresh activity, a reconnect or success starts over. */
export const subagentRetries = () => {
  const seconds = [10, 10, 60, 120, 300, 600, 1200, 1800];
  const waiting = new Map<string, { attempt: number; after: number }>();
  return {
    ready: (id: string, now: number) => (waiting.get(id)?.after ?? 0) <= now,
    retrying: (id: string) => waiting.has(id),
    failed(id: string, now: number) {
      const attempt = Math.min((waiting.get(id)?.attempt ?? -1) + 1, seconds.length - 1);
      waiting.set(id, { attempt, after: now + seconds[attempt]! * 1000 });
    },
    reset: (id: string) => waiting.delete(id),
    reconnect: () => waiting.clear(),
  };
};
