import type { Element, Nodes, Root } from "hast";
import { toJsxRuntime, type Components } from "hast-util-to-jsx-runtime";
import { urlAttributes } from "html-url-attributes";
import type { ReactElement } from "react";
import { Fragment, jsx, jsxs } from "react/jsx-runtime";
import remarkParse from "remark-parse";
import remarkRehype from "remark-rehype";
import { type PluggableList, unified } from "unified";
import { VFile } from "vfile";

import { LRUCache } from "../../lib/lruCache";

export type MarkdownUrlTransform = (url: string, key: string, node: Element) => string;

interface MarkdownRendererOptions {
  readonly remarkPlugins: PluggableList;
  readonly rehypePlugins: PluggableList;
  readonly components: Partial<Components>;
  readonly urlTransform: MarkdownUrlTransform;
}

// Elements are immutable, so a remount (a thread switch, a row scrolled back into view)
// reuses one instead of parsing again. Parsing is most of the cost of rendering markdown.
// A typical element and its hast hold about 20 bytes per source character.
const CACHE_BYTES = 10_000_000;
const ENTRY_BYTES = 4_000;
const MARKUP_BYTES_PER_CHAR = 20;
const LARGE_FENCE_CHARS = CACHE_BYTES / 4 / MARKUP_BYTES_PER_CHAR;
const rendered = new LRUCache<ReactElement>(CACHE_BYTES / ENTRY_BYTES, CACHE_BYTES);
const markdownUrlAttributes = Object.entries(urlAttributes);
let nextRendererId = 0;

// A long fence is one literal in this tree. Its coloured tokens live in the
// highlighter's own cache. Count the source key and the literal at two bytes
// per character each, so revisiting a page of code can skip the parser too.
const literalLengths = new WeakMap<ReactElement, number>();

function remember(key: string, element: ReactElement) {
  const literal = literalLengths.get(element) ?? 0;
  const markupBytes = ENTRY_BYTES + MARKUP_BYTES_PER_CHAR * (key.length - literal);
  const bytes = markupBytes + 4 * literal;
  // Keep the quarter-cache limit for markup and leave at least half the
  // cache for other messages even when a single fence dominates the reply.
  if (markupBytes > CACHE_BYTES / 4 || bytes > CACHE_BYTES / 2) return;
  rendered.set(key, element, bytes);
}

/** Renders markdown as react-markdown does, with one processor per plugin set. */
export function createMarkdownRenderer({
  remarkPlugins,
  rehypePlugins,
  components,
  urlTransform,
}: MarkdownRendererOptions) {
  const processor = unified()
    .use(remarkParse)
    .use(remarkPlugins)
    .use(remarkRehype, { allowDangerousHtml: true })
    .use(rehypePlugins)
    .freeze();
  const keyPrefix = `${nextRendererId++}\u0000`;

  // Literal raw HTML that survived the rehype plugins, and URL attributes, as react-markdown treats them.
  const prepare = (node: Nodes) => {
    if (!("children" in node)) return;
    node.children.forEach((child, index) => {
      if (child.type === "raw") {
        node.children[index] = { type: "text", value: child.value };
        return;
      }
      if (child.type === "element") {
        for (const [key, tags] of markdownUrlAttributes) {
          if (
            Object.hasOwn(child.properties, key) &&
            (tags === null || tags.includes(child.tagName))
          ) {
            child.properties[key] = urlTransform(String(child.properties[key] || ""), key, child);
          }
        }
      }
      prepare(child);
    });
  };

  const parse = (text: string) => {
    const file = new VFile(text);
    const tree = processor.runSync(processor.parse(file), file) as Root;
    prepare(tree);
    return tree;
  };

  const element = (tree: Root) =>
    toJsxRuntime(tree, {
      Fragment,
      components,
      ignoreInvalidStyle: true,
      jsx,
      jsxs,
      passKeys: true,
      passNode: true,
    });

  const render = (text: string): ReactElement => {
    const cached = rendered.get(keyPrefix + text);
    if (cached) return cached;
    const tree = parse(text);
    const result = element(tree);
    if (text.length >= LARGE_FENCE_CHARS) {
      for (const node of tree.children) {
        if (node.type !== "element" || node.tagName !== "pre") continue;
        const code = node.children[0];
        if (code?.type !== "element" || code.tagName !== "code") continue;
        const literal = code.children[0];
        if (literal?.type === "text" && literal.value.length >= LARGE_FENCE_CHARS) {
          literalLengths.set(result, Math.min(text.length, literal.value.length));
          break;
        }
      }
    }
    return result;
  };
  const bodyKey = (text: string) => "body:" + keyPrefix + text;

  return Object.assign(render, {
    tableSection(text: string, first: boolean, cacheHead = false) {
      const key = first ? "head:" + keyPrefix + text : bodyKey(text);
      const cached = rendered.get(key);
      if (cached) return cached;
      const tree = parse(text);
      const nodes = tree.children.filter((child) => child.type !== "text" || child.value.trim());
      const table = nodes[0];
      if (nodes.length !== 1 || table?.type !== "element" || table.tagName !== "table") return null;
      const children = table.children.filter(
        (child) =>
          child.type === "element" &&
          (child.tagName === "tbody" || (first && child.tagName === "thead")),
      );
      const rows = element({ type: "root", children });
      if (first && cacheHead) remember(key, rows);
      return rows;
    },
    remember(text: string, element: ReactElement, body = false) {
      const key = body ? bodyKey(text) : keyPrefix + text;
      if (!rendered.get(key)) remember(key, element);
    },
  });
}
