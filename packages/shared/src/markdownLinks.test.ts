import { splitFilePathPosition } from "./fileLinks.ts";
import { parseFileUrlHref } from "./fileLinks.ts";
import { workspaceRelativeFilePath, fileBasename } from "./path.ts";
import { describe, expect, it } from "vite-plus/test";
import {
  expandAbbreviatedInlineCodePaths,
  extractInlineCodeSpans,
  extractMarkdownLinkHrefs,
  resolveMarkdownFileLinkTarget,
  isWindowsDrivePathHref,
} from "./markdownLinks.ts";
import { startCpuTimer } from "./testing/cpuTime.ts";

import {
  inlineCodeFilePathCandidate,
  findFileLocations,
  repositoryRootHref,
  inlineCodeUrlHref,
  linkInlineCodeUrls,
  markdownWithSpacedFileLinks,
  isMarkdownFileLinkLabel,
  parseMarkdownFileLink,
} from "./markdownLinks.ts";

describe("isMarkdownFileLinkLabel", () => {
  it.each([
    ["validates the input", "/repo/src/example.ts:12", false],
    ["read src/example.ts", "/repo/src/example.ts:12", false],
    ["example.ts?why this matters", "/repo/src/example.ts", false],
    ["example.ts", "/repo/src/example.ts:12", true],
    ["example.ts:12", "/repo/src/example.ts:12", true],
    ["example.ts:99", "/repo/src/example.ts:12", false],
    ["example.ts:12:2", "/repo/src/example.ts:12:2", true],
    ["example.ts:12:3", "/repo/src/example.ts:12:2", false],
    ["example.ts:12", "/repo/src/example.ts", false],
    ["src/example.ts:12", "/repo/src/example.ts:12", true],
    ["./src/example.ts", "/repo/src/example.ts", true],
    ["/repo/src/example.ts", "/repo/src/example.ts", true],
    ["src/", "/home/me/project/src/", true],
    ["EXAMPLE.TS", "C:/repo/src/example.ts:12", true],
    ["file name.ts", "file:///repo/file%20name.ts", true],
    ["", "/repo/src/example.ts", true],
    ["src/main.ts#L10", "/repo/src/main.ts#L10", true],
    ["main.ts#L42C7", "/repo/src/main.ts:42:7", true],
    ["src/main.ts#L10", "/repo/src/main.ts#L20", false],
    ["src/main.ts:10#L20", "/repo/src/main.ts:10", false],
    ["C#/Program.cs#L10", "./C%23/Program.cs#L10", true],
    ["src/main.ts#L10", "./src/main.ts%23L10", true],
  ])("classifies %s for %s", (label, href, expected) => {
    expect(isMarkdownFileLinkLabel(label, href)).toBe(expected);
  });
});

