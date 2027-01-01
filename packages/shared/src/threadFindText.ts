import type { ThreadSearchSegment } from "./threadSearch.ts";
import { terminalOutputPlainText } from "./terminalOutput.ts";
import {
  matchInlineSkills,
  formatProviderSkillDisplayName,
  type InlineSkill,
} from "./inlineSkills.ts";
import {
  artifactTemplateFromHastProperties,
  renderCodexInlineDirectivesAsMarkdown,
} from "./codexMarkdownDirectives.ts";
import { codexArtifactTemplatePresentationLabel } from "./codexArtifactTemplates.ts";
import {
  buildFileLinkParentSuffixByPath,
  splitFilePathPosition,
  fileLinkLabel,
  storedAttachmentName,
} from "./fileLinks.ts";
import {
  isMarkdownFileLinkLabel,
  extractMarkdownLinkHrefs,
  extractInlineCodeSpans,
  fileLinkRange,
  findFileLocations,
  inlineCodeFilePathCandidate,
  resolveMarkdownFileLinkTarget,
} from "./markdownLinks.ts";
import { upgradeLegacyContextMessage } from "./composerContextLegacy.ts";
import { parseComposerContextHref } from "./composerContextReferences.ts";
import { assistantCitationLabel, parseAssistantCitationHref } from "./assistantCitations.ts";
import type { OrchestrationV2ConversationMessage } from "@t3tools/contracts";
import { proposedPlanTitle, stripDisplayedPlanMarkdown } from "./proposedPlanText.ts";
import { unified } from "unified";
import remarkParse from "remark-parse";
import remarkRehype from "remark-rehype";
import {
  CHAT_MARKDOWN_REHYPE_PLUGINS,
  rehypeFileLocations,
  CHAT_MARKDOWN_REMARK_PLUGINS,
  CHAT_MARKDOWN_REMARK_PLUGINS_WITH_BREAKS,
  withLiteralBareMarkers,
} from "./markdownPipeline.ts";

// Inline wrappers (including Shiki token spans) must not split a search phrase.
export const THREAD_FIND_BLOCK_TAGS = new Set([
  "address",
  "article",
  "aside",
  "blockquote",
  "br",
  "dd",
  "details",
  "div",
  "dl",
  "dt",
  "figcaption",
  "figure",
  "footer",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "header",
  "hr",
  "li",
  "main",
  "nav",
  "ol",
  "p",
  "pre",
  "section",
  "summary",
  "table",
  "tbody",
  "td",
  "th",
  "thead",
  "tr",
  "ul",
]);

const assistantProcessor = unified()
  .use(remarkParse)
  .use(CHAT_MARKDOWN_REMARK_PLUGINS)
  .use(remarkRehype, { allowDangerousHtml: true })
  .use(CHAT_MARKDOWN_REHYPE_PLUGINS);
const assistantBreaksProcessor = unified()
  .use(remarkParse)
  .use(CHAT_MARKDOWN_REMARK_PLUGINS_WITH_BREAKS)
  .use(remarkRehype, { allowDangerousHtml: true })
  .use(CHAT_MARKDOWN_REHYPE_PLUGINS)
  .use(rehypeFileLocations);
const userProcessor = unified()
  .use(remarkParse)
  .use(CHAT_MARKDOWN_REMARK_PLUGINS_WITH_BREAKS)
  .use(remarkRehype, { allowDangerousHtml: true });

interface TextTree {
  readonly type: string;
  readonly tagName?: string;
  readonly value?: string;
  readonly position?: { readonly end: { readonly offset?: number | undefined } } | undefined;
  readonly properties?: {
    readonly href?: unknown;
    readonly src?: unknown;
    readonly alt?: unknown;
    readonly dataInlineCode?: unknown;
    readonly dataFileLocation?: unknown;
  };
  readonly children?: ReadonlyArray<TextTree>;
}

function labelText(node: TextTree): string {
  return node.value ?? (node.children ?? []).map(labelText).join("");
}

/** Use only a path the author wrote in prose or code, never the resolved host path. */
export function fileLocationAlias(filePath: string, label: string) {
  return /[\\/]/.test(filePath) && splitFilePathPosition(filePath).line
    ? { filePath, label }
    : null;
}

