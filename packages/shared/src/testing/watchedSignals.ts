import { afterEach, vi } from "vite-plus/test";

/**
 * For tests that prove no program but the meant one is ended. Call once at the top of the file; the
 * returned function notes, until its test ends, the pid of every signal, negative for a group.
 * Those to 0, 1 and -1 (every process of this user) are only noted and never sent, so a test that
 * fails does not take the computer's programs with it. All others go through.
 */
export function useWatchedSignals(): () => ReadonlyArray<number> {
  const undo: Array<() => void> = [];
  afterEach(() => {
    for (const restore of undo.splice(0)) restore();
  });
  return () => {
    const signalled: Array<number> = [];
    const send = process.kill.bind(process);
    const watched = vi.spyOn(process, "kill").mockImplementation((pid, signal) => {
      signalled.push(pid);
      return Math.abs(pid) <= 1 || send(pid, signal);
    });
    undo.push(() => watched.mockRestore());
    return signalled;
  };
}
