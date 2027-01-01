import { resolvePathLinkTarget } from "@t3tools/shared/fileLinks";
import { describe, expect, it } from "vite-plus/test";

import {
  collectWrappedTerminalLinkLine,
  extractTerminalLinks,
  isTerminalLinkActivation,
  isTerminalUrl,
  type TerminalBufferLineLike,
} from "./terminal-links";

function createBufferLine(text: string, isWrapped = false): TerminalBufferLineLike {
  return {
    isWrapped,
    translateToString: (trimRight = false) => (trimRight ? text.replace(/\s+$/u, "") : text),
  };
}

describe("extractTerminalLinks", () => {
  it("finds http urls and path tokens", () => {
    const line =
      "failed at https://example.com/docs and src/components/ThreadTerminalDrawer.tsx:42";
    expect(extractTerminalLinks(line)).toEqual([
      {
        kind: "url",
        text: "https://example.com/docs",
        start: 10,
        end: 34,
      },
      {
        kind: "path",
        text: "src/components/ThreadTerminalDrawer.tsx:42",
        start: 39,
        end: 81,
      },
    ]);
  });

  it.each([
    ["Open “https://e.com/x.” now", "https://e.com/x"],
    ["服务：http://localhost:3000，然后", "http://localhost:3000"],
    ["│https://e.com/x│", "https://e.com/x"],
    ["افتح https://e.com/x، ثم", "https://e.com/x"],
    ["(https://e.com/a)—next", "https://e.com/a"],
    ["Serving HTTP on :: port 8000 (http://[::]:8000/) ...", "http://[::]:8000/"],
    ["  Local:   http://[::1]:5173/", "http://[::1]:5173/"],
    ["打开http://[::1]:5173，然后", "http://[::1]:5173"],
    [
      "origin  https://me:4f2a@git.example.com/a.git (fetch)",
      "https://me:4f2a@git.example.com/a.git",
    ],
  ])("ends the address in %s where the text goes on", (line, text) => {
    expect(extractTerminalLinks(line)).toEqual([
      { kind: "url", text, start: line.indexOf("http"), end: line.indexOf("http") + text.length },
    ]);
  });

  it("classifies uppercase schemes as URLs at activation time too", () => {
    expect(isTerminalUrl("HTTPS://example.com/docs")).toBe(true);
    expect(isTerminalUrl("Http://example.com")).toBe(true);
    expect(isTerminalUrl("src/components/main.ts")).toBe(false);
    expect(isTerminalUrl("httpsdocs/readme.md")).toBe(false);
  });

  it("links both sides of a redirect without splitting an address in a query", () => {
    const first = "https://example.org/?next=https://example.org/start";
    const second = "https://example.org/finish";
    const line = first + "→" + second;
    expect(extractTerminalLinks(line)).toEqual([
      { kind: "url", text: first, start: 0, end: first.length },
      { kind: "url", text: second, start: first.length + 1, end: line.length },
    ]);
    const chain = `log: ${line}—then→${first}.`;
    expect(extractTerminalLinks(chain).at(-1)).toEqual({
      kind: "url",
      text: first,
      start: chain.lastIndexOf(first),
      end: chain.length - 1,
    });
  });

  it.each(["->", "=>"])("leaves the %s between redirect addresses out of both links", (arrow) => {
    const first = "https://example.test/start";
    const second = "HTTPS://example.test/finish";
    const line = first + arrow + second;
    expect(extractTerminalLinks(line)).toEqual([
      { kind: "url", text: first, start: 0, end: first.length },
      { kind: "url", text: second, start: first.length + arrow.length, end: line.length },
    ]);
    expect(extractTerminalLinks(`<${first}${arrow}`)[0]?.text).toBe(first + arrow[0]);
  });

  it("finds URLs regardless of scheme casing", () => {
    expect(extractTerminalLinks("open HTTPS://example.com/docs")).toEqual([
      {
        kind: "url",
        text: "HTTPS://example.com/docs",
        start: 5,
        end: 29,
      },
    ]);
  });

  it("trims trailing punctuation from links", () => {
    const line = "(https://example.com/docs), ./src/main.ts:12.";
    expect(extractTerminalLinks(line)).toEqual([
      {
        kind: "url",
        text: "https://example.com/docs",
        start: 1,
        end: 25,
      },
      {
        kind: "path",
        text: "./src/main.ts:12",
        start: 28,
        end: 44,
      },
    ]);
  });

  it("finds Windows absolute paths with forward slashes", () => {
    const line = "see C:/Users/someone/project/src/file.ts:42 for details";
    const path = "C:/Users/someone/project/src/file.ts:42";
    const start = line.indexOf(path);
    expect(extractTerminalLinks(line)).toEqual([
      {
        kind: "path",
        text: path,
        start,
        end: start + path.length,
      },
    ]);
  });

  it("trims trailing punctuation from Windows forward-slash paths", () => {
    const line = "(C:/tmp/x.ts).";
    expect(extractTerminalLinks(line)).toEqual([
      {
        kind: "path",
        text: "C:/tmp/x.ts",
        start: 1,
        end: 12,
      },
    ]);
  });

  it("keeps a trailing colon on URLs", () => {
    expect(extractTerminalLinks("GET https://example.test/items/foo:")).toEqual([
      { kind: "url", text: "https://example.test/items/foo:", start: 4, end: 35 },
    ]);
  });

  it.each([
    ["./main.go:10:5: undefined: x", "./main.go:10:5"],
    ["/home/dev/app/src/main.c:10:5: error: expected ';'", "/home/dev/app/src/main.c:10:5"],
    ["C:\\dev\\app\\src\\main.c:10:5: error: expected ';'", "C:\\dev\\app\\src\\main.c:10:5"],
    ["wrote ./out/report.txt:", "./out/report.txt"],
  ])("drops the colon that ends a compiler diagnostic location in %s", (line, text) => {
    const start = line.indexOf(text);
    expect(extractTerminalLinks(line)).toEqual([
      { kind: "path", text, start, end: start + text.length },
    ]);
  });

  it.each([
    ["    main_test.go:15: expected 1, got 2", "main_test.go:15"],
    ["test_x.py:6: AssertionError", "test_x.py:6"],
    ["foo.c:10:5: error: expected ';'", "foo.c:10:5"],
    ["main.cc:23: error: missing include", "main.cc:23"],
    [".env.local:23: missing value", ".env.local:23"],
    ["src/main.cc:23: error: missing include", "src/main.cc:23"],
    ["Makefile:12: *** missing separator.  Stop.", "Makefile:12"],
    ["main.go:12:func main() {", "main.go:12"],
    [" --> main.py:1:8", "main.py:1:8"],
    ["    at run (index.js:3:11)", "index.js:3:11"],
  ])("finds a file of the same folder with its line in %s", (line, text) => {
    const start = line.indexOf(text);
    expect(extractTerminalLinks(line)).toEqual([
      { kind: "path", text, start, end: start + text.length },
    ]);
  });

  it.each([
    "dial tcp example.com:443: connect: refused",
    "Listening on db.internal:5432",
    "example.com:443",
    "example.com:443: connection refused",
    "  api.example.org:8080: timed out",
    "db.internal:5432: connect: connection refused",
    "log.txt:12:30:45 INFO ready",
    "at log.txt:12:30:45.007",
    "10.0.0.1:53: timeout",
    "at 12:30:45 v1.2:3:4",
    "Error: near line 3: x",
    "started app.main:12",
  ])("takes no address or time for a file with a line in %s", (line) => {
    expect(extractTerminalLinks(line)).toEqual([]);
  });

  it.each([
    ["src/app/(auth)/page.tsx(12,5): error TS2322: x", "src/app/(auth)/page.tsx:12:5"],
    ["app/[id]/page.tsx:3:1 - error TS2322: x", "app/[id]/page.tsx:3:1"],
    ["at Page (app/@modal/[...slug]/page.tsx:3:1)", "app/@modal/[...slug]/page.tsx:3:1"],
    ["app/routes/posts.$postId.tsx:10:2", "app/routes/posts.$postId.tsx:10:2"],
    ["Error in src/routes/+page.svelte:12:3", "src/routes/+page.svelte:12:3"],
    ["modified:   docs/übung/a.md", "docs/übung/a.md"],
    ["文件在src/a.ts中", "src/a.ts"],
    ["+++ b/docs/plain.md", "docs/plain.md"],
    ["--- a/README.md", "README.md"],
    ["+++ b/docs/Release Notes.md", "docs/Release Notes.md"],
    ["+++ w/src/a.ts", "src/a.ts"],
    ["--- /dev/null", "/dev/null"],
    // `diff -u` compares two real folders and prints when each file changed.
    ["--- a/src/a.ts  2026-12-27 04:00:00.000000000 -0500", "a/src/a.ts"],
  ])("finds the whole path once in %s", (line, path) => {
    expect(extractTerminalLinks(line).map((link) => link.text)).toEqual([path]);
  });

  it.each([
    ["diff --git a/src/a.ts b/src/a.ts", ["src/a.ts", "src/a.ts"]],
    ["diff --git a/My Notes.md b/My Notes.md", ["My Notes.md", "My Notes.md"]],
    ["diff --git a/src/old.ts b/src/new.ts", ["src/old.ts", "src/new.ts"]],
  ])("finds both names in %s", (line, paths) => {
    const links = extractTerminalLinks(line);
    expect(links.map((link) => link.text)).toEqual(paths);
    expect(links.map((link) => line.slice(link.start, link.end))).toEqual(paths);
  });

  it.each([
    [
      "    at run (file:///Users/me/app/src/a.ts:12:3)",
      "file:///Users/me/app/src/a.ts:12:3",
      "/Users/me/app/src/a.ts:12:3",
    ],
    [
      "    at async file:///Users/me/My%20Projects/a.mjs:12:3",
      "file:///Users/me/My%20Projects/a.mjs:12:3",
      "/Users/me/My Projects/a.mjs:12:3",
    ],
    ["file:///C%3a/app/a.mjs:7", "file:///C%3a/app/a.mjs:7", "C:/app/a.mjs:7"],
    ["file:///d%3A%2Fsrc%2Fmain.ts#L8", "file:///d%3A%2Fsrc%2Fmain.ts#L8", "d:/src/main.ts:8"],
    ["file:///c%253A/manual.txt", "file:///c%253A/manual.txt", "/c%3A/manual.txt"],
    ["file:///C:/app/a.mjs:7", "file:///C:/app/a.mjs:7", "C:/app/a.mjs:7"],
    ["Report: file://localhost/tmp/out.html.", "file://localhost/tmp/out.html", "/tmp/out.html"],
    ["got file:///tmp/100%.txt", "file:///tmp/100%.txt", "/tmp/100%.txt"],
    [
      "GET https://example.com/?u=file:///etc/hosts",
      "https://example.com/?u=file:///etc/hosts",
      "https://example.com/?u=file:///etc/hosts",
    ],
    [
      "/app/src/Program.cs(12,5): error CS1002: ; expected",
      "/app/src/Program.cs(12,5)",
      "/app/src/Program.cs:12:5",
    ],
    [
      String.raw`C:\app\UnitTest1.cs(12): error VSTEST1: Assert.True() Failure`,
      String.raw`C:\app\UnitTest1.cs(12)`,
      String.raw`C:\app\UnitTest1.cs:12`,
    ],
    [
      "#0 /var/www/html/index.php(110): handle()",
      "/var/www/html/index.php(110)",
      "/var/www/html/index.php:110",
    ],
    [
      "src/Program.cs(12,5): warning CS0168: unused variable",
      "src/Program.cs(12,5)",
      "src/Program.cs:12:5",
    ],
    [
      "source.cpp(12): warning C4101: unreferenced local variable",
      "source.cpp(12)",
      "source.cpp:12",
    ],
    ["wrote /app/report(1): done", "/app/report(1)", "/app/report(1)"],
    ["PHP Warning:  Undefined $y in /app/a.php on line 12", "/app/a.php", "/app/a.php:12"],
    ["boom at ./lib/a.pl line 3.", "./lib/a.pl", "./lib/a.pl:3"],
    ["./x.fish (line 12): Expected a command", "./x.fish", "./x.fish:12"],
    ["see src/a.ts line by line", "src/a.ts", "src/a.ts"],
    ["[ERROR] A.java:[12,5] cannot find symbol", "A.java:[12,5]", "A.java:12:5"],
    ["[ERROR] 例.java:[12,5] cannot find symbol", "例.java:[12,5]", "例.java:12:5"],
    ["[ERROR] /app/A.java:[12,5] cannot find symbol", "/app/A.java:[12,5]", "/app/A.java:12:5"],
    ["[ERROR] src/A.java:[12,5] cannot find symbol", "src/A.java:[12,5]", "src/A.java:12:5"],
    ["[ERROR] src/例.java:[12,5] cannot find symbol", "src/例.java:[12,5]", "src/例.java:12:5"],
    [
      String.raw`C:\work\math.cpp(9)`,
      String.raw`C:\work\math.cpp(9)`,
      String.raw`C:\work\math.cpp:9`,
    ],
    ['  File "/app/main.py", line 12, in <module>', "/app/main.py", "/app/main.py:12"],
    ['  File "app/main.py", line 12', "app/main.py", "app/main.py:12"],
    ['  File "main.py", line 4, in run', "main.py", "main.py:4"],
    [
      '  File "Route Maps/Gate 21.py", line 2, in route',
      "Route Maps/Gate 21.py",
      "Route Maps/Gate 21.py:2",
    ],
    ['  File "/app/été/北 口.py", line 9', "/app/été/北 口.py", "/app/été/北 口.py:9"],
    ['open "/app/main.py", line by line', "/app/main.py", "/app/main.py"],
    ["see /(60)", "/(60)", "/(60)"],
    [
      "see https://example.com/wiki/Dune_(2021)",
      "https://example.com/wiki/Dune_(2021)",
      "https://example.com/wiki/Dune_(2021)",
    ],
  ])("preserves the clickable range of %s", (line, printed, target) => {
    const start = line.indexOf(printed);
    expect(extractTerminalLinks(line)).toEqual([
      {
        kind: isTerminalUrl(printed) ? "url" : "path",
        text: target,
        start,
        end: start + printed.length,
      },
    ]);
  });
});

