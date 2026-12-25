import { describe, expect, it } from "vite-plus/test";

import type { EnvironmentThreadStatus } from "@t3tools/client-runtime/state/threads";
import { Atom, AtomRegistry } from "effect/reactivity";

import { makeThreadLoadFailedAtom, resolveThreadSyncPhase, threadSyncLabel } from "./threadSync";

describe("resolveThreadSyncPhase", () => {
  it("loads when only shell data is available", () => {
    expect(
      resolveThreadSyncPhase({
        detailExists: false,
        shellExists: true,
        status: "synchronizing",
      }),
    ).toBe("loading");
  });

  it("syncs when cached detail is already visible", () => {
    expect(
      resolveThreadSyncPhase({
        detailExists: true,
        shellExists: true,
        status: "cached",
      }),
    ).toBe("syncing");
  });

  it("does not report a sync phase without a shell or after going live", () => {
    expect(
      resolveThreadSyncPhase({
        detailExists: false,
        shellExists: false,
        status: "empty",
      }),
    ).toBeNull();
    expect(
      resolveThreadSyncPhase({
        detailExists: true,
        shellExists: true,
        status: "live",
      }),
    ).toBeNull();
  });
});

describe("threadSyncLabel", () => {
  it("uses the same loading and syncing language as mobile", () => {
    expect(threadSyncLabel("loading")).toBe("Loading messages…");
    expect(threadSyncLabel("syncing")).toBe("Syncing messages…");
  });
});

describe("a chat whose messages cannot be loaded", () => {
  it("says so from the first failure, through every new try, until the messages arrive", () => {
    const registry = AtomRegistry.make();
    const error = Atom.make<string | null>(null);
    const status = Atom.make<EnvironmentThreadStatus>("synchronizing");
    const failed = makeThreadLoadFailedAtom({ error, status });
    const unmount = registry.mount(failed);
    const set = (nextError: string | null, nextStatus: EnvironmentThreadStatus) => {
      registry.set(error, nextError);
      registry.set(status, nextStatus);
      return registry.get(failed);
    };

    expect(registry.get(failed)).toBe(false);
    expect(set("Could not load the chat.", "empty")).toBe(true);
    expect(set(null, "synchronizing")).toBe(true);
    expect(set("Could not load the chat.", "empty")).toBe(true);
    expect(set(null, "live")).toBe(false);
    // A later reconnect is an ordinary one again.
    expect(set(null, "synchronizing")).toBe(false);
    unmount();
    registry.dispose();
  });

  it("does not claim to be loading once a try failed", () => {
    expect(threadSyncLabel("loading", true)).not.toBe(threadSyncLabel("loading"));
    expect(threadSyncLabel("syncing", true)).not.toBe(threadSyncLabel("syncing"));
  });
});
