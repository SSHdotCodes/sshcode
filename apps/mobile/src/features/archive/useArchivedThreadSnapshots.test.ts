import { EnvironmentId } from "@t3tools/contracts";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";
import { useArchivedThreadSnapshots } from "./useArchivedThreadSnapshots";

const registry = AtomRegistry.make();
const waiting = Atom.make(AsyncResult.initial(true));
const connection = Atom.make({
  connection: { phase: "reconnecting", error: "No route answered.", traceId: null },
});
vi.mock("react", () => ({
  useCallback: (fn: unknown) => fn,
  useMemo: (fn: () => unknown) => fn(),
}));
vi.mock("@effect/atom-react", () => ({
  useAtomValue: (atom: Atom.Atom<unknown>) => registry.get(atom),
}));
vi.mock("../../state/atom-registry", () => ({ appAtomRegistry: {} }));
vi.mock("../../state/orchestration", () => ({
  orchestrationEnvironment: { archivedShellSnapshot: () => waiting },
}));
vi.mock("../../state/shell", () => ({ environmentShell: { stateValueAtom: vi.fn() } }));
vi.mock("../../state/presentation", () => ({
  environmentPresentations: { presentationAtom: () => connection },
}));

it("stops waiting for an unreachable computer in the phone archive", () => {
  const id = EnvironmentId.make("tower");
  try {
    expect(useArchivedThreadSnapshots([id])).toMatchObject({
      isLoading: false,
      failedEnvironmentIds: [id],
    });
  } finally {
    registry.dispose();
  }
});
