import type { Processor } from "unified";
import { isWindowsAbsolutePath } from "./path.ts";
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
import { inlineCodeUrlHref, isWindowsDrivePathHref } from "./markdownLinks.ts";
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

/**
 * HTML its parser fails on, such as a template inside an SVG, is shown as written. The error would
 * take the whole chat off the screen.
 */
function rehypeRawOrText() {
  const parse = rehypeRaw();
  return (tree: HastRoot, file: VFile) => {
    try {
      return parse(tree, file);
    } catch {
      rawNodes(tree as MarkdownImageHastNode).forEach(showAsText);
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
        node.properties = {
          ...node.properties,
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
      "t3-citation",
      "t3-context",
      THREAD_LINK_PROTOCOL,
      MODEL_LINK_PROTOCOL,
    ],
    src: [...(defaultSchema.protocols?.src ?? []), "file", "t3-context"],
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

export const CHAT_MARKDOWN_REMARK_PLUGINS: PluggableList = [
  // Chat strikes through only `~~double~~` text, so "~$10" or "~/repo" stays literal.
  [remarkGfm, { singleTilde: false }],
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
 * Preserve Windows drive links as allowed `file:` URLs before sanitization.
 * The same traversal tags inline code while it can still be distinguished
 * from fenced code. Code inside links stays untagged to avoid nested anchors;
 * URL-shaped inline code becomes a link to that address.
 */
function remarkNormalizeLinksAndTagInlineCode() {
  return (tree: MarkdownAstNode) => {
    const visit = (node: MarkdownAstNode, insideLink: boolean) => {
      if (
        (node.type === "link" || node.type === "definition") &&
        typeof node.url === "string" &&
        /^[A-Za-z]:[\\/]/.test(node.url)
      ) {
        node.url = `file:///${node.url.replaceAll("\\", "/")}`;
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

const UNFINISHED_DRIVE_PATH = /(?:^|\W)[A-Za-z]:(?:[\\/]\S*)?$/;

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
  if (UNFINISHED_DRIVE_PATH.test(before)) text.value = `${before}\\${text.value.slice(-1)}`;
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
