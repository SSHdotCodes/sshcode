interface CpuUsage {
  readonly user: number;
  readonly system: number;
}

// Typed here, because packages that also run in browsers use this without Node's types.
const { process } = globalThis as unknown as {
  readonly process: { readonly threadCpuUsage: (previous?: CpuUsage) => CpuUsage };
};

/**
 * Starts a watch for a test that says "this stays quick on hard input". It returns the milliseconds
 * this thread has worked since, so a computer busy with other things cannot fail the test the way
 * time on the clock does. Only for work done on the test's own thread.
 */
export function startCpuTimer(): () => number {
  const started = process.threadCpuUsage();
  return () => {
    const used = process.threadCpuUsage(started);
    return (used.user + used.system) / 1000;
  };
}
