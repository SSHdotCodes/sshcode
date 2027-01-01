import type { Processor } from "unified";
import { isWindowsAbsolutePath, endsInWindowsDrivePath } from "./path.ts";
import type { PluggableList } from "unified";
import rehypeRaw from "rehype-raw";
import rehypeSanitize, { defaultSchema } from "rehype-sanitize";
import remarkBreaks from "remark-breaks";
import remarkGfm from "remark-gfm";
import { remarkGithubAlerts } from "./markdownGithubAlerts.ts";
import { remarkNormalizeListItemIndentation } from "./markdownListIndentation.ts";
import {
  CODEX_ARTIFACT_TEMPLATE_HAST_PROPERTIES,
  remarkCodexDirectives,
} from "./codexMarkdownDirectives.ts";
import {
  bareUrlLength,
  findFileLocations,
  inlineCodeUrlHref,
  isFileNameWithLineHref,
  isWindowsDrivePathHref,
  spacedFileHref,
} from "./markdownLinks.ts";
import { MODEL_LINK_PROTOCOL } from "./modelLinks.ts";
import { placeholderFragments } from "./placeholderTags.ts";
import { THREAD_LINK_PROTOCOL } from "./threadLinks.ts";

type MarkdownImageHastNode = {
  type?: string;
  value?: string;
  tagName?: string;
  properties?: Record<string, unknown>;
  children?: MarkdownImageHastNode[];
};

function meaningfulHastChildren(node: MarkdownImageHastNode): MarkdownImageHastNode[] {
  return (node.children ?? []).filter(
    (child) => !(child.type === "text" && (child as { value?: string }).value?.trim() === ""),
  );
}

/**
 * An image that is the only content of its block (optionally wrapped in a
 * link) is almost always a screenshot or figure, so it gets a reserved slot
 * while it loads. Images mixed with text or other images — badge rows, icons
 * in a sentence — stay inline at their natural size, since a placeholder taller
 * than the image would move the page more than the image itself does.
 */
/** Containers whose sole child image reads as a figure rather than part of a sentence. */
const STANDALONE_IMAGE_BLOCKS = new Set([
  "p",
  "div",
  "li",
  "td",
  "th",
  "figure",
  "center",
  "blockquote",
]);

function soleImageDescendant(node: MarkdownImageHastNode): MarkdownImageHastNode | undefined {
  const children = meaningfulHastChildren(node);
  if (children.length !== 1) return undefined;
  const only = children[0];
  if (only?.type !== "element") return undefined;
  if (only.tagName === "img") return only;
  // A link, emphasis, or similar inline wrapper around the image still counts
  // as long as nothing else shares the block.
  return only.tagName === "a" || only.tagName === "strong" || only.tagName === "em"
    ? soleImageDescendant(only)
    : undefined;
}

function markStandaloneImages(node: MarkdownImageHastNode) {
  // A raw `<img>` on its own line reaches the root without a paragraph.
  if (node.type === "root" || (node.tagName && STANDALONE_IMAGE_BLOCKS.has(node.tagName))) {
    const image = soleImageDescendant(node);
    if (image) image.properties = { ...image.properties, dataStandalone: true };
  }
  node.children?.forEach((child) => {
    if (child.type === "element") markStandaloneImages(child);
  });
}

type RawParser = ReturnType<typeof rehypeRaw>;
type HastRoot = Parameters<RawParser>[0];
type VFile = Parameters<RawParser>[1];

