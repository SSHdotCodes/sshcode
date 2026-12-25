// @vitest-environment jsdom
import { EnvironmentId, ProjectId } from "@t3tools/contracts";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

vi.mock("~/browser/useOpenLink", () => ({ useOpenLink: () => async () => undefined }));
vi.mock("~/state/pullRequests", () => ({ pullRequestEnvironment: { detail: () => "detail" } }));
vi.mock("~/state/query", () => ({
  useEnvironmentQuery: () => ({
    data: {
      checks: [
        { name: "Tests", status: "failure", url: "https://ci.example/1" },
        { name: "Lint", status: "success", url: null },
      ],
    },
    error: null,
    isPending: false,
  }),
}));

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
