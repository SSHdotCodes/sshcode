const FRONT_MATTER =
  /^(\uFEFF?)(---|\+\+\+)([ \t]*\r?\n(?:(?!\2[ \t]*(?:\r?\n|$))[^\n]*\n)*)\2(?=[ \t]*(?:\r?\n|$))/;

/**
 * The settings a Markdown file starts with, between `---` or `+++` lines, as a code block. Read as
 * text they become one large heading. Every character keeps its place in the file.
 */
export function frontMatterAsCode(markdown: string): string {
  const [all, mark = "", , settings = ""] = FRONT_MATTER.exec(markdown) ?? [];
  if (all === undefined || !/^["']?[\w.-]+["']?[ \t]*[:=]/m.test(settings)) return markdown;
  const fence = settings.includes("```") ? "~~~" : "```";
  return `${mark}${fence}${settings}${fence}${markdown.slice(all.length)}`;
}