// Run after sanitizing. A location gets the inline code renderer, but keeps
// its literal source for copying and can never create a link inside a link.
export function rehypeFileLocations() {
  type Parent = HastRoot | Extract<HastRoot["children"][number], { type: "element" }>;
  const visit = (parent: Parent, inTable = false) => {
    for (let i = parent.children.length - 1; i >= 0; i--) {
      const node = parent.children[i]!;
      if (node.type === "element") {
        if (!["code", "pre", "a", "kbd", "script", "style"].includes(node.tagName))
          visit(node, inTable || node.tagName === "table");
        continue;
      }
      if (node.type !== "text") continue;
      // The parser already split the cells and removed the backslashes from literal pipes.
      const locations = findFileLocations(node.value, inTable);
      if (!locations.length) continue;
      const parts: Parent["children"] = [];
      let cursor = 0;
      for (const { start, end, path } of locations) {
        if (cursor < start) parts.push({ type: "text", value: node.value.slice(cursor, start) });
        parts.push({
          type: "element",
          tagName: "code",
          properties: { dataFileLocation: "" },
          children: [{ type: "text", value: path }],
          ...(end === node.value.length && node.position ? { position: node.position } : {}),
        });
        cursor = end;
      }
      if (cursor < node.value.length) parts.push({ type: "text", value: node.value.slice(cursor) });
      parent.children.splice(i, 1, ...parts);
    }
  };
  return (tree: HastRoot, file: VFile) => {
    const source = String(file.value);
    if (source.includes("/") && source.includes(":")) visit(tree);
  };
}

function rawNodes(tree: MarkdownImageHastNode) {
  const nodes: Array<Record<"node" | "parent", MarkdownImageHastNode>> = [];
  const collect = (parent: MarkdownImageHastNode) => {
    for (const node of parent.children ?? []) {
      if (node.type === "raw") nodes.push({ node, parent });
      else collect(node);
    }
  };
  collect(tree);
  return nodes;
}

function showAsText({ node, parent }: Record<"node" | "parent", MarkdownImageHastNode>) {
  if (parent.type === "root") {
    node.children = [{ type: "text", value: node.value ?? "" }];
    Object.assign(node, { type: "element", tagName: "p", properties: {}, value: undefined });
  } else node.type = "text";
}

/**
 * Agents write placeholders, types and tag names without backticks: `<your-key>`, `Promise<T>`,
 * "the <script> tag". As HTML they would vanish, and some would take the rest of the message with
 * them or format it, so one that no other tag opens or closes stays text.
 */
function rehypePreservePlaceholderTags() {
  return (tree: MarkdownImageHastNode) => {
    const nodes = rawNodes(tree);
    const placeholders = placeholderFragments(
      nodes.map(({ node, parent }) => ({ value: node.value ?? "", parent })),
    );
    for (const [index, node] of nodes.entries()) if (placeholders.has(index)) showAsText(node);
  };
}

const INTERNAL_HAST_PROPERTIES: ReadonlyArray<string> = [
  ...CODEX_ARTIFACT_TEMPLATE_HAST_PROPERTIES,
  "dataAlert",
  "dataPullRequestAutolink",
  "dataCodeMeta",
  "dataInlineCode",
  "dataLocalSrc",
  "dataMarkdownTitle",
  "dataStandalone",
];

const INTERNAL_HAST_TOKEN_PROPERTY = "dataT3Internal";

function stripInternalHastProperties(node: MarkdownImageHastNode): Record<string, unknown> | null {
  const properties = node.properties;
  if (!properties) return null;
  let extracted: Record<string, unknown> | null = null;
  for (const key of INTERNAL_HAST_PROPERTIES) {
    if (Object.hasOwn(properties, key) && properties[key] !== undefined) {
      extracted ??= {};
      extracted[key] = properties[key];
      delete properties[key];
    }
  }
  return extracted;
}

let fallbackInternalTokenCounter = 0;

function createInternalTokenPrefix(raw: ReadonlyArray<{ readonly node: MarkdownImageHastNode }>) {
  const bytes = new Uint8Array(12);
  if (typeof globalThis.crypto?.getRandomValues === "function") {
    globalThis.crypto.getRandomValues(bytes);
    return `t3i_${Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("")}_`;
  }
  let candidate = `t3i_${++fallbackInternalTokenCounter}_`;
  while (raw.some(({ node }) => (node.value ?? "").includes(candidate))) {
    candidate = `t3i_${++fallbackInternalTokenCounter}_`;
  }
  return candidate;
}

/**
 * HTML its parser fails on, such as a template inside an SVG, is shown as written. The error would
 * take the whole chat off the screen.
 *
 * Internal HAST attributes set by remark plugins are stashed across `rehypeRaw` under a
 * per-invocation random token and stripped from all parsed elements afterward so raw HTML
 * cannot forge app-internal widgets or attributes.
 */