describe("inlineCodeFilePathCandidate", () => {
  it.each([
    ["src\\main.ts", "src/main.ts"],
    ["C:\\Users\\demo\\image.png", "C:\\Users\\demo\\image.png"],
    ["\\\\server\\share\\image.png", "\\\\server\\share\\image.png"],
    ["\\.ts", null],
    ["\\.env", null],
    ["\\w+\\.ts", null],
    ["\\foo:42", null],
    ["\\src\\app.ts", null],
    ["conf.d/nginx.conf", "conf.d/nginx.conf"],
    ["script.pl:10", "script.pl:10"],
    ["src/a.ts:12-20", "src/a.ts:12-20"],
    ["app/(auth)/page.tsx:12:3-14:5", "app/(auth)/page.tsx:12:3-14:5"],
    ["Dockerfile:3–9", "Dockerfile:3–9"],
    ["127.0.0.1:80-90", null],
    ["src/a.ts:12-", null],
    ["src/a b/file.ts:12:4", "src/a b/file.ts:12:4"],
    ["./src/test file.ts:12", "./src/test file.ts:12"],
    ["src/a b/file.ts:12-20", "src/a b/file.ts:12-20"],
    ["read src/a.ts:12:4", null],
    ["./bin/check src/a.ts:12", null],
    ["tools/check --file src/a.ts:12", null],
    ["node src/a.ts:12", null],
    ["tools/run src/a.ts", null],
    ["node.meta", null],
    ["Recorded evidence here: /tmp/image.png", null],
    ["origin/main", null],
    ["127.0.0.1:3000", null],
    ["example.com/index.html", null],
    ["example.pl/index.html", null],
    ["z-ai/glm-5.3", null],
    ["z-ai/glm-5.3:12", null],
    ["python/3.12", null],
    ["Qwen/Qwen2.5-Coder", null],
    ["meta-llama/Llama-3.1-8B", null],
    ["share/man/ls.1", "share/man/ls.1"],
    // Folders and files as web frameworks name them, and names beyond ASCII.
    ["app/(auth)/page.tsx:12", "app/(auth)/page.tsx:12"],
    ["app/[id]/page.tsx", "app/[id]/page.tsx"],
    ["app/shop/[[...slug]]/page.tsx", "app/shop/[[...slug]]/page.tsx"],
    ["app/@modal/page.tsx", "app/@modal/page.tsx"],
    ["routes/posts.$id.tsx", "routes/posts.$id.tsx"],
    ["src/routes/+page.svelte", "src/routes/+page.svelte"],
    ["docs/übung/erklärung.md", "docs/übung/erklärung.md"],
    // The same characters in flags, variables, imports, calls and patterns name no file.
    ["--out=dist/app.js", null],
    ["FOO=bar/baz.ts", null],
    ["$HOME/.zshrc", null],
    ["@/ui/button.tsx", null],
    ["@scope/pkg/index.js", null],
    ["read(src/a.ts)", null],
    ["src/{a,b}/c.ts", null],
    ["src/**/*.ts", null],
    ["git@github.com:me/shop.git", null],
    ["usr/lib/libfoo.so.1", "usr/lib/libfoo.so.1"],
    ["vendor/jquery-3.6.0.min.js", "vendor/jquery-3.6.0.min.js"],
    ["./models/glm-5.3", "./models/glm-5.3"],
    // regression: #37740 absolute paths with spaces are files, commands are not
    ["/Users/me/Path Test/notes with spaces.md", "/Users/me/Path Test/notes with spaces.md"],
    ["~/Library/Mobile Documents/notes.md", "~/Library/Mobile Documents/notes.md"],
    [
      "/Users/me/Library/CloudStorage/OneDrive-Org/Alex/Partners/Acme/Finance Use Cases/working/2026-11-16 message - draft.md",
      "/Users/me/Library/CloudStorage/OneDrive-Org/Alex/Partners/Acme/Finance Use Cases/working/2026-11-16 message - draft.md",
    ],
    ["cd /tmp && ls", null],
    ["/usr/bin/python3 -m venv .venv", null],
    ["/usr/local/bin/node server.js", null],
    ["/usr/bin/env python3 foo.py", null],
    ["/opt/homebrew/bin/python3 manage.py", null],
    ["/bin/echo hello world.txt", null],
    ["~/bin/run tests.sh", null],
    ["/Users/me/notes with spaces.md", "/Users/me/notes with spaces.md"],
    [
      "\\\\server\\share\\Project\\Guide Notes.md:10:20",
      "\\\\server\\share\\Project\\Guide Notes.md:10:20",
    ],
    ["\\\\server\\Shared Docs\\Guide.md", "\\\\server\\Shared Docs\\Guide.md"],
    ["\\\\server name\\share\\Guide Notes.md", null],
    ["\\\\server\\Guide Notes.md", null],
    ["~/Videos/clips/<thread-slug>/shot.png", null],
    ["clips/<name>.mp4", null],
  ])("distinguishes file paths from code and hostnames in %s", (source, candidate) => {
    expect(inlineCodeFilePathCandidate(source)).toBe(candidate);
  });
});

describe("repositoryRootHref", () => {
  it.each([
    ["/docs/setup.md#install", "/home/me/My%20Shop/docs/setup.md#install"],
    ["/assets/logo.svg", "/home/me/My%20Shop/assets/logo.svg"],
    // Places every computer has, and the project's own full path, are meant as they stand.
    ["/tmp/report/chart.png", "/tmp/report/chart.png"],
    ["/home/me/My Shop/docs/a.md", "/home/me/My Shop/docs/a.md"],
    ["//cdn.example.com/logo.svg", "//cdn.example.com/logo.svg"],
    ["docs/setup.md", "docs/setup.md"],
    ["https://example.com/docs", "https://example.com/docs"],
    ["#install", "#install"],
    ["/", "/"],
  ])("reads %s in a file of the repository as %s", (href, expected) => {
    expect(repositoryRootHref(href, "/home/me/My Shop")).toBe(expected);
  });

  it("reads one from a repository on Windows", () => {
    expect(repositoryRootHref("/docs/a.md", String.raw`C:\work\shop`)).toBe(
      "C:/work/shop/docs/a.md",
    );
  });
});

describe("parseFileUrlHref", () => {
  it.each([
    ["file:///Users/julius/project/src/main.ts#L42", "/Users/julius/project/src/main.ts", "#L42"],
    [
      "file:///D:/Programme/t3code/OpenInPicker.tsx#L69",
      "D:/Programme/t3code/OpenInPicker.tsx",
      "#L69",
    ],
    ["file://server/share/workspace-image.svg", "\\\\server\\share\\workspace-image.svg", ""],
    ["file://localhost/home/me/notes.md", "/home/me/notes.md", ""],
  ])("parses %s", (href, path, hash) => {
    expect(parseFileUrlHref(href)).toEqual({ path, hash });
  });

  it("keeps percent-encoding so the caller decodes once", () => {
    expect(parseFileUrlHref("file:///Users/julius/project/file%2520name.md")?.path).toBe(
      "/Users/julius/project/file%2520name.md",
    );
    expect(parseFileUrlHref("file:///c%3A/Users/x/shot.png")?.path).toBe("/c%3A/Users/x/shot.png");
  });

  it.each(["https://example.com/a.ts", "file://%", "/Users/julius/a.ts"])("rejects %s", (href) => {
    expect(parseFileUrlHref(href)).toBeNull();
  });
});

