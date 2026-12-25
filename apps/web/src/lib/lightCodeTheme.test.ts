import { createHighlighter, resolveTheme } from "@pierre/diffs";
import { describe, expect, it } from "vite-plus/test";

import { resolveDiffThemeName } from "./diffRendering";

function contrastOnCode(color: string) {
  const luminance = (hex: string) =>
    [1, 3, 5]
      .map((start) => Number.parseInt(hex.slice(start, start + 2), 16) / 255)
      .map((value) => (value <= 0.03928 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4))
      .reduce((sum, value, index) => sum + value * [0.2126, 0.7152, 0.0722][index]!, 0);
  return (luminance("#f8f8f8") + 0.05) / (luminance(color) + 0.05);
}

describe("light code theme", () => {
  // The diff workers load their theme first. One that fails leaves all colouring to the window.
  it("loads for the diff workers before any code was coloured", async () => {
    const theme = await resolveTheme(resolveDiffThemeName("light"), "highlights");
    expect(theme.zed?.name).toBe(resolveDiffThemeName("light"));
  });

  // The app uses Highlights.
  it.each(["highlights"] as const)("keeps `=>` readable with %s", async (type) => {
    const highlighter = await createHighlighter(type);
    const theme = resolveDiffThemeName("light");
    await highlighter.themeResolver.resolveThemes([theme]);
    await highlighter.loadLanguages(["typescript"]);
    const [line = []] = highlighter.codeToTokens("const f = () => 1;", {
      lang: "typescript",
      theme,
      // Shiki leaves the rest of a line plain when a busy machine is slow.
      tokenizeTimeLimit: 0,
    }).tokens;
    highlighter.dispose();
    const operators = line.filter((token) => /^(=>?)$/.test(token.content.trim()));
    expect(operators.length).toBeGreaterThan(0);
    for (const { color } of operators) expect(contrastOnCode(color!)).toBeGreaterThan(4.5);
  });
});
