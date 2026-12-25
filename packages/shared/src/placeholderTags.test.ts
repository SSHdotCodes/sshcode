import { defaultSchema } from "rehype-sanitize";
import { expect, it } from "vite-plus/test";

import { FORMATTING_TAGS } from "./placeholderTags.ts";

it("draws the tags the safety filter lets through, and no others", () => {
  expect([...FORMATTING_TAGS].sort()).toEqual([...(defaultSchema.tagNames ?? [])].sort());
});
