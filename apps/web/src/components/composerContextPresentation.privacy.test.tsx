// @vitest-environment jsdom
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

import { __setClientSettingsForTests, persistClientSettingsPatch } from "../hooks/useSettings";
import {
  ComposerContextRecordsContext,
  ComposerContextReferenceChip,
  composerContextRecordsFromDraft,
} from "./composerContextPresentation";

it("relabels draft review and website references in place, preserving the original records", async () => {
  const comment = {
    id: "draft",
    sectionId: "file:marble/report.ts",
    sectionTitle: "File comment",
    filePath: "marble/report.ts",
    startIndex: 0,
    endIndex: 0,
    rangeLabel: "+12",
    text: "",
    diff: "",
  };
  const annotation = {
    id: "site",
    pageUrl: "https://marble.example/report",
    pageTitle: "Marble Site",
    comment: "",
    elements: [],
    regions: [],
    strokes: [],
    styleChanges: [],
    screenshot: null,
    createdAt: "2026-10-08T00:00:00.000Z",
  };
  const records = composerContextRecordsFromDraft({
    terminalContexts: [],
    reviewComments: [comment],
    previewAnnotations: [annotation],
  });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  try {
    await act(async () =>
      root.render(
        <ComposerContextRecordsContext value={records}>
          {[...records].map(([contextId, { kind }]) => (
            <ComposerContextReferenceChip
              key={contextId}
              contextId={contextId}
              kind={kind}
              label="Loading"
            />
          ))}
        </ComposerContextRecordsContext>,
      ),
    );
    expect(container.textContent).toContain("report.ts L12");
    expect(container.textContent).toContain("Marble Site");
    await act(async () =>
      persistClientSettingsPatch({ screenRecordingPrivacy: true }, async () => {}),
    );
    expect(container.innerHTML).not.toMatch(/report\.ts|marble/i);
    expect(container.textContent).toMatch(/File \w+ L12/);
    expect(container.textContent).toMatch(/Site \w+/);
    await act(async () =>
      persistClientSettingsPatch({ screenRecordingPrivacy: false }, async () => {}),
    );
    expect(container.textContent).toContain("report.ts L12");
    expect(container.textContent).toContain("Marble Site");
    expect(comment.filePath).toBe("marble/report.ts");
    expect(annotation.pageUrl).toBe("https://marble.example/report");
  } finally {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  }
});
