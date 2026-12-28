// @vitest-environment jsdom
import { EnvironmentId, ProjectId, SourceControlProviderKind } from "@t3tools/contracts";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

vi.mock("~/browser/useOpenLink", () => ({ useOpenLink: () => async () => undefined }));
vi.mock("~/state/pullRequests", () => ({
  pullRequestEnvironment: { detail: ({ input }: { input: { host?: string } }) => input.host },
}));
vi.mock("~/state/query", () => ({
  useEnvironmentQuery: (host: string | undefined) => ({
    data: {
      checks: [
        {
          name: host === "forge.invalid" ? "Window tests" : "Tests",
          status: "failure",
          url: "https://ci.example/1",
        },
        { name: "Lint", status: "success", url: null },
      ],
    },
    error: null,
    isPending: false,
  }),
}));

import { PullRequestRow } from "./PullRequestRow";
import { PullRequestChecksPopover } from "./PullRequestChecksPopover";

it("keeps a click inside the checks from opening the row they belong to", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const openRow = vi.fn();
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  await act(() =>
    root.render(
      <div onClick={openRow}>
        <PullRequestChecksPopover
          checksState="failing"
          environmentId={EnvironmentId.make("mac")}
          reference={{ projectId: ProjectId.make("shop"), repository: "acme/shop", number: 7 }}
        />
      </div>,
    ),
  );
  const press = (name: string) =>
    act(async () => {
      [...document.querySelectorAll<HTMLElement>("button, [role=button]")]
        .find((node) => (node.getAttribute("aria-label") ?? node.textContent)?.startsWith(name))!
        .click();
    });
  await press("Checks:");
  await press("Show all");
  expect(document.body.textContent).toContain("Lint");
  await press("Details");
  expect(openRow).not.toHaveBeenCalled();
  await act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

it("shows the checks from the row's host when the same repository exists elsewhere", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(() =>
      root.render(
        <PullRequestRow
          entry={{
            environmentId: EnvironmentId.make("desktop"),
            projectId: ProjectId.make("shop"),
            projectTitle: "Shop",
            provider: SourceControlProviderKind.make("github"),
            host: "forge.invalid",
            repository: "sample/shop",
            number: 7,
            title: "Tidy checkout",
            url: "https://forge.invalid/sample/shop/pull/7",
            author: null,
            headBranch: "checkout",
            baseBranch: "main",
            state: "open",
            isDraft: false,
            mergeability: "mergeable",
            additions: 1,
            deletions: 0,
            createdAt: "2026-07-01T00:00:00Z",
            updatedAt: "2026-07-02T00:00:00Z",
            viewerReviewRequested: false,
            labels: [],
            checksState: "failing",
          }}
          selected={false}
          showProjectTitle
          showProvider
          onSelect={() => {}}
          hostActions={new Set()}
          onActed={() => {}}
        />,
      ),
    );
    await act(async () => container.querySelector<HTMLElement>('[aria-label^="Checks:"]')!.click());
    expect(document.body.textContent).toContain("Window tests");
  } finally {
    await act(() => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  }
});
