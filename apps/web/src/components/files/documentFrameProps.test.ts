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
