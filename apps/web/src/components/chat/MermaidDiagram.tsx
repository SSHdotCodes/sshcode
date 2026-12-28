import DOMPurify from "dompurify";
import type { Mermaid } from "mermaid";
import { use, useState } from "react";

import { Button } from "../ui/button";

type MermaidRenderResult =
  | { readonly status: "rendered"; readonly svg: string }
  | { readonly status: "error"; readonly message: string; readonly retryable: boolean };

let mermaidModulePromise: Promise<Mermaid> | null = null;
let renderQueue: Promise<unknown> = Promise.resolve();
let nextDiagramId = 0;
const MAX_CACHED_RENDERS = 64;
// Keyed by the full source so distinct diagrams never share an entry. Pending
// renders are never evicted, because use() must get the same promise on retry.
const renderCache = new Map<string, Promise<MermaidRenderResult>>();
const settledRenders = new WeakSet<Promise<MermaidRenderResult>>();

// Mermaid is ~1MB, so it only loads once a diagram is actually shown.
function loadMermaid(): Promise<Mermaid> {
  mermaidModulePromise ??= import("mermaid")
    .then((module) => module.default)
    .catch((error: unknown) => {
      mermaidModulePromise = null;
      throw error;
    });
  return mermaidModulePromise;
}

const CSS_COMMENTS = /\/\*[\s\S]*?\*\//g;
const CSS_HEX_ESCAPE = /\\([0-9a-fA-F]{1,6})[\t\r\n\f ]?/g;
const CSS_CHAR_ESCAPE = /\\([\s\S])/g;
const CSS_AT_IMPORT = /@import\b[^;{}]*(?:;|$)/gi;
// Only values that stay inside the diagram: `var()` or a vendor word could still mean "fixed".
const CSS_OUTSIDE_POSITION =
  /(^|[^\w-])position\s*:(?!\s*(?:static|relative|absolute)\s*(?:!\s*important\s*)?(?:[;}]|$))[^;{}]*/gi;
const CSS_FUNCTION_CALL =
  /(^|[^a-z0-9_-])(url|image-set|-webkit-image-set|cross-fade|-webkit-cross-fade|src|expression)\s*\(/gi;
const LOCAL_FRAGMENT_URL = /^(?:#[^'"()\s\\]+|'#[^'"()\s\\]+'|"#[^'"()\s\\]+")$/;

function decodeCssEscapes(css: string): string {
  return css
    .replace(CSS_HEX_ESCAPE, (_match, hex: string) => {
      const codePoint = Number.parseInt(hex, 16);
      if (codePoint === 0 || codePoint > 0x10ffff || (codePoint >= 0xd800 && codePoint <= 0xdfff)) {
        return "\ufffd";
      }
      return String.fromCodePoint(codePoint);
    })
    .replace(CSS_CHAR_ESCAPE, "$1")
    .replaceAll("\\", "");
}

function stripRemoteCssFunctions(css: string): string {
  let output = "";
  let cursor = 0;
  CSS_FUNCTION_CALL.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = CSS_FUNCTION_CALL.exec(css)) !== null) {
    const prefix = match[1] ?? "";
    const name = (match[2] ?? "").toLowerCase();
    const callStart = match.index + prefix.length;
    let index = CSS_FUNCTION_CALL.lastIndex;
    let depth = 1;
    let quote: string | null = null;
    while (index < css.length && depth > 0) {
      const ch = css[index];
      if (quote) {
        if (ch === quote) quote = null;
      } else if (ch === "'" || ch === '"') {
        quote = ch;
      } else if (ch === "(") {
        depth += 1;
      } else if (ch === ")") {
        depth -= 1;
      }
      index += 1;
    }
    const inner = css.slice(CSS_FUNCTION_CALL.lastIndex, depth === 0 ? index - 1 : index).trim();
    output += css.slice(cursor, callStart);
    if (name === "url" && depth === 0 && LOCAL_FRAGMENT_URL.test(inner)) {
      output += css.slice(callStart, index);
    } else {
      output += "none";
    }
    cursor = index;
    CSS_FUNCTION_CALL.lastIndex = index;
  }
  return output + css.slice(cursor);
}

/** Strips remote resource loads, escape tricks, `@import`, and fixed overlays from diagram CSS. */
export function sanitizeMermaidCss(css: string): string {
  let rules = decodeCssEscapes(css.replace(CSS_COMMENTS, ""));
  // Taking one import out can join the words around it into another.
  for (let before = ""; before !== rules;) {
    before = rules;
    rules = rules.replace(CSS_AT_IMPORT, "");
  }
  return stripRemoteCssFunctions(rules).replace(CSS_OUTSIDE_POSITION, "$1position: static");
}

let purifier: ReturnType<typeof DOMPurify> | null = null;

// Diagrams can come from untrusted PR descriptions, so strip anything that can
// navigate, run script, or fetch remote content on top of Mermaid's own strict
// sanitization. CSS keeps only local url(#id) references; label text is untouched.
export function sanitizeMermaidSvg(svg: string): string {
  if (!purifier) {
    purifier = DOMPurify(window);
    purifier.addHook("uponSanitizeElement", (node, data) => {
      if (data.tagName === "style" && node.textContent) {
        node.textContent = sanitizeMermaidCss(node.textContent);
      }
    });
    purifier.addHook("uponSanitizeAttribute", (_node, data) => {
      if (data.attrName === "style") data.attrValue = sanitizeMermaidCss(data.attrValue);
    });
  }
  return purifier.sanitize(svg, {
    ADD_TAGS: ["foreignObject"],
    HTML_INTEGRATION_POINTS: { foreignobject: true },
    FORBID_ATTR: ["href", "xlink:href", "src", "srcset"],
    FORBID_TAGS: [
      "a",
      "img",
      "image",
      "script",
      "iframe",
      "object",
      "embed",
      "form",
      "input",
      "button",
      "textarea",
      "select",
      "base",
      "meta",
      "link",
    ],
    USE_PROFILES: { svg: true, svgFilters: true, html: true },
  });
}