describe("extractTerminalLinks beside Chinese and Japanese text and drawn lines", () => {
  it.each([
    ["见 /repo/a.md。", "/repo/a.md"],
    ["写入 ./src/a.ts:12，然后测试", "./src/a.ts:12"],
    ["（/repo/a.md）", "/repo/a.md"],
    ["「/repo/a.md」を開く", "/repo/a.md"],
    ["Saved “/repo/a.md”.", "/repo/a.md"],
    ["│/repo/a.md│", "/repo/a.md"],
    ["open /repo/【共有】資料/一覧（最新）.pdf。", "/repo/【共有】資料/一覧（最新）.pdf"],
    ["open /repo/合同，最终版.pdf", "/repo/合同，最终版.pdf"],
    ["open /repo/v1.2，旧/a.md", "/repo/v1.2，旧/a.md"],
    ["결과는 docs/요약.md에 있습니다.", "docs/요약.md"],
    ["src/코드.ts:24에서 오류", "src/코드.ts:24"],
    ["수정함:   docs/a/요약.최종.md", "docs/a/요약.최종.md"],
    ["  문서/요약.md", "문서/요약.md"],
    ["/tmp/한글/요약.md에 저장", "/tmp/한글/요약.md"],
    ["/repo/a.md を開く", "/repo/a.md"],
    ["/repo/v2.0最终版/a.md", "/repo/v2.0最终版/a.md"],
    ["/repo/v2.0最终版", "/repo/v2.0最终版"],
    ["/repo/report.v2최종.pdf", "/repo/report.v2최종.pdf"],
  ])("finds the file in %s", (line, text) => {
    const start = line.indexOf(text);
    expect(extractTerminalLinks(line)).toEqual([
      { kind: "path", text, start, end: start + text.length },
    ]);
  });
});

