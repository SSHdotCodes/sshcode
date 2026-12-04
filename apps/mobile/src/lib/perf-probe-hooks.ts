/** Minimal AtomRegistry shape observed passively by the behavior probe without importing it. */
export interface PerfProbeRegistry {
  readonly getNodes: () => ReadonlyMap<unknown, unknown>;
}

/** Input points and timeline marks for mobile:metrics; null unless the env-gated behavior probe loaded. */
export interface PerfProbe {
  readonly mark: (name: string) => void;
  readonly markChange: (key: string, value: string) => void;
  /** Direct sync completion callbacks (for seamless warm-resume adoption with no UI phase flash). */
  readonly onEnvironmentConnected?: (environmentId: string) => void;
  readonly onShellSynchronized?: (environmentId: string) => void;
  readonly onThreadSynchronized?: (
    environmentId: string,
    threadId: string,
    messageCount: number,
  ) => void;
  /** Registers the app's AtomRegistry passively so timeline sampling never eagerly imports it. */
  readonly registerRegistry: (registry: PerfProbeRegistry) => void;
  /** A thread's timeline rows became visible. */
  readonly contentShown: (thread: string) => void;
}

// behavior-probe-entry runs before the app's modules in index.ts, so this is read after it installs.
export const perfProbe: PerfProbe | null =
  (globalThis as { __t3PerfProbe?: PerfProbe }).__t3PerfProbe ?? null;