describe("splitFilePathPosition", () => {
  it.each([
    ["src/main.ts", "", { path: "src/main.ts" }],
    ["src/main.ts:12", "", { path: "src/main.ts", line: 12 }],
    ["src/main.ts:12:5", "", { path: "src/main.ts", line: 12, column: 5 }],
    ["src/main.ts", "#L18C2", { path: "src/main.ts", line: 18, column: 2 }],
    ["src/main.ts:3", "#L18C2", { path: "src/main.ts", line: 3 }],
    ["src/main.ts:0", "", { path: "src/main.ts" }],
    ["src/main.ts", "#section", { path: "src/main.ts" }],
  ])("splits %s%s", (path, hash, expected) => {
    expect(splitFilePathPosition(path, hash)).toEqual(expected);
  });
});

it("reads long paths with a pattern in them at once", () => {
  const spent = startCpuTimer();
  // Each letter once doubled the time, so a path this long took minutes.
  for (const name of ["{Chats,Overview}Screen.tsx", "**/*.test.ts"])
    expect(
      inlineCodeFilePathCandidate(`apps/mobile-nitro/src/sshcode/screens/git/${name}`),
    ).toBeNull();
  expect(spent()).toBeLessThan(1_000);
});

describe("parseMarkdownFileLink", () => {
  // Both clients consume this table, so a path the web app recognizes is one
  // the mobile app recognizes too.
  it.each([
    ["/Users/julius/project/AGENTS.md", "/Users/julius/project/AGENTS.md"],
    ["/home/me/notes.md", "/home/me/notes.md"],
    ["/usr/local/bin/tool", "/usr/local/bin/tool"],
    ["/workspace/Makefile", "/workspace/Makefile"],
    ["/tmp/favicons/", "/tmp/favicons/"],
    ["C:\\Users\\mike\\project\\src\\main.ts", "C:\\Users\\mike\\project\\src\\main.ts"],
    ["C:%5Crepo%5Cimage.png", "C:\\repo\\image.png"],
    ["\\\\server\\share\\image.png", "\\\\server\\share\\image.png"],
    ["/D:/Programme/t3code/OpenInPicker.tsx", "D:/Programme/t3code/OpenInPicker.tsx"],
    ["</D:/Programme/t3code/ChatMarkdown.tsx:1>", "D:/Programme/t3code/ChatMarkdown.tsx"],
    ["file:///Users/julius/project/file%2520name.md", "/Users/julius/project/file%20name.md"],
    ["file://server/share/workspace-image.svg", "\\\\server\\share\\workspace-image.svg"],
    ["file://localhost/home/me/notes.md", "/home/me/notes.md"],
    ["apps/mobile/src/index.ts:10", "apps/mobile/src/index.ts"],
    ["docs/My%20Folder/checklist.xml", "docs/My Folder/checklist.xml"],
    ["odd/hash#file.txt", "odd/hash#file.txt"],
    ["odd/question?mark.txt", "odd/question?mark.txt"],
    ["odd/question%3Fmark.txt", "odd/question?mark.txt"],
    ["odd/build#2.ts:7", "odd/build#2.ts"],
    ["odd/build#2.ts:7:3", "odd/build#2.ts"],
    ["odd/ask?why.ts:12", "odd/ask?why.ts"],
    ["odd/a#b#c.txt", "odd/a#b#c.txt"],
    ["odd/what?is#this.md", "odd/what?is#this.md"],
    ["odd/build#2.ts#notes.txt", "odd/build#2.ts"],
    ["c#/program.cs", "c#/program.cs"],
    ["dir#1/notes.md", "dir#1/notes.md"],
    ["dir?1/notes.md:4", "dir?1/notes.md"],
    ["/Users/me/odd/build#2.ts:7", "/Users/me/odd/build#2.ts"],
    ["/tmp/c#/program.cs", "/tmp/c#/program.cs"],
    ["report#2.txt", "report#2.txt"],
    ["next?steps.md", "next?steps.md"],
    ["guide.md#notes.txt", "guide.md"],
    ["guide.md?download=copy.txt", "guide.md"],
    ["odd/view?file=notes.txt", "odd/view"],
    ["Makefile#notes.txt", "Makefile"],
    ["Updated%20cutover%20checklist.md", "Updated cutover checklist.md"],
    ["./scripts/deploy", "./scripts/deploy"],
    ["~/notes/today.md", "~/notes/today.md"],
    ["AGENTS.md", "AGENTS.md"],
    ["script.ts:10", "script.ts"],
    ["/tmp/clip%23one.mp4#t=2", "/tmp/clip#one.mp4"],
    ["app/(auth)/page.tsx#L12", "app/(auth)/page.tsx"],
    ["app/%5Bid%5D/page.tsx", "app/[id]/page.tsx"],
    ["app/@modal/page.tsx:3", "app/@modal/page.tsx"],
    ["routes/$id.tsx", "routes/$id.tsx"],
    ["src/routes/+page.svelte", "src/routes/+page.svelte"],
    ["docs/%C3%BCbung/a.md", "docs/übung/a.md"],
    ["notes%20(old).md", "notes (old).md"],
    ["src/components/", "src/components/"],
  ])("recognizes %s as a file", (href, path) => {
    expect(parseMarkdownFileLink(href)?.path).toBe(path);
  });

  it.each([
    "",
    "#anchor",
    "//cdn.example.com/clip.mp4",
    "https://example.com/docs",
    "mailto:someone@example.com",
    "someone@example.com",
    "git@github.com:me/shop.git",
    "{{site.url}}/guide",
    "javascript:alert(1)",
    "/chat/settings",
    "/chat/settings#L3",
    "/app#L1",
    "/app#/files/index.html",
    "/docs#/guide/intro.md",
    "/docs/api#next.js",
    "/docs/release#v1.2",
    "/docs/api#https://example.com",
    "/search?index.html",
    "/chat/settings#user.email",
    "/chat/settings?file=notes.md",
    "guide#https://example.com",
    "release#v1.2",
    "?download.md",
    "https://example.com/report#draft.pdf",
    "readme",
    "TODO:12",
  ])("does not treat %s as a file", (href) => {
    expect(parseMarkdownFileLink(href)).toBeNull();
  });

  it("accepts conventional extensionless names with or without a position", () => {
    expect(parseMarkdownFileLink("Makefile")).toEqual({ path: "Makefile" });
    expect(parseMarkdownFileLink("Dockerfile:8")).toEqual({ path: "Dockerfile", line: 8 });
    expect(parseMarkdownFileLink("/srv/app/Makefile")).toEqual({ path: "/srv/app/Makefile" });
  });

  it("reads positions from suffixes and line anchors", () => {
    expect(parseMarkdownFileLink("/Users/julius/project/src/main.ts#L42C7")).toEqual({
      path: "/Users/julius/project/src/main.ts",
      line: 42,
      column: 7,
    });
    expect(parseMarkdownFileLink("sandbox:/tmp/report/guide.md:7")).toEqual({
      path: "/tmp/report/guide.md",
      line: 7,
    });
    expect(parseMarkdownFileLink("file://server/share/src/main.ts#L42C7")).toMatchObject({
      path: "\\\\server\\share\\src\\main.ts",
      line: 42,
      column: 7,
    });
  });
});

