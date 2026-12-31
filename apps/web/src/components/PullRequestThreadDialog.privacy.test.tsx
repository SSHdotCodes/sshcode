// @vitest-environment jsdom
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import { __setClientSettingsForTests } from "../hooks/useSettings";
import { receiveWindowMessage } from "../chatWindow/windowMessages";
import { PullRequestThreadDialog } from "./PullRequestThreadDialog";
import { PullRequestChip } from "./contextChipParts";
import { PullRequestContextDetails } from "./PullRequestContextDetails";

const request = {
  number: 32,
  url: "https://github.com/zuqowner/zuqproject/pull/32",
  headBranch: "zuqhead",
  baseBranch: "zuqbase",
  title: "Zuqtitle",
  isDraft: false,
  state: "open",
} as const;
const run = vi.hoisted(() => vi.fn());
vi.mock("~/lib/sourceControlActions", () => ({
  readCachedPullRequestResolution: () => null,
  usePullRequestResolution: () => ({ data: { pullRequest: request } }),
  usePreparePullRequestThreadAction: () => ({ run, isAllowed: true }),
}));
vi.mock("~/state/session", async (original) => ({
  ...(await original<typeof import("~/state/session")>()),
  useEnvironmentScope: () => true,
  readEnvironmentScope: () => true,
}));
vi.mock("~/state/query", () => ({ useEnvironmentQuery: () => ({ data: null }) }));
vi.mock("~/lib/openPullRequestLink", async (original) => ({
  ...(await original<typeof import("~/lib/openPullRequestLink")>()),
  usePullRequestPreviewTarget: () => null,
}));
vi.mock("@tanstack/react-router", async (original) => ({
  ...(await original<typeof import("@tanstack/react-router")>()),
  useRouter: () => ({}),
}));

it("masks a prefilled checkout, its chip and tooltip without changing the worktree request", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const environmentId = EnvironmentId.make("test");
  const prepared = vi.fn();
  try {
    await act(async () =>
      root.render(
        <>
          <PullRequestContextDetails metadata={request} />
          <PullRequestChip
            environmentId={null}
            metadata={request}
            label="#32"
            kindLabel="PR"
            kind="pull-request"
            onOpen={vi.fn()}
          />
          <PullRequestThreadDialog
            open
            initialReference={request.url}
            cwd="/tmp/repo"
            threadId={ThreadId.make("chat")}
            environmentId={environmentId}
            onOpenChange={vi.fn()}
            onPrepared={prepared}
          />
        </>,
      ),
    );
    const field = () =>
      document.querySelector<HTMLInputElement>('input[placeholder*="checkout command"]')!;
    expect(field().value).toBe(request.url);
    expect(document.body.textContent).toContain("zuqhead");
    await act(async () =>
      receiveWindowMessage({ type: "settings", patch: { screenRecordingPrivacy: true } }),
    );
    expect(document.body.textContent).not.toMatch(/zuq/i);
    expect(host.querySelector("button")?.ariaLabel).not.toMatch(/zuq/i);
    expect(field().value).not.toMatch(/zuq/i);
    expect(field().readOnly).toBe(true);
    run.mockResolvedValue({
      _tag: "Success",
      value: { branch: request.headBranch, worktreePath: "/tmp/zuq", isOnPullRequestHead: true },
    });
    await act(async () =>
      [...document.querySelectorAll("button")].find((b) => b.textContent === "Worktree")!.click(),
    );
    expect(run.mock.lastCall?.[0].reference).toBe(request.url);
    expect(prepared).toHaveBeenCalledWith({ branch: request.headBranch, worktreePath: "/tmp/zuq" });
  } finally {
    act(() => root.unmount());
    host.remove();
    __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
    vi.unstubAllGlobals();
  }
});
