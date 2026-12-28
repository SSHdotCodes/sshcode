/**
 * Work a draft has started but not finished — compressing a pasted image, downloading a pasted
 * attachment's bytes. Sending while any of it is outstanding snapshots a message whose chip has
 * nothing behind it, and the late result lands in whatever draft is open by then.
 *
 * Counted rather than flagged: two pastes can be in flight at once, and the first to finish must
 * not clear the second's claim.
 */
class PendingDraftWork {
  private readonly counts = new Map<string, number>();
  private readonly waiting = new Map<string, Set<() => void>>();
  private readonly scheduled = new Set<string>();

  /** Run once after the last transfer. A newer message or a closed edit cancels the wait. */
  whenIdle(draftKey: string, follow: () => void) {
    if (!this.has(draftKey)) return follow();
    const waiting = this.waiting.get(draftKey) ?? new Set<() => void>();
    waiting.add(follow);
    this.waiting.set(draftKey, waiting);
    return () => {
      waiting.delete(follow);
      // A later wait has a set of its own.
      if (waiting.size === 0 && this.waiting.get(draftKey) === waiting)
        this.waiting.delete(draftKey);
    };
  }

  begin(draftKey: string): void {
    this.counts.set(draftKey, (this.counts.get(draftKey) ?? 0) + 1);
  }

  end(draftKey: string): void {
    const remaining = (this.counts.get(draftKey) ?? 0) - 1;
    if (remaining > 0) {
      this.counts.set(draftKey, remaining);
      return;
    }
    this.counts.delete(draftKey);
    if (!this.waiting.has(draftKey) || this.scheduled.has(draftKey)) return;
    this.scheduled.add(draftKey);
    // Let the caller finish writing the prepared attachment to the draft store in the same turn.
    queueMicrotask(() => {
      this.scheduled.delete(draftKey);
      if (this.has(draftKey)) return;
      const waiting = this.waiting.get(draftKey);
      if (!waiting) return;
      this.waiting.delete(draftKey);
      for (const follow of waiting) follow();
    });
  }

  has(draftKey: string): boolean {
    return (this.counts.get(draftKey) ?? 0) > 0;
  }
}

/**
 * Module-scoped, so a transfer keeps its claim on a draft across a remount of the composer.
 * Ownership belongs to the draft, which outlives any one mounted component; a per-instance
 * counter would come back empty while the download it was tracking was still running.
 */
export const pendingDraftWork = new PendingDraftWork();

/** Reserve a draft synchronously until asynchronous intake has completed. */
export async function withPendingDraftWork<T>(
  draftKey: string,
  work: () => Promise<T>,
): Promise<T> {
  pendingDraftWork.begin(draftKey);
  try {
    return await work();
  } finally {
    pendingDraftWork.end(draftKey);
  }
}