describe("fileBasename", () => {
  it.each([
    ["/tmp/favicons/", "favicons"],
    ["C:\\Users\\kelchm\\.claude\\", ".claude"],
    ["/tmp/", "tmp"],
    ["AGENTS.md", "AGENTS.md"],
    ["/", "/"],
  ])("labels %s as %s", (path, basename) => {
    expect(fileBasename(path)).toBe(basename);
  });
});

describe("workspaceRelativeFilePath", () => {
  it.each([
    ["/repo/project", "/repo/project", "."],
    ["/repo/project/", "/repo/project/", "."],
    ["/", "/", "."],
    ["C:/USERS/mike/project", "c:/users/MIKE/project", "."],
    ["C:/", "c:/", "."],
    ["/repo/project/src/main.ts", "/repo/project", "src/main.ts"],
    ["/repo/project/src/main.ts", "/repo/project/", "src/main.ts"],
    ["C:\\Users\\mike\\t3code\\apps\\web\\a.ts", "C:/Users/mike/t3code", "apps/web/a.ts"],
    ["/C:/Users/mike/t3code/apps/web/a.ts", "C:/Users/mike/t3code", "apps/web/a.ts"],
    ["/Repo/Project/src/main.ts", "/repo/project", null],
    ["/tmp/case/project/probe.txt", "/tmp/case/Project", null],
    ["//tmp/case/project/probe.txt", "//tmp/case/Project", null],
    ["/tmp/case/Project/probe.txt", "/tmp/case/Project", "probe.txt"],
    ["C:/USERS/mike/t3code/main.ts", "c:/users/MIKE/t3code", "main.ts"],
    ["/C:/USERS/mike/t3code/main.ts", "/c:/users/MIKE/t3code", "main.ts"],
    ["\\\\server\\share\\PROJECT\\main.ts", "\\\\Server\\Share\\Project", "main.ts"],
    ["/tmp/repo/file.ts", "/", "tmp/repo/file.ts"],
    ["C:/Users/MIKE/main.ts", "c:/", "Users/MIKE/main.ts"],
    ["\\\\server\\SHARE\\file.ts", "\\\\Server\\Share\\", "file.ts"],
    ["/tmp/repo/file.ts ", "/tmp/repo", "file.ts "],
    ["/tmp/report.ts", "/repo/project", null],
    ["/repo/project-two/a.ts", "/repo/project", null],
    ["/repo/project/a.ts", undefined, null],
  ])("relates %s to %s", (path, workspaceRoot, relativePath) => {
    expect(workspaceRelativeFilePath(path, workspaceRoot)).toBe(relativePath);
  });
});

describe("isWindowsDrivePathHref", () => {
  it.each([
    ["C:\\repo\\image.png", true],
    ["C:%5Crepo%5Cimage.png", true],
    ["https://example.com/image.png", false],
  ])("classifies %s as %s", (href, expected) => {
    expect(isWindowsDrivePathHref(href)).toBe(expected);
  });
});

describe("extractInlineCodeSpans", () => {
  it.each([
    ["``./a/shared.ts`` and `./b/shared.ts`", ["./a/shared.ts", "./b/shared.ts"]],
    ["``a ` b`` and `./b/shared.ts`", ["a ` b", "./b/shared.ts"]],
    ["``unclosed and `./b/shared.ts`", ["./b/shared.ts"]],
    ["\\``./a/shared.ts` and `./b/shared.ts`", ["./a/shared.ts", "./b/shared.ts"]],
    ["`a\\` and `./b/shared.ts`", ["a\\", "./b/shared.ts"]],
    ["`unclosed\n`./b/shared.ts`", ["./b/shared.ts"]],
  ])("matches complete backtick delimiter runs in %s", (markdown, spans) => {
    expect(extractInlineCodeSpans(markdown)).toEqual(spans);
  });
});

