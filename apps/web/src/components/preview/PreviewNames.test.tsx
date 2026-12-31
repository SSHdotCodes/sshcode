// @vitest-environment jsdom
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { it, expect, vi } from "vite-plus/test";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { receiveWindowMessage } from "~/chatWindow/windowMessages";
import { PreviewFileNotShown, PreviewUnreachable } from "./PreviewUnreachable";
import { PreviewRecentUrlCard } from "./PreviewRecentUrlCard";
import { PreviewLocalServerCard } from "./PreviewLocalServerCard";

vi.mock("./PreviewFaviconIcon", () => ({ PreviewFaviconIcon: () => null }));
it("hides local servers, recent pages, downloaded names and network errors without redirecting links", async () => {
  const host = "zuqsite.invalid";
  const url = `https://${host}/zuqfile.pdf`;
  const threadRef = {
    environmentId: EnvironmentId.make("computer"),
    threadId: ThreadId.make("thread"),
  };
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
  const node = document.body.appendChild(document.createElement("div"));
  const root = createRoot(node);
  try {
    await act(async () =>
      root.render(
        <>
          <PreviewFileNotShown
            url={url}
            fileName="zuqfile.pdf"
            downloadUrl={url}
            onOpen={vi.fn()}
          />
          <PreviewUnreachable
            url={url}
            code={-105}
            description="error on zuqsite"
            reloadDisabled={false}
            onReload={vi.fn()}
          />
          <PreviewRecentUrlCard
            threadRef={threadRef}
            entry={{ url, title: "Zuqhistory", lastVisitedAt: 0 }}
            onOpen={vi.fn()}
            onRemove={vi.fn()}
          />
          <PreviewLocalServerCard
            threadRef={threadRef}
            server={{
              url,
              requestedUrl: url,
              host,
              processName: "Zuqserver",
              port: 3000,
              source: "configured",
              pid: null,
              terminal: null,
            }}
            onOpen={vi.fn()}
          />
        </>,
      ),
    );
    expect(node.textContent).toContain("Zuqhistory");
    expect(node.textContent).toContain("Zuqserver");
    await act(async () =>
      receiveWindowMessage({ type: "settings", patch: { screenRecordingPrivacy: true } }),
    );
    expect(node.textContent).not.toMatch(/zuq/i);
    expect(node.querySelector('[aria-label*="zuq" i]')).toBeNull();
    expect(node.querySelector("a")!.href).toBe(url);
    expect(node.querySelector("a")!.download).toBe("zuqfile.pdf");
  } finally {
    await act(async () => root.unmount());
    node.remove();
    __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
    vi.unstubAllGlobals();
  }
});
