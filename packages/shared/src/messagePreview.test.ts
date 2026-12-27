import { describe, expect, it } from "vite-plus/test";

import { messagePreviewLine } from "./messagePreview.ts";

describe("messagePreviewLine", () => {
  it("reads the opening as one plain line", () => {
    expect(messagePreviewLine("## Done\n\nThe **fix** is in `stream.ts`.\n\n- one\n- two")).toBe(
      "Done The fix is in stream.ts. one two",
    );
  });

  it("keeps link text and drops the address", () => {
    expect(messagePreviewLine("See [the report](https://example.com/a) and ![shot](x.png).")).toBe(
      "See the report and shot.",
    );
  });

  it("drops all of an address that holds parentheses", () => {
    expect(
      messagePreviewLine("Fixed [page.tsx](app/(auth)/page.tsx#L12) and ![shot](/tmp/a(1).png)."),
    ).toBe("Fixed page.tsx and shot.");
  });

  it("reads a link named after a path with brackets", () => {
    expect(
      messagePreviewLine("Fixed [app/[id]/page.tsx](app/[id]/page.tsx) in [two](b) files[0]."),
    ).toBe("Fixed app/[id]/page.tsx in two files[0].");
  });

  it("drops an address that goes on past the part it reads", () => {
    const folder = `/Users/someone/${"project/".repeat(15)}`;
    expect(
      messagePreviewLine(
        `Changed [a.ts](${folder}a.ts), [b.ts](${folder}b.ts) and [c.ts](${folder}(auth)/c.ts).`,
      ),
    ).toBe("Changed a.ts, b.ts and c.ts");
    expect(messagePreviewLine(`See [c.ts](/x/(${"y".repeat(500)}).`)).toBe("See c.ts");
  });

  it("skips code blocks, rules and blank lines", () => {
    expect(messagePreviewLine("```ts\nconst a = 1;\n```\n---\n\nIt now passes.")).toBe(
      "It now passes.",
    );
    expect(messagePreviewLine("```\nonly code\n```")).toBeNull();
    expect(messagePreviewLine("  \n\n")).toBeNull();
  });

  it("reads table rows as their cells", () => {
    expect(
      messagePreviewLine("Summary.\n\n| Machine | Chats |\n| --- | ---: |\n| Mac | 12 |"),
    ).toBe("Summary. Machine · Chats Mac · 12");
  });

  it("reads escaped marks and hidden comments as the chat shows them", () => {
    expect(messagePreviewLine("The plan costs \\$20 (up from \\$15), 92\\% \\& rising.")).toBe(
      "The plan costs $20 (up from $15), 92% & rising.",
    );
    expect(messagePreviewLine("<!-- status:\nok -->\nAll <!-- x -->checks passed.")).toBe(
      "All checks passed.",
    );
    expect(messagePreviewLine(`Done. <!-- ${"notes ".repeat(100)} -->`)).toBe("Done.");
    expect(messagePreviewLine("Escape `\\$HOME`, `__init__.py` and `<!-- x -->`.")).toBe(
      "Escape \\$HOME, __init__.py and <!-- x -->.",
    );
  });

  it("keeps identifiers with single underscores and stars intact", () => {
    expect(messagePreviewLine("Renamed my_var and 2 * 3.")).toBe("Renamed my_var and 2 * 3.");
  });

  it("keeps Windows path separators before punctuation beside escaped prices", () => {
    const path = String.raw`C:\_work\.config\_build\notes.txt`;
    expect(messagePreviewLine(`Saved (${path}) for \\$20.`)).toBe(`Saved (${path}) for $20.`);
    expect(messagePreviewLine(String.raw`See C:/work\.env and Note:\*done\*.`)).toBe(
      String.raw`See C:/work\.env and Note:*done*.`,
    );
  });

  it("reads slanted words without their marks", () => {
    expect(messagePreviewLine("Some *slanted words* and _one_ more, *both*.")).toBe(
      "Some slanted words and one more, both.",
    );
    expect(messagePreviewLine("Read src/*.ts and test/*.ts, __init__ too.")).toBe(
      "Read src/*.ts and test/*.ts, init too.",
    );
  });

  it("cuts a long opening with an ellipsis", () => {
    const line = messagePreviewLine("word ".repeat(200));
    expect(line?.length).toBe(120);
    expect(line?.endsWith("…")).toBe(true);
  });
});