function rehypeRawOrText() {
  const parse = rehypeRaw();
  return (tree: HastRoot, file: VFile) => {
    const raw = rawNodes(tree as MarkdownImageHastNode);
    if (raw.length === 0) return tree;

    const tokenPrefix = createInternalTokenPrefix(raw);
    const stashed = new Map<
      string,
      { readonly tagName: string; readonly properties: Record<string, unknown> }
    >();
    let nextId = 0;

    const stash = (node: MarkdownImageHastNode) => {
      if (node.type === "element" && node.tagName && node.properties) {
        const extracted = stripInternalHastProperties(node);
        delete node.properties[INTERNAL_HAST_TOKEN_PROPERTY];
        if (extracted !== null) {
          const token = `${tokenPrefix}${nextId++}`;
          stashed.set(token, { tagName: node.tagName, properties: extracted });
          node.properties[INTERNAL_HAST_TOKEN_PROPERTY] = token;
        }
      }
      node.children?.forEach(stash);
    };

    const restore = (node: MarkdownImageHastNode) => {
      if (node.type === "element" && node.properties) {
        stripInternalHastProperties(node);
        const token = node.properties[INTERNAL_HAST_TOKEN_PROPERTY];
        delete node.properties[INTERNAL_HAST_TOKEN_PROPERTY];
        if (typeof token === "string" && token.startsWith(tokenPrefix)) {
          const entry = stashed.get(token);
          if (entry && entry.tagName === node.tagName) {
            Object.assign(node.properties, entry.properties);
            stashed.delete(token);
          }
        }
      }
      node.children?.forEach(restore);
    };

    stash(tree as MarkdownImageHastNode);
    try {
      const parsed = parse(tree, file);
      restore(parsed as MarkdownImageHastNode);
      return parsed;
    } catch {
      rawNodes(tree as MarkdownImageHastNode).forEach(showAsText);
      restore(tree as MarkdownImageHastNode);
      return tree;
    }
  };
}

/** Carries authored image source metadata through the sanitizer to the image renderer. */
function rehypePreserveImageSourceMeta() {
  return (tree: MarkdownImageHastNode) => {
    const visit = (node: MarkdownImageHastNode) => {
      const src = node.properties?.src;
      const title = node.properties?.title;
      if (node.type === "element" && node.tagName === "img") {
        const nextProperties = { ...node.properties };
        delete nextProperties.dataLocalSrc;
        delete nextProperties.dataMarkdownTitle;
        delete nextProperties.dataStandalone;
        node.properties = {
          ...nextProperties,
          ...(typeof src === "string" && isWindowsDrivePathHref(src) ? { dataLocalSrc: src } : {}),
          ...(typeof title === "string" ? { dataMarkdownTitle: title } : {}),
        };
      }
      node.children?.forEach(visit);
    };

    visit(tree);
    markStandaloneImages(tree);
  };
}

const CHAT_MARKDOWN_SANITIZE_SCHEMA = {
  ...defaultSchema,
  attributes: {
    ...defaultSchema.attributes,
    "*": (defaultSchema.attributes?.["*"] ?? []).filter((attribute) => attribute !== "title"),
    code: [
      ["className", /^language-./, "math-inline", "math-display"],
      "dataCodeMeta",
      "dataInlineCode",
    ],
    blockquote: [...(defaultSchema.attributes?.blockquote ?? []), "dataAlert"],
    div: [...(defaultSchema.attributes?.div ?? []), ...CODEX_ARTIFACT_TEMPLATE_HAST_PROPERTIES],
    a: [...(defaultSchema.attributes?.a ?? []), "dataPullRequestAutolink"],
    img: [
      ...(defaultSchema.attributes?.img ?? []),
      "dataLocalSrc",
      "dataMarkdownTitle",
      "dataStandalone",
    ],
  },
  protocols: {
    ...defaultSchema.protocols,
    href: [
      ...(defaultSchema.protocols?.href ?? []),
      "file",
      "sandbox",
      "t3-citation",
      "t3-context",
      THREAD_LINK_PROTOCOL,
      MODEL_LINK_PROTOCOL,
    ],
    src: [...(defaultSchema.protocols?.src ?? []), "file", "sandbox", "t3-context"],
  },
} satisfies Parameters<typeof rehypeSanitize>[0];

