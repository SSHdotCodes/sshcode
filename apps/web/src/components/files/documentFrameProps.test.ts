import { AGENT_PAGE_FRAME_NAME } from "@t3tools/shared/htmlRender";
import { expect, it } from "vite-plus/test";

import { documentFrameProps } from "./documentFrameProps";

it.each(["pdf", "html", "html-render", "mcp-app"] as const)(
  "isolates an encrypted %s document from app storage and popup navigation",
  (kind) => {
    const props = documentFrameProps("blob:environment-document", kind, { encrypted: true });
    expect(props.sandbox).toBeDefined();
    expect(props.sandbox?.split(/\s+/)).not.toContain("allow-same-origin");
    expect(props.sandbox?.split(/\s+/)).not.toContain("allow-popups");
  },
);

it("keeps scripts disabled for a workspace file with scripts off", () => {
  expect(
    documentFrameProps("blob:document", "html", { encrypted: true, scriptsAllowed: false }).sandbox,
  ).not.toContain("allow-scripts");
});

it("disables scripts by default for html document previews unless explicitly opted in", () => {
  expect(documentFrameProps("blob:document", "html").sandbox).not.toContain("allow-scripts");
  expect(documentFrameProps("blob:document", "html", { scriptsAllowed: true }).sandbox).toContain(
    "allow-scripts",
  );
});

it("names the frame of an agent's page, so the desktop app keeps the page there", () => {
  for (const kind of ["html-render", "mcp-app"] as const)
    expect(documentFrameProps("blob:page", kind).name).toBe(AGENT_PAGE_FRAME_NAME);
  for (const kind of ["html", "pdf"] as const)
    expect(documentFrameProps("blob:file", kind).name).toBeUndefined();
});
