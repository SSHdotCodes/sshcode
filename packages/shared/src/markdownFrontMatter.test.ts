import { expect, it } from "vite-plus/test";
import { frontMatterAsCode } from "./markdownFrontMatter.ts";

it.each([
  [
    "---\nname: deploy\ndescription: Ships it\n---\n\n# Deploy",
    "```\nname: deploy\ndescription: Ships it\n```\n\n# Deploy",
  ],
  ["---\r\nname: a\r\n---\r\ntext", "```\r\nname: a\r\n```\r\ntext"],
  ['+++\ntitle = "A"\n# a comment\n+++\n\n# B', '```\ntitle = "A"\n# a comment\n```\n\n# B'],
  [
    "---\nname: a\nusage: |\n  ```\n  run\n  ```\n---\n",
    "~~~\nname: a\nusage: |\n  ```\n  run\n  ```\n~~~\n",
  ],
])("shows the settings a file starts with as code", (markdown, shown) => {
  expect(frontMatterAsCode(markdown)).toBe(shown);
  // Checkboxes are saved by their place in the file.
  expect(shown).toHaveLength(markdown.length);
});

it.each([
  "# Title\n\n---\nname: a\n---\n",
  "---\n\nSome text between two lines.\n\n---\n",
  "---\nname: never closed\n",
  "---\n---\n\ntext\n\n---\n",
  "",
])("leaves any other text as it is: %j", (markdown) => {
  expect(frontMatterAsCode(markdown)).toBe(markdown);
});