interface AttentionToken {
  _open?: boolean;
  _close?: boolean;
}
type AttentionState = (code: number | null) => AttentionState | undefined;
interface AttentionContext {
  readonly previous: number | null;
  readonly events: ReadonlyArray<readonly [string, AttentionToken, unknown]>;
  readonly parser: { readonly constructs: { readonly text: Record<string, unknown> } };
}
interface AttentionConstruct {
  readonly name?: string;
  readonly tokenize: (
    this: AttentionContext,
    effects: unknown,
    ok: AttentionState,
    nok: AttentionState,
  ) => AttentionState;
  readonly resolveAll?: (events: unknown[], context: AttentionContext) => unknown[];
}

const ASTERISK = 42;
const CJK_LETTER =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Bopomofo}ー]/u;
// Line endings have negative codes and the end of the text is null.
const isCjkLetter = (code: number | null) =>
  code !== null && code > 0 && CJK_LETTER.test(String.fromCodePoint(code));
const isSpace = (code: number | null) =>
  code === null || code < 0 || /\s/.test(String.fromCodePoint(code));

const cjkEmphasis: AttentionConstruct = {
  name: "cjkEmphasis",
  tokenize(effects, ok, nok) {
    const attention = commonAttention(this);
    const before = this.previous;
    return attention.tokenize.call(
      this,
      effects,
      (after) => {
        const mark = this.events.at(-1)?.[1];
        // Beside such a letter, punctuation inside the marks does not decide.
        if (mark && isCjkLetter(before) && !isSpace(after)) mark._open = true;
        if (mark && isCjkLetter(after) && !isSpace(before)) mark._close = true;
        return ok(after);
      },
      nok,
    );
  },
  resolveAll: (events, context) => commonAttention(context).resolveAll?.(events, context) ?? events,
};

function commonAttention(context: AttentionContext): AttentionConstruct {
  return [context.parser.constructs.text[ASTERISK]]
    .flat()
    .find(
      (construct) => (construct as AttentionConstruct).name === "attention",
    ) as AttentionConstruct;
}

/**
 * CommonMark expects a space around bold text that starts or ends with punctuation, but Chinese,
 * Japanese and Korean do not write spaces: `**「重要」**です` would keep its asterisks.
 */
export function remarkCjkEmphasis(this: Processor) {
  const data = this.data() as { micromarkExtensions?: unknown[] };
  (data.micromarkExtensions ??= []).push({ text: { [ASTERISK]: cjkEmphasis } });
}

