import { describe, expect, it } from "vite-plus/test";

import { startCpuTimer } from "@t3tools/shared/testing/cpuTime";
import { splitPullRequestBody, withUploadAddresses } from "./pullRequestMarkdown.ts";

describe("pull request body segmentation", () => {
  it("rejects an invalid fence with a long marker run without rescanning it", () => {
    const body = `${"`".repeat(100_000)}\u2028x`;
    expect(splitPullRequestBody(body)).toEqual([
      { id: "markdown:0", kind: "markdown", text: body },
    ]);
  });

  it("keeps a plain body as a single markdown run", () => {
    expect(splitPullRequestBody("## What changed\n\nSome prose.")).toEqual([
      { id: "markdown:0", kind: "markdown", text: "## What changed\n\nSome prose." },
    ]);
  });

  // GitHub writes a dropped image into the body as an `<img>` tag, so a bare attachment link on
  // its own line is the shape it uses for a video — every one sampled in the wild was one.
  it("lifts a dropped video out and keeps the prose around it", () => {
    expect(
      splitPullRequestBody(
        "Before\n\nhttps://github.com/user-attachments/assets/2f8c1a90-1b2c-4d5e-8f90-abcdef123456\n\nAfter",
      ),
    ).toEqual([
      { id: "markdown:0", kind: "markdown", text: "Before" },
      {
        id: "attachment:1",
        kind: "attachment",
        url: "https://github.com/user-attachments/assets/2f8c1a90-1b2c-4d5e-8f90-abcdef123456",
        media: "video",
      },
      { id: "markdown:2", kind: "markdown", text: "After" },
    ]);
  });

  it("names a bare link to a video file a video", () => {
    expect(splitPullRequestBody("https://example.com/demo.mp4?raw=1")).toEqual([
      {
        id: "attachment:0",
        kind: "attachment",
        url: "https://example.com/demo.mp4?raw=1",
        media: "video",
      },
    ]);
  });

  it("reads the source out of a video tag, including a multi-line one", () => {
    expect(
      splitPullRequestBody(
        '<video controls>\n  <source src="https://example.com/a.webm">\n</video>',
      ),
    ).toEqual([
      {
        id: "attachment:0",
        kind: "attachment",
        url: "https://example.com/a.webm",
        media: "video",
      },
    ]);
  });

  it("leaves a dropped image as markdown so it still renders as an image", () => {
    const body = "![shot](https://github.com/user-attachments/assets/2f8c1a90-1b2c-4d5e-8f90-ab)";
    expect(splitPullRequestBody(body)).toEqual([
      { id: "markdown:0", kind: "markdown", text: body },
    ]);
  });

  it("leaves the img tag GitHub writes for a dropped image as markdown", () => {
    const body =
      '<img width="1414" alt="image" src="https://github.com/user-attachments/assets/7195f963-51a9-4331-be74-3e06be760422" />';
    expect(splitPullRequestBody(body)).toEqual([
      { id: "markdown:0", kind: "markdown", text: body },
    ]);
  });

  it("leaves an ordinary link alone, whether it is bare or written as markdown", () => {
    const body = "https://example.com/page\n\n[the docs](https://example.com/docs)";
    expect(splitPullRequestBody(body)).toEqual([
      { id: "markdown:0", kind: "markdown", text: body },
    ]);
  });

  it("never lifts a link inside fenced code out of it", () => {
    const body = "```\nhttps://example.com/demo.mp4\n```";
    expect(splitPullRequestBody(body)).toEqual([
      { id: "markdown:0", kind: "markdown", text: body },
    ]);
  });

  it("does not let a different fence marker close an open fence", () => {
    const body = "```\n~~~\nhttps://example.com/demo.mp4\n```";
    expect(splitPullRequestBody(body)).toEqual([
      { id: "markdown:0", kind: "markdown", text: body },
    ]);
  });

  it("does not close a fence opened at the margin on a tab-indented marker", () => {
    const code = "```\n\t```\nhttps://example.com/sample.mp4\n```";
    expect(splitPullRequestBody(`${code}\n\nhttps://example.com/demo.mp4`)).toEqual([
      { id: "markdown:0", kind: "markdown", text: code },
      {
        id: "attachment:1",
        kind: "attachment",
        url: "https://example.com/demo.mp4",
        media: "video",
      },
    ]);
  });

  it("keeps a video tag that shares its line with prose as markdown", () => {
    const body = 'Before <video src="https://example.com/a.mp4"></video> after';
    expect(splitPullRequestBody(body)).toEqual([
      { id: "markdown:0", kind: "markdown", text: body },
    ]);
  });

  it("keeps the indentation that opens a code block", () => {
    const body = "    const answer = 42;";
    expect(splitPullRequestBody(body)).toEqual([
      { id: "markdown:0", kind: "markdown", text: body },
    ]);
  });

  it("treats an info-string fence as a nested opener, not a close", () => {
    const body = "```\n```javascript\nhttps://example.com/demo.mp4\n```";
    expect(splitPullRequestBody(body)).toEqual([
      { id: "markdown:0", kind: "markdown", text: body },
    ]);
  });

  it("leaves an indented code line alone even when it is only a video link", () => {
    const body = "    https://example.com/demo.mp4";
    expect(splitPullRequestBody(body)).toEqual([
      { id: "markdown:0", kind: "markdown", text: body },
    ]);
  });

  it("leaves an unclosed video tag as prose without eating the rest of the body", () => {
    const body = ['<video src="https://example.com/a.mp4">', "still prose", "more prose"].join(
      "\n",
    );
    expect(splitPullRequestBody(body)).toEqual([
      { id: "markdown:0", kind: "markdown", text: body },
    ]);
  });

  it("keeps prose and later embeds after a captioned video", () => {
    const captioned = '<video src="https://example.com/a.mp4"></video> Before the fix\n\nIt opens.';
    const body = captioned + '\n\n<video src="https://example.com/b.mp4"></video>';
    expect(splitPullRequestBody(body)).toEqual([
      { id: "markdown:0", kind: "markdown", text: captioned },
      { id: "attachment:1", kind: "attachment", url: "https://example.com/b.mp4", media: "video" },
    ]);
  });

  it("stays linear when the body is full of unclosed video tags", () => {
    const body = Array.from(
      { length: 4_000 },
      () => '<video src="https://example.com/a.mp4">',
    ).join("\n");
    const spent = startCpuTimer();
    expect(splitPullRequestBody(body)).toHaveLength(1);
    expect(spent()).toBeLessThan(1_000);
  });

  it("refuses a non-http source rather than making a link out of it", () => {
    const body = '<video src="javascript:alert(1)"></video>';
    expect(splitPullRequestBody(body)).toEqual([
      { id: "markdown:0", kind: "markdown", text: body },
    ]);
  });
});