it("keeps two files apart that Chinese text joins", () => {
  expect(
    extractTerminalLinks("修改了src/a.ts:12和src/b.ts以及docs/说明.md").map((link) => link.text),
  ).toEqual(["src/a.ts:12", "src/b.ts", "docs/说明.md"]);
});

describe("extractTerminalLinks in a folder with a space", () => {
  const folder = "/Users/me/My Projects/app";

  it("keeps the entire traceback path when a subfolder has spaces too", () => {
    const path = `${folder}/My Tests/a.py`;
    const line = `  File "${path}", line 9`;
    const start = line.indexOf(path);
    expect(extractTerminalLinks(line, folder)).toEqual([
      { kind: "path", text: `${path}:9`, start, end: start + path.length },
    ]);
  });

  it.each([
    [`${folder}/src/a.ts:12:3: error: bad`, `${folder}/src/a.ts:12:3`],
    [`    at run (${folder}/src/a.ts:12:3)`, `${folder}/src/a.ts:12:3`],
    [`error: '${folder}/src/a.ts' not found`, `${folder}/src/a.ts`],
    [`Wrote ${folder}.`, folder],
    [`cd ${folder}/ && ls`, `${folder}/`],
  ])("finds the whole path in %s", (line, path) => {
    const start = line.indexOf(path);
    expect(extractTerminalLinks(line, folder)).toEqual([
      { kind: "path", text: path, start, end: start + path.length },
    ]);
  });

  it.each([
    [`rm ${folder}2/a.ts`],
    [`rm ${folder}.bak`],
    [`rm /backup${folder}/a.ts`],
    ["see src/a.ts:3 and https://example.com/a"],
  ])("reads %s as anywhere else", (line) => {
    expect(extractTerminalLinks(line, folder)).toEqual(extractTerminalLinks(line));
  });
});

