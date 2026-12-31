// @vitest-environment jsdom
import { WorkflowId } from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import { __setClientSettingsForTests, persistClientSettingsPatch } from "../../hooks/useSettings";
import { ComposerCommandMenu, type ComposerCommandItem } from "./ComposerCommandMenu";

it("hides names in suggestions without changing what the composer inserts", async () => {
  const items: ComposerCommandItem[] = [
    {
      id: "path",
      type: "path",
      pathKind: "file",
      path: "marble/report.ts",
      label: "report.ts",
      description: "marble",
      searchTarget: { environmentId: null, cwd: null, query: "r" },
    },
    {
      id: "workflow",
      type: "workflow",
      workflowId: WorkflowId.make("plan"),
      updatedAt: "2026-12-24T00:00:00.000Z",
      label: "Marble plan",
      description: "Workflow · 2 agents",
    },
    {
      id: "pr",
      type: "pull-request",
      label: "#17",
      description: "marble/tools · Important",
      pullRequest: {
        number: 17,
        title: "Important",
        url: "https://example.test/marble/tools/pull/17",
        headBranch: "topic",
        baseBranch: "main",
        state: "open",
        isDraft: false,
      },
    },
  ];
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const choose = vi.fn();
  try {
    await act(async () =>
      root.render(
        <ComposerCommandMenu
          listId="suggestions"
          triggerKind="path"
          items={items}
          activeItemId={null}
          isLoading={false}
          resolvedTheme="light"
          onHighlightedItemChange={vi.fn()}
          onSelect={choose}
        />,
      ),
    );
    for (const text of ["marble", "report.ts", "Marble plan", "Important"])
      expect(host.textContent).toContain(text);
    await act(async () =>
      persistClientSettingsPatch({ screenRecordingPrivacy: true }, async () => {}),
    );
    expect(host.textContent).not.toMatch(/marble|report\.ts|Important/i);
    for (const text of ["File ", "Folder ", "Task ", "Workflow · 2 agents", "#17"])
      expect(host.textContent).toContain(text);
    for (const item of items) {
      await act(async () =>
        host.querySelector<HTMLElement>(`[data-composer-item-id="${item.id}"]`)!.click(),
      );
      expect(choose).toHaveBeenLastCalledWith(item);
    }
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});
