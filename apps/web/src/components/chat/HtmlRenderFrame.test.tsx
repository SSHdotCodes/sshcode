// @vitest-environment jsdom
import { EnvironmentId } from "@t3tools/contracts";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

const connection = vi.hoisted(() => ({ online: false, mints: 0 }));
const away = async () => null;
const mint = async () => {
  connection.mints += 1;
  return "http://computer/page?fresh";
};
const nearlyExpired = { _tag: "Success", url: "http://computer/page?old", expiresAt: 0 };

vi.mock("~/assets/assetUrls", () => ({
  useAssetUrlState: () => nearlyExpired,
  useAssetUrlRefresh: () => (connection.online ? mint : away),
}));
vi.mock("../files/BrowserDocumentFrame", () => ({
  HtmlRenderDocument: ({ src }: { src: string }) => <iframe title="page" data-src={src} />,
}));

import { HtmlRenderFrame } from "./HtmlRenderFrame";

beforeEach(() => vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true));
afterEach(() => vi.unstubAllGlobals());

it("loads an agent's page once its computer is back, after its address ran out while it was away", async () => {
  const container = document.createElement("div");
  const root = createRoot(container);
  const show = () =>
    act(async () =>
      root.render(
        <HtmlRenderFrame
          environmentId={EnvironmentId.make("computer")}
          htmlRender={{ attachmentId: "page", title: "Report", height: 200 }}
          threadRef={undefined}
        />,
      ),
    );
  try {
    await show();
    expect(container.textContent).toContain("Could not load Report");

    connection.online = true;
    await show();
    expect(container.querySelector("iframe")?.dataset.src).toBe("http://computer/page?fresh");
    expect(container.textContent).not.toContain("Unable to load");
    await show();
    expect(connection.mints).toBe(1);
  } finally {
    act(() => root.unmount());
  }
});