describe("extractMarkdownLinkHrefs", () => {
  it.each([
    ["[".repeat(32_000), []],
    ["[](a".repeat(16_000), []],
    ["[](<a".repeat(16_000), []],
    ["[x](https://e.com/".repeat(8_000), []],
    ["[a](<foo)bar> invalid [b](ok)", ["<foo", "ok"]],
    ["[a](foo \"mixed title') [b](< >)", ["foo"]],
    [`[a](a.ts "it's a title") [b](b.ts 'a "quoted" title') [c](ok)`, ["a.ts", "b.ts", "ok"]],
    [`[a](a.ts "mixed') [b](b.ts)`, ["a.ts", "b.ts"]],
    [`[a](a.ts "it's\n\n[b](lib/a.ts)")`, ["lib/a.ts"]],
    ["[a](<one [b](two)> invalid [c](ok)", ["two", "ok"]],
    ["```text\n" + "[unfinished item\n".repeat(8_000) + "```", []],
    ["[[[nested](src/main.ts) [unfinished", ["src/main.ts"]],
    [
      "[![a](a.png)](src/index.ts) [![b](b.png)](lib/index.ts)",
      ["a.png", "src/index.ts", "b.png", "lib/index.ts"],
    ],
    [String.raw`[\![a](a.png)](src/index.ts) [label!](ok)`, ["a.png", "ok"]],
    ["See [the [docs] guide](docs/guide.md) and [[1]](src/a.ts)", ["docs/guide.md", "src/a.ts"]],
    ["[a [b](x) [c \\[d](y) [e\\]](z)", ["x", "y", "z"]],
    ["[a [b]\n\nc](src/a.ts) [outer [inner]()](src/b.ts)", []],
    ["[outer [inner] invalid [valid](src/main.ts)", ["src/main.ts"]],
    ["[bad](missing title [valid](src/main.ts)", ["src/main.ts"]],
    ["```text\n[link](src/main.ts)\n```", ["src/main.ts"]],
    ["[empty]() [valid](src/main.ts 'title')", ["src/main.ts"]],
    ['[angle](<src/My File.ts> "title")', ["src/My File.ts"]],
    [
      '[page.tsx](app/(auth)/page.tsx) [page.tsx](app/(shop)/(x)/page.tsx "Shop") ([b](b.ts))',
      ["app/(auth)/page.tsx", "app/(shop)/(x)/page.tsx", "b.ts"],
    ],
    ["[a](foo(bar) [b](ok)", ["foo(bar", "ok"]],
    ["[a](foo(a)".repeat(8_000), Array(8_000).fill("foo(a")],
  ])("extracts links from incomplete and nested text", (markdown, hrefs) => {
    expect(extractMarkdownLinkHrefs(markdown)).toEqual(hrefs);
  });

  it("extracts angle-bracketed paths containing spaces", () => {
    expect(
      extractMarkdownLinkHrefs(
        "[Open the Bike Receipts folder](</Users/dara/Downloads/Lime Ride Artifacts/Bike Receipts>)",
      ),
    ).toEqual(["/Users/dara/Downloads/Lime Ride Artifacts/Bike Receipts"]);
  });

  it("preserves ordinary destinations and ignores link titles", () => {
    expect(
      extractMarkdownLinkHrefs(
        '[source](apps/web/src/markdown-links.ts "implementation") and [docs](https://example.com)',
      ),
    ).toEqual(["apps/web/src/markdown-links.ts", "https://example.com"]);
  });

  it.each([
    [
      String.raw`[one](<./a/doc\> final.ts>) [two](<./b/doc\> final.ts>)`,
      [String.raw`./a/doc\> final.ts`, String.raw`./b/doc\> final.ts`],
    ],
    [
      String.raw`[one](<./a/doc\\> "title") [two](<./b/doc\\> (title))`,
      [String.raw`./a/doc\\`, String.raw`./b/doc\\`],
    ],
    [
      String.raw`[bad](<./x/dir\> text) [one](<./a/doc\\\> final.ts> "title") [two](<./b/doc\< final.ts>)`,
      [String.raw`./a/doc\\\> final.ts`, String.raw`./b/doc\< final.ts`],
    ],
    ["[a.ts](a/a.ts (first)) [a.ts](b/a.ts (second))", ["a/a.ts", "b/a.ts"]],
    [
      String.raw`[a](<a/a.ts> (escaped \(first\) and \\)) [b](b/a.ts (second))`,
      ["a/a.ts", "b/a.ts"],
    ],
    [
      "[a](a.ts (nested (title))) [b](b.ts (missing close) [c](c.ts (blank\n\nline)) [d](ok)",
      ["ok"],
    ],
    [`[a](a.ts "it's a title") [b](b.ts 'a "quoted" title') [c](ok)`, ["a.ts", "b.ts", "ok"]],
    [`[a.ts](src/a.ts "say \\"hello\\"") [a.ts](lib/a.ts)`, ["src/a.ts", "lib/a.ts"]],
    [`[a](a.ts 'it\\'s') [b](b.ts "ends in \\\\") [c](ok)`, ["a.ts", "b.ts", "ok"]],
    [`[a](a.ts "unclosed \\") [b](b.ts)`, ["b.ts"]],
  ])("skips escaped quotes in link titles: %s", (markdown, hrefs) => {
    expect(extractMarkdownLinkHrefs(markdown)).toEqual(hrefs);
  });
});