function hasOnlyPlainCharacters(markdown: string) {
  // Only underscores between letters or digits are guaranteed not to mark emphasis.
  if (markdown.includes("_") && /(?:^|[^\p{L}\p{N}])_|_(?![\p{L}\p{N}])/u.test(markdown))
    return false;
  // A log's process[123]: is neither a link nor a reference definition.
  const text = markdown.includes("]:") ? markdown.replace(/[a-zA-Z0-9]\[\d+\]:/g, "") : markdown;
  return !/[^\p{L}\p{N}_ \t\r\n.,!?:;'"()%-]/u.test(text);
}

/** Uses the renderer's Markdown transforms, without mounting folded/virtualized rows. */
function markdownThreadFindText(
  markdown: string,
  userMessage = false,
  cwd?: string,
  skills: readonly InlineSkill[] = [],
  lineBreaks = false,
  streaming = false,
): ThreadSearchSegment[] {
  // For plain messages, skip the Markdown tree only when
  // there cannot be markup, a list, an indented code block, a card or a skill chip.
  if (
    (userMessage || lineBreaks) &&
    hasOnlyPlainCharacters(markdown) &&
    !/^(?: {4}| *(?:\t|-|\d+[.)]|::))/m.test(markdown)
  ) {
    const lines: string[] = [];
    let continuing = false;
    for (const line of markdown.split(/\r\n?|\n/)) {
      const value = line.trim();
      // A rendered break contributes one space before the next line.
      // A new paragraph starts without one.
      if (value) lines.push(continuing ? ` ${value}` : value);
      continuing = value.length > 0;
    }
    return lines;
  }
  const processor = userMessage
    ? userProcessor
    : lineBreaks
      ? assistantBreaksProcessor
      : assistantProcessor;
  const tree = processor.runSync(processor.parse(markdown), markdown);
  const prose = !userMessage && lineBreaks && cwd;
  const paths = [
    ...extractMarkdownLinkHrefs(renderCodexInlineDirectivesAsMarkdown(markdown)),
    ...(prose ? findFileLocations(markdown).map(({ path }) => path) : []),
    ...extractInlineCodeSpans(markdown).flatMap((span) => inlineCodeFilePathCandidate(span) ?? []),
  ].flatMap((href) => {
    const target = resolveMarkdownFileLinkTarget(href, cwd);
    return target ? [splitFilePathPosition(target).path] : [];
  });
  const parentSuffixes = buildFileLinkParentSuffixByPath(paths);
  const segments: ThreadSearchSegment[] = [];
  let text = "";
  const flush = () => {
    if (text.trim()) segments.push(text);
    text = "";
  };
  const visit = (node: TextTree, inPre = false, inlineSkills = false) => {
    const href = node.properties?.href ?? node.properties?.src;
    const reference =
      userMessage && typeof href === "string" ? parseComposerContextHref(href) : null;
    if (reference) {
      flush();
      // Only the filename is searchable, separately from the words on either side.
      if (reference.kind === "file" || reference.kind === "image") {
        const label =
          typeof node.properties?.alt === "string" ? node.properties.alt : labelText(node);
        if (label) segments.push(label);
      }
      return;
    }
    const citation =
      node.tagName === "a" && typeof href === "string" ? parseAssistantCitationHref(href) : null;
    if (citation) {
      // Matches the citation chip, which shows its label instead of the link text.
      text += assistantCitationLabel(citation);
      return;
    }
    {
      let candidate: string | null = null;
      if (node.tagName === "a" && typeof href === "string") {
        candidate = href;
      } else if (
        node.tagName === "code" &&
        !inPre &&
        !(streaming && node.position?.end.offset === markdown.length) &&
        (node.properties?.dataInlineCode !== undefined ||
          (prose && node.properties?.dataFileLocation !== undefined))
      ) {
        candidate = inlineCodeFilePathCandidate(
          (node.children ?? []).map((child) => child.value ?? "").join(""),
        );
      }
      const target = candidate ? resolveMarkdownFileLinkTarget(candidate, cwd) : null;
      if (target) {
        const label = labelText(node);
        const file = {
          ...splitFilePathPosition(target),
          ...fileLinkRange(candidate ?? ""),
        };
        const calledBy = node.tagName === "a" ? label : undefined;
        if (
          calledBy !== undefined &&
          candidate &&
          !isMarkdownFileLinkLabel(label, candidate) &&
          storedAttachmentName(file.path) === undefined
        )
          text += `${label} `;
        const shown = fileLinkLabel(file, parentSuffixes, calledBy);
        text += shown;
        const alias = node.tagName === "code" ? fileLocationAlias(label, shown) : null;
        if (alias) segments.push(alias);
        return;
      }
    }
    const template = artifactTemplateFromHastProperties(node.properties);
    if (template) {
      // Matches the card's visible text; its action button is not indexed.
      flush();
      segments.push(
        template.displayName,
        codexArtifactTemplatePresentationLabel(template.artifactKind),
      );
      return;
    }
    const block = THREAD_FIND_BLOCK_TAGS.has(node.tagName ?? "");
    if (block) flush();
    if (node.type === "text" || (userMessage && node.type === "raw")) {
      let value = node.value ?? "";
      if (inlineSkills) {
        let cursor = 0;
        let rendered = "";
        for (const { start, end, skill } of matchInlineSkills(value, skills)) {
          rendered += value.slice(cursor, start) + formatProviderSkillDisplayName(skill);
          cursor = end;
        }
        value = rendered + value.slice(cursor);
      }
      text += inPre ? terminalOutputPlainText(value) : value.replace(/\r\n|\r|\n/g, " ");
    }
    const renderSkills =
      node.tagName === "code" || node.tagName === "a"
        ? false
        : inlineSkills || node.tagName === "p" || node.tagName === "li";
    for (const child of node.children ?? [])
      visit(child, inPre || node.tagName === "pre", renderSkills);
    if (block) flush();
  };
  visit(tree);
  flush();
  return segments;
}

/** Plans render `$skill` tokens literally (no skill chips), so they are indexed as written. */
export function searchablePlanSegments(
  markdown: string,
  cwd?: string,
): readonly ThreadSearchSegment[] {
  return [
    proposedPlanTitle(markdown) ?? "Proposed plan",
    ...markdownThreadFindText(stripDisplayedPlanMarkdown(markdown), false, cwd, []),
  ];
}

export function searchableMessageSegments(
  message: Pick<OrchestrationV2ConversationMessage, "role" | "text" | "streaming" | "context">,
  cwd?: string,
  skills: readonly InlineSkill[] = [],
): readonly ThreadSearchSegment[] | null {
  if (message.role === "user") {
    const text = message.context ? message.text : upgradeLegacyContextMessage(message.text).text;
    return markdownThreadFindText(withLiteralBareMarkers(text), true, cwd, skills);
  }
  if (message.role !== "assistant") return null;
  return markdownThreadFindText(
    message.text || (message.streaming ? "" : "(empty response)"),
    false,
    cwd,
    skills,
    // Replies keep single line breaks as rendered, like the Claude and ChatGPT apps.
    true,
    message.streaming,
  );
}
