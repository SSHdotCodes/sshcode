// @effect-diagnostics globalDate:off
import {
  AuthOrchestrationReadScope,
  AuthOwnerConnectScopes,
  EnvironmentId,
  type WrappedYear,
} from "@t3tools/contracts";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import * as Cause from "effect/Cause";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { createWrappedAtoms, wrappedKey } from "./wrapped.ts";

type Atoms = Parameters<typeof createWrappedAtoms>;
type Answer = AsyncResult.AsyncResult<WrappedYear, Error>;

const year = (turns: number): WrappedYear => ({
  year: 2026,
  timeZone: "UTC",
  firstDay: "2026-12-01",
  days: [{ date: "2026-12-01", prompts: 1, turns, subagents: 0, tokens: 0, peak: 1 }],
  hours: Array.from({ length: 24 }, () => 0),
  fromPhone: 0,
  chats: 1,
  models: [{ model: "gpt-6.1-sol", provider: "codex", turns, subagents: 0, tokens: 0 }],
  outputTokens: 0,
  agentHours: 1,
  peak: null,
  longest: null,
});

const mac = EnvironmentId.make("mac");
const tower = EnvironmentId.make("tower");

/** Two computers whose connection, version, grants and answer a test changes at will. */
function setup() {
  const registry = AtomRegistry.make();
  const connections = Atom.make(
    new Map(
      [mac, tower].map((id) => [id, { phase: "connected", wrapped: true as boolean, limits: 0 }]),
    ),
  );
  const presentation = (id: EnvironmentId, state: { phase: string; wrapped: boolean }) => ({
    entry: { target: { label: id === mac ? "MacBook" : "Tower" } },
    connection: { phase: state.phase },
    serverConfig: {
      environment: {
        platform: { os: id === mac ? "darwin" : "linux" },
        capabilities: state.wrapped ? { wrapped: true } : {},
      },
      providers: [
        { driver: "codex", models: [{ slug: "gpt-6.1-sol", name: "GPT-6.1 Sol (listed)" }] },
      ],
    },
  });
  const presentationsAtom = Atom.make(
    (get) => new Map([...get(connections)].map(([id, state]) => [id, presentation(id, state)])),
  );
  const presentationAtom = Atom.family((id: EnvironmentId) =>
    Atom.make((get) => get(presentationsAtom).get(id) ?? null),
  );
  const scopes = Atom.family((_id: EnvironmentId) =>
    Atom.make<AsyncResult.AsyncResult<unknown, never>>(
      AsyncResult.success({ authenticated: true, permissions: AuthOwnerConnectScopes }),
    ),
  );
  const answers = Atom.family((_id: EnvironmentId) => Atom.make<Answer>(AsyncResult.initial(true)));
  const asked: unknown[] = [];
  const atoms = createWrappedAtoms(
    {
      wrapped: ({ environmentId, input }: { environmentId: EnvironmentId; input: unknown }) => {
        asked.push(input);
        return answers(environmentId);
      },
    } as unknown as Atoms[0],
    { presentationAtom, presentationsAtom } as unknown as Atoms[1],
    { sessionStateAtom: scopes } as unknown as Atoms[2],
  );
  const view = atoms.viewAtom(wrappedKey(2026, "Europe/Paris"));
  registry.mount(view);
  return {
    asked,
    read: () => registry.get(view),
    states: () =>
      registry.get(view).computers.map(({ label, state, counted }) => [label, state, counted]),
    offer: () => {
      registry.refresh(atoms.offerAtom);
      return registry.get(atoms.offerAtom);
    },
    answer: (id: EnvironmentId, value: Answer) => registry.set(answers(id), value),
    grant: (id: EnvironmentId, permissions: readonly string[]) =>
      registry.set(scopes(id), AsyncResult.success({ authenticated: true, permissions })),
    connect: (id: EnvironmentId, change: object) =>
      registry.update(connections, (all) => new Map(all).set(id, { ...all.get(id)!, ...change })),
  };
}

afterEach(() => vi.useRealTimers());

describe("createWrappedAtoms", () => {
  it("asks every computer and shows the first answer while the other still counts", () => {
    const app = setup();
    expect(app.read()).toMatchObject({ report: null, loading: true });
    expect(app.asked).toContainEqual({ year: 2026, timeZone: "Europe/Paris" });
    app.answer(mac, AsyncResult.success(year(3)));
    expect(app.states()).toEqual([
      ["MacBook", "ready", true],
      ["Tower", "loading", false],
    ]);
    expect(app.read().report?.turns).toBe(3);
    app.answer(tower, AsyncResult.success(year(4)));
    expect(app.read()).toMatchObject({ report: { turns: 7 }, loading: false });
    expect(app.read().report?.models[0]?.name).toBe("GPT-6.1 Sol (listed)");
  });

  it("keeps the last answer of a computer that went away, and says so", () => {
    const app = setup();
    app.answer(mac, AsyncResult.success(year(3)));
    app.answer(tower, AsyncResult.success(year(4)));
    const { report } = app.read();
    app.connect(tower, { phase: "offline" });
    expect(app.states()).toEqual([
      ["MacBook", "ready", true],
      ["Tower", "away", true],
    ]);
    expect(app.read().report).toBe(report);
  });

  it("names a computer that is too old, refuses this device, cannot count or is away", () => {
    const app = setup();
    app.answer(mac, AsyncResult.success(year(3)));
    app.connect(tower, { wrapped: false });
    expect(app.states()[1]).toEqual(["Tower", "old", false]);
    app.connect(tower, { wrapped: true });
    app.grant(tower, [AuthOrchestrationReadScope]);
    expect(app.states()[1]).toEqual(["Tower", "refused", false]);
    app.grant(tower, AuthOwnerConnectScopes);
    app.answer(tower, AsyncResult.failure(Cause.fail(new Error("broken"))));
    expect(app.states()[1]).toEqual(["Tower", "failed", false]);
    app.connect(tower, { phase: "offline" });
    expect(app.states()[1]).toEqual(["Tower", "away", false]);
    expect(app.read()).toMatchObject({ report: { turns: 3 }, loading: false });
  });

  it("does not start the story over when only a connection or a limit changed", () => {
    const app = setup();
    app.answer(mac, AsyncResult.success(year(3)));
    const { report } = app.read();
    app.connect(mac, { limits: 1 });
    app.connect(tower, { phase: "reconnecting" });
    expect(app.read().report).toBe(report);
    app.answer(mac, AsyncResult.success(year(5)));
    expect(app.read().report?.turns).toBe(5);
  });

  it("offers the year in its season, to an owner whose computer can count it", () => {
    vi.useFakeTimers();
    const app = setup();
    vi.setSystemTime(new Date("2026-11-30T12:00:00"));
    expect(app.offer()).toBeNull();
    vi.setSystemTime(new Date("2027-01-10T12:00:00"));
    expect(app.offer()).toBe(2026);
    for (const id of [mac, tower]) app.grant(id, [AuthOrchestrationReadScope]);
    expect(app.offer()).toBeNull();
    app.grant(mac, AuthOwnerConnectScopes);
    expect(app.offer()).toBe(2026);
    for (const id of [mac, tower]) app.connect(id, { wrapped: false });
    expect(app.offer()).toBeNull();
  });
});