describe("resolveMarkdownFileLinkTarget", () => {
  it("resolves absolute posix file paths", () => {
    expect(resolveMarkdownFileLinkTarget("/Users/julius/project/AGENTS.md")).toBe(
      "/Users/julius/project/AGENTS.md",
    );
  });

  it("resolves relative file paths against cwd", () => {
    expect(resolveMarkdownFileLinkTarget("src/processRunner.ts:71", "/Users/julius/project")).toBe(
      "/Users/julius/project/src/processRunner.ts:71",
    );
  });

  it("does not treat filename line references as external schemes", () => {
    expect(resolveMarkdownFileLinkTarget("script.ts:10", "/Users/julius/project")).toBe(
      "/Users/julius/project/script.ts:10",
    );
  });

  it("resolves bare file names against cwd", () => {
    expect(resolveMarkdownFileLinkTarget("AGENTS.md", "/Users/julius/project")).toBe(
      "/Users/julius/project/AGENTS.md",
    );
  });

  it.each(["#L12–L16", "#L12%E2%80%9316", "#L12C3–L16C1"])(
    "opens the first line of %s and keeps the range for the label",
    (anchor) => {
      const href = "src/report.ts" + anchor;
      expect(parseMarkdownFileLink(href)).toMatchObject({ line: 12, endLine: 16 });
      expect(resolveMarkdownFileLinkTarget(href, "/repo")).toBe(
        anchor.includes("C3") ? "/repo/src/report.ts:12:3" : "/repo/src/report.ts:12",
      );
    },
  );

  it("maps #L line anchors to editor line suffixes", () => {
    expect(resolveMarkdownFileLinkTarget("/Users/julius/project/src/main.ts#L42C7")).toBe(
      "/Users/julius/project/src/main.ts:42:7",
    );
  });

  it("keeps both the literal filename and the line anchor in a relative file link", () => {
    expect(resolveMarkdownFileLinkTarget("../odd/build#2.ts#L7C3", "/repo", "/repo/docs")).toBe(
      "/repo/odd/build#2.ts:7:3",
    );
    expect(resolveMarkdownFileLinkTarget("../odd/build#2.ts:7:3", "/repo", "/repo/docs")).toBe(
      "/repo/odd/build#2.ts:7:3",
    );
    expect(resolveMarkdownFileLinkTarget("c#/program.cs:14", "/repo")).toBe(
      "/repo/c#/program.cs:14",
    );
  });

  it("ignores external urls", () => {
    expect(resolveMarkdownFileLinkTarget("https://example.com/docs")).toBeNull();
    expect(resolveMarkdownFileLinkTarget("//cdn.example.com/clip.mp4", "/workspace")).toBeNull();
  });

  it("does not double-decode file URLs", () => {
    expect(resolveMarkdownFileLinkTarget("file:///Users/julius/project/file%2520name.md")).toBe(
      "/Users/julius/project/file%20name.md",
    );
  });

  it("resolves file uri authorities as windows UNC paths", () => {
    expect(resolveMarkdownFileLinkTarget("file://server/share/workspace-image.svg")).toBe(
      "\\\\server\\share\\workspace-image.svg",
    );
  });

  it("resolves a localhost file uri as a local path", () => {
    expect(resolveMarkdownFileLinkTarget("file://localhost/home/me/notes.md")).toBe(
      "/home/me/notes.md",
    );
  });

  it("keeps an encoded final space in the absolute target", () => {
    expect(resolveMarkdownFileLinkTarget("/tmp/repo/file.ts%20", "/tmp/repo")).toBe(
      "/tmp/repo/file.ts ",
    );
  });

  it("normalizes slash-prefixed windows drive paths before resolving", () => {
    expect(
      resolveMarkdownFileLinkTarget(
        "/D:/Programme/t3code/apps/web/src/components/chat/OpenInPicker.tsx#L69",
      ),
    ).toBe("D:/Programme/t3code/apps/web/src/components/chat/OpenInPicker.tsx:69");
  });

  it("resolves angle-bracketed windows drive paths", () => {
    expect(
      resolveMarkdownFileLinkTarget(
        "</D:/Programme/t3code/apps/web/src/components/ChatMarkdown.tsx:1>",
      ),
    ).toBe("D:/Programme/t3code/apps/web/src/components/ChatMarkdown.tsx:1");
  });

  it("does not treat app routes as file links, even with a line anchor", () => {
    expect(resolveMarkdownFileLinkTarget("/chat/settings")).toBeNull();
    expect(resolveMarkdownFileLinkTarget("/chat/settings#L3", "/repo")).toBeNull();
  });

  it("decodes an encoded drive colon in a file uri before dropping its slash", () => {
    expect(resolveMarkdownFileLinkTarget("file:///c%3A/Users/x/shot.png")).toBe(
      "c:/Users/x/shot.png",
    );
  });
});

