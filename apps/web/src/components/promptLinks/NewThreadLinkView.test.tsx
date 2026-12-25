// @vitest-environment jsdom
import { RegistryProvider } from "@effect/atom-react";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

const computer = EnvironmentId.make("tower");
const { calls } = vi.hoisted(() => ({ calls: [] as string[] }));

vi.mock("@tanstack/react-router", () => ({
  useLocation: () => "link",
  useNavigate: () => vi.fn(),
  useRouter: () => ({ state: { location: {} } }),
}));
vi.mock("~/state/shell", () => ({ allReachableShellsLiveAtom: Atom.make(true) }));
vi.mock("~/state/entities", () => ({
  useProjects: () => [],
  useThreadShells: () => [
    { environmentId: computer, id: ThreadId.make("latest"), updatedAt: "2026-12-24T12:00:00.000Z" },
  ],
  waitForProject: async () => ({ environmentId: computer, id: "project" }),
}));
const environment = {
  environmentId: computer,
  serverConfig: {
    newProjectsRoot: "/projects",
    environment: { capabilities: { projectCloneTracking: true } },
  },
};
vi.mock("~/state/environments", () => ({
  useEnvironment: () => environment,
  useEnvironments: () => ({ environments: [environment], presentationById: new Map() }),
  usePrimaryEnvironmentId: () => EnvironmentId.make("mac"),
}));
vi.mock("~/hooks/useHandleNewThread", () => ({
  useNewThreadHandler: () => async () => ({ draftId: "draft" }),
}));
vi.mock("~/hooks/useScratchProject", () => ({ useScratchProject: () => ({}) }));
vi.mock("~/state/sourceControl", () => ({ sourceControlEnvironment: {} }));
vi.mock("~/state/use-atom-command", () => ({
  useAtomCommand: () => async () => {
    calls.push("clone");
    return AsyncResult.success(undefined);
  },
}));
vi.mock("./linkedPrompt", () => ({ placeLinkedPrompt: () => undefined }));
vi.mock("../pullRequest/usePullRequestActions", () => ({ usePullRequestHandoffs: () => ({}) }));
vi.mock("../ui/sidebar", () => ({ SidebarInset: "main" }));
vi.mock("../WorkspacePageHeader", () => ({ WorkspacePageHeader: () => null }));

import { NewThreadLinkView } from "./NewThreadLinkView";

it("clones a linked repository on the computer last used", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  calls.length = 0;
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  await act(() =>
    root.render(
      <RegistryProvider>
        <NewThreadLinkView
          link={{
            kind: "new",
            repository: { owner: "acme", name: "shop" },
            prompt: { text: "Fix the cart", hiddenCharacters: 0 },
            provider: null,
            model: null,
          }}
        />
      </RegistryProvider>,
    ),
  );
  const button = (name: string) =>
    [...container.querySelectorAll("button")].find((node) => node.textContent === name);
  await act(() => button("Clone acme/shop")!.click());

  expect(calls).toEqual(["clone"]);
  await act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});
