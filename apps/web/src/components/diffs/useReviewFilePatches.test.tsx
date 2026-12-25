// @vitest-environment jsdom

import { RegistryProvider } from "@effect/atom-react";
import { EnvironmentId, type ReviewDiffPreviewSource } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Atom from "effect/reactivity/Atom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

const server = vi.hoisted(() => ({ reads: [] as string[], lines: {} as Record<string, string> }));

vi.mock("~/state/review", () => ({
  reviewEnvironment: {
    diffFilePatch: (() => {
      const family = Atom.family((key: string) => {
        const { path } = JSON.parse(key).input.request.file as { path: string };
        const read = Effect.promise(async () => {
          server.reads.push(path);
          const diff = `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1,1 +1,2 @@\n first\n+${server.lines[path] ?? "added"}\n`;
          return { diff, truncated: false };
        });
        return Atom.make(read).pipe(Atom.setIdleTTL(60_000));
      });
      return (target: unknown) => family(JSON.stringify(target));
    })(),
  },
}));

const { useReviewFilePatches } = await import("./useReviewFilePatches");

const FILE_COUNT = 300;
const paths = Array.from(
  { length: FILE_COUNT },
  (_, index) => `f${String(index).padStart(3, "0")}`,
);
/** One read of the list of changes: each has a time and may have another hash. */
let previews = 0;
const preview = (versions: Record<string, string | undefined> | null, files = paths) => {
  previews += 1;
  return {
    revision: `read-${previews}`,
    source: {
      kind: "working-tree",
      diffHash: JSON.stringify(versions ?? {}),
      baseRef: "HEAD",
      truncated: true,
      files: files.map((path) => ({
        path,
        previousPath: null,
        additions: 1,
        deletions: 0,
        ...(versions === null ? {} : { version: path in versions ? versions[path] : "1" }),
      })),
    } as unknown as ReviewDiffPreviewSource,
  };
};

let hook: ReturnType<typeof useReviewFilePatches>;
let shown = preview({});
function Panel() {
  hook = useReviewFilePatches({
    environmentId: EnvironmentId.make("computer"),
    cwd: "/work",
    source: shown.source,
    baseRef: null,
    ignoreWhitespace: false,
    theme: "light",
    revision: shown.revision,
    preview: null,
  });
  return null;
}

let root: Root;
const show = (next: typeof shown, open = true) =>
  act(async () => {
    shown = next;
    root.render(<RegistryProvider>{open ? <Panel /> : null}</RegistryProvider>);
  });
const readToTheEnd = async () => {
  while (hook.settledFileCount < shown.source.files!.length)
    await act(async () => hook.loadNextFiles());
};
const addedLine = (path: string) =>
  hook.renderableFiles.find((file) => file.name === path)?.additionLines.join("");

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  server.reads = [];
  server.lines = {};
  root = createRoot(document.createElement("div"));
});
afterEach(async () => {
  await act(async () => root.unmount());
  vi.unstubAllGlobals();
});

it("reads no file again when a big diff is opened again unchanged", async () => {
  await show(preview({}));
  await readToTheEnd();
  expect(server.reads).toHaveLength(FILE_COUNT);

  await show(shown, false);
  await show(shown);
  await show(preview({}));
  await readToTheEnd();
  expect(server.reads).toHaveLength(FILE_COUNT);
});

it("reads only what changed, and leaves the rest where it is", async () => {
  await show(preview({}));
  await readToTheEnd();
  server.reads = [];

  server.lines.f200 = "by an agent";
  await show(preview({ f200: "2" }));
  expect(server.reads).toEqual(["f200"]);
  expect(addedLine("f200")).toContain("by an agent");
  expect(hook.settledFileCount).toBe(FILE_COUNT);

  // A new file among those that are shown comes by itself.
  await show(preview({ f200: "2" }, [...paths, "f100b"]));
  expect(server.reads).toEqual(["f200", "f100b"]);
  expect(hook.settledFileCount).toBe(FILE_COUNT + 1);
});

it("reads the few open files again that a very big diff has no version of, and stays in place", async () => {
  const unversioned = Object.fromEntries(paths.slice(200).map((path) => [path, undefined]));
  await show(preview(unversioned));
  for (const path of ["f100", "f250"]) await act(async () => hook.requestFile(path));
  server.reads = [];

  server.lines.f250 = "by an agent";
  await show(preview({ ...unversioned, f000: "2" }));
  expect(server.reads.toSorted()).toEqual(["f000", "f250"]);
  expect(addedLine("f250")).toContain("by an agent");
  expect(addedLine("f100")).toContain("added");
});

it("reads every file again when a person asks for it, or the server knows no versions", async () => {
  await show(preview({}));
  server.reads = [];
  act(() => hook.rereadAll());
  await show(preview({}));
  expect(server.reads).toHaveLength(4);

  await show(preview(null));
  server.reads = [];
  await show(preview(null));
  expect(server.reads).toHaveLength(4);
});