describe("collectWrappedTerminalLinkLine", () => {
  it("reconstructs a wrapped line from any physical row", () => {
    const firstSegment = "see https://example.com/a";
    const secondSegment = "/bc?x=1";
    const lines = [
      createBufferLine("prompt> "),
      createBufferLine(firstSegment),
      createBufferLine(secondSegment, true),
      createBufferLine("done"),
    ];

    const fromFirstRow = collectWrappedTerminalLinkLine(2, (index) => lines[index]);
    const fromWrappedRow = collectWrappedTerminalLinkLine(3, (index) => lines[index]);

    expect(fromFirstRow).toEqual({
      text: `${firstSegment}${secondSegment}`,
      segments: [
        {
          bufferLineNumber: 2,
          text: firstSegment,
          startIndex: 0,
          endIndex: firstSegment.length,
        },
        {
          bufferLineNumber: 3,
          text: secondSegment,
          startIndex: firstSegment.length,
          endIndex: firstSegment.length + secondSegment.length,
        },
      ],
    });
    expect(fromWrappedRow).toEqual(fromFirstRow);
  });

  it("preserves trailing spaces on continued segments for downstream offsets", () => {
    const firstSegment = "prefix   ";
    const secondSegment = "https://example.com/path";
    const lines = [createBufferLine(firstSegment), createBufferLine(secondSegment, true)];

    const wrappedLine = collectWrappedTerminalLinkLine(2, (index) => lines[index]);

    expect(wrappedLine?.text).toBe(`${firstSegment}${secondSegment}`);
    expect(extractTerminalLinks(wrappedLine?.text ?? "")).toEqual([
      {
        kind: "url",
        text: secondSegment,
        start: firstSegment.length,
        end: firstSegment.length + secondSegment.length,
      },
    ]);
  });
});