// Mermaid also lazy-loads diagram chunks inside render(); losing the network
// there is worth a retry, unlike a syntax error.
const CHUNK_LOAD_ERROR = /dynamically imported module|importing a module script|failed to fetch/i;

async function renderMermaid(
  source: string,
  theme: "light" | "dark",
): Promise<MermaidRenderResult> {
  const id = `mermaid-diagram-${nextDiagramId++}`;
  let mermaid: Mermaid;
  try {
    mermaid = await loadMermaid();
  } catch {
    return { status: "error", message: "Mermaid failed to load.", retryable: true };
  }
  try {
    // initialize() mutates global config, so renders run one at a time.
    mermaid.initialize({
      startOnLoad: false,
      securityLevel: "strict",
      suppressErrorRendering: true,
      // HTML labels, font properties, and theme CSS are mounted while Mermaid lays
      // the diagram out, before sanitizing, so diagram directives must not set them.
      secure: [
        "secure",
        "securityLevel",
        "startOnLoad",
        "maxTextSize",
        "suppressErrorRendering",
        "maxEdges",
        "htmlLabels",
        "themeCSS",
        "fontFamily",
        "fontSize",
      ],
      htmlLabels: false,
      flowchart: { htmlLabels: false },
      theme: theme === "dark" ? "dark" : "default",
      fontFamily: getComputedStyle(document.body).fontFamily,
    });
    const { svg } = await mermaid.render(id, source);
    return { status: "rendered", svg: sanitizeMermaidSvg(svg) };
  } catch (error) {
    const message = error instanceof Error ? error.message : "The diagram could not be rendered.";
    return { status: "error", message, retryable: CHUNK_LOAD_ERROR.test(message) };
  } finally {
    document.getElementById(`d${id}`)?.remove();
  }
}

function evictSettledRenders() {
  for (const [key, result] of renderCache) {
    if (renderCache.size <= MAX_CACHED_RENDERS) return;
    if (settledRenders.has(result)) renderCache.delete(key);
  }
}

function mermaidRenderKey(source: string, theme: "light" | "dark") {
  return `${theme}\n${source}`;
}

function mermaidRenderPromise(source: string, theme: "light" | "dark") {
  const key = mermaidRenderKey(source, theme);
  const cached = renderCache.get(key);
  if (cached) {
    renderCache.delete(key);
    renderCache.set(key, cached);
    return cached;
  }
  const result = renderQueue.then(() => renderMermaid(source, theme));
  renderQueue = result;
  void result.then(() => {
    settledRenders.add(result);
    evictSettledRenders();
  });
  renderCache.set(key, result);
  evictSettledRenders();
  return result;
}

let expandedImageUrl: string | null = null;

/**
 * Converts a rendered diagram into a standalone image with fixed size and background.
 * A blob URL, unlike a data URL, passes the desktop connect-src policy that media
 * save and copy actions fetch through. Only one diagram is expanded at a time, so
 * the previous URL is released.
 */
function mermaidImageUrl(svg: string): string {
  const svgDocument = new DOMParser().parseFromString(svg, "image/svg+xml");
  const element = svgDocument.documentElement;
  const viewBox = element.getAttribute("viewBox")?.trim().split(/\s+/).map(Number);
  if (viewBox?.length === 4 && viewBox.every(Number.isFinite)) {
    element.setAttribute("width", String(viewBox[2]));
    element.setAttribute("height", String(viewBox[3]));
  }
  element.setAttribute("xmlns", "http://www.w3.org/2000/svg");
  element.style.maxWidth = "none";
  element.style.backgroundColor = getComputedStyle(document.body).backgroundColor;
  if (expandedImageUrl) URL.revokeObjectURL(expandedImageUrl);
  expandedImageUrl = URL.createObjectURL(
    new Blob([new XMLSerializer().serializeToString(element)], { type: "image/svg+xml" }),
  );
  return expandedImageUrl;
}

/** Suspends until the diagram renders; failures show the parser message above the source. */
export function MermaidDiagram({
  source,
  theme,
  onExpand,
}: {
  source: string;
  theme: "light" | "dark";
  onExpand: (imageUrl: string) => void;
}) {
  const [, setAttempt] = useState(0);
  const result = use(mermaidRenderPromise(source.trim(), theme));

  if (result.status === "error") {
    return (
      <div>
        <div className="flex items-center justify-between gap-2">
          <p className="m-0 text-xs text-destructive">Could not render diagram: {result.message}</p>
          {result.retryable ? (
            <Button
              type="button"
              variant="ghost"
              size="xs"
              onClick={() => {
                renderCache.delete(mermaidRenderKey(source.trim(), theme));
                setAttempt((attempt) => attempt + 1);
              }}
            >
              Try again
            </Button>
          ) : null}
        </div>
        {/* Find matches the source through the hidden copy beside the diagram. */}
        <pre
          data-thread-find-ignore
          className="mt-2 mb-0 overflow-auto font-mono text-xs whitespace-pre-wrap"
        >
          {source}
        </pre>
      </div>
    );
  }

  return (
    <div className="overflow-x-auto">
      <button
        type="button"
        aria-label="Expand diagram"
        className="flex w-full cursor-zoom-in justify-center rounded-md focus-visible:outline-2 focus-visible:outline-ring [&_svg]:h-auto [&_svg]:max-w-full"
        onClick={() => onExpand(mermaidImageUrl(result.svg))}
        dangerouslySetInnerHTML={{ __html: result.svg }}
      />
    </div>
  );
}