/** A reply like "1." or "#" would render as an empty block. Keep actual Markdown intact. */
export function withLiteralBareMarkers(text: string) {
  if (/[^\d.)#+*> \t\r\n-]/.test(text)) return text;
  for (const line of text.split(/\r\n?|\n/)) {
    if (!/^(?: {0,3}(?:[-+*]|>+|#{1,6}|\d{1,9}[.)]))?[ \t]*$/.test(line)) return text;
  }
  return text.replace(/[-+*>#.)]+/g, "\\$&");
}

const WRITTEN_LIST_NUMBER = /[ \t]*(\d{1,9})[.)]/y;

/**
 * Markdown numbers a list from its first item on, so answers to questions 3 and 5 would show as
 * 3 and 4. This keeps every number as it was typed. For what people write: agents often number
 * all items `1.` and leave the counting to the reader. Goes before the other plugins, while
 * positions still point into the text.
 */
export function remarkKeepListNumbers() {
  return (tree: MarkdownAstNode, file: { toString(): string }) => {
    const source = String(file);
    const visit = (node: MarkdownAstNode) => {
      if (node.type === "list" && node.ordered) {
        let expected = node.start ?? 1;
        for (const item of node.children ?? []) {
          const at = (item.position as { start?: { offset?: number } } | undefined)?.start?.offset;
          WRITTEN_LIST_NUMBER.lastIndex = at ?? 0;
          const digits = at === undefined ? undefined : WRITTEN_LIST_NUMBER.exec(source)?.[1];
          const value = digits === undefined ? expected : Number(digits);
          if (value !== expected) {
            item.data = {
              ...item.data,
              hProperties: { ...item.data?.hProperties, value: String(value) },
            };
          }
          expected = value + 1;
        }
      }
      node.children?.forEach(visit);
    };
    visit(tree);
  };
}

const BARE_URL_START = /https?:\/\/|www\./i;

/** GFM trimmed the end of the whole run. An earlier address may have punctuation of its own. */
function bareAddress(text: string): string {
  const cut = bareUrlLength(text);
  if (cut === text.length) return text;
  const address = text.slice(0, cut).replace(/[.,;:!?'"*_~]+$/, "");
  if (!address.endsWith(")")) return address;
  let extra = address.split(")").length - address.split("(").length;
  let end = address.length;
  while (extra-- > 0 && address[end - 1] === ")") end--;
  return address.slice(0, end);
}

/** A pasted list with no spaces can put thousands of addresses in one GFM link. */
function splitBareUrl(text: string): MarkdownAstNode[] {
  const parts: MarkdownAstNode[] = [];
  let rest = text;
  while (rest) {
    const start = rest.search(BARE_URL_START);
    if (start < 0) break;
    const address = bareAddress(rest.slice(start));
    if (!/^(?:https?:\/\/|www\.)[^/?#]/i.test(address)) break;
    if (start > 0) parts.push({ type: "text", value: rest.slice(0, start) });
    parts.push({
      type: "link",
      url: /^www\./i.test(address) ? `http://${address}` : address,
      children: [{ type: "text", value: address }],
    });
    rest = rest.slice(start + address.length);
  }
  if (rest) parts.push({ type: "text", value: rest });
  return parts;
}

/**
 * GFM ends a bare address only at a space, so „https://e.com“ or 见https://e.com/a。 would open a
 * page that does not exist. Links written as `[text](address)` or `<address>` stay as they are.
 */
function remarkEndBareUrls() {
  return (tree: MarkdownAstNode) => {
    const visit = (node: MarkdownAstNode) => {
      if (!node.children) return;
      node.children = node.children.flatMap((child): MarkdownAstNode[] => {
        const text = child.type === "link" ? child.children?.[0]?.value : undefined;
        if (typeof text !== "string" || (child.url !== text && child.url !== `http://${text}`)) {
          visit(child);
          return [child];
        }
        const position = child.position as
          | { start: { offset: number }; end: { offset: number } }
          | undefined;
        const written = position ? position.end.offset - position.start.offset : text.length;
        if (written !== text.length) return [child];
        const parts = splitBareUrl(text);
        return parts.length === 1 ? [child] : parts;
      });
    };
    visit(tree);
  };
}

interface MarkdownPoint {
  line: number;
  column: number;
  offset: number;
}

/** Where a character of a text node is in the source. Undefined when it is written with escapes. */
function pointInText(node: MarkdownAstNode, index: number): MarkdownPoint | undefined {
  const value = node.value as string;
  const position = node.position as { start: MarkdownPoint; end: MarkdownPoint } | undefined;
  if (!position || position.end.offset - position.start.offset !== value.length) return undefined;
  const { line, column, offset } = position.start;
  const before = value.slice(0, index);
  const lineStart = before.lastIndexOf("\n") + 1;
  return {
    line: line + before.split("\n").length - 1,
    column: lineStart === 0 ? column + index : index - lineStart + 1,
    offset: offset + index,
  };
}

/** A part of a text node, or nothing. */
function sliceText(node: MarkdownAstNode, from: number, to: number): MarkdownAstNode[] {
  if (from >= to) return [];
  const start = pointInText(node, from);
  const end = pointInText(node, to);
  return [
    {
      type: "text",
      value: (node.value as string).slice(from, to),
      ...(start && end ? { position: { start, end } } : {}),
    },
  ];
}

/** Links and pictures whose path has spaces, which CommonMark leaves as text (see `spacedFileHref`). */
function linkSpacedFiles(children: readonly MarkdownAstNode[]): MarkdownAstNode[] {
  const result: MarkdownAstNode[] = [];
  /** Each `[` that is still open. `at` is where the piece of `node` that starts at `from` goes. */
  const openers: {
    mark: string;
    node: MarkdownAstNode;
    index: number;
    from: number;
    at: number;
  }[] = [];
  for (const child of children) {
    if (child.type !== "text" || typeof child.value !== "string") {
      result.push(child);
      // A link holds no other link.
      if (child.type === "link" || child.type === "linkReference") openers.length = 0;
      continue;
    }
    const { value } = child;
    let from = 0;
    for (const { 0: mark, index } of value.matchAll(/!?\[|\]/g)) {
      if (index < from) continue;
      if (mark !== "]") {
        openers.push({ mark, node: child, index, from, at: result.length });
        continue;
      }
      const opener = openers.pop();
      const spaced = value[index + 1] === "(" ? spacedFileHref(value, index + 2) : null;
      if (!opener || !spaced) continue;
      // A backslash read as an escape is gone, and with it the right path.
      if (isWindowsAbsolutePath(spaced.href) && !pointInText(child, index)) continue;
      const labelStart = opener.index + opener.mark.length;
      const label: MarkdownAstNode[] = [];
      if (opener.at < result.length) {
        const [piece, ...between] = result.splice(opener.at);
        const pieceEnd = opener.from + (piece!.value as string).length;
        label.push(...sliceText(opener.node, labelStart, pieceEnd), ...between);
        label.push(...sliceText(child, from, index));
      } else label.push(...sliceText(child, labelStart, index));
      result.push(...sliceText(opener.node, opener.from, opener.index));
      from = spaced.end + 1;
      const start = pointInText(opener.node, opener.index);
      const end = pointInText(child, from);
      const position = start && end ? { position: { start, end } } : {};
      if (opener.mark === "[") {
        result.push({ type: "link", url: spaced.href, children: label, ...position });
        openers.length = 0;
      } else result.push({ type: "image", url: spaced.href, alt: plainText(label), ...position });
    }
    result.push(...(from === 0 ? [child] : sliceText(child, from, value.length)));
  }
  return result;
}

const plainText = (nodes: readonly MarkdownAstNode[]): string =>
  nodes
    .map((node) =>
      node.children ? plainText(node.children) : typeof node.value === "string" ? node.value : "",
    )
    .join("");

function remarkSpacedFileLinks() {
  return (tree: MarkdownAstNode) => {
    const visit = (node: MarkdownAstNode) => {
      if (!node.children || node.type === "link" || node.type === "linkReference") return;
      node.children.forEach(visit);
      const mayLink = node.children.some(
        (child) => child.type === "text" && String(child.value).includes("]("),
      );
      if (mayLink) node.children = linkSpacedFiles(node.children);
    };
    visit(tree);
  };
}

export const CHAT_MARKDOWN_REMARK_PLUGINS: PluggableList = [
  // Chat strikes through only `~~double~~` text, so "~$10" or "~/repo" stays literal.
  [remarkGfm, { singleTilde: false }],
  remarkEndBareUrls,
  remarkSpacedFileLinks,
  remarkCjkEmphasis,
  remarkKeepWindowsPaths,
  remarkGithubAlerts,
  remarkNormalizeListItemIndentation,
  remarkCodexDirectives,
  remarkPreserveCodeMeta,
  remarkNormalizeLinksAndTagInlineCode,
];

export const CHAT_MARKDOWN_REMARK_PLUGINS_WITH_BREAKS: PluggableList = [
  [remarkGfm, { singleTilde: false }],
  remarkEndBareUrls,
  remarkSpacedFileLinks,
  remarkCjkEmphasis,
  remarkKeepWindowsPaths,
  remarkGithubAlerts,
  remarkNormalizeListItemIndentation,
  remarkCodexDirectives,
  remarkBreaks,
  remarkPreserveCodeMeta,
  remarkNormalizeLinksAndTagInlineCode,
];

export const CHAT_MARKDOWN_REHYPE_PLUGINS: PluggableList = [
  rehypePreservePlaceholderTags,
  rehypeRawOrText,
  rehypePreserveImageSourceMeta,
  [rehypeSanitize, CHAT_MARKDOWN_SANITIZE_SCHEMA],
];

type MarkdownAstNode = {
  type?: string;
  meta?: unknown;
  url?: string;
  value?: unknown;
  alt?: string;
  ordered?: boolean | null;
  start?: number | null;
  position?: unknown;
  data?: {
    hProperties?: Record<string, unknown>;
  };
  children?: MarkdownAstNode[];
};

function remarkPreserveCodeMeta() {
  return (tree: MarkdownAstNode) => {
    const visit = (node: MarkdownAstNode) => {
      if (node.type === "code" && typeof node.meta === "string" && node.meta.trim().length > 0) {
        node.data = {
          ...node.data,
          hProperties: {
            ...node.data?.hProperties,
            dataCodeMeta: node.meta.trim(),
          },
        };
      }
      node.children?.forEach(visit);
    };

    visit(tree);
  };
}

/**
 * Preserve Windows drive links as allowed `file:` URLs before sanitization, and
 * a file named with its line (`package.json:3`) as a path.
 * The same traversal tags inline code while it can still be distinguished
 * from fenced code. Code inside links stays untagged to avoid nested anchors;
 * URL-shaped inline code becomes a link to that address.
 */
function remarkNormalizeLinksAndTagInlineCode() {
  return (tree: MarkdownAstNode) => {
    const visit = (node: MarkdownAstNode, insideLink: boolean) => {
      if ((node.type === "link" || node.type === "definition") && typeof node.url === "string") {
        if (/^[A-Za-z]:[\\/]/.test(node.url))
          node.url = `file:///${node.url.replaceAll("\\", "/")}`;
        else if (isFileNameWithLineHref(node.url)) node.url = `./${node.url}`;
      }
      if (node.type === "inlineCode" && !insideLink) {
        node.data = {
          ...node.data,
          hProperties: {
            ...node.data?.hProperties,
            dataInlineCode: "",
          },
        };
      }
      const childInsideLink = insideLink || node.type === "link" || node.type === "linkReference";
      if (!childInsideLink && node.children) node.children = node.children.map(linkInlineCodeUrl);
      node.children?.forEach((child) => visit(child, childInsideLink));
    };

    visit(tree, false);
  };
}

/** URL-shaped inline code (`x.com/user/status/1`) opens like any other link. */
function linkInlineCodeUrl(node: MarkdownAstNode): MarkdownAstNode {
  if (node.type !== "inlineCode" || typeof node.value !== "string") return node;
  const url = inlineCodeUrlHref(node.value);
  return url === null ? node : { type: "link", url, position: node.position, children: [node] };
}

interface DestinationCompileContext {
  readonly stack: ReadonlyArray<{ readonly type: string; url?: string }>;
  resume(): string;
  sliceSerialize(token: unknown): string;
}

function keepWindowsPathDestination(this: DestinationCompileContext, token: unknown) {
  const decoded = this.resume();
  const authored = this.sliceSerialize(token);
  const node = this.stack.at(-1);
  // Character references still need decoding, so those destinations keep the parsed URL.
  if (node)
    node.url = isWindowsAbsolutePath(authored) && !authored.includes("&") ? authored : decoded;
}

interface EscapeCompileContext {
  readonly stack: ReadonlyArray<{
    readonly type: string;
    children?: Array<{ type: string; value?: string }>;
  }>;
}

function keepWindowsPathEscape(this: EscapeCompileContext) {
  const text = this.stack.at(-1)?.children?.at(-1);
  if (text?.type !== "text" || text.value === undefined) return;
  const before = text.value.slice(0, -1);
  if (endsInWindowsDrivePath(before)) text.value = `${before}\\${text.value.slice(-1)}`;
}

/**
 * CommonMark reads the `\.` in `C:\me\.t3\shot.png` as an escape, even in a link
 * destination. Every backslash in a Windows path is a separator, so link, image, and
 * definition destinations that are Windows paths keep the text as written.
 */
export function remarkKeepWindowsPaths(this: Processor) {
  const data = this.data();
  (data.fromMarkdownExtensions ??= []).push({
    exit: {
      resourceDestinationString: keepWindowsPathDestination,
      definitionDestinationString: keepWindowsPathDestination,
      characterEscape: keepWindowsPathEscape,
    },
  });
}
