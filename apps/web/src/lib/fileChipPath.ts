/** A file chip opens only in this app; elsewhere the path itself is what helps. */
export function fileChipPath(chip: Element): string {
  const markdown = chip.closest("[data-markdown-copy]")?.getAttribute("data-markdown-copy") ?? "";
  const path = /^`+ ?(.*?) ?`+$/.exec(markdown)?.[1] ?? /\]\(<?([^>]+?)>?\)$/.exec(markdown)?.[1];
  return path ?? (markdown || chip.textContent || "");
}