describe("expandAbbreviatedInlineCodePaths", () => {
  it("expands shortened paths against the full path written before them", () => {
    const markdown = [
      "- A: `~/promo/final/previews/animatic-A.mp4`",
      "- B: `…/animatic-B.mp4`",
      "- C: `.../animatic-C.mp4`",
    ].join("\n");

    expect(expandAbbreviatedInlineCodePaths(markdown)).toBe(
      [
        "- A: `~/promo/final/previews/animatic-A.mp4`",
        "- B: `~/promo/final/previews/animatic-B.mp4`",
        "- C: `~/promo/final/previews/animatic-C.mp4`",
      ].join("\n"),
    );
  });

  it("continues from a directory the shortened path names", () => {
    expect(
      expandAbbreviatedInlineCodePaths("`/Users/me/promo/final/a.mp4` and `…/final/stems/b.wav`"),
    ).toBe("`/Users/me/promo/final/a.mp4` and `/Users/me/promo/final/stems/b.wav`");
  });

  it("leaves shortened paths with no full path before them, and fenced code, alone", () => {
    const markdown = "`…/b.mp4` then `/tmp/out/a.mp4`\n```\n`…/c.mp4`\n```";
    expect(expandAbbreviatedInlineCodePaths(markdown)).toBe(markdown);
  });
});

describe("inlineCodeUrlHref", () => {
  it.each([
    [
      "x.com/examplenews/status/2112087621501329627",
      "https://x.com/examplenews/status/2112087621501329627",
    ],
    ["https://example.com/a?b=1", "https://example.com/a?b=1"],
    ["http://localhost:3000/app", "http://localhost:3000/app"],
    ["github.com/pingdotgg/t3code/pull/12", "https://github.com/pingdotgg/t3code/pull/12"],
    ["www.example.com", "https://www.example.com"],
    ["docs.example.co.uk/guide", "https://docs.example.co.uk/guide"],
  ])("links %s", (code, href) => {
    expect(inlineCodeUrlHref(code)).toBe(href);
  });

  it.each([
    "origin/main",
    "apps/web/src/index.ts",
    "node.js",
    "main.cc",
    "x.com",
    "x.com/",
    "Xcode.app/Contents/MacOS",
    "README.md",
    "conf.d/site.conf",
    "https://api.example.com/{id}",
    "x.com/a b",
  ])("keeps %s as code", (code) => {
    expect(inlineCodeUrlHref(code)).toBeNull();
  });
});

describe("linkInlineCodeUrls", () => {
  it("links URL-shaped inline code and leaves the rest", () => {
    expect(linkInlineCodeUrls("Posted: `x.com/bot/status/1` from `src/app.ts`.")).toBe(
      "Posted: [`x.com/bot/status/1`](https://x.com/bot/status/1) from `src/app.ts`.",
    );
  });

  it("leaves fenced code, link text and double-backtick spans alone", () => {
    const markdown = [
      "[see `x.com/a/b`](https://x.com/a/b) and ``x.com/c/d``",
      "```",
      "`x.com/e/f`",
      "```",
    ].join("\n");
    expect(linkInlineCodeUrls(markdown)).toBe(markdown);
  });

  it("escapes parentheses in the destination", () => {
    expect(linkInlineCodeUrls("`en.wikipedia.org/wiki/Foo_(bar)`")).toBe(
      "[`en.wikipedia.org/wiki/Foo_(bar)`](https://en.wikipedia.org/wiki/Foo_%28bar%29)",
    );
  });
});

describe("markdownWithSpacedFileLinks", () => {
  it("writes paths with spaces as Markdown reads them", () => {
    const markdown =
      "[a](/Users/me/My Project/a.md:4) and ![b](docs/My Charts (new)/b.png), [c](c.md)";
    expect(markdownWithSpacedFileLinks(markdown)).toBe(
      "[a](</Users/me/My Project/a.md:4>) and ![b](<docs/My Charts (new)/b.png>), [c](c.md)",
    );
    expect(extractMarkdownLinkHrefs(markdown)).toEqual([
      "/Users/me/My Project/a.md:4",
      "docs/My Charts (new)/b.png",
      "c.md",
    ]);
  });

  it("keeps consecutive spaces in file names", () => {
    const markdown = "[plan](docs/My  Notes/plan.md)";
    expect(markdownWithSpacedFileLinks(markdown)).toBe("[plan](<docs/My  Notes/plan.md>)");
    expect(extractMarkdownLinkHrefs(markdown)).toEqual(["docs/My  Notes/plan.md"]);
  });

  it("keeps a valid Markdown title out of a file path", () => {
    const markdown = "[plan](./docs/plan.md 'Title') ![picture](./a.png (version 2))";
    expect(markdownWithSpacedFileLinks(markdown)).toBe(markdown);
    expect(extractMarkdownLinkHrefs(markdown)).toEqual(["./docs/plan.md", "./a.png"]);
  });

  it("leaves code, prose, web addresses and what already works alone", () => {
    for (const markdown of [
      "`[a](/x y/a.md)`",
      "```\n[a](/x y/a.md)\n```",
      "[1](see section 3.2), [a](yes and/or no)",
      "[w](https://example.com/a b/c.md)",
      "[t](</x y/a.md>) and [t](/x/a.md 'A title')",
      "[open](/x y/a.md\nand more)",
      "f](/x y/a.md)",
    ])
      expect(markdownWithSpacedFileLinks(markdown)).toBe(markdown);
  });
});

