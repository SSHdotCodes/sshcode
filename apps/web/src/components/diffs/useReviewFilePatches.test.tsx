// @vitest-environment jsdom

import { RegistryProvider } from "@effect/atom-react";
import { EnvironmentId, type ReviewDiffPreviewSource } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Atom from "effect/reactivity/Atom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

const server = vi.hoisted(() => ({
  reads: [] as string[],
  lines: {} as Record<string, string>,
  patch: null as string | null,
}));

vi.mock("~/state/review", () => ({
  reviewEnvironment: {
    diffFilePatch: (() => {
      const family = Atom.family((key: string) => {
        const { path, sourceKind } = JSON.parse(key).input.request.file as {
          path: string;
          sourceKind: ReviewDiffPreviewSource["kind"];
        };
        const read = Effect.promise(async () => {
          server.reads.push(path);
          const line = server.lines[`${sourceKind}:${path}`] ?? server.lines[path] ?? "added";
          const diff = `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1,1 +1,2 @@\n first\n+${line}\n`;
          return { diff: server.patch ?? diff, truncated: false };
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
    baseRef: shown.source.baseRef,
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
  server.patch = null;
  root = createRoot(document.createElement("div"));
});
afterEach(async () => {
  await act(async () => root.unmount());
  vi.unstubAllGlobals();
});

it("keeps reading Changes against HEAD until a new preview names a branch", async () => {
  const next = preview({}, ["f000"]);
  const source = { ...next.source, kind: "branch-range" as const };
  // A comparison branch appeared after the preview fell back to uncommitted edits.
  server.lines["working-tree:f000"] = "local edit";
  server.lines["branch-range:f000"] = "branch change";
  await show({ ...next, source: { ...source, baseRef: null } });
  expect(addedLine("f000")).toContain("local edit");
  await show({ ...next, source: { ...source, baseRef: "main" } });
  expect(addedLine("f000")).toContain("branch change");
});

it("fills the next screen from the preview in one step without fetching the cut file", async () => {
  const next = preview({});
  const complete = paths
    .slice(0, 25)
    .map(
      (path) =>
        `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1 +1,2 @@\n first\n+preview\n`,
    );
  const diff = complete.join("") + "diff --git a/f025 b/f025\n--- a/f025\n";
  await show({ ...next, source: { ...next.source, diff } });
  await act(async () => hook.loadNextFiles());
  expect(addedLine("f024")).toContain("preview");
  expect(hook.settledFileCount).toBe(25);
  expect(server.reads).toEqual([]);
  await act(async () => hook.loadNextFiles());
  expect(addedLine("f025")).toContain("added");
  expect(server.reads.toSorted()).toEqual(paths.slice(25, 29));
});

it("uses complete files in a shortened preview and fetches the cut file and the rest", async () => {
  const patch = (path: string, text: string) =>
    `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1 +1,2 @@\n first\n+${text}\n`;
  const read = (text: string) => {
    const next = preview({}, ["f003", "f002", "f001", "f000"]);
    return {
      ...next,
      source: {
        ...next.source,
        diff: patch("f001", "second") + patch("f000", text) + patch("f002", "cut").slice(0, -3),
      },
    };
  };
  await show(read("first edit"));
  expect(server.reads.toSorted()).toEqual(["f002", "f003"]);
  expect(addedLine("f000")).toContain("first edit");
  expect(addedLine("f001")).toContain("second");
  expect(addedLine("f002")).toContain("added");
  expect(hook.settledFileCount).toBe(4);
  expect(hook.fileStates.get("f000")).toEqual({ error: false, truncated: false });
  await show(read("next edit"));
  expect(addedLine("f000")).toContain("next edit");
  expect(server.reads).toHaveLength(2);

  // Git counted lines and read the patch separately. A file changed in between.
  const changed = read("outdated");
  await show({
    ...changed,
    source: {
      ...changed.source,
      files: changed.source.files!.map((file) =>
        file.path === "f000" ? { ...file, additions: 2 } : file,
      ),
    },
  });
  expect(server.reads.at(-1)).toBe("f000");
  expect(addedLine("f000")).toContain("added");
});

it.each(["complete", "cut"])(
  "keeps both blocks of an empty file replaced by a symlink (%s preview)",
  async (part) => {
    const deletion =
      "diff --git a/empty b/empty\ndeleted file mode 100644\nindex e69de29..0000000\n";
    const addition =
      "diff --git a/empty b/empty\nnew file mode 120000\nindex 0000000..1de5659\n--- /dev/null\n+++ b/empty\n@@ -0,0 +1 @@\n+target\n\\ No newline at end of file\n";
    server.patch = deletion + addition;
    const next = preview({}, ["empty"]);
    const diff =
      part === "complete"
        ? server.patch + "diff --git a/z b/z\n"
        : deletion + addition.slice(0, -16);
    await show({ ...next, source: { ...next.source, diff } });
    expect(hook.renderableFiles.map((file) => file.type)).toEqual(["deleted", "new"]);
    expect(hook.renderableFiles[1]?.additionLines.join("")).toContain("target");
    expect(server.reads).toEqual(part === "complete" ? [] : ["empty"]);
    expect(hook.settledFileCount).toBe(1);
    expect(hook.fileStates.get("empty")?.error).toBe(false);
  },
);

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

it("maps unloaded file statuses to matching placeholder diff types before patches load", async () => {
  const next = preview({}, ["a0", "a1", "a2", "a3", "z-added", "z-deleted", "z-renamed"]);
  await show({
    ...next,
    source: {
      ...next.source,
      files: [
        ...next.source.files!.slice(0, 4),
        { path: "z-added", previousPath: null, additions: 5, deletions: 0, status: "added" },
        { path: "z-deleted", previousPath: null, additions: 0, deletions: 3, status: "deleted" },
        {
          path: "z-renamed",
          previousPath: "z-old",
          additions: 1,
          deletions: 1,
          status: "renamed",
        },
      ],
    } as unknown as ReviewDiffPreviewSource,
  });

  const byName = new Map(hook.renderableFiles.map((file) => [file.name, file.type]));
  expect(byName.get("z-added")).toBe("new");
  expect(byName.get("z-deleted")).toBe("deleted");
  expect(byName.get("z-renamed")).toBe("rename-changed");
});
