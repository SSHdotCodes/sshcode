import { AuthOwnerConnectScopes, EnvironmentId, type AutoModelReport } from "@t3tools/contracts";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { expect, it } from "vite-plus/test";

import { createModelPickGuidanceAtom } from "./modelPicks.ts";

it("uses all connected computers with Auto and permission, and drops a report on revocation", () => {
  const registry = AtomRegistry.make();
  const first = EnvironmentId.make("first");
  const second = EnvironmentId.make("second");
  const unavailable = EnvironmentId.make("unavailable");
  const old = EnvironmentId.make("old");
  const connected = (autoModelRouting: boolean, phase = "connected") => ({
    connection: { phase },
    serverConfig: { environment: { capabilities: { autoModelRouting } } },
  });
  const presentationsAtom = Atom.make(
    new Map([
      [first, connected(true)],
      [second, connected(false)],
      [unavailable, connected(true, "disconnected")],
      [old, connected(true)],
    ]),
  );
  const grant = (allowed: boolean) =>
    AsyncResult.success({
      authenticated: true,
      permissions: allowed ? AuthOwnerConnectScopes : [],
    });
  const sessionStateAtom = Atom.family((_id: EnvironmentId) => Atom.make(grant(true)));
  const answers = Atom.family((_id: EnvironmentId) =>
    Atom.make<AsyncResult.AsyncResult<AutoModelReport | null, Error>>(AsyncResult.initial(true)),
  );
  const calls: EnvironmentId[] = [];
  type Args = Parameters<typeof createModelPickGuidanceAtom>;
  const modelPicks = createModelPickGuidanceAtom(
    {
      autoModelReport: ({ environmentId, input }) => {
        expect(input.forPicks).toBe(true);
        calls.push(environmentId);
        return answers(environmentId);
      },
    },
    { presentationsAtom } as unknown as Args[1],
    { sessionStateAtom } as unknown as Args[2],
  );
  const view = modelPicks("2026-12-01");
  const dispose = registry.mount(view);
  try {
    expect(registry.get(view).pending).toBe(true);
    expect(calls).toEqual([first, old]);
    const totals = { picks: 1, kept: 1, mostChanged: [] };
    registry.set(answers(old), AsyncResult.success(totals));
    registry.set(
      answers(first),
      AsyncResult.success({
        ...totals,
        modelPicks: {
          leaveOut: ["old-one"],
          leaveOutRoutes: [],
          byWork: [{ model: "new-one", work: "coding", count: 4 }],
        },
      }),
    );
    expect(registry.get(view).pending).toBe(false);
    expect(registry.get(view).guidance.leaveOut?.("old-one", "other")).toBe(true);
    expect(registry.get(view).guidance.byWork?.[0]?.count).toBe(4);
    registry.update(presentationsAtom, (entries) =>
      new Map(entries).set(first, connected(true, "disconnected")),
    );
    expect(registry.get(view)).toEqual({ pending: false, guidance: {} });
    registry.update(presentationsAtom, (entries) => new Map(entries).set(first, connected(true)));
    expect(registry.get(view).guidance.byWork?.[0]?.count).toBe(4);
    registry.set(sessionStateAtom(first), grant(false));
    expect(registry.get(view)).toEqual({ pending: false, guidance: {} });
    registry.set(answers(old), AsyncResult.success(null));
    expect(registry.get(view)).toEqual({ pending: false, guidance: {} });
  } finally {
    dispose();
    registry.dispose();
  }
});