describe("resolvePathLinkTarget", () => {
  it("resolves relative paths against cwd", () => {
    expect(
      resolvePathLinkTarget(
        "src/components/ThreadTerminalDrawer.tsx:42:7",
        "/Users/julius/project",
      ),
    ).toBe("/Users/julius/project/src/components/ThreadTerminalDrawer.tsx:42:7");
  });

  it("opens a range at its first line", () => {
    const [link] = extractTerminalLinks("Read /app/a.ts:12-20");
    expect(resolvePathLinkTarget(link!.text, "/app")).toBe("/app/a.ts:12");
  });

  it("keeps absolute paths unchanged", () => {
    expect(
      resolvePathLinkTarget("/Users/julius/project/src/main.ts:12", "/Users/julius/project"),
    ).toBe("/Users/julius/project/src/main.ts:12");
  });

  it("keeps Windows absolute paths with forward slashes unchanged", () => {
    expect(
      resolvePathLinkTarget("C:/Users/julius/project/src/main.ts:12", "C:\\Users\\julius\\project"),
    ).toBe("C:/Users/julius/project/src/main.ts:12");
  });

  it("keeps the line and column of a compiler diagnostic", () => {
    const [link] = extractTerminalLinks("/Users/julius/project/main.c:10:5: error: expected ';'");
    expect(resolvePathLinkTarget(link?.text ?? "", "/Users/julius/project")).toBe(
      "/Users/julius/project/main.c:10:5",
    );
  });
});

describe("isTerminalLinkActivation", () => {
  it("requires cmd on macOS", () => {
    expect(
      isTerminalLinkActivation(
        {
          metaKey: true,
          ctrlKey: false,
        },
        "MacIntel",
      ),
    ).toBe(true);
    expect(
      isTerminalLinkActivation(
        {
          metaKey: false,
          ctrlKey: true,
        },
        "MacIntel",
      ),
    ).toBe(false);
  });

  it("requires ctrl on non-macOS", () => {
    expect(
      isTerminalLinkActivation(
        {
          metaKey: false,
          ctrlKey: true,
        },
        "Win32",
      ),
    ).toBe(true);
    expect(
      isTerminalLinkActivation(
        {
          metaKey: true,
          ctrlKey: false,
        },
        "Linux",
      ),
    ).toBe(false);
  });
});
