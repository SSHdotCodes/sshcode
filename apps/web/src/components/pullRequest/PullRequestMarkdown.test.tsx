import { EnvironmentId } from "@t3tools/contracts";
import { act } from "react";
import { create, type ReactTestRenderer } from "react-test-renderer";
import { expect, it, vi } from "vite-plus/test";

vi.mock("../ChatMarkdown", () => ({
  default: ({ text, externalContent }: { text: string; externalContent?: boolean }) => (
    <p data-external={String(externalContent === true)}>{text}</p>
  ),
}));
vi.mock("../media/MediaVideoPlayer", () => ({ MediaVideoPlayer: "video" }));

import { PullRequestMarkdown, PullRequestMarkdownContext } from "./PullRequestMarkdown";

it("shows a picture that was uploaded to a merge request", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const upload = "uploads/66dbcd21ec5d24ed6ea225176098d52b/shot.png";
  let page!: ReactTestRenderer;
  await act(async () => {
    page = create(
      <PullRequestMarkdownContext
        value={{
          url: "https://gitlab.com/acme/web/-/merge_requests/7",
          repositoryUrl: null,
          threadRef: null,
        }}
      >
        <PullRequestMarkdown
          text={`Before\n\n![shot](/${upload})`}
          cwd="/repo"
          environmentId={EnvironmentId.make("environment")}
        />
      </PullRequestMarkdownContext>,
    );
  });
  const rendered = page.root.findByType("p");
  expect(rendered.children).toEqual([`Before\n\n![shot](https://gitlab.com/acme/web/${upload})`]);
  expect(rendered.props["data-external"]).toBe("true");
  await act(async () => page.unmount());
  vi.unstubAllGlobals();
});
