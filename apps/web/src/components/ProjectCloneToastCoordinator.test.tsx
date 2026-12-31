// @vitest-environment jsdom
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { usePrivacyMode } from "~/hooks/usePrivacyMode";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { receiveWindowMessage } from "~/chatWindow/windowMessages";
import { ProjectCloneToastCoordinator } from "./ProjectCloneToastCoordinator";
import { ToastProvider } from "./ui/toast";
const harness = vi.hoisted(() => ({ phase: "running", copy: vi.fn() }));
vi.mock("~/hooks/useCopyToClipboard", () => ({
  useCopyToClipboard: () => ({ copyToClipboard: harness.copy }),
}));
vi.mock("@tanstack/react-router", async (original) => ({
  ...(await original<typeof import("@tanstack/react-router")>()),
  useParams: () => ({}),
}));
vi.mock("~/hooks/useHandleNewThread", () => ({ useNewThreadHandler: () => vi.fn() }));
vi.mock("~/hooks/useRemoveClonedProject", () => ({ useRemoveClonedProject: () => vi.fn() }));
vi.mock("~/state/use-atom-command", () => ({ useAtomCommand: () => vi.fn() }));
vi.mock("~/state/environments", async (original) => ({
  ...(await original<typeof import("~/state/environments")>()),
  useEnvironments: () => ({ environments: [{ environmentId: "computer" }] }),
}));
vi.mock("~/state/projectClones", () => ({
  useEnvironmentProjectClones: () => [
    {
      projectId: "qa",
      stage: "receiving",
      percent: 30,
      detail: "zuqdetail",
      phase: harness.phase,
      repository: { nameWithOwner: "zuqrepo" },
      destinationPath: "/zuqdest",
      error: "failed at /zuqdest",
    },
  ],
}));

function Notices({ children }: { children: ReactNode }) {
  return <ToastProvider hideNames={usePrivacyMode()}>{children}</ToastProvider>;
}

it("redraws active clone notices when names are hidden and keeps the original error for Copy", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
  const root = createRoot(document.createElement("div"));
  const render = () =>
    act(async () =>
      root.render(
        <Notices>
          <ProjectCloneToastCoordinator />
        </Notices>,
      ),
    );
  const privacy = (enabled: boolean) =>
    act(async () =>
      receiveWindowMessage({ type: "settings", patch: { screenRecordingPrivacy: enabled } }),
    );
  try {
    await act(async () => root.render(<Notices>{null}</Notices>));
    await render();
    expect(document.body.textContent).toContain("Cloning zuqrepo");
    await privacy(true);
    expect(document.body.textContent).not.toMatch(/zuq/i);
    expect(document.body.textContent).toContain("30%");
    for (const phase of ["done", "cancelled", "failed"]) {
      harness.phase = phase;
      await render();
      expect(document.body.textContent).not.toMatch(/zuq/i);
    }
    await act(async () =>
      document.querySelector<HTMLButtonElement>('[aria-label="Copy error"]')!.click(),
    );
    expect(harness.copy).toHaveBeenCalledWith("failed at /zuqdest");
    await privacy(false);
    expect(document.body.textContent).toContain("Could not clone zuqrepo");
    expect(document.body.textContent).toContain("failed at /zuqdest");
  } finally {
    await act(async () => root.unmount());
    __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
    vi.unstubAllGlobals();
  }
});
