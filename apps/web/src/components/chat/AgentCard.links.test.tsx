// @vitest-environment jsdom
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { validateAndNormalizeCardInput } from "@t3tools/shared/cards";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

vi.mock("~/hooks/usePrivacyMode", () => import("~/test/namesShown"));
vi.mock("../../hooks/useFileMetadata", () => ({ useFileMetadata: () => null }));
vi.mock("@effect/atom-react", () => ({ useAtomValue: () => null }));
vi.mock("../../hooks/useTheme", () => ({ useResolvedTheme: () => "dark" }));
vi.mock("../../state/use-atom-query-runner", () => ({ useAtomQueryRunner: () => vi.fn() }));
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => vi.fn() }));
vi.mock("../../state/session", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../state/session")>()),
  useEnvironmentScope: () => true,
  readEnvironmentScope: () => true,
  usePreparedConnection: () => ({ _tag: "Loading" }),
}));
vi.mock("../../state/entities", () => ({
  readEnvironmentSupportsServerBrowser: () => false,
  readThreadShell: () => null,
  useLinkedThreadShell: () => null,
  useProjects: () => [],
  useServerConfigs: () => new Map(),
}));
vi.mock("../../remoteOpen", () => ({
  useRemoteOpenResolution: () => ({ state: { mode: "local-exec" }, isResolved: true }),
}));
vi.mock("../../editorPreferences", () => ({
  useOpenInPreferredEditor: () => vi.fn(),
  usePreferredEditor: () => [null, vi.fn()],
}));

import { AgentCard } from "./AgentCard";

it("opens the links in a card's text beside the app and its files as files", async () => {
  // Bug covered: a plain link replaced the whole app with the website, and a link to a file led
  // to a page of the app that does not exist.
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const parsed = validateAndNormalizeCardInput({
    title: "Report",
    blocks: [
      { text: "See [the docs](https://example.com/docs) and [the report](docs/report.md)." },
    ],
  });
  if (!parsed.ok) throw new Error(parsed.error);
  const environmentId = EnvironmentId.make("env");
  const threadId = ThreadId.make("thread");
  const host = document.createElement("div");
  const root = createRoot(host);
  await act(async () =>
    root.render(
      <AgentCard
        itemId="item"
        card={parsed.card}
        lockedState={{ locked: false }}
        environmentId={environmentId}
        threadId={threadId}
        threadRef={{ environmentId, threadId }}
        workspaceRoot="/workspace"
        resolvedTheme="light"
        onImageExpand={vi.fn()}
        onReply={vi.fn()}
      />,
    ),
  );
  expect(host.querySelector('a[href="https://example.com/docs"]')?.getAttribute("target")).toBe(
    "_blank",
  );
  expect(host.querySelector('a[href="docs/report.md"]')).toBeNull();
  expect(host.querySelector("[data-markdown-file-link]")?.textContent).toContain("report.md");
  await act(async () => root.unmount());
  vi.unstubAllGlobals();
});
