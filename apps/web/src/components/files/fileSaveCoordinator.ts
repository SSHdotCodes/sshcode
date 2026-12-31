import type { AtomCommandResult } from "@t3tools/client-runtime/state/runtime";

export interface FileSaveCoordinatorOptions<A, E> {
  readonly debounceMs: number;
  readonly canPersist?: () => boolean;
  readonly persist: (contents: string) => Promise<AtomCommandResult<A, E>>;
  /** Tries a failed save again by itself after this long, also once its editor has closed. */
  readonly retryMs?: number;
  /** Whether trying again can help, unlike with a question only the person can answer. */
  readonly canRetry?: () => boolean;
  /** While its computer is away, a try would only wait for it. */
  readonly isConnected?: () => boolean;
  readonly onPendingChange: (pending: boolean) => void;
  /** Return false when another editor has newer unsaved contents. */
  readonly onConfirmed: (contents: string) => boolean | void;
}

export class FileSaveCoordinator<A = unknown, E = unknown> {
  private timer: ReturnType<typeof setTimeout> | null = null;
  private latestContents = "";
  private latestRevision = 0;
  private confirmedRevision = 0;
  private lastChangeAt = 0;
  private saving = false;
  private currentSave: Promise<void> = Promise.resolve();
  private disposed = false;
  private retryFailedWrite = false;

  constructor(private readonly options: FileSaveCoordinatorOptions<A, E>) {}

  change(contents: string): void {
    if (this.disposed) return;
    // Already on its way, such as an unsaved edit picked up again after a reconnect.
    if (this.saving && contents === this.latestContents) return;
    this.latestContents = contents;
    this.latestRevision += 1;
    this.lastChangeAt = Date.now();
    this.options.onPendingChange(true);
    this.schedule(this.options.debounceMs);
  }

  /** Saves at once, also after the editor has closed. */
  saveNow(contents: string): void {
    this.clearTimer();
    this.latestContents = contents;
    this.latestRevision += 1;
    this.options.onPendingChange(true);
    void this.persistLatest();
  }

  /** The edit was given up, so nothing is left to save. */
  discard(): void {
    this.clearTimer();
    this.confirmedRevision = this.latestRevision;
    this.options.onPendingChange(false);
  }

  /** Saves the latest edit without waiting for a pause in the typing. Ends once that was tried. */
  async flush(): Promise<void> {
    let tried = -1;
    while (tried !== this.latestRevision) {
      while (this.saving) await this.currentSave;
      this.clearTimer();
      tried = this.latestRevision;
      await this.persistLatest();
    }
  }

  dispose(): void {
    this.disposed = true;
    this.retryFailedWrite = this.saving;
    this.clearTimer();
    if (this.latestRevision > 0) void this.persistLatest();
  }

  private schedule(delay: number): void {
    this.clearTimer();
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.persistLatest();
    }, delay);
  }

  private retryLater(): void {
    const { retryMs, canRetry, isConnected } = this.options;
    if (retryMs === undefined || canRetry?.() === false) return;
    this.clearTimer();
    this.timer = setTimeout(() => {
      this.timer = null;
      if (isConnected?.() === false) this.retryLater();
      else void this.persistLatest();
    }, retryMs);
  }

  private clearTimer(): void {
    if (this.timer === null) return;
    clearTimeout(this.timer);
    this.timer = null;
  }

  private async persistLatest(): Promise<void> {
    if (this.saving || this.latestRevision === this.confirmedRevision) return;
    if (this.options.canPersist?.() === false) {
      this.retryLater();
      return;
    }

    this.saving = true;
    this.currentSave = this.save();
    await this.currentSave;
  }

  private async save(): Promise<void> {
    const contents = this.latestContents;
    const revision = this.latestRevision;
    const result = await this.options.persist(contents);
    const succeeded = result._tag === "Success";
    let confirmed = false;
    if (succeeded) {
      this.confirmedRevision = revision;
      confirmed = this.options.onConfirmed(contents) !== false;
    }

    this.saving = false;
    const wroteLatest = revision === this.latestRevision;
    const retry = this.retryFailedWrite && !succeeded && wroteLatest;
    // An older write that ends first leaves the retry to the last edit.
    if (wroteLatest) this.retryFailedWrite = false;
    if (wroteLatest && !retry) {
      if (confirmed) this.options.onPendingChange(false);
      else if (!succeeded) this.retryLater();
      return;
    }

    const remainingDebounce = Math.max(
      0,
      this.options.debounceMs - (Date.now() - this.lastChangeAt),
    );
    if (this.disposed) {
      void this.persistLatest();
    } else {
      this.schedule(remainingDebounce);
    }
  }
}
