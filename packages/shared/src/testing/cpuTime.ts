interface CpuUsage {
  readonly user: number;
  readonly system: number;
}

// Typed here, because packages that also run in browsers use this without Node's types.
const { process } = globalThis as unknown as {
  readonly process: { readonly threadCpuUsage: (previous?: CpuUsage) => CpuUsage };
};

const spentSince = (started: CpuUsage) => {
  const used = process.threadCpuUsage(started);
  return (used.user + used.system) / 1000;
};

// The kind of work these tests time: patterns, strings and maps.
const TEXT = "The quick brown fox /Users/Owner/src jumps over <ada@example.test> %41%ff ".repeat(
  600,
);
const work = () => {
  let sum = 0;
  for (const [word] of TEXT.matchAll(/[A-Za-z]+(?:\/[A-Za-z]+)*/g)) {
    sum = (Math.imul(sum, 31) + word.length) | 0;
  }
  const seen = new Map<string, number>();
  const words = TEXT.split(" ");
  for (const word of words) seen.set(word, (seen.get(word) ?? 0) + 1);
  return sum + seen.size + JSON.stringify(words).length;
};
const ROUNDS = 20;
// What the rounds take on an idle fast core of the computers these tests run on.
const IDLE_MS = 11;

/** How many times longer than on an idle fast core this thread's work takes right now, at least 1. */
const slowness = () => {
  const started = process.threadCpuUsage();
  for (let round = 0; round < ROUNDS; round += 1) work();
  return Math.max(1, spentSince(started) / IDLE_MS);
};

let warm = false;

/**
 * Starts a watch for a test that says "this stays quick on hard input". It returns the milliseconds
 * this thread has worked since, as an idle computer would need them: waiting for a busy computer
 * does not count, and what a slow or shared core takes longer is measured with a fixed piece of
 * work and taken out. Only for work done on the test's own thread.
 */
export function startCpuTimer(): () => number {
  // The first rounds also compile the code.
  if (!warm) slowness();
  warm = true;
  const before = slowness();
  const started = process.threadCpuUsage();
  return () => {
    const spent = spentSince(started);
    return spent / Math.max(before, slowness());
  };
}
