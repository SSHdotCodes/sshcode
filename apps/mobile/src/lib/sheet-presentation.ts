/**
 * Keeps each open route in the presentation it opened with and returns it.
 *
 * A fold or window resize changes which presentation a new route gets. Switching an open
 * route between a modal sheet and a card dismisses it and pushes a fresh screen, which
 * drops its state, so only routes opened after the resize follow the new presentation.
 * Forgets routes that are no longer in `openRouteKeys`.
 */
export function keepOpenRoutePresentation<T>(
  memory: Map<string, T>,
  input: {
    readonly routeKey: string;
    readonly openRouteKeys: readonly string[];
    readonly current: T;
  },
): T {
  for (const key of memory.keys()) {
    if (!input.openRouteKeys.includes(key)) memory.delete(key);
  }
  if (!memory.has(input.routeKey)) memory.set(input.routeKey, input.current);
  return memory.get(input.routeKey) as T;
}
