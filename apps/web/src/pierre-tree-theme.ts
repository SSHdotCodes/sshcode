import type { CSSProperties } from "react";

/** Shadow-root overrides that make a Pierre file tree read as part of the app chrome. */
export const PIERRE_TREE_UNSAFE_CSS = `
  :host {
    /* Pierre's middle-truncation ellipsis masks clipped text with --trees-bg; keep it opaque. */
    --trees-bg-override: var(--background);
    --trees-selected-bg-override: color-mix(in srgb, currentColor 12%, transparent);
    --trees-hover-bg-override: color-mix(in srgb, currentColor 7%, transparent);
    --trees-border-color-override: color-mix(in srgb, currentColor 14%, transparent);
    --trees-focus-ring-color-override: var(--ring);
    --trees-selected-focused-border-color-override: var(--ring);
    --trees-font-family-override: var(--font-sans);
    --trees-font-size-override: 0.75rem;
    --trees-git-ignored-color-override: var(--muted-foreground);
  }
  button[data-type='item'], button[data-type='item']::before { border-radius: var(--radius-md); }
  :host-context([data-file-dropping]) button[data-type='item'] { background: transparent; }
  :host-context([data-file-dropping]) button[data-type='item']::before { outline-color: transparent; }
  svg[data-icon-name='t3-tree-icon-loading'] { opacity: 0.6; }
  @media (prefers-reduced-motion: no-preference) {
    svg[data-icon-name='t3-tree-icon-loading'] { animation: t3-tree-spin 1s linear infinite; }
  }
  @keyframes t3-tree-spin { to { transform: rotate(360deg); } }
`;

/** Marks the folder that dropped files go to, whichever element shows it at the moment. */
export const pierreTreeDropCss = (folder: string) => `
  :host-context([data-file-dropping]) button[data-type='item'][data-item-path="${CSS.escape(folder)}"] {
    outline: 1px solid var(--ring);
    outline-offset: -1px;
    background: color-mix(in srgb, var(--primary) 12%, transparent);
  }
`;

/** Host styles that keep a Pierre tree on the active color scheme and foreground. */
export function pierreTreeStyle(colorScheme: "light" | "dark"): CSSProperties {
  return {
    colorScheme,
    ["--trees-fg-override" as string]: "var(--contrast-foreground)",
  };
}