describe("commands and sentences that end in a file location", () => {
  it.each([
    "./node_modules/.bin/vitest src/foo.test.ts:12",
    "node_modules/.bin/vp test run src/a.test.ts:88",
    "./gradlew test src/a.kt:12",
    "../tools/check src/a.ts:12",
    "tools/run -p src/a.ts:12",
    "node_modules/test src/a.ts:12",
    "/work/runner.sh src/a.ts:12",
    "library/node.js:18",
    "mysql/db.internal:3306",
    "Mt/St.Luke:12",
    "scripts/check.sh src/a.ts:12",
    "src/a.ts and src/b.ts:12",
  ])("leaves %s as written", (text) => {
    expect(inlineCodeFilePathCandidate(text)).toBeNull();
  });
});

describe("file locations in answers", () => {
  it("keeps balanced route segments inside an unquoted file location", () => {
    const paths = ["app/[slug]/page.tsx:12", "docs/[[...id]]/index.ts:6"];
    expect(findFileLocations(paths.join(" and ")).map(({ path }) => path)).toEqual(paths);
    expect(findFileLocations("[src/other.ts:12](docs/readme.md) src/[broken/file.ts:3")).toEqual(
      [],
    );
  });

  it("gives the exact offsets inside prose, quotes and backticks", () => {
    const text =
      'Read src/a.ts:12: then `src/b.test.ts:7:3-10:2`, "/work/My Cool Project/src/a.ts:12" and **lib/c.kt:12-20**。';
    const places = findFileLocations(text);
    expect(places.map(({ path }) => path)).toEqual([
      "src/a.ts:12",
      "src/b.test.ts:7:3-10:2",
      "/work/My Cool Project/src/a.ts:12",
      "lib/c.kt:12-20",
    ]);
    for (const { start, end, path } of places) expect(text.slice(start, end)).toBe(path);
  });
  it.each([
    "See /work/My Cool Project/src/a.ts:12 first.",
    "Ambiguous src/a b/file.ts:12.",
    "Run ./gradlew test src/a.kt:12",
    "Try scripts/check.sh src/a.ts:12",
    "./src/a.ts:12 --update",
    'See "src/one.ts and src/two.ts:4"',
    "`./node_modules/.bin/vitest src/foo.test.ts:12`",
    "a.ts:12 src/a.ts src/a:14 src/a.ts:0",
    "library/node.js:18, Mt/St.Luke:12 and mysql/db.internal:3306",
    "www.example.com/src/x.ts:3 https://docs.test/src/a.ts:12",
    "~~~ts\nsrc/file.ts:12\n~~~",
    "```ts\nsrc/file.ts:12\n```",
  ])("ignores ambiguous or literal text %s", (text) => expect(findFileLocations(text)).toEqual([]));

  it("reads the cells of a table row on their own", () => {
    expect(findFileLocations("| lib/tool | src/a.ts:12 |").map(({ path }) => path)).toEqual([
      "src/a.ts:12",
    ]);
  });

  it.each([
    ['| " | src/middle.ts:7 | " |', ["src/middle.ts:7"]],
    ["'left | src/middle.ts:7 | right'", ["src/middle.ts:7"]],
    ['| "src/a | b/file.ts:12" | src/real.ts:2 |', ["src/real.ts:2"]],
    ["| src/ | file.ts:12 | src/a.ts:2 | --flag |", ["src/a.ts:2"]],
    ["| ./tool \\| src/skip.ts:1 | src/real.ts:2 |", ["src/real.ts:2"]],
    ["| ./tool \\\\| src/real.ts:2 |", ["src/real.ts:2"]],
    ["| prefix\\|src/skip.ts:1 | src/real.ts:2 |", ["src/real.ts:2"]],
    ["| `echo foo | src/skip.ts:2 now` | src/real.ts:2 |", ["src/real.ts:2"]],
    ["| ``a ` | src/skip.ts:1 now`` | src/real.ts:2 |", ["src/real.ts:2"]],
    ['| "`a|b`src/skip.ts:1" | src/real.ts:2 |', ["src/real.ts:2"]],
    ["```md\n| src/skip.ts:1 |\n```\n| src/real.ts:2 |", ["src/real.ts:2"]],
  ] as const)("keeps file locations in their own cell in %s", (row, expected) => {
    const locations = findFileLocations(row);
    expect(locations.map(({ path }) => path)).toEqual(expected);
    for (const { start, end, path } of locations) expect(row.slice(start, end)).toBe(path);
  });
  it("knows data, schema and shader files too", () => {
    const text = "Compare db/schema.prisma:4, data/runs.csv:7 and gpu/blur.metal:31.";
    expect(findFileLocations(text).map(({ path }) => path)).toEqual([
      "db/schema.prisma:4",
      "data/runs.csv:7",
      "gpu/blur.metal:31",
    ]);
  });
  it("keeps adjacent paths separate with CJK punctuation", () => {
    expect(
      findFileLocations("（src/a.ts:12）、src/b.py:13，src/c.go:14。").map(({ path }) => path),
    ).toEqual(["src/a.ts:12", "src/b.py:13", "src/c.go:14"]);
  });
});
