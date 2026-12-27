// @vitest-environment jsdom
import { EnvironmentId } from "@t3tools/contracts";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

import { useLinkedFile } from "./useLinkedFile";

const files = ["packages/server/src/cloud/http.ts", "docs/readme.md"];
vi.mock("../../state/atom-registry", () => ({ appAtomRegistry: {} }));
vi.mock("../../state/session", () => ({ readEnvironmentScope: () => true }));
vi.mock("../../state/projects", () => ({
  projectEnvironment: {
    fileMetadata: ({ input }: { input: { path: string } }) =>
      files.some((path) => input.path === `/work/${path}`) ? { kind: "file" } : null,
    searchEntries: () => ({ entries: files.map((path) => ({ path, kind: "file" })) }),
  },
}));
vi.mock("@t3tools/client-runtime/state/runtime", () => ({
  executeAtomQuery: async (_registry: unknown, answer: unknown) => ({
    _tag: "Success",
    value: answer,
  }),
}));

const id = EnvironmentId.make("mac");
const Shown = ({ path }: { path: string }) => useLinkedFile(id, "/work", path);

it("shows the file an agent named from inside its package, and any other link as written", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.createElement("div");
  const root = createRoot(host);
  const show = async (path: string) => {
    await act(async () => root.render(<Shown path={path} />));
    return host.textContent;
  };
  try {
    expect(await show("cloud/http.ts")).toBe(files[0]);
    expect(await show("docs/readme.md")).toBe("docs/readme.md");
    expect(await show("src/gone.ts")).toBe("src/gone.ts");
    expect(await show("/tmp/cloud/http.ts")).toBe("/tmp/cloud/http.ts");
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});