describe("media on custom hosts", () => {
  it.each([
    ["https://drop.example.com/capture.PNG?token=abc#preview", "image"],
    ["[Recording](https://drop.example.com/recording.mov)", "video"],
    ["<https://drop.example.com/shot.webp>", "image"],
  ])("recognizes %s without a request", (body, media) => {
    expect(splitPullRequestBody(body)).toEqual([
      expect.objectContaining({ kind: "attachment", media }),
    ]);
  });

  it("keeps inline links and media examples in code as prose", () => {
    const body =
      "See [recording](https://drop.example.com/a.mp4) for context.\n\n```md\nhttps://drop.example.com/a.png\n```";
    expect(splitPullRequestBody(body)).toEqual([
      { id: "markdown:0", kind: "markdown", text: body },
    ]);
  });

  // Text typed into GitHub's own editor comes back with Windows line endings.
  it("reads code blocks in a body with Windows line endings", () => {
    const code = "```md\r\nhttps://drop.example.com/a.png\r\n```";
    const parts = splitPullRequestBody(`${code}\r\n\r\nhttps://drop.example.com/b.png\r\n`);
    expect(parts).toEqual([
      expect.objectContaining({
        kind: "markdown",
        text: "```md\nhttps://drop.example.com/a.png\n```",
      }),
      expect.objectContaining({ kind: "attachment", url: "https://drop.example.com/b.png" }),
    ]);
  });
});

describe("uploads in a change request's text", () => {
  const secret = "66dbcd21ec5d24ed6ea225176098d52b";
  const uuid = "0f6a3c1e-9d55-4a0c-8a53-0d1f2b6c7e90";

  it("gives an upload on GitLab the address of its project", () => {
    expect(
      withUploadAddresses(
        [
          `![shot](/uploads/${secret}/shot.png){width=900 height=422}`,
          `[build.log](/uploads/${secret}/build.log)`,
          `<img src="/uploads/${secret}/small.png" width="40">`,
          "[docs](/docs/setup.md) and ![other](https://example.com/uploads/a.png)",
        ].join("\n"),
        "https://git.example.com/group/sub/web/-/merge_requests/7",
      ),
    ).toBe(
      [
        `![shot](https://git.example.com/group/sub/web/uploads/${secret}/shot.png){width=900 height=422}`,
        `[build.log](https://git.example.com/group/sub/web/uploads/${secret}/build.log)`,
        `<img src="https://git.example.com/group/sub/web/uploads/${secret}/small.png" width="40">`,
        "[docs](/docs/setup.md) and ![other](https://example.com/uploads/a.png)",
      ].join("\n"),
    );
  });

  it("gives an attachment on Forgejo and Gitea the address of its repository", () => {
    const url = "https://example.com/git/acme/web/pulls/3";
    const address = `https://example.com/git/acme/web/attachments/${uuid}`;
    expect(withUploadAddresses(`![shot](/attachments/${uuid})`, url)).toBe(`![shot](${address})`);
    // Newer versions of Gitea leave the first slash out.
    expect(withUploadAddresses(`<video src="attachments/${uuid}" controls></video>`, url)).toBe(
      `<video src="${address}" controls></video>`,
    );
  });

  it("leaves a text alone without the address of its change request", () => {
    const body = `![shot](/uploads/${secret}/shot.png)`;
    expect(withUploadAddresses(body, null)).toBe(body);
    expect(withUploadAddresses(body, "https://example.com/somewhere")).toBe(body);
  });
});
