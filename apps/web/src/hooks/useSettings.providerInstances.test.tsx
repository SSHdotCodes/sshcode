import { RegistryContext } from "@effect/atom-react";
import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  ProviderDriverKind,
  type ProviderInstanceConfig,
  ProviderInstanceId,
  type ProviderInstanceMutation,
  type ServerSettings,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { act } from "react";
import { create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

const server = vi.hoisted(() => ({
  settings: undefined as Atom.Writable<ServerSettings | null> | undefined,
  save: vi.fn(),
}));

vi.mock("~/state/server", () => ({
  serverEnvironment: {
    settingsValueAtom: () => server.settings!,
    mutateProviderInstance: Symbol("mutateProviderInstance"),
  },
  primaryServerSettingsAtom: undefined,
}));
vi.mock("~/state/use-atom-command", () => ({ useAtomCommand: () => server.save }));
vi.mock("~/localApi", () => ({
  ensureLocalApi: () => ({ persistence: { getClientSettings: async () => null } }),
}));

import {
  useEnvironmentSettings,
  usePersistEnvironmentProviderInstanceMutation,
} from "./useSettings";

const environmentId = EnvironmentId.make("tower");
const instanceId = ProviderInstanceId.make("codex_work");
const saved: ProviderInstanceConfig = {
  driver: ProviderDriverKind.make("codex"),
  displayName: "Work",
};
let registry: AtomRegistry.AtomRegistry;
let renderer: ReactTestRenderer | undefined;
let answers: Array<(success: boolean) => void>;
let edit: (change: Partial<ProviderInstanceConfig> | "remove") => Promise<unknown>;
let shown: ProviderInstanceConfig | undefined;

function Card() {
  const instance = useEnvironmentSettings(environmentId).providerInstances[instanceId];
  const persist = usePersistEnvironmentProviderInstanceMutation(environmentId);
  shown = instance;
  edit = (change) =>
    persist(
      change === "remove"
        ? { operation: "remove", instanceId }
        : { operation: "upsert", instanceId, instance: { ...instance!, ...change } },
    );
  return null;
}

beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  registry = AtomRegistry.make();
  answers = [];
  const settings = Atom.make<ServerSettings | null>({
    ...DEFAULT_SERVER_SETTINGS,
    providerInstances: { [instanceId]: saved },
  }).pipe(Atom.keepAlive);
  server.settings = settings;
  server.save.mockReset().mockImplementation(
    ({ input }: { input: { providerInstanceMutation: ProviderInstanceMutation } }) =>
      new Promise((resolve) => {
        const mutation = input.providerInstanceMutation;
        answers.push((success) => {
          if (!success) return resolve(AsyncResult.failure(Cause.fail(new Error("no"))));
          const current = registry.get(settings)!;
          const providerInstances = { ...current.providerInstances };
          if (mutation.operation === "remove") delete providerInstances[instanceId];
          // Like the real one, a server answers with the keys hidden.
          else
            providerInstances[instanceId] = {
              ...mutation.instance,
              ...(mutation.instance.environment && {
                environment: mutation.instance.environment.map((variable) => ({
                  ...variable,
                  value: "",
                  valueRedacted: true,
                })),
              }),
            };
          const next = { ...current, providerInstances };
          registry.set(settings, next);
          resolve(AsyncResult.success(next));
        });
      }),
  );
  await act(() => {
    renderer = create(
      <RegistryContext.Provider value={registry}>
        <Card />
      </RegistryContext.Provider>,
    );
  });
});

afterEach(async () => {
  await act(() => renderer?.unmount());
  registry.dispose();
  vi.unstubAllGlobals();
});

const answer = (index: number, success = true) => act(async () => answers[index]!(success));

it("keeps a new provider name when a switch follows before the server answers", async () => {
  await act(async () => void edit({ displayName: "Home" }));
  expect(shown?.displayName).toBe("Home");
  await act(async () => void edit({ enabled: false }));
  await answer(0);
  await answer(1);
  expect(registry.get(server.settings!)!.providerInstances[instanceId]).toMatchObject({
    displayName: "Home",
    enabled: false,
  });
});

it("shows the server's own copy once it has saved a key", async () => {
  await act(
    async () => void edit({ environment: [{ name: "API_KEY", value: "k", sensitive: true }] }),
  );
  await answer(0);
  expect(shown?.environment).toEqual([
    { name: "API_KEY", value: "", sensitive: true, valueRedacted: true },
  ]);
});

it("brings a provider back when the server refuses to remove it", async () => {
  await act(async () => void edit("remove"));
  expect(shown).toBeUndefined();
  await answer(0, false);
  expect(shown).toEqual(saved);
});
