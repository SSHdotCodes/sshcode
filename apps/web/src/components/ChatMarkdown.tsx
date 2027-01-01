import { usePrivacyLabel } from "~/hooks/usePrivacyMode";
import { privacyLabel } from "@t3tools/client-runtime/privacy";
import { OpeningImageSizes } from "./chat/OpeningImageSizes";
import { useEnvironmentObjectUrl } from "~/assets/useEnvironmentObjectUrl";
import * as Schema from "effect/Schema";
import { isEmojiOnlyMessage } from "@t3tools/shared/emoji";
import { useEmojiSupport } from "~/hooks/useEmojiSupport";
import { parseLinkChip } from "@t3tools/shared/githubLinks";
import {
  MarkdownFindContext,
  MarkdownToggledSectionsContext,
  useFindRevealRef,
} from "./chat/markdownFindContext";
import { usePersistentDisclosure } from "./chat/usePersistentDisclosure";
import {
  buildFileLinkParentSuffixByPath,
  fileLinkLabel,
  storedAttachmentName,
  resolvePathLinkTarget,
} from "@t3tools/shared/fileLinks";
import {
  isWindowsDrivePathHref,
  normalizeMarkdownLinkDestination,
  extractInlineCodeSpans,
  findFileLocations,
  extractMarkdownLinkHrefs,
  githubHeadingSlug,
  inlineCodeFilePathCandidate,
} from "@t3tools/shared/markdownLinks";
import {
  normalizeTerminalOutput,
  TERMINAL_PALETTES,
  terminalOutputPlainText,
  terminalOutputSpans,
} from "@t3tools/shared/terminalOutput";
import { settleStreamingMarkdown } from "@t3tools/shared/streamingMarkdown";
import { isMarkdownPlainValue } from "@t3tools/shared/markdownPlainValues";
import { isNonFormulaShellDollarSpan } from "@t3tools/shared/shellDollarSpan";
import { isAbsolutePath, workspaceRelativeFilePath } from "@t3tools/shared/path";
import { usePullRequestLinkActions } from "~/hooks/usePullRequestLinking";
import { AuthFilesystemReadScope, AuthOrchestrationOperateScope } from "@t3tools/contracts";
import {
  CHAT_MARKDOWN_REMARK_PLUGINS,
  CHAT_MARKDOWN_REMARK_PLUGINS_WITH_BREAKS,
  CHAT_MARKDOWN_REHYPE_PLUGINS,
  remarkKeepListNumbers,
  withLiteralBareMarkers,
  rehypeFileLocations,
} from "@t3tools/shared/markdownPipeline";
import { useAtomValue } from "@effect/atom-react";
import {
  COMPOSER_CONTEXT_CLIPBOARD_MIME,
  encodeComposerContextClipboardHtml,
} from "@t3tools/shared/composerContextClipboard";
import {
  ChevronRightIcon,
  CodeIcon,
  EyeIcon,
  FileSpreadsheetIcon,
  FileTextIcon,
  GlobeIcon,
  ImageIcon,
  InfoIcon,
  LightbulbIcon,
  MailIcon,
  MessageSquareIcon,
  MessageSquareWarningIcon,
  OctagonAlertIcon,
  PlayIcon,
  PresentationIcon,
  SparklesIcon,
  TriangleAlertIcon,
  WorkflowIcon,
  WrapTextIcon,
  type LucideIcon,
} from "lucide-react";
import { Check, Copy, Maximize2, Minimize2 } from "lucide";
import {
  AuthPreviewOperateScope,
  type AssetResource,
  type EnvironmentId,
  type ScopedThreadRef,
  type ServerProviderSkill,
  type ThreadPullRequestKey,
} from "@t3tools/contracts";
import { faviconUrlForOrigin } from "@t3tools/shared/favicon";
import { githubMediaFetchUrl } from "@t3tools/shared/githubMedia";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import {
  codexArtifactTemplatePresentationLabel,
  type CodexArtifactTemplate,
  type CodexArtifactTemplateKind,
} from "@t3tools/shared/codexArtifactTemplates";
import {
  classifyMarkdownImageSource,
  markdownImageSourceFragment,
} from "@t3tools/client-runtime/markdown-images";
import { resolveMediaSource } from "@t3tools/client-runtime/media-source";
import { mediaFileReference, mediaUrlReference } from "@t3tools/client-runtime/media-reference";
import { MISSING_FILE_ACCESS_MESSAGE } from "@t3tools/client-runtime/state/assets";
import {
  claimWorkspaceBasenameLookup,
  findWorkspaceLinkedFile,
  WORKSPACE_BASENAME_LOOKUP_LIMIT,
  workspaceLinkLookupQuery,
} from "@t3tools/client-runtime/workspace-basename-lookup";
import {
  isAuthoredAudio,
  linkedMediaKind,
  mediaKindFromPath,
  mediaMimeTypeFromExtension,
} from "@t3tools/shared/filePreview";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import React, {
  Children,
  Suspense,
  type CSSProperties,
  type ComponentProps,
  type ClipboardEvent as ReactClipboardEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  cloneElement,
  isValidElement,
  use,
  useCallback,
  useDeferredValue,
  memo,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import type {
  Components,
  ExtraProps as ReactMarkdownExtraProps,
  Options as ReactMarkdownOptions,
} from "react-markdown";
import type { PluggableList } from "unified";
import { MarkdownMath } from "./chat/MarkdownMath";
import { isRenderedElement } from "./chat/keptChatViews";
import { toHtml } from "hast-util-to-html";
import { createIncrementalMarkdownPlugin } from "../markdown-incremental";
import { defaultUrlTransform } from "react-markdown";
import { parseAssistantCitationHref } from "@t3tools/shared/assistantCitations";
import { parseComposerContextHref } from "@t3tools/shared/composerContextReferences";
import { formatModelLink, parseModelLinkHref } from "@t3tools/shared/modelLinks";
import { ModelMentionChip } from "./chat/ModelMentionChip";
import { parseThreadLinkHref } from "@t3tools/shared/threadLinks";
import { AssistantCitationChip } from "./chat/AssistantCitationChip";
import { MarkdownThreadLink } from "./chat/MarkdownThreadLink";
import {
  artifactTemplateFromHastProperties,
  renderCodexInlineDirectivesAsMarkdown,
} from "@t3tools/shared/codexMarkdownDirectives";
import { renderSkillInlineMarkdownChildren } from "./chat/SkillInlineText";
import {
  resolveMarkdownMediaPreview,
  type ExpandedImagePreview,
} from "./chat/ExpandedImagePreview";
import { ExpandedImageDialog } from "./chat/ExpandedImageDialog";
import { markdownImageGallery, markdownImageItems } from "./chat/markdownImageGallery";
import { cancelDetachedImage } from "./media/cancelDetachedImage";
import { MediaAudioPlayer } from "./media/MediaAudioPlayer";
import { MediaVideoPlayer } from "./media/MediaVideoPlayer";
import { imageDragTarget, MessageImageActions } from "./media/MessageImage";
import { desktopMediaEnabled } from "./media/useDesktopMedia";
import { MediaActions, type MediaActionSource } from "./media/MediaActions";
import { resolveProtocolRelativeMediaUrl } from "./media/mediaContent";
import { WorkspaceEntryTooltip } from "./chat/WorkspaceEntryIcon";
import { FileTagChipContent } from "./chat/FileTagChip";
import { PierreEntryIcon } from "./chat/PierreEntryIcon";
import {
  revealInFileExplorerLabelForKind,
  revealInFileExplorerLabelForOs,
} from "./preview/fileExplorerLabel";
import {
  resolveExternalWebLinkHost,
  showExternalLinkContextMenu,
} from "./chat/externalLinkContextMenu";
import { hasSpecificPierreIconForFileName, syntheticFileNameForLanguageId } from "../pierre-icons";
import { Tooltip, TooltipPopup, TooltipTrigger } from "./ui/tooltip";
import { Button } from "./ui/button";
import { MorphIcon } from "~/components/MorphIcon";
import { ContextChip, ContextChipLabel } from "./ContextChip";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "./ui/collapsible";
import { ScrollArea } from "./ui/scroll-area";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "./ui/menu";
import { stackedThreadToast, toastManager } from "./ui/toast";
import { recordVisitForThread } from "../browserHistoryStore";
import {
  PreferredEditorEnvironmentRequiredError,
  useOpenInPreferredEditor,
  usePreferredEditor,
} from "../editorPreferences";
import { openInEditorMenuLabel } from "../editorLabels";
import { resolveDiffThemeName, type DiffThemeName } from "../lib/diffRendering";
import { canCopyFile, copyLinkedFile } from "../lib/copyFile";
import { fileDragProps } from "../lib/fileDrag";
import { LRUCache } from "../lib/lruCache";
import { observeResize } from "../lib/observeResize";
import { getSyntaxHighlighterPromise } from "../lib/syntaxHighlighting";
import { GitHubIcon, HuggingFaceIcon } from "./Icons";
import {
  createIncrementalHighlightedDocument,
  highlightCodeToHast,
} from "../lib/incrementalHighlighting";
import {
  highlightSettledCode,
  LongCodeBlock,
  canSplitCodeBlock,
  type SettledCode,
} from "./chat/LongCodeBlock";
import { HighlightedCodeLines } from "./chat/HighlightedCodeLines";
import { RenderErrorBoundary } from "./RenderErrorBoundary";
import { MermaidDiagram } from "./chat/MermaidDiagram";
import { useResolvedTheme } from "../hooks/useTheme";
import { getClientSettings, useClientSettings } from "../hooks/useSettings";
import {
  chatMarkdownClipboardPayload,
  registerCodeForCopy,
  serializeTableElementToCsv,
  serializeTableElementToHtml,
  serializeTableElementToMarkdown,
  serializeTableElementForChat,
} from "../markdown-clipboard";
import {
  resolveInlineCodeFileLinkMeta,
  resolveMarkdownFileLinkMeta,
  rewriteMarkdownFileUriHref,
  shouldOpenMarkdownFileLinkInBrowserByDefault,
  shouldOpenMarkdownFileLinkInEditor,
  type MarkdownFileLinkMeta,
} from "../markdown-links";
import { isMarkdownFileLinkLabel, repositoryRootHref } from "@t3tools/shared/markdownLinks";
import { isElectron } from "../env";
import { readLocalApi } from "../localApi";
import { useAssetUrlRefresh, useAssetUrlState, type AssetUrlState } from "../assets/assetUrls";
import { useWorkspaceMutationRefresh } from "../hooks/useWorkspaceMutationRefresh";
import { cn } from "../lib/utils";
import { WebsiteLetterTile } from "./WebsiteLetterTile";
import { useRemoteOpenResolution, type RemoteOpenMode } from "../remoteOpen";
import { useRightPanelStore } from "../rightPanelStore";
import { readThreadShell, useProjects } from "../state/entities";
import { serverEnvironment } from "../state/server";
import { shellEnvironment } from "../state/shell";
import { assetEnvironment } from "../state/assets";
import { readEnvironmentScope, usePreparedConnection, useEnvironmentScope } from "../state/session";
import { previewEnvironment } from "../state/preview";
import { useAtomCommand } from "../state/use-atom-command";
import { useAtomQueryRunner } from "../state/use-atom-query-runner";
import { projectEnvironment } from "../state/projects";
import {
  parseChangeRequestUrl,
  pullRequestCandidateUrlFromReferenceAutolink,
  resolvePullRequestPreviewTarget,
  useOpenChangeRequestLink,
} from "~/lib/openPullRequestLink";
import { useOpenLink } from "../browser/useOpenLink";
import {
  ClipboardWriteError,
  writePngToClipboard,
  writeTextToClipboard,
} from "../hooks/useCopyToClipboard";
import { isPreviewAvailableFor } from "../browser/previewRuntime";
import {
  isBrowserPreviewFile,
  opensAsEncryptedDownload,
  openFileInPreview,
  openUrlInPreview,
  BrowserPreviewUnavailableError,
  BrowserSettingsReadError,
} from "../browser/openFileInPreview";
import { resolveLinkTarget } from "../browser/browserLinkTarget";
import { PullRequestLinkPreview } from "./pullRequest/PullRequestLinkPreview";

import { createMarkdownRenderer } from "./chat/markdownRenderer";
import {
  mayHaveLongTable,
  numberFragments,
  splitTableSections,
  splitMarkdownBlocks,
} from "./chat/markdownStreamBlocks";

interface ChatMarkdownProps {
  text: string;
  cwd: string | undefined;
  threadRef?: ScopedThreadRef | undefined;
  /** Panel that receives pull request links, including the standalone PR view. */
  pullRequestPanelRef?: ScopedThreadRef | undefined;
  /** Environment that owns non-thread markdown, such as a pull request panel. */
  environmentId?: EnvironmentId | undefined;
  onTaskListChange?: ((input: { markerOffset: number; checked: boolean }) => void) | undefined;
  isStreaming?: boolean;
  previewMarkdownFences?: boolean;
  skills?: ReadonlyArray<Pick<ServerProviderSkill, "name" | "displayName">>;
  className?: string;
  /** Treat single newlines as hard breaks — chat-style user input. */
  lineBreaks?: boolean;
  /** Show list items with the numbers typed on them instead of counting on from the first. */
  writtenListNumbers?: boolean;
  /** Render inline values as prose in assistant messages. */
  plainValues?: boolean;
  /** Parse sanitized raw HTML instead of displaying its source text. */
  parseRawHtml?: boolean;
  /** Append a prompt that invokes a newly created artifact-template skill. */
  onUseArtifactTemplate?: ((template: CodexArtifactTemplate) => void) | undefined;
  onRunShellCommand?: ((command: string) => void) | undefined;
  /** Directory that anchors relative links and images; defaults to `cwd`. Set
      to the file's own directory when rendering a markdown file. */
  imageBaseDir?: string | undefined;
  /** Keys local media URLs to this message, so a file rewritten under the same
      name shows its new contents in a later message instead of a cached copy. */
  assetScope?: string | undefined;
  onImageExpand?: ((preview: ExpandedImagePreview) => void) | undefined;
  extraRemarkPlugins?: NonNullable<ReactMarkdownOptions["remarkPlugins"]>;
  /** Renders a `t3-context://` link as a chip; without it the link shows its label as text. */
  renderContextReference?: ((reference: ChatMarkdownContextReference) => ReactNode) | undefined;
  /** Loads GitHub-hosted media through `cwd`'s GitHub credential, which a private repository's
      uploads need; without it those images and videos load unauthenticated and 404. */
  githubMedia?: boolean | undefined;
  /** Renders untrusted external markdown (such as a pull request body): disables local disk
      media loading, internal `t3-*` app chips/links, local URI links, and artifact-template cards. */
  externalContent?: boolean | undefined;
  /** Levels added to each markdown heading in the accessibility tree so the
      text nests under the heading that introduces it, such as a chat message's
      author. Rendered tags and their styling are unchanged. */
  headingLevelOffset?: number | undefined;
}

export interface ChatMarkdownContextReference {
  kind: string;
  contextId: string;
  label: string;
}

export function canUseMarkdownFileShellActions(
  environmentId: EnvironmentId | null,
  remoteOpenMode: RemoteOpenMode,
  isRemoteOpenResolved: boolean,
): boolean {
  return environmentId !== null && isRemoteOpenResolved && remoteOpenMode === "local-exec";
}

export function hasMarkdownFilePrimaryAction(input: {
  canOpenInEditor: boolean;
  canOpenInBrowser: boolean;
  canOpenInPanel: boolean;
  canOpenMedia?: boolean;
}): boolean {
  return (
    input.canOpenInEditor ||
    input.canOpenInBrowser ||
    input.canOpenInPanel ||
    input.canOpenMedia === true
  );
}

export function shouldUseMarkdownFileBrowserPrimaryAction(input: {
  iconPath: string;
  canOpenInEditor: boolean;
  canOpenInBrowser: boolean;
  canOpenInPanel: boolean;
}): boolean {
  return (
    input.canOpenInBrowser &&
    (shouldOpenMarkdownFileLinkInBrowserByDefault(input.iconPath) ||
      (!input.canOpenInEditor && !input.canOpenInPanel))
  );
}

const EMPTY_MARKDOWN_SKILLS: ReadonlyArray<Pick<ServerProviderSkill, "name" | "displayName">> = [];
const EMPTY_REMARK_PLUGINS: NonNullable<ReactMarkdownOptions["remarkPlugins"]> = [];

const ARTIFACT_TEMPLATE_ICON_BY_KIND = {
  document: FileTextIcon,
  presentation: PresentationIcon,
  spreadsheet: FileSpreadsheetIcon,
  site: GlobeIcon,
  "google-docs": FileTextIcon,
  "google-slides": PresentationIcon,
  "google-sheets": FileSpreadsheetIcon,
  image: ImageIcon,
  email: MailIcon,
  slack: MessageSquareIcon,
} satisfies Record<CodexArtifactTemplateKind, LucideIcon>;

function CodexArtifactTemplateCard(props: {
  readonly template: CodexArtifactTemplate;
  readonly onUse?: ((template: CodexArtifactTemplate) => void) | undefined;
}) {
  const Icon = ARTIFACT_TEMPLATE_ICON_BY_KIND[props.template.artifactKind];
  const presentationLabel = codexArtifactTemplatePresentationLabel(props.template.artifactKind);

  return (
    <div
      role="group"
      aria-label={`${props.template.displayName} template`}
      data-chat-markdown-artifact-template
      className="my-[0.65rem] flex w-full min-w-0 items-center gap-3 rounded-xl border border-border/70 bg-card/60 px-3 py-2.5 text-foreground shadow-xs"
      data-artifact-kind={props.template.artifactKind}
      data-markdown-copy={`${props.template.displayName} (${presentationLabel})\n\n`}
      data-skill-name={props.template.skillName}
    >
      <div className="flex min-w-0 flex-1 items-center gap-3">
        <span className="relative flex size-9 shrink-0 items-center justify-center rounded-lg border border-border/70 bg-background text-muted-foreground shadow-xs">
          <Icon aria-hidden className="size-5" />
          <span className="absolute -right-1 -bottom-1 flex size-4 items-center justify-center rounded-full border border-background bg-primary text-primary-foreground shadow-xs">
            <SparklesIcon aria-hidden className="size-2.5" />
          </span>
        </span>
        {/* Block elements keep the name and label separate thread-find segments. */}
        <div className="min-w-0">
          <div className="truncate text-sm font-medium text-foreground">
            {props.template.displayName}
          </div>
          <div className="text-xs text-muted-foreground">{presentationLabel}</div>
        </div>
      </div>
      {props.onUse ? (
        <Button
          data-thread-find-ignore
          type="button"
          size="sm"
          variant="outline"
          className="shrink-0"
          onClick={() => props.onUse?.(props.template)}
        >
          Use template
        </Button>
      ) : null}
    </div>
  );
}

const CODE_FENCE_LANGUAGE_REGEX = /(?:^|\s)language-([^\s]+)/;
const WINDOWS_DRIVE_PATH_REGEX = /^[A-Za-z]:[\\/]/;
const MAX_HIGHLIGHT_CACHE_ENTRIES = 500;
const MAX_HIGHLIGHT_CACHE_MEMORY_BYTES = 50 * 1024 * 1024;
const isClipboardWriteError = Schema.is(ClipboardWriteError);

interface MarkdownActionFailureContext {
  readonly operation: string;
  readonly target?: string;
  readonly format?: TableCopyFormat;
  readonly language?: string;
  readonly fenceTitle?: string;
  readonly copyTarget?: string;
}

function reportMarkdownActionFailure(context: MarkdownActionFailureContext, cause: unknown): void {
  console.error("[chat-markdown] action failed", context, cause);
}

const privateFileError = { whenNamesHidden: { description: "Error details hidden." } };

/**
 * Runs a file link's open or reveal action, then logs and toasts a failure. Outside the
 * component because the React Compiler cannot compile a `try` holding conditional expressions.
 */
async function runMarkdownFileAction(
  action: () => Promise<AtomCommandResult<unknown, unknown>>,
  failure: { readonly operation: string; readonly target: string; readonly title: string },
): Promise<void> {
  try {
    const result = await action();
    if (result._tag === "Success" || isAtomCommandInterrupted(result)) {
      return;
    }
    reportMarkdownActionFailure(
      { operation: failure.operation, target: failure.target },
      result.cause,
    );
    const error = squashAtomCommandFailure(result);
    toastManager.add(
      stackedThreadToast({
        type: "error",
        title: failure.title,
        description: error instanceof Error ? error.message : "An error occurred.",
        data: privateFileError,
      }),
    );
  } catch (cause) {
    reportMarkdownActionFailure({ operation: failure.operation, target: failure.target }, cause);
    toastManager.add(
      stackedThreadToast({
        type: "error",
        title: failure.title,
        description: cause instanceof Error ? cause.message : "An error occurred.",
        data: privateFileError,
      }),
    );
  }
}

function reportMarkdownCopyFailure(context: MarkdownActionFailureContext, cause: unknown): void {
  reportMarkdownActionFailure(context, cause);
  toastManager.add(
    stackedThreadToast({
      type: "error",
      title: "Could not copy",
      description: cause instanceof Error ? cause.message : "An error occurred.",
    }),
  );
}

const highlightedCodeCache = new LRUCache<SettledCode>(
  MAX_HIGHLIGHT_CACHE_ENTRIES,
  MAX_HIGHLIGHT_CACHE_MEMORY_BYTES,
);

function findTaskListMarkerOffset(markdown: string, listItemStart: number): number | null {
  const firstLineEnd = markdown.indexOf("\n", listItemStart);
  const firstLine = markdown.slice(
    listItemStart,
    firstLineEnd === -1 ? markdown.length : firstLineEnd,
  );
  const match = firstLine.match(/^(?:\s*(?:[-+*]|\d+[.)])\s+)(\[[ xX]\])/);
  if (!match?.[1]) return null;
  return listItemStart + firstLine.indexOf(match[1]);
}

/**
 * The default `1.25rem` marker gutter (`.chat-markdown ol`) fits one-character
 * markers. Wider markers can extend past it and get clipped by a collapsed
 * message's overflow. Widen the gutter to fit the widest marker, including a
 * negative marker's minus sign, the period, and the trailing space.
 */
function orderedListGutterStyle(
  itemValues: ReadonlyArray<unknown>,
  start: unknown,
): { "--list-gutter": string } | undefined {
  const parsedStart = Number.parseInt(String(start ?? 1), 10);
  let number = Number.isNaN(parsedStart) ? 1 : parsedStart;
  let markerWidth = String(number).length;
  for (const value of itemValues) {
    const written = Number.parseInt(String(value ?? ""), 10);
    if (!Number.isNaN(written)) number = written;
    markerWidth = Math.max(markerWidth, String(number).length);
    number += 1;
  }
  if (markerWidth <= 1) return undefined;
  return { "--list-gutter": `${markerWidth + 2}ch` };
}

const GITHUB_ALERT_PRESENTATIONS: Record<
  string,
  { label: string; Icon: typeof InfoIcon; borderClassName: string; titleClassName: string }
> = {
  note: {
    label: "Note",
    Icon: InfoIcon,
    borderClassName: "border-blue-500/70",
    titleClassName: "text-blue-600 dark:text-blue-400",
  },
  tip: {
    label: "Tip",
    Icon: LightbulbIcon,
    borderClassName: "border-emerald-500/70",
    titleClassName: "text-emerald-700 dark:text-emerald-400",
  },
  important: {
    label: "Important",
    Icon: MessageSquareWarningIcon,
    borderClassName: "border-purple-500/70",
    titleClassName: "text-purple-600 dark:text-purple-400",
  },
  warning: {
    label: "Warning",
    Icon: TriangleAlertIcon,
    borderClassName: "border-amber-500/70",
    titleClassName: "text-amber-700 dark:text-amber-500",
  },
  caution: {
    label: "Caution",
    Icon: OctagonAlertIcon,
    borderClassName: "border-red-500/70",
    titleClassName: "text-red-600 dark:text-red-400",
  },
};

function extractFenceLanguage(className: string | undefined): string {
  const match = className?.match(CODE_FENCE_LANGUAGE_REGEX);
  const raw = match?.[1] ?? "text";
  // Shiki doesn't bundle a gitignore grammar; ini is a close match (#685)
  return raw === "gitignore" ? "ini" : raw;
}

const FENCE_TITLE_ATTR_REGEX = /(?:^|\s)(?:title|file(?:name)?)=(?:"([^"]+)"|'([^']+)'|(\S+))/i;
const FENCE_FILENAME_TOKEN_REGEX = /^(?![-([])[\w@./~$+()[\]\p{sc=Latin}\p{M}-]+\.[A-Za-z0-9]+$/u;

/** Pulls a filename out of fence meta: ```ts title="x.ts" / ```ts src/main.ts */
function extractFenceTitle(meta: string | undefined): string | null {
  if (!meta) return null;
  const attrMatch = FENCE_TITLE_ATTR_REGEX.exec(meta);
  const attrTitle = attrMatch?.[1] ?? attrMatch?.[2] ?? attrMatch?.[3];
  if (attrTitle) return attrTitle;
  return meta.split(/\s+/).find((candidate) => FENCE_FILENAME_TOKEN_REGEX.test(candidate)) ?? null;
}

function extractPreCodeMeta(node: unknown): string | undefined {
  const children = (
    node as
      | {
          children?: Array<{
            type?: string;
            tagName?: string;
            data?: { meta?: unknown };
            properties?: { dataCodeMeta?: unknown };
          }>;
        }
      | undefined
  )?.children;
  const codeNode = children?.find((child) => child?.type === "element" && child.tagName === "code");
  const meta = codeNode?.properties?.dataCodeMeta ?? codeNode?.data?.meta;
  return typeof meta === "string" && meta.trim().length > 0 ? meta.trim() : undefined;
}

function isClosedCodeFence(node: ReactMarkdownExtraProps["node"], text: string): boolean {
  const start = node?.position?.start.offset;
  const end = node?.position?.end.offset;
  if (start === undefined || end === undefined) return false;
  const source = text.slice(start, end);
  const opening = /^(?:`{3,}|~{3,})/.exec(source)?.[0];
  // One class for the blockquote prefix: nested quantifiers here backtrack
  // exponentially on code lines that start with many `> ` markers.
  // Only the last line is read: this runs on every update of a streaming answer.
  const lastLine = source.slice(source.lastIndexOf("\n") + 1);
  const closing =
    lastLine.length < source.length
      ? /^[ \t>]*(`{3,}|~{3,})[ \t\r]*$/.exec(lastLine)?.[1]
      : undefined;
  return (
    opening !== undefined &&
    closing !== undefined &&
    opening[0] === closing[0] &&
    closing.length >= opening.length
  );
}

function nodeToPlainText(node: ReactNode): string {
  if (typeof node === "string" || typeof node === "number") {
    return String(node);
  }
  if (Array.isArray(node)) {
    return node.map((child) => nodeToPlainText(child)).join("");
  }
  if (isValidElement<{ children?: ReactNode }>(node)) {
    return nodeToPlainText(node.props.children);
  }
  return "";
}

function extractCodeBlock(
  children: ReactNode,
): { className: string | undefined; code: string } | null {
  const childNodes = Children.toArray(children);
  if (childNodes.length !== 1) {
    return null;
  }

  const onlyChild = childNodes[0];
  if (
    !isValidElement<{ className?: string; children?: ReactNode; node?: { tagName?: string } }>(
      onlyChild,
    )
  ) {
    return null;
  }
  // With a custom `code` component the child's type is that component, not
  // the "code" tag — the hast node react-markdown attaches still names it.
  if (onlyChild.type !== "code" && onlyChild.props.node?.tagName !== "code") {
    return null;
  }

  return {
    className: onlyChild.props.className,
    code: nodeToPlainText(onlyChild.props.children),
  };
}

// The key holds the code itself: a hash would let two different blocks share
// highlighted HTML. The length prefix keeps a language with ":" unambiguous.
export function createHighlightCacheKey(
  code: string,
  language: string,
  themeName: DiffThemeName,
): string {
  return `${language.length}:${language}:${themeName}:${code}`;
}

/** Approximate UTF-16 bytes for a cache entry, counting its key, which holds the code. */
function estimateHighlightedSize(html: SettledCode, cacheKey: string): number {
  return (cacheKey.length + html.length) * 2;
}

function readInitialWordWrapSetting(): boolean {
  return getClientSettings().wordWrap;
}

type TableCopyFormat = "markdown" | "csv" | "html" | "chat" | "png";

// Lazy chunks load through module-level functions: the React Compiler cannot compile a
// component that contains `import()`.
const loadTablePng = () => import("./chat/tablePng");
type RemarkMath = typeof import("remark-math").default;
/** Set once loaded, so an answer that comes back into view draws its formulas at once. */
let loadedRemarkMath: RemarkMath | null = null;
const loadRemarkMath = () =>
  import("remark-math").then((module) => (loadedRemarkMath = module.default));

// The clipboard writes below live outside components because the React Compiler cannot
// compile a `try` that holds a `throw` or a conditional expression.

/** Copies `table` as `format`; resolves `false` when nothing was copied. */
function copyTableToClipboard(table: HTMLTableElement, format: TableCopyFormat): Promise<boolean> {
  if (format === "png") {
    return writePngToClipboard(
      () => loadTablePng().then(({ renderTablePng }) => renderTablePng(table)),
      "table image",
    );
  }
  const { text, html } =
    format === "chat"
      ? serializeTableElementForChat(table)
      : {
          text:
            format === "csv"
              ? serializeTableElementToCsv(table)
              : serializeTableElementToMarkdown(table),
          html:
            format === "html" ? `<meta charset="utf-8">${serializeTableElementToHtml(table)}` : "",
        };
  return writeTextToClipboard(text, "table", html ? { "text/html": html } : undefined);
}

/**
 * A check belongs to the latest click and the code that was on screen then. Code that only grows
 * while an answer streams keeps it, or a copy would never be confirmed there.
 */
function useMarkdownCopy(source = "") {
  const [copiedSource, setCopiedSource] = useState<string | null>(null);
  const attempt = useRef(0);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(
    () => () => {
      attempt.current++;
      if (timer.current !== null) clearTimeout(timer.current);
    },
    [],
  );

  const copy = useCallback(
    async (write: () => Promise<boolean>, context: MarkdownActionFailureContext) => {
      const current = ++attempt.current;
      setCopiedSource(null);
      if (timer.current !== null) clearTimeout(timer.current);
      try {
        const written = await write();
        if (current !== attempt.current) return;
        if (!written) {
          reportMarkdownCopyFailure(context, new Error("There is nothing to copy."));
          return;
        }
        setCopiedSource(source);
        timer.current = setTimeout(() => setCopiedSource(null), 1200);
      } catch (error) {
        if (current === attempt.current) {
          reportMarkdownCopyFailure(context, isClipboardWriteError(error) ? error.cause : error);
        }
      }
    },
    [source],
  );
  const copied = copiedSource !== null && source.startsWith(copiedSource.replace(/\n$/, ""));
  return { copied, copy };
}

function releaseTableWidths(table: HTMLTableElement) {
  for (const cell of table.tHead?.rows[0]?.cells ?? []) {
    cell.style.removeProperty("min-width");
  }
}

// Ending a stream changes the renderer context, but shouldn't update thousands of cells.
const TableCellContext = React.createContext<
  Pick<ReturnType<typeof useChatMarkdownState>["componentState"], "skills" | "environmentId">
>(null!);

function MarkdownTable({ children, ...props }: React.ComponentProps<"table">) {
  const { skills, environmentId } = use(ChatMarkdownRendererContext);
  const cellContext = useMemo(() => ({ skills, environmentId }), [skills, environmentId]);
  const tableRef = useRef<HTMLTableElement | null>(null);
  const [expanded, setExpanded] = useState(readInitialWordWrapSetting);
  const { copied, copy } = useMarkdownCopy();
  const expandLabel = expanded ? "Collapse table cells" : "Expand table cells";
  const copyLabel = copied ? "Copied" : "Copy table";
  const canCopyPng =
    typeof navigator !== "undefined" &&
    typeof navigator.clipboard?.write === "function" &&
    typeof ClipboardItem !== "undefined";

  function toggleExpanded() {
    const table = tableRef.current;
    if (!table) return;

    // Preserve columns that fit. Pinning a wider table would keep it scrolling even with wrap on.
    if (!expanded && table.clientWidth <= (table.parentElement?.clientWidth ?? 0)) {
      const rows = [...table.rows];
      const columnWidths = rows.reduce<number[]>((widths, row) => {
        [...row.cells].forEach((cell, columnIndex) => {
          widths[columnIndex] = Math.max(
            widths[columnIndex] ?? 0,
            cell.getBoundingClientRect().width,
          );
        });
        return widths;
      }, []);

      [...(table.tHead?.rows[0]?.cells ?? [])].forEach((cell, columnIndex) => {
        cell.style.minWidth = `${columnWidths[columnIndex] ?? cell.getBoundingClientRect().width}px`;
      });
    } else {
      releaseTableWidths(table);
    }

    setExpanded((value) => !value);
  }

  // Only a manually expanded table with pinned columns needs to watch the pane.
  useEffect(() => {
    const table = tableRef.current;
    const viewport = table?.parentElement;
    if (!expanded || !viewport || !table?.tHead?.rows[0]?.cells[0]?.style.minWidth) return;
    const stop = observeResize(viewport, () => {
      if (table.clientWidth <= viewport.clientWidth) return;
      stop();
      releaseTableWidths(table);
    });
    return stop;
  }, [expanded]);

  const handleCopy = useCallback(
    (format: TableCopyFormat) => {
      const table = tableRef.current;
      if (table)
        void copy(() => copyTableToClipboard(table, format), { operation: "copy-table", format });
    },
    [copy],
  );

  return (
    <div
      className="group/table chat-markdown-table-container"
      data-expanded={expanded ? "true" : "false"}
    >
      <ScrollArea radius="none" chainVerticalScroll scrollFade className="w-full max-w-full">
        <table ref={tableRef} {...props}>
          <TableCellContext value={cellContext}>{children}</TableCellContext>
        </table>
      </ScrollArea>
      {/* Like a code block's, the actions wait for hover or focus; the row keeps its height. */}
      <div className="mt-0.5 flex items-center justify-between opacity-0 transition-opacity select-none group-hover/table:opacity-100 group-focus-within/table:opacity-100 pointer-coarse:opacity-100">
        <Tooltip>
          <TooltipTrigger
            render={
              <Button
                type="button"
                variant={expanded ? "secondary" : "ghost-muted"}
                size="icon-xs"
                aria-pressed={expanded}
                onClick={toggleExpanded}
                aria-label={expandLabel}
              />
            }
          >
            <MorphIcon className="size-3" icon={expanded ? Minimize2 : Maximize2} />
          </TooltipTrigger>
          <TooltipPopup side="top">{expandLabel}</TooltipPopup>
        </Tooltip>
        <Menu>
          <Tooltip>
            <TooltipTrigger
              render={
                <MenuTrigger
                  render={
                    <Button
                      type="button"
                      variant="ghost-muted"
                      size="icon-xs"
                      aria-label={copyLabel}
                    />
                  }
                />
              }
            >
              <MorphIcon className="size-3" icon={copied ? Check : Copy} />
            </TooltipTrigger>
            <TooltipPopup side="top">{copyLabel}</TooltipPopup>
          </Tooltip>
          <MenuPopup align="end">
            <MenuItem onClick={() => handleCopy("html")}>Copy table</MenuItem>
            <MenuItem onClick={() => handleCopy("markdown")}>Copy as Markdown</MenuItem>
            <MenuItem onClick={() => handleCopy("csv")}>Copy as CSV</MenuItem>
            <MenuItem onClick={() => handleCopy("chat")}>Copy as aligned text</MenuItem>
            {canCopyPng ? <MenuItem onClick={() => handleCopy("png")}>Copy as PNG</MenuItem> : null}
          </MenuPopup>
        </Menu>
      </div>
    </div>
  );
}

function MarkdownDetails({
  children,
  open = false,
  sectionKey,
}: Pick<React.ComponentProps<"details">, "children" | "open"> & { sectionKey: string }) {
  // Remembers what differs from the answer's own `open`.
  const [toggled, setToggled] = usePersistentDisclosure(
    use(MarkdownToggledSectionsContext) ?? undefined,
    sectionKey,
  );
  const searching = use(MarkdownFindContext);
  const expanded = toggled ? !open : open;
  const changeOpen = useCallback((next: boolean) => setToggled(next !== open), [open, setToggled]);
  const revealForFind = useCallback(() => changeOpen(true), [changeOpen]);
  // Base UI only listens for `beforematch` on a panel mounted at its first
  // render; a closed panel mounts later, when find starts, so listen here.
  const findRevealRef = useFindRevealRef(revealForFind);
  const childNodes = Children.toArray(children);
  const summaryIndex = childNodes.findIndex(
    (child) => isValidElement(child) && child.type === "summary",
  );
  const summaryNode = summaryIndex >= 0 ? childNodes[summaryIndex] : null;
  const summary =
    isValidElement<{ children?: ReactNode }>(summaryNode) && summaryNode.props.children
      ? summaryNode.props.children
      : "Details";
  const content = childNodes.filter((_, index) => index !== summaryIndex);

  return (
    <div className="my-2 border-y border-border/60">
      <Collapsible
        open={expanded}
        onOpenChange={changeOpen}
        data-markdown-details=""
        data-markdown-details-open={expanded ? "true" : "false"}
      >
        <CollapsibleTrigger
          className="flex w-full items-center gap-2 py-2 text-left text-sm font-medium text-foreground data-panel-open:[&_svg]:rotate-90"
          data-markdown-details-summary=""
          data-scroll-anchor-ignore
        >
          <ChevronRightIcon
            className="size-4 shrink-0 text-muted-foreground transition-transform"
            aria-hidden
          />
          <span>{summary}</span>
        </CollapsibleTrigger>
        <CollapsiblePanel ref={findRevealRef} hiddenUntilFound={searching}>
          <div
            className="pb-3 ps-6 text-foreground/[calc(80%+var(--appearance-contrast-boost)/5)]"
            data-markdown-details-content=""
          >
            {content}
          </div>
        </CollapsiblePanel>
      </Collapsible>
    </div>
  );
}

/**
 * The code block frame, shared with the composer so an editable fence and a
 * rendered one cannot drift apart: the wrapper, its header row with the
 * language title, an optional actions slot, and the body as children. The
 * composer passes Tiptap's node view wrapper as the outer element.
 */
const THREAD_FIND_IGNORE_PROPS = {
  "data-thread-find-ignore": "",
} as React.HTMLAttributes<HTMLDivElement>;

export function MarkdownCodeBlockFrame({
  as: Wrapper = "div",
  language,
  fenceTitle,
  theme,
  wrapped = true,
  title,
  actions,
  headerProps,
  children,
}: {
  as?: React.ElementType;
  language: string;
  fenceTitle: string | null;
  theme: "light" | "dark";
  wrapped?: boolean;
  /** Replaces the language title, as the composer does with its language picker. */
  title?: React.ReactNode;
  actions?: React.ReactNode;
  headerProps?: React.HTMLAttributes<HTMLDivElement>;
  children: React.ReactNode;
}) {
  return (
    <Wrapper
      className="group/codeblock chat-markdown-codeblock my-[0.65rem] overflow-hidden rounded-lg border border-border/70 bg-secondary leading-snug dark:border-transparent dark:bg-input/32"
      data-language={language}
      data-fence-title={fenceTitle ?? undefined}
      data-wrap={wrapped ? "true" : "false"}
    >
      <div
        {...headerProps}
        className={cn(
          "chat-markdown-codeblock-header flex items-center justify-between gap-2 pt-1.5 pr-1.5 pb-0 pl-3 select-none",
          headerProps?.className,
        )}
      >
        {title ?? (
          <span className="inline-flex min-w-0 items-center gap-1.5 font-mono text-2xs">
            <MarkdownCodeBlockTitleContent
              fenceTitle={fenceTitle}
              language={language}
              theme={theme}
            />
          </span>
        )}
        {actions}
      </div>
      {children}
    </Wrapper>
  );
}

/**
 * Titles render icon + text: the fence's filename, else the language name, so
 * the header never holds a lone glyph. A language with no specific icon shows
 * its name alone.
 */
function MarkdownCodeBlockTitleContent({
  fenceTitle,
  language,
  theme,
}: {
  fenceTitle: string | null;
  language: string;
  theme: "light" | "dark";
}) {
  const privateLabel = usePrivacyLabel();
  if (fenceTitle) {
    return (
      <>
        <PierreEntryIcon pathValue={fenceTitle} kind="file" theme={theme} className="size-3.5" />
        <span className="truncate">{privateLabel("File", fenceTitle, fenceTitle)}</span>
      </>
    );
  }

  const fileName = syntheticFileNameForLanguageId(language);
  return (
    <>
      {hasSpecificPierreIconForFileName(fileName) ? (
        <PierreEntryIcon pathValue={fileName} kind="file" theme={theme} className="size-3.5" />
      ) : null}
      <span className="truncate">{language}</span>
    </>
  );
}

function MarkdownCodeBlock({
  code,
  language,
  fenceTitle,
  theme,
  onRunShellCommand,
  isStreaming,
  viewToggle,
  canWrap = true,
  diagram = false,
  children,
}: {
  code: string;
  language: string;
  fenceTitle: string | null;
  theme: "light" | "dark";
  onRunShellCommand?: ((command: string) => void) | undefined;
  isStreaming: boolean;
  /** Switches between source and rendered content; sits left of copy in both views. */
  viewToggle?: ReactNode;
  canWrap?: boolean;
  /** Renders content frameless, with the code header's actions above it. */
  diagram?: boolean;
  children: ReactNode;
}) {
  const { copied, copy } = useMarkdownCopy(code);
  const [wrapped, setWrapped] = useState(readInitialWordWrapSetting);
  const wrapLabel = wrapped ? "Disable line wrap" : "Wrap lines";
  const copyLabel = copied ? "Copied" : "Copy code";
  const command = code.trim();
  const canRun =
    onRunShellCommand !== undefined &&
    !isStreaming &&
    /^(?:sh|bash|zsh|fish|shell|powershell|pwsh)$/i.test(language) &&
    code.endsWith("\n") &&
    command.length > 0 &&
    !command.endsWith("\\") &&
    // Control and invisible format characters (bidi overrides, zero-width) can
    // make the rendered command differ from what the terminal would receive.
    !/[\p{Cc}\p{Cf}]/u.test(code.slice(0, -1));

  const handleCopy = useCallback(() => {
    // The fence's own closing newline is not part of the code.
    const copiedCode = code.endsWith("\n") ? code.slice(0, -1) : code;
    return copy(() => writeTextToClipboard(terminalOutputPlainText(copiedCode), "code"), {
      operation: "copy-code-block",
      language,
      ...(fenceTitle ? { fenceTitle } : {}),
    });
  }, [code, copy, fenceTitle, language]);

  const copyButton = (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            type="button"
            variant="ghost-muted"
            size="icon-xs"
            onClick={handleCopy}
            aria-label={copyLabel}
          />
        }
      >
        <MorphIcon className="size-3" icon={copied ? Check : Copy} />
      </TooltipTrigger>
      <TooltipPopup side="top">{copyLabel}</TooltipPopup>
    </Tooltip>
  );

  if (diagram) {
    return (
      // The transparent border and header padding match the code frame, so the
      // actions stay in place when switching views.
      <div
        className="my-[0.65rem] border border-transparent"
        data-language={language}
        data-markdown-copy={`\`\`\`${language}\n${code.replace(/\n$/, "")}\n\`\`\`\n\n`}
      >
        <div className="flex items-center justify-end gap-0.5 pt-1.5 pr-1.5 select-none">
          {viewToggle}
          {copyButton}
        </div>
        {children}
      </div>
    );
  }

  return (
    <MarkdownCodeBlockFrame
      language={language}
      fenceTitle={fenceTitle}
      theme={theme}
      wrapped={wrapped}
      // Find does not count the header, so it must not highlight it either.
      headerProps={THREAD_FIND_IGNORE_PROPS}
      actions={
        <span
          className={cn(
            "flex items-center gap-0.5 transition-opacity",
            !diagram &&
              "opacity-0 group-hover/codeblock:opacity-100 group-focus-within/codeblock:opacity-100 pointer-coarse:opacity-100",
          )}
          role="toolbar"
          aria-label="Code block actions"
        >
          {canWrap ? (
            <Tooltip>
              <TooltipTrigger
                render={
                  <Button
                    type="button"
                    variant={wrapped ? "secondary" : "ghost-muted"}
                    size="icon-xs"
                    aria-pressed={wrapped}
                    data-scroll-anchor-ignore
                    onClick={() => setWrapped((value) => !value)}
                    aria-label={wrapLabel}
                  />
                }
              >
                <WrapTextIcon className="size-3" />
              </TooltipTrigger>
              <TooltipPopup side="top">{wrapLabel}</TooltipPopup>
            </Tooltip>
          ) : null}
          {canRun ? (
            <Tooltip>
              <TooltipTrigger
                render={
                  <Button
                    type="button"
                    variant="ghost-muted"
                    size="icon-xs"
                    onClick={() => onRunShellCommand(command)}
                    aria-label="Run in terminal"
                  />
                }
              >
                <PlayIcon className="size-3" />
              </TooltipTrigger>
              <TooltipPopup side="top">Run in terminal</TooltipPopup>
            </Tooltip>
          ) : null}
          {viewToggle}
          {copyButton}
        </span>
      }
    >
      {children}
    </MarkdownCodeBlockFrame>
  );
}

/**
 * Render a diagram as soon as its fence closes so later paragraphs stay
 * in place when the answer ends. An open fence still shows the source.
 */
function MarkdownMermaidCodeBlock({
  code,
  fenceTitle,
  theme,
  isStreaming,
  onExpand,
  children,
}: {
  code: string;
  fenceTitle: string | null;
  theme: "light" | "dark";
  isStreaming: boolean;
  onExpand: (imageUrl: string) => void;
  children: ReactNode;
}) {
  const [showCode, setShowCode] = useState(false);
  const searching = use(MarkdownFindContext);
  const revealSource = useCallback(() => setShowCode(true), []);
  const sourceRevealRef = useFindRevealRef(revealSource);
  const showDiagram = !showCode && !isStreaming && code.trim().length > 0;
  const toggleLabel = showCode ? "Show diagram" : "Show code";
  return (
    <MarkdownCodeBlock
      code={code}
      language="mermaid"
      fenceTitle={fenceTitle}
      theme={theme}
      isStreaming={isStreaming}
      canWrap={!showDiagram}
      diagram={showDiagram}
      viewToggle={
        isStreaming ? null : (
          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  type="button"
                  variant="ghost-muted"
                  size="icon-xs"
                  onClick={() => setShowCode((value) => !value)}
                  aria-label={toggleLabel}
                  data-scroll-anchor-ignore
                />
              }
            >
              {showCode ? <WorkflowIcon className="size-3" /> : <CodeIcon className="size-3" />}
            </TooltipTrigger>
            <TooltipPopup side="top">{toggleLabel}</TooltipPopup>
          </Tooltip>
        )
      }
    >
      {showDiagram ? (
        <RenderErrorBoundary resetKeys={[code, theme]} fallback={children}>
          <Suspense
            fallback={
              <div className="flex min-h-36 items-center justify-center text-xs text-muted-foreground">
                Rendering diagram
              </div>
            }
          >
            <MermaidDiagram source={code} theme={theme} onExpand={onExpand} />
          </Suspense>
          {/* Find counts the source; a selected match here switches to it. */}
          {searching ? (
            <pre ref={sourceRevealRef} hidden>
              {code}
            </pre>
          ) : null}
        </RenderErrorBoundary>
      ) : (
        children
      )}
    </MarkdownCodeBlock>
  );
}

/** Apply terminal colors without letting cursor commands rewrite a code example. */
function MarkdownTerminalOutput({ code, theme }: { code: string; theme: "light" | "dark" }) {
  const plain = terminalOutputPlainText(code);
  const output = plain.includes("\u001b") ? null : normalizeTerminalOutput(code, Infinity).text;
  if (output === null || terminalOutputPlainText(output) !== plain)
    return (
      <pre tabIndex={0}>
        <code>{plain}</code>
      </pre>
    );
  const spans = terminalOutputSpans(output, TERMINAL_PALETTES[theme]);
  return (
    <pre tabIndex={0}>
      <code>
        {spans.map((span, index) =>
          span.style ? (
            // oxlint-disable-next-line react/no-array-index-key -- spans follow the order of the output
            <span key={index} style={span.style}>
              {span.text}
            </span>
          ) : (
            span.text
          ),
        )}
      </code>
    </pre>
  );
}

interface SuspenseShikiCodeBlockProps {
  className: string | undefined;
  code: string;
  themeName: DiffThemeName;
  isStreaming: boolean;
}

function SuspenseShikiCodeBlock({
  className,
  code,
  themeName,
  isStreaming,
}: SuspenseShikiCodeBlockProps) {
  const [hasStreamed, setHasStreamed] = useState(isStreaming);
  if (isStreaming && !hasStreamed) setHasStreamed(true);
  const language = extractFenceLanguage(className);
  const cacheKey = createHighlightCacheKey(code, language, themeName);
  // Once lines are mounted individually, keep that renderer when streaming
  // finishes so switching to cached HTML cannot clear an existing selection.
  const cached = !isStreaming && !hasStreamed ? highlightedCodeCache.get(cacheKey) : null;

  if (cached != null) return <SettledCodeBlock block={cached} />;

  return (
    <UncachedShikiCodeBlock
      code={code}
      language={language}
      themeName={themeName}
      cacheKey={cacheKey}
      isStreaming={isStreaming}
      preserveLines={isStreaming || hasStreamed}
    />
  );
}

function SettledCodeBlock({ block }: { block: SettledCode }) {
  return typeof block === "string" ? (
    <div className="chat-markdown-shiki" dangerouslySetInnerHTML={{ __html: block }} />
  ) : (
    <div
      className="chat-markdown-shiki"
      ref={(element) => {
        if (element) registerCodeForCopy(element, block.sections);
      }}
    >
      <LongCodeBlock block={block} />
    </div>
  );
}

interface UncachedShikiCodeBlockProps {
  code: string;
  language: string;
  themeName: DiffThemeName;
  cacheKey: string;
  isStreaming: boolean;
  preserveLines: boolean;
}

function UncachedShikiCodeBlock({
  code,
  language,
  themeName,
  cacheKey,
  isStreaming,
  preserveLines,
}: UncachedShikiCodeBlockProps) {
  const highlighter = use(getSyntaxHighlighterPromise(language));
  const incrementalHighlight = useMemo(
    () =>
      preserveLines ? createIncrementalHighlightedDocument(highlighter, language, themeName) : null,
    [highlighter, preserveLines, language, themeName],
  );
  useEffect(() => () => incrementalHighlight?.dispose(), [incrementalHighlight]);
  const highlighted = useMemo(() => {
    try {
      if (incrementalHighlight) return incrementalHighlight(code);
      // Statements, not a conditional expression: the React Compiler cannot compile one in a `try`.
      if (preserveLines) return highlightCodeToHast(highlighter, code, language, themeName);
      return highlightSettledCode(highlighter, code, language, themeName);
    } catch (error) {
      // Log highlighting failures for debugging while falling back to plain text
      console.warn(
        `Code highlighting failed for language "${language}", falling back to plain text.`,
        error instanceof Error ? error.message : error,
      );
      // If highlighting fails for this language, render as plain text
      return preserveLines
        ? highlightCodeToHast(highlighter, code, "text", themeName)
        : highlightSettledCode(highlighter, code, "text", themeName);
    }
  }, [code, highlighter, incrementalHighlight, language, preserveLines, themeName]);

  useEffect(() => {
    if (!isStreaming) {
      incrementalHighlight?.dispose();
      if (preserveLines && canSplitCodeBlock(code, highlighter)) return;
      const block =
        typeof highlighted !== "string" && "type" in highlighted
          ? toHtml(highlighted)
          : highlighted;
      highlightedCodeCache.set(cacheKey, block, estimateHighlightedSize(block, cacheKey));
    }
  }, [cacheKey, code, highlighted, highlighter, incrementalHighlight, isStreaming, preserveLines]);

  if (typeof highlighted === "string" || "sections" in highlighted) {
    return <SettledCodeBlock block={highlighted} />;
  }
  return (
    <div className="chat-markdown-shiki">
      <HighlightedCodeLines root={highlighted} />
    </div>
  );
}

interface MarkdownFileLinkProps {
  environmentId: EnvironmentId | null;
  href: string;
  targetPath: string;
  iconPath: string;
  displayPath: string;
  /** What the files panel opens: workspace-relative inside the workspace, the
      absolute host path outside it, null when the panel cannot show the file. */
  panelPath: string | null;
  /** The line or heading the link names. */
  place: number | string | undefined;
  label: string;
  copyMarkdown: string;
  theme: "light" | "dark";
  threadRef?: ScopedThreadRef | undefined;
  onOpen?: ((targetPath: string) => Promise<AtomCommandResult<unknown, unknown>>) | undefined;
  onOpenInPanel: (panelPath: string, place: number | string | undefined) => void;
  openInEditorMenuLabel: string;
  onOpenInBrowser?: (() => Promise<AtomCommandResult<unknown, unknown>>) | undefined;
  onOpenMedia?: (() => void) | undefined;
  onReveal?: (() => Promise<AtomCommandResult<unknown, unknown>>) | undefined;
  /** Platform-specific menu label ("Reveal in Finder", ...); required for the
      reveal item to show. */
  revealLabel?: string | undefined;
}

function normalizeMarkdownLinkHrefKey(href: string): string {
  const normalizedHref = normalizeMarkdownLinkDestination(href);
  const rewrittenHref = rewriteMarkdownFileUriHref(normalizedHref) ?? normalizedHref;
  return WINDOWS_DRIVE_PATH_REGEX.test(rewrittenHref)
    ? rewrittenHref.replaceAll("\\", "/")
    : rewrittenHref;
}

const MARKDOWN_LINK_FAVICON_CLASS_NAME = "block size-full shrink-0 select-none";

/** Hosts whose favicon request already failed while online — skip straight to the globe. */
const failedFaviconHosts = new Set<string>();

/** Calls `retry` when the network returns: what failed without it can load now. */
function useRetryOnline(failed: boolean, retry: () => void) {
  useEffect(() => {
    if (!failed) return;
    window.addEventListener("online", retry);
    return () => window.removeEventListener("online", retry);
  }, [failed, retry]);
}

/** Sites whose brand mark (drawn in `currentColor`) replaces the fetched favicon so it follows the theme. */
function brandLinkIcon(host: string): typeof GitHubIcon | null {
  const hostname = host.toLowerCase();
  if (hostname === "github.com" || hostname.endsWith(".github.com")) return GitHubIcon;
  if (hostname === "huggingface.co" || hostname.endsWith(".huggingface.co") || hostname === "hf.co")
    return HuggingFaceIcon;
  return null;
}

const MarkdownLinkFavicon = memo(function MarkdownLinkFavicon({ host }: { host: string }) {
  const [failedHost, setFailedHost] = useState(() => (failedFaviconHosts.has(host) ? host : null));
  const retry = useCallback(() => {
    failedFaviconHosts.clear();
    setFailedHost(null);
  }, []);
  useRetryOnline(failedHost === host, retry);
  const websiteIconsEnabled = useClientSettings((settings) => settings.websiteIconsEnabled);
  const BrandIcon = brandLinkIcon(host);
  const faviconUrl = BrandIcon ? null : faviconUrlForOrigin(`https://${host}`);
  return (
    <span
      className="ms-[0.25em] me-[0.2em] inline-flex size-[14px] [vertical-align:-0.125em]"
      data-link-icon
      aria-hidden
    >
      {BrandIcon ? (
        <BrandIcon className={MARKDOWN_LINK_FAVICON_CLASS_NAME} />
      ) : !websiteIconsEnabled ? (
        <WebsiteLetterTile
          site={host}
          size={14}
          className="rounded-sm"
          fallback={<GlobeIcon className={MARKDOWN_LINK_FAVICON_CLASS_NAME} />}
        />
      ) : faviconUrl === null || failedHost === host ? (
        <GlobeIcon className={MARKDOWN_LINK_FAVICON_CLASS_NAME} />
      ) : (
        <img
          src={faviconUrl}
          alt=""
          loading="lazy"
          draggable={false}
          className={cn(MARKDOWN_LINK_FAVICON_CLASS_NAME, "rounded-sm")}
          onError={() => {
            failedFaviconHosts.add(host);
            setFailedHost(host);
          }}
        />
      )}
    </span>
  );
});

const CHAT_MARKDOWN_MEDIA_MAX_WIDTH_CLASS_NAME = "max-w-[min(100%,48rem)]";
const CHAT_MARKDOWN_MEDIA_BOUNDS_CLASS_NAME = cn(
  "max-h-[min(40rem,75vh)]",
  CHAT_MARKDOWN_MEDIA_MAX_WIDTH_CLASS_NAME,
);
const CHAT_MARKDOWN_MEDIA_LAYOUT_CLASS_NAME = "inline-block!";
const CHAT_MARKDOWN_MEDIA_FRAME_CLASS_NAME = "rounded-lg border border-border/40";
const CHAT_MARKDOWN_IMAGE_SIZE_CLASS_NAME = cn(
  "h-auto w-auto object-contain",
  CHAT_MARKDOWN_MEDIA_BOUNDS_CLASS_NAME,
);

function markdownImageCopy(alt: string, src: string, title: string | undefined): string {
  const escapedAlt = alt.replaceAll("\\", "\\\\").replaceAll("[", "\\[").replaceAll("]", "\\]");
  const titleSuffix =
    title === undefined ? "" : ` "${title.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;
  return `![${escapedAlt}](${src}${titleSuffix})`;
}

/**
 * `maxHeightRem` folds a height cap into the width bound: `max-height` alone
 * would not feed back through `aspect-ratio` once `width` is definite, so a
 * tall image would keep a box wider than the picture it draws.
 */
function authoredImageSizeStyle(
  width: string | number | undefined,
  height: string | number | undefined,
  maxHeightRem = 30,
): CSSProperties | undefined {
  const parsedWidth = Number(width);
  const parsedHeight = Number(height);
  const hasWidth = Number.isFinite(parsedWidth) && parsedWidth > 0;
  const hasHeight = Number.isFinite(parsedHeight) && parsedHeight > 0;
  if (hasWidth && hasHeight) {
    return {
      width: parsedWidth,
      height: "auto",
      aspectRatio: `${parsedWidth} / ${parsedHeight}`,
      maxWidth: `min(100%, 30rem, ${(maxHeightRem * parsedWidth) / parsedHeight}rem)`,
    };
  }
  if (hasWidth) return { maxWidth: `min(100%, 30rem, ${parsedWidth}px)` };
  if (hasHeight) return { maxHeight: `min(30rem, ${parsedHeight}px)` };
  return undefined;
}

const CHAT_MARKDOWN_WORKSPACE_IMAGE_CLASS_NAME = cn(
  CHAT_MARKDOWN_MEDIA_LAYOUT_CLASS_NAME,
  CHAT_MARKDOWN_MEDIA_FRAME_CLASS_NAME,
);
const MarkdownLinkContext = React.createContext(false);

function expandableMarkdownImageProps(
  onImageExpand: ((preview: ExpandedImagePreview) => void) | undefined,
  alt: string,
) {
  if (!onImageExpand) return {};
  const previewName = alt.trim() || "image";
  const expand = (event: ReactMouseEvent | ReactKeyboardEvent) => {
    if (event.currentTarget.closest("a")) return;
    event.preventDefault();
    event.stopPropagation();
    const item = markdownImageItems.get(event.currentTarget);
    if (item) onImageExpand(markdownImageGallery(event.currentTarget, item));
  };
  return {
    role: "button" as const,
    tabIndex: 0,
    "aria-label": `Preview ${previewName}`,
    onClick: expand,
    onKeyDown: (event: ReactKeyboardEvent) => {
      if (event.key === "Enter" || event.key === " ") expand(event);
    },
  };
}

function ChatMarkdownMediaUnavailableLabel(props: {
  readonly alt: string;
  readonly kind?: "image" | "video" | undefined;
  /** Why the media is unavailable, when the cause is known. */
  readonly detail?: string | undefined;
}) {
  const label = props.kind === "video" ? "Video unavailable" : "Image unavailable";
  return (
    // Find indexes no image text, so this fallback must not highlight either.
    <span data-thread-find-ignore className="inline-flex items-center gap-1.5">
      <TriangleAlertIcon aria-hidden className="size-3.5 shrink-0" />
      {[label, props.alt, props.detail].filter(Boolean).join(" · ")}
    </span>
  );
}

/** Inline chip for an image that sits in a line of text or can never load. */
function ChatMarkdownImageFallback(props: {
  readonly alt: string;
  readonly copyMarkdown?: string | undefined;
  readonly kind?: "image" | "video";
  readonly actionsSource?: MediaActionSource | undefined;
  readonly detail?: string | undefined;
}) {
  const content = (
    <span
      data-markdown-copy={props.copyMarkdown}
      className={cn(
        CHAT_MARKDOWN_MEDIA_LAYOUT_CLASS_NAME,
        "rounded-md border border-border/40 bg-muted/40 px-2 py-1 text-xs text-muted-foreground",
      )}
    >
      <ChatMarkdownMediaUnavailableLabel alt={props.alt} kind={props.kind} detail={props.detail} />
    </span>
  );
  return props.actionsSource ? (
    <MediaActions source={props.actionsSource}>{content}</MediaActions>
  ) : (
    content
  );
}

const CHAT_MARKDOWN_IMAGE_FRAME_CLASS_NAME = cn(
  "aspect-video w-full overflow-hidden bg-muted/60 align-middle",
  CHAT_MARKDOWN_MEDIA_MAX_WIDTH_CLASS_NAME,
  CHAT_MARKDOWN_MEDIA_FRAME_CLASS_NAME,
);

/**
 * A standalone image holds a 16:9 slot (or its authored size) until it has
 * decoded, so a timeline row moves at most once: when the natural size arrives.
 * An image that cannot load is not shown at all: an empty "unavailable" box is
 * only clutter to the person reading. A cause they can fix gets one line. A bare `<img>` is zero height until
 * then. Once decoded the image renders bare again so its box, hit area, and
 * alignment are exactly the image's own. Inline images (badges, icons in a
 * sentence) skip the slot: a placeholder taller than the image would move the
 * page more than the image does.
 *
 * Callers key this on the file's identity, not its URL: a re-signed URL for
 * the same file keeps the decoded image on screen while the new bytes arrive,
 * and a different file starts from the slot again.
 */
function ChatMarkdownImage(props: {
  /** Null while the URL is being resolved; the last decoded image stays up. */
  readonly src: string | null;
  readonly sourceFailed?: boolean | undefined;
  /** Why the source failed, when the cause is known. */
  readonly unavailableDetail?: string | undefined;
  readonly alt: string;
  readonly copyMarkdown: string | undefined;
  readonly standalone: boolean;
  readonly className?: string | undefined;
  readonly style?: CSSProperties | undefined;
  /** Sanitized authored attributes (`id`, `align`, …) that fragment links and layout rely on. */
  readonly imageProps?:
    | Omit<ComponentProps<"img">, "src" | "alt" | "className" | "style">
    | undefined;
  readonly actionsSource: MediaActionSource;
  readonly revision?: string | undefined;
  readonly originalUrl?: string | undefined;
  readonly onImageExpand?: ((preview: ExpandedImagePreview) => void) | undefined;
}) {
  const [loadedSrc, setLoadedSrc] = useState<string | null>(null);
  const [failedSrc, setFailedSrc] = useState<string | null>(null);
  const display = useEnvironmentObjectUrl(props.src);
  const src = display.url ?? loadedSrc;
  // A renewed link that could not be downloaded leaves the picture that is on screen.
  const failed =
    (display.error !== null && src === null) ||
    props.sourceFailed === true ||
    (src !== null && failedSrc === src);
  const retry = useCallback(() => setFailedSrc(null), []);
  useRetryOnline(src !== null && failedSrc === src, retry);
  // A failure forgets the decoded image so the next URL loads behind the slot.
  const settled = src !== null && !failed && (!props.standalone || loadedSrc !== null);
  // Cached images are complete before `onLoad` can fire.
  const markLoadedIfComplete = useCallback(
    (image: HTMLImageElement | null) => {
      if (!image) return;
      if (image.complete && image.naturalWidth > 0) setLoadedSrc(image.currentSrc || image.src);
      markdownImageItems.set(image, {
        src,
        name: props.alt.trim() || "image",
        actionsSource: props.actionsSource,
        ...(props.originalUrl ? { originalUrl: props.originalUrl } : {}),
      });
      return cancelDetachedImage(image);
    },
    [props.actionsSource, props.alt, props.originalUrl, src],
  );
  const imageEvents = (loadingSrc: string) => ({
    onLoad: () => {
      setLoadedSrc(loadingSrc);
      setFailedSrc(null);
    },
    onError: () => {
      setFailedSrc(loadingSrc);
      setLoadedSrc(null);
    },
  });

  if (failed) {
    // Nothing to see, so nothing is drawn. The one exception is a cause the person can fix
    // (SSHCode has no access to the file): that gets a one-line note, never an empty box.
    return props.unavailableDetail ? (
      <ChatMarkdownImageFallback
        alt={props.alt}
        copyMarkdown={props.copyMarkdown}
        actionsSource={props.actionsSource}
        detail={props.unavailableDetail}
      />
    ) : null;
  }
  if (settled) {
    return (
      <MessageImageActions key={props.revision} source={props.actionsSource}>
        <img
          {...props.imageProps}
          ref={markLoadedIfComplete}
          src={src}
          alt={props.alt}
          data-markdown-copy={props.copyMarkdown}
          decoding="async"
          draggable={desktopMediaEnabled()}
          className={cn(
            CHAT_MARKDOWN_IMAGE_SIZE_CLASS_NAME,
            props.className,
            props.onImageExpand && "cursor-zoom-in",
          )}
          style={props.style}
          {...expandableMarkdownImageProps(props.onImageExpand, props.alt)}
          {...imageEvents(src)}
        />
      </MessageImageActions>
    );
  }
  if (!props.standalone) {
    return (
      <span
        id={props.imageProps?.id}
        data-markdown-copy={props.copyMarkdown}
        role="status"
        aria-label="Loading image"
        className={CHAT_MARKDOWN_MEDIA_LAYOUT_CLASS_NAME}
      />
    );
  }
  return (
    <MediaActions source={props.actionsSource}>
      <span
        id={props.imageProps?.id}
        data-markdown-copy={props.copyMarkdown}
        className={cn(
          CHAT_MARKDOWN_MEDIA_LAYOUT_CLASS_NAME,
          CHAT_MARKDOWN_IMAGE_FRAME_CLASS_NAME,
          "relative",
        )}
        style={props.style}
        role="status"
        aria-label="Loading image"
      >
        {src !== null ? (
          <img
            ref={markLoadedIfComplete}
            src={src}
            alt={props.alt}
            decoding="async"
            draggable={false}
            className="invisible absolute inset-0 size-full"
            {...imageEvents(src)}
          />
        ) : null}
      </span>
    </MediaActions>
  );
}

function ChatMarkdownVideo(props: {
  readonly src: string | null;
  readonly alt: string;
  readonly copyMarkdown: string | undefined;
  readonly originalUrl?: string | undefined;
  readonly sourceFailed?: boolean | undefined;
  readonly revision?: string | undefined;
  readonly style?: CSSProperties | undefined;
  readonly mediaIdentity?: string | undefined;
  readonly actionsSource?: MediaActionSource | undefined;
  readonly onRetry?: (() => Promise<unknown>) | undefined;
}) {
  return (
    <MediaVideoPlayer
      key={props.mediaIdentity ?? props.copyMarkdown ?? props.src}
      src={props.src}
      sourceFailed={props.sourceFailed}
      revision={props.revision}
      label={props.alt}
      originalUrl={props.originalUrl}
      style={props.style}
      copyMarkdown={props.copyMarkdown}
      className={cn(
        CHAT_MARKDOWN_MEDIA_LAYOUT_CLASS_NAME,
        CHAT_MARKDOWN_MEDIA_MAX_WIDTH_CLASS_NAME,
        "w-full",
      )}
      videoClassName={cn(
        CHAT_MARKDOWN_MEDIA_BOUNDS_CLASS_NAME,
        CHAT_MARKDOWN_MEDIA_FRAME_CLASS_NAME,
      )}
      compactFailure
      onRetry={props.onRetry}
      actionsSource={props.actionsSource}
    />
  );
}

/**
 * What last changed the files beside an open document, whose pictures are then checked again. In a
 * chat it stays null: an answer keeps the pictures it was given with.
 */
export const FilesChangedContext = React.createContext<string | null>(null);

/** A signed address lasts an hour. The next one takes over while this one is still good. */
const KEEP_ADDRESS_MS = 50 * 60_000;

/**
 * The server signs a new address at each check. A version of a file keeps the one it was first
 * shown with, so that only a changed file is loaded again.
 */
function useAddressOfVersion(asset: AssetUrlState): string | null {
  const [kept, setKept] = useState<{ version: string; url: string; expiresAt: number } | null>(
    null,
  );
  if (asset._tag !== "Success") return null;
  const { url, expiresAt, fileRevision } = asset;
  if (fileRevision === undefined) return url;
  // The same file has another address after a connection moved.
  const version = `${new URL(url).origin} ${fileRevision}`;
  if (
    kept?.version === version &&
    (kept.url === url || expiresAt - kept.expiresAt < KEEP_ADDRESS_MS)
  )
    return kept.url;
  setKept({ version, url, expiresAt });
  return url;
}

/** Environment-hosted media loads through an exact-file signed asset URL. */
export const ChatMarkdownAssetImage = memo(function ChatMarkdownAssetImage(props: {
  readonly environmentId: EnvironmentId;
  readonly resource: Extract<
    AssetResource,
    {
      readonly _tag:
        | "attachment"
        | "workspace-file"
        | "media-file"
        | "github-media"
        | "tool-output-image";
    }
  >;
  readonly kind?: "image" | "video" | "audio";
  readonly alt: string;
  readonly copyMarkdown?: string;
  readonly srcFragment?: string;
  /** Reserve a slot while loading; off for images that share a line with text. */
  readonly standalone?: boolean | undefined;
  /** Caps the box height in rem while keeping the image's ratio; 30 by default. */
  readonly maxHeightRem?: number | undefined;
  readonly style?: CSSProperties | undefined;
  readonly className?: string | undefined;
  /** Sanitized authored attributes (`id`, `align`, …) that fragment links and layout rely on. */
  readonly imageProps?:
    | Omit<ComponentProps<"img">, "src" | "alt" | "className" | "style">
    | undefined;
  /** Where the media also lives on the web, for the failure state's escape hatch. */
  readonly originalUrl?: string | undefined;
  /** The workspace media frame, on by default; off for media that keeps the author's own box. */
  readonly framed?: boolean | undefined;
  /** Loaded instead of the failure state when no URL can be signed, such as against a server
      too old to know this resource. Only safe when the client can reach it directly. */
  readonly fallbackSrc?: string | undefined;
  readonly workspaceRoot?: string | undefined;
  readonly onImageExpand?: ((preview: ExpandedImagePreview) => void) | undefined;
}) {
  const assetUrl = useAssetUrlState(props.environmentId, props.resource);
  const refreshAssetUrl = useAssetUrlRefresh(props.environmentId, props.resource);
  const resource = props.resource;
  useWorkspaceMutationRefresh({
    firstLoad: assetUrl._tag === "Loading",
    mutationId: React.useContext(FilesChangedContext),
    refresh: () => void refreshAssetUrl().catch(() => undefined),
    resourceKey: JSON.stringify([props.environmentId, resource]),
  });
  const path =
    resource._tag === "media-file"
      ? resource.path
      : resource._tag === "workspace-file" && props.workspaceRoot
        ? `${props.workspaceRoot.replace(/[\\/]+$/, "")}/${resource.path}`
        : undefined;
  const reference = path
    ? mediaFileReference(path, props.workspaceRoot)
    : props.originalUrl
      ? mediaUrlReference(props.originalUrl)
      : undefined;
  const relativePath = reference?.kind === "file" ? reference.relativePath : undefined;
  const fallbackSrc = assetUrl._tag === "Failure" ? props.fallbackSrc : undefined;
  const address = useAddressOfVersion(assetUrl);
  const src =
    address !== null
      ? address + (props.srcFragment ?? "")
      : fallbackSrc === undefined
        ? null
        : fallbackSrc + (props.srcFragment ?? "");
  // The server reads the pixel size from the file header, so the slot can be
  // the image's final box instead of a 16:9 guess. An authored size wins; a
  // caller's height cap shrinks the box while keeping the ratio.
  const openingSize =
    resource._tag === "media-file" && resource.scope && assetUrl._tag === "Loading"
      ? use(OpeningImageSizes)?.find(
          (image) => image.messageId === resource.scope && image.path === resource.path,
        )
      : undefined;
  const knownSize = assetUrl._tag === "Success" ? assetUrl.imageDimensions : openingSize;
  const maxHeightRem = props.maxHeightRem ?? 30;
  const style =
    props.style ??
    (knownSize
      ? authoredImageSizeStyle(knownSize.width, knownSize.height, maxHeightRem)
      : maxHeightRem !== 30
        ? { maxHeight: `${maxHeightRem}rem` }
        : undefined);
  const actionsSource: MediaActionSource = {
    kind: props.kind ?? "image",
    name: props.alt || (props.kind ?? "image"),
    src,
    ...(fallbackSrc === undefined
      ? { asset: { environmentId: props.environmentId, resource } }
      : {}),
    ...(reference ? { reference } : {}),
    ...(relativePath && (resource._tag === "media-file" || resource._tag === "workspace-file")
      ? {
          onOpenFile: () =>
            useRightPanelStore
              .getState()
              .openFile(
                { environmentId: props.environmentId, threadId: resource.threadId },
                relativePath,
              ),
        }
      : {}),
  };

  // An attachment never changes. Older servers do not name the version of other files.
  const revision =
    resource._tag === "attachment"
      ? resource.attachmentId
      : assetUrl._tag === "Success"
        ? assetUrl.fileRevision
        : undefined;

  if (props.kind === "audio") {
    return (
      <MediaAudioPlayer
        key={JSON.stringify([props.environmentId, props.resource])}
        src={src}
        revision={revision}
        sourceFailed={assetUrl._tag === "Failure" && fallbackSrc === undefined}
        label={props.alt}
        copyMarkdown={props.copyMarkdown}
        onRetry={refreshAssetUrl}
        actionsSource={actionsSource}
      />
    );
  }
  if (props.kind === "video") {
    return (
      <ChatMarkdownVideo
        src={src}
        revision={revision}
        sourceFailed={assetUrl._tag === "Failure" && fallbackSrc === undefined}
        alt={props.alt}
        copyMarkdown={props.copyMarkdown}
        originalUrl={props.originalUrl}
        style={props.style}
        mediaIdentity={JSON.stringify([props.environmentId, props.resource, props.srcFragment])}
        onRetry={refreshAssetUrl}
        actionsSource={actionsSource}
      />
    );
  }

  return (
    <ChatMarkdownImage
      key={JSON.stringify([props.environmentId, props.resource, props.srcFragment])}
      src={src}
      revision={revision}
      sourceFailed={assetUrl._tag === "Failure" && fallbackSrc === undefined}
      unavailableDetail={
        assetUrl._tag === "Failure" &&
        assetUrl.reason === "missing-file-access" &&
        fallbackSrc === undefined
          ? MISSING_FILE_ACCESS_MESSAGE
          : undefined
      }
      alt={props.alt}
      copyMarkdown={props.copyMarkdown}
      standalone={props.standalone ?? true}
      className={cn(
        props.framed === false ? undefined : CHAT_MARKDOWN_WORKSPACE_IMAGE_CLASS_NAME,
        props.className,
      )}
      style={style}
      imageProps={props.imageProps}
      actionsSource={actionsSource}
      originalUrl={props.originalUrl}
      onImageExpand={props.onImageExpand}
    />
  );
});

let linkGraphemes: Intl.Segmenter | undefined;

// Keep the icon with a whole character. The chat's overflow-wrap handles long
// addresses without a break opportunity inside every word and emoji.
function leadingExternalLinkTextLength(text: string): number {
  const protocol = /^(?:https?:\/\/)/i.exec(text)?.[0];
  if (protocol) return protocol.length;
  linkGraphemes ??= new Intl.Segmenter(undefined, { granularity: "grapheme" });
  return linkGraphemes.segment(text).containing(0)?.segment.length ?? 0;
}

function plainHastText(node: unknown): string | null {
  if (!node || typeof node !== "object" || !("children" in node) || !Array.isArray(node.children)) {
    return null;
  }
  const parts = node.children.map((child) => {
    if (
      child &&
      typeof child === "object" &&
      "type" in child &&
      child.type === "text" &&
      "value" in child &&
      typeof child.value === "string"
    ) {
      return child.value;
    }
    return null;
  });
  return parts.every((part) => part !== null) ? parts.join("") : null;
}

/**
 * The anchor's words, gathered through any nesting. A context label that picked up emphasis or a
 * code span still has to read as its label; `plainHastText` gives up on the first non-text child,
 * which would leave the raw context id showing in its place.
 */
function hastPlainTextDeep(node: unknown): string {
  if (!node || typeof node !== "object") return "";
  if ("type" in node && node.type === "text" && "value" in node && typeof node.value === "string") {
    return node.value;
  }
  if (!("children" in node) || !Array.isArray(node.children)) return "";
  return node.children.map(hastPlainTextDeep).join("");
}

/**
 * Whether the link carries any words of its own. An anchor that is only an image — a badge, a
 * "Fix in Cursor" button — already shows its identity, and a favicon bolted on in front of it
 * is a stray logo rather than a hint.
 */
function hastHasText(node: unknown): boolean {
  if (!node || typeof node !== "object") return false;
  if (
    "type" in node &&
    node.type === "text" &&
    "value" in node &&
    typeof node.value === "string" &&
    node.value.trim().length > 0
  ) {
    return true;
  }
  return "children" in node && Array.isArray(node.children) && node.children.some(hastHasText);
}

const SANITIZED_FRAGMENT_PREFIX = "user-content-";

function decodeMarkdownFragmentId(href: string): string {
  const encodedId = href.slice(1);
  try {
    return decodeURIComponent(encodedId);
  } catch {
    return encodedId;
  }
}

function normalizeSanitizedFragmentId(id: string): string {
  let normalizedId = id;
  while (normalizedId.startsWith(SANITIZED_FRAGMENT_PREFIX)) {
    normalizedId = normalizedId.slice(SANITIZED_FRAGMENT_PREFIX.length);
  }
  return normalizedId;
}

/** The heading, or other named place, of a rendered document that `#id` leads to. */
export function findMarkdownHeading(root: ParentNode, id: string): HTMLElement | undefined {
  const targets = [...root.querySelectorAll<HTMLElement>("[id]")];
  const fragments = numberFragments(
    targets.map((target) => ({
      id: normalizeSanitizedFragmentId(target.id),
      name: target.dataset.headingName,
    })),
  );
  const fragment = normalizeSanitizedFragmentId(id);
  return (
    targets[fragments.indexOf(fragment)] ??
    [...root.querySelectorAll<HTMLAnchorElement>("a[name]")].find(
      (anchor) => normalizeSanitizedFragmentId(anchor.name) === fragment,
    )
  );
}

function findMarkdownFragmentTarget(anchor: HTMLAnchorElement, href: string): HTMLElement | null {
  const decodedId = decodeMarkdownFragmentId(href);
  const normalizedId = normalizeSanitizedFragmentId(decodedId);
  const matchesFragment = (element: HTMLElement) =>
    element.id === decodedId || normalizeSanitizedFragmentId(element.id) === normalizedId;
  const markdownRoot = anchor.closest<HTMLElement>(".chat-markdown");
  const localTarget = markdownRoot && findMarkdownHeading(markdownRoot, normalizedId);
  if (localTarget) return localTarget;
  // As in a browser, `#` and `#top` lead to the start of the document.
  if (/^(?:top)?$/i.test(decodedId)) return markdownRoot;

  // A hidden kept chat has the same ids; only a target on screen counts.
  const byId = document.getElementById(decodedId);
  if (byId && isRenderedElement(byId)) return byId;
  return (
    Array.from(document.querySelectorAll<HTMLElement>("[id]")).find(
      (element) => matchesFragment(element) && isRenderedElement(element),
    ) ?? null
  );
}

function handleMarkdownFragmentClick(event: ReactMouseEvent<HTMLAnchorElement>, href: string) {
  if (
    event.defaultPrevented ||
    event.button !== 0 ||
    event.metaKey ||
    event.ctrlKey ||
    event.shiftKey ||
    event.altKey
  ) {
    return;
  }

  // Never let the browser follow the fragment or write it to the URL: desktop keeps
  // its route in the hash, so replacing the hash navigates away from the thread.
  event.preventDefault();
  findMarkdownFragmentTarget(event.currentTarget, href)?.scrollIntoView({ block: "start" });
}

type HeadingHastNode = {
  type?: string;
  tagName?: string;
  properties?: Record<string, unknown>;
  children?: HeadingHastNode[];
};

/**
 * Gives headings without an authored id GitHub's slug id, deduplicated per document. Like the
 * sanitizer's ids, they carry the `user-content-` prefix so they cannot clobber app element ids;
 * fragment lookup strips it.
 */
export function rehypeHeadingIds() {
  return (tree: HeadingHastNode) => {
    // Every id already in the document, authored or assigned, so a suffix never
    // lands on one that exists: `Setup`, `Setup`, `Setup-1` get three distinct ids.
    const taken = new Set<string>();
    const collect = (node: HeadingHastNode) => {
      const id = node.properties?.id;
      if (typeof id === "string") taken.add(id);
      node.children?.forEach(collect);
    };
    collect(tree);
    const nextSuffix = new Map<string, number>();
    const visit = (node: HeadingHastNode) => {
      if (node.type === "element" && node.tagName && /^h[1-6]$/.test(node.tagName)) {
        const slug = githubHeadingSlug(hastPlainTextDeep(node));
        if (node.properties?.id === undefined && slug) {
          let count = nextSuffix.get(slug) ?? 0;
          let id = `${SANITIZED_FRAGMENT_PREFIX}${slug}`;
          while (taken.has(id)) {
            count += 1;
            id = `${SANITIZED_FRAGMENT_PREFIX}${slug}-${count}`;
          }
          nextSuffix.set(slug, count);
          taken.add(id);
          node.properties = {
            ...node.properties,
            id,
            ...(count > 0 ? { dataHeadingName: slug } : {}),
          };
        }
        return;
      }
      node.children?.forEach(visit);
    };
    visit(tree);
  };
}

type InlineHastNode = HeadingHastNode & { value?: string };

/**
 * Keeps the comma or full stop after a link or inline code on its line. File links render as
 * chips, and a browser may break a line between a chip and the punctuation that follows it.
 */
export function rehypeKeepTrailingPunctuation() {
  const visit = (node: InlineHastNode) => {
    const children = node.children as InlineHastNode[] | undefined;
    if (!children || node.tagName === "pre") return;
    for (let index = 0; index < children.length; index += 1) {
      const child = children[index]!;
      visit(child);
      if (child.tagName !== "a" && child.tagName !== "code") continue;
      const next = children[index + 1];
      const punctuation =
        next?.type === "text" ? /^[.,;:!?)\]]+/.exec(next.value ?? "")?.[0] : undefined;
      if (!next || !punctuation) continue;
      children[index] = {
        type: "element",
        tagName: "span",
        properties: { className: ["chat-markdown-tail"] },
        children: [child, { type: "text", value: punctuation } as InlineHastNode],
      };
      next.value = next.value!.slice(punctuation.length);
    }
  };
  return (tree: HeadingHastNode) => visit(tree);
}

const RTL_LETTER = /[\u0590-\u08ff\ufb1d-\ufdff\ufe70-\ufefc]/;
const DIRECTED_BLOCK = /^(?:p|h[1-6]|ul|ol|blockquote|table)$/;

/**
 * Blocks in Arabic, Hebrew or another right-to-left script read from the right, with their
 * bullets, quote bar and columns. The first letter outside code decides, but a block that only
 * starts with a Latin name goes by most of its words. List items and cells follow their list or
 * table.
 */
export function rehypeTextDirection() {
  type Words = { left: number; right: number; first?: "rtl" | "ltr" };
  const countWords = (node: InlineHastNode, words: Words): Words => {
    if (node.tagName === "pre" || node.tagName === "code") return words;
    // Up to the next space, so an address is one word.
    for (const [, letter] of node.type === "text"
      ? (node.value ?? "").matchAll(/(\p{L})\S*/gu)
      : []) {
      const direction = RTL_LETTER.test(letter!) ? "rtl" : "ltr";
      words.first ??= direction;
      words[direction === "rtl" ? "right" : "left"] += 1;
    }
    node.children?.forEach((child) => countWords(child, words));
    return words;
  };
  const textDirection = (node: InlineHastNode) => {
    const { first, left, right } = countWords(node, { left: 0, right: 0 });
    return right > left ? "rtl" : first;
  };
  const visit = (node: InlineHastNode, inherited: unknown) => {
    let direction = node.properties?.dir ?? inherited;
    if (node.properties?.dir === undefined && DIRECTED_BLOCK.test(node.tagName ?? "")) {
      const own = textDirection(node) ?? inherited;
      if (own !== inherited) node.properties = { ...node.properties, dir: (direction = own) };
    }
    node.children?.forEach((child) => visit(child, direction));
  };
  return (tree: HeadingHastNode, file: { readonly value?: unknown }) => {
    if (RTL_LETTER.test(String(file.value))) visit(tree, "ltr");
  };
}

// Heading ids are added after sanitizing, which would prefix them a second time.
const CHAT_MARKDOWN_RENDER_REHYPE_PLUGINS = [
  ...CHAT_MARKDOWN_REHYPE_PLUGINS,
  rehypeHeadingIds,
  rehypeTextDirection,
  rehypeKeepTrailingPunctuation,
  rehypeFileLocations,
] satisfies NonNullable<ReactMarkdownOptions["rehypePlugins"]>;

const CHAT_MARKDOWN_LITERAL_HTML_REHYPE_PLUGINS = [
  rehypeHeadingIds,
  rehypeTextDirection,
  rehypeKeepTrailingPunctuation,
  rehypeFileLocations,
] satisfies NonNullable<ReactMarkdownOptions["rehypePlugins"]>;

function MarkdownExternalLinkContent({
  host,
  plainText,
  children,
}: {
  host: string;
  plainText: string | null;
  children: ReactNode;
}) {
  if (plainText) {
    const leadingLength = leadingExternalLinkTextLength(plainText);
    return (
      <>
        <span className="whitespace-nowrap">
          <MarkdownLinkFavicon host={host} />
          {plainText.slice(0, leadingLength)}
        </span>
        {plainText.slice(leadingLength)}
      </>
    );
  }

  const childNodes = Children.toArray(children);
  const firstChild = childNodes[0];

  if (typeof firstChild === "string" && firstChild.length > 0) {
    const leadingLength = leadingExternalLinkTextLength(firstChild);
    return (
      <>
        <span className="whitespace-nowrap">
          <MarkdownLinkFavicon host={host} />
          {firstChild.slice(0, leadingLength)}
        </span>
        {firstChild.slice(leadingLength)}
        {childNodes.slice(1)}
      </>
    );
  }

  return (
    <>
      <span className="whitespace-nowrap">
        <MarkdownLinkFavicon host={host} />
        {firstChild}
      </span>
      {childNodes.slice(1)}
    </>
  );
}

const MarkdownFileLink = memo(function MarkdownFileLink({
  environmentId,
  href,
  targetPath,
  iconPath,
  displayPath,
  panelPath,
  place,
  label: originalLabel,
  copyMarkdown,
  theme,
  threadRef,
  onOpen,
  onOpenInPanel,
  openInEditorMenuLabel,
  onOpenInBrowser,
  onOpenMedia,
  onReveal,
  revealLabel,
}: MarkdownFileLinkProps) {
  const label = usePrivacyLabel()("File", iconPath, originalLabel);
  const handleOpenInEditor = useCallback(() => {
    if (!onOpen) {
      return;
    }
    void runMarkdownFileAction(() => onOpen(targetPath), {
      operation: "open-file-in-editor",
      target: targetPath,
      title: "Could not open file",
    });
  }, [onOpen, targetPath]);

  const handleOpenInFilePreview = useCallback(() => {
    if (threadRef && panelPath) {
      onOpenInPanel(panelPath, place);
      return;
    }
    if (onOpenMedia) {
      onOpenMedia();
      return;
    }
    handleOpenInEditor();
  }, [handleOpenInEditor, onOpenInPanel, onOpenMedia, panelPath, place, threadRef]);

  const handleOpenInBrowser = useCallback(() => {
    if (!onOpenInBrowser) {
      return;
    }
    void runMarkdownFileAction(onOpenInBrowser, {
      operation: "open-file-in-browser",
      target: targetPath,
      title: "Could not open file in browser",
    });
  }, [onOpenInBrowser, targetPath]);

  const handleRevealInFileManager = useCallback(() => {
    if (!onReveal) {
      return;
    }
    void runMarkdownFileAction(onReveal, {
      operation: "reveal-file-in-file-manager",
      target: targetPath,
      title: "Could not reveal file",
    });
  }, [onReveal, targetPath]);

  const handleCopy = useCallback(
    (value: string, title: string) => {
      void writeTextToClipboard(value, "path").then(
        () => {
          toastManager.add({
            type: "success",
            title: `${title} copied`,
            description: value,
            data: { whenNamesHidden: { description: privacyLabel(true, "File", iconPath, value) } },
          });
        },
        (failure) => {
          const error = isClipboardWriteError(failure) ? failure.cause : failure;
          reportMarkdownActionFailure(
            { operation: "copy-file-path", target: targetPath, copyTarget: title },
            error,
          );
          toastManager.add(
            stackedThreadToast({
              type: "error",
              title: `Could not copy ${title.toLowerCase()}`,
              description: error instanceof Error ? error.message : "An error occurred.",
              data: privateFileError,
            }),
          );
        },
      );
    },
    [iconPath, targetPath],
  );

  const showFileContextMenu = useCallback(
    async (position: { x: number; y: number }) => {
      const api = readLocalApi();
      if (!api) return;
      // Built before the `try`: the React Compiler cannot compile one holding conditionals.
      const items = [
        ...(onOpenMedia ? ([{ id: "preview-media", label: "Preview media" }] as const) : []),
        ...(onOpen ? ([{ id: "open", label: openInEditorMenuLabel }] as const) : []),
        ...(onOpenInBrowser
          ? ([{ id: "open-in-browser", label: "Open in integrated browser" }] as const)
          : []),
        ...(onReveal && revealLabel ? ([{ id: "reveal", label: revealLabel }] as const) : []),
        ...(threadRef && isAbsolutePath(iconPath) && canCopyFile(threadRef.environmentId)
          ? ([{ id: "copy-file", label: "Copy file" }] as const)
          : []),
        { id: "copy-relative", label: "Copy relative path" },
        { id: "copy-full", label: "Copy full path" },
      ] as const;

      try {
        const clicked = await api.contextMenu.show(items, position);

        if (clicked === "preview-media") {
          if (onOpenMedia) onOpenMedia();
          return;
        }
        if (clicked === "open") {
          handleOpenInEditor();
          return;
        }
        if (clicked === "open-in-browser") {
          handleOpenInBrowser();
          return;
        }
        if (clicked === "reveal") {
          handleRevealInFileManager();
          return;
        }
        if (clicked === "copy-file") {
          if (threadRef) void copyLinkedFile({ ...threadRef, absolutePath: iconPath });
          return;
        }
        if (clicked === "copy-relative") {
          handleCopy(displayPath, "Relative path");
          return;
        }
        if (clicked === "copy-full") {
          handleCopy(targetPath, "Full path");
        }
      } catch (cause) {
        reportMarkdownActionFailure(
          { operation: "show-file-context-menu", target: targetPath },
          cause,
        );
      }
    },
    [
      displayPath,
      handleCopy,
      handleOpenInBrowser,
      handleOpenInEditor,
      handleRevealInFileManager,
      iconPath,
      onOpenInBrowser,
      onOpenMedia,
      onOpen,
      onReveal,
      openInEditorMenuLabel,
      revealLabel,
      targetPath,
      threadRef,
    ],
  );

  const handleContextMenu = useCallback(
    (event: ReactMouseEvent<HTMLElement> | ReactKeyboardEvent<HTMLElement>) => {
      if (
        "key" in event &&
        (event.defaultPrevented ||
          !(event.key === "ContextMenu" || (event.shiftKey && event.key === "F10")))
      )
        return;
      event.preventDefault();
      event.stopPropagation();
      const position =
        "key" in event || (event.clientX === 0 && event.clientY === 0)
          ? (() => {
              const bounds = event.currentTarget.getBoundingClientRect();
              return { x: bounds.left, y: bounds.bottom };
            })()
          : { x: event.clientX, y: event.clientY };
      void showFileContextMenu(position);
    },
    [showFileContextMenu],
  );

  const canOpenInEditor = onOpen !== undefined;
  const canOpenInBrowser = onOpenInBrowser !== undefined;
  const canOpenInPanel = threadRef !== undefined && Boolean(panelPath);
  const hasPrimaryAction = hasMarkdownFilePrimaryAction({
    canOpenInEditor,
    canOpenInBrowser,
    canOpenInPanel,
    canOpenMedia: onOpenMedia !== undefined,
  });
  const useBrowserPrimaryAction = shouldUseMarkdownFileBrowserPrimaryAction({
    iconPath,
    canOpenInEditor,
    canOpenInBrowser,
    canOpenInPanel,
  });

  let anchor = <a href={href} />;
  if (threadRef && isAbsolutePath(iconPath)) {
    anchor = <a href={href} {...fileDragProps({ ...threadRef, absolutePath: iconPath })} />;
  }
  if (onOpenMedia && threadRef && desktopMediaEnabled()) {
    const media = resolveMediaSource(href, {
      threadId: threadRef.threadId,
      resolvedFilePath: iconPath,
    });
    if (media?.access === "environment" && media.kind === "image") {
      anchor = imageDragTarget(
        {
          kind: media.kind,
          name: media.name,
          src: null,
          asset: { environmentId: threadRef.environmentId, resource: media.resource },
        },
        <a href={href} />,
      );
    }
  }

  return (
    <Tooltip>
      <TooltipTrigger
        render={
          hasPrimaryAction ? (
            <ContextChip
              kind="mention"
              render={anchor}
              data-markdown-file-link
              data-markdown-copy={copyMarkdown}
              onClick={(event) => {
                event.preventDefault();
                event.stopPropagation();
                if (onOpen && shouldOpenMarkdownFileLinkInEditor(event)) {
                  handleOpenInEditor();
                  return;
                }
                if (useBrowserPrimaryAction) {
                  handleOpenInBrowser();
                  return;
                }
                handleOpenInFilePreview();
              }}
              onContextMenu={handleContextMenu}
              onKeyDown={handleContextMenu}
            >
              <FileTagChipContent
                path={iconPath}
                environmentId={environmentId}
                label={label}
                theme={theme}
              />
            </ContextChip>
          ) : (
            <ContextChip
              kind="mention"
              render={<button type="button" />}
              aria-label={`File options for ${label}`}
              aria-haspopup="menu"
              className="select-text"
              data-markdown-file-link
              data-markdown-copy={copyMarkdown}
              onClick={handleContextMenu}
              onContextMenu={handleContextMenu}
              onKeyDown={handleContextMenu}
            >
              <FileTagChipContent
                path={iconPath}
                environmentId={environmentId}
                label={label}
                theme={theme}
              />
            </ContextChip>
          )
        }
      />
      <TooltipPopup side="top" variant="code">
        {/* The full path: the chip already shows the shortened form, and a link
            to the workspace root collapses to a bare label that repeats it. */}
        <div className="overflow-x-auto whitespace-nowrap scrollbar-thumb-border/78 scrollbar-track-transparent [scrollbar-width:thin] [&::-webkit-scrollbar]:h-1.5 [&::-webkit-scrollbar-thumb]:rounded-full [&::-webkit-scrollbar-thumb]:bg-border/78 [&::-webkit-scrollbar-track]:bg-transparent">
          <WorkspaceEntryTooltip path={iconPath} label={targetPath} environmentId={environmentId} />
        </div>
      </TooltipPopup>
    </Tooltip>
  );
}, areMarkdownFileLinkPropsEqual);

function areMarkdownFileLinkPropsEqual(
  previous: Readonly<MarkdownFileLinkProps>,
  next: Readonly<MarkdownFileLinkProps>,
): boolean {
  return (
    previous.href === next.href &&
    previous.targetPath === next.targetPath &&
    previous.iconPath === next.iconPath &&
    previous.environmentId === next.environmentId &&
    previous.displayPath === next.displayPath &&
    previous.panelPath === next.panelPath &&
    previous.place === next.place &&
    previous.label === next.label &&
    previous.copyMarkdown === next.copyMarkdown &&
    previous.theme === next.theme &&
    previous.threadRef === next.threadRef &&
    previous.onOpen === next.onOpen &&
    previous.onOpenInPanel === next.onOpenInPanel &&
    previous.openInEditorMenuLabel === next.openInEditorMenuLabel &&
    previous.onOpenInBrowser === next.onOpenInBrowser &&
    previous.onOpenMedia === next.onOpenMedia &&
    previous.onReveal === next.onReveal &&
    previous.revealLabel === next.revealLabel
  );
}

function markdownUrlTransform(href: string) {
  if (parseAssistantCitationHref(href)) return href;
  if (parseComposerContextHref(href)) return href;
  if (parseThreadLinkHref(href) || parseModelLinkHref(href)) return href;
  if (isWindowsDrivePathHref(href)) return href;
  return rewriteMarkdownFileUriHref(href) ?? defaultUrlTransform(href);
}

// Re-emit highlighted content as markdown so copying out of the rendered
// view keeps links, emphasis, lists, and code fences intact.

/** `imageBaseDir` is only given for a file, whose links can start at the repository's root. */
function resolveHrefInFile(
  href: string,
  cwd: string | undefined,
  imageBaseDir: string | undefined,
): string {
  return cwd && workspaceRelativeFilePath(imageBaseDir ?? "", cwd) !== null
    ? repositoryRootHref(href, cwd)
    : href;
}

function fileLinkSourcesKey(
  text: string,
  prose: boolean,
  cwd: string | undefined,
  imageBaseDir: string | undefined,
): string {
  const hrefs = extractMarkdownLinkHrefs(renderCodexInlineDirectivesAsMarkdown(text))
    .filter((href) => !parseComposerContextHref(href))
    .map((href) => resolveHrefInFile(normalizeMarkdownLinkHrefKey(href), cwd, imageBaseDir))
    .filter((href) => resolveMarkdownFileLinkMeta(href, cwd, imageBaseDir ?? cwd));
  const spans = extractInlineCodeSpans(text).filter((span) =>
    resolveInlineCodeFileLinkMeta(span, cwd, imageBaseDir ?? cwd),
  );
  if (prose && cwd) for (const { path } of findFileLocations(text)) spans.push(path);
  return JSON.stringify([[...new Set(hrefs)], [...new Set(spans)]]);
}

function resolveFileLinkSources(
  key: string,
  cwd: string | undefined,
  imageBaseDir: string | undefined,
) {
  const [hrefs, spans] = JSON.parse(key) as [string[], string[]];
  const markdownFileLinkMetaByHref = new Map<string, MarkdownFileLinkMeta>();
  for (const href of hrefs) {
    const meta = resolveMarkdownFileLinkMeta(href, cwd, imageBaseDir ?? cwd);
    if (meta) markdownFileLinkMetaByHref.set(href, meta);
  }
  const inlineCodeFileLinkMetaByText = new Map<string, MarkdownFileLinkMeta>();
  for (const span of spans) {
    const meta = resolveInlineCodeFileLinkMeta(span, cwd, imageBaseDir ?? cwd);
    if (meta) inlineCodeFileLinkMetaByText.set(span, meta);
  }
  const fileLinkParentSuffixByPath = buildFileLinkParentSuffixByPath([
    ...[...markdownFileLinkMetaByHref.values()].map((meta) => meta.filePath),
    ...[...inlineCodeFileLinkMetaByText.values()].map((meta) => meta.filePath),
  ]);
  return { markdownFileLinkMetaByHref, inlineCodeFileLinkMetaByText, fileLinkParentSuffixByPath };
}

function isExternalBlockedLocalHref(href: string | undefined): boolean {
  if (!href) return false;
  const trimmed = href.trim();
  if (/^(?:file|sandbox):/i.test(trimmed)) return true;
  if (isWindowsDrivePathHref(trimmed)) return true;
  return trimmed.startsWith("/") && !trimmed.startsWith("//");
}

function useChatMarkdownState({
  text,
  cwd,
  threadRef,
  pullRequestPanelRef,
  environmentId: explicitEnvironmentId,
  onTaskListChange,
  isStreaming = false,
  previewMarkdownFences = false,
  parseRawHtml = true,
  plainValues = false,
  skills = EMPTY_MARKDOWN_SKILLS,
  onUseArtifactTemplate,
  onRunShellCommand,
  imageBaseDir,
  assetScope,
  onImageExpand,
  renderContextReference,
  headingLevelOffset = 0,
  githubMedia = false,
  externalContent = false,
}: ChatMarkdownProps) {
  const resolvedTheme = useResolvedTheme();
  const [localMediaPreview, setLocalMediaPreview] = useState<ExpandedImagePreview | null>(null);
  const markdownRef = useRef<HTMLDivElement>(null);
  const expandMedia = onImageExpand ?? setLocalMediaPreview;
  const mediaRequestId = useRef(0);
  useEffect(() => {
    setLocalMediaPreview(null);
    return () => {
      mediaRequestId.current += 1;
    };
  }, [threadRef?.environmentId, threadRef?.threadId, explicitEnvironmentId, cwd, imageBaseDir]);
  const createAssetUrl = useAtomQueryRunner(assetEnvironment.createUrl, {
    reportFailure: false,
    refresh: true,
  });
  const searchProjectEntries = useAtomQueryRunner(projectEnvironment.searchEntries, {
    reportFailure: false,
  });
  const readFileMetadata = useAtomQueryRunner(projectEnvironment.fileMetadata, {
    reportFailure: false,
  });
  const openPreview = useAtomCommand(previewEnvironment.open, {
    reportFailure: false,
  });
  const pullRequestLinking = usePullRequestLinkActions(threadRef?.environmentId);
  const environmentId = threadRef?.environmentId ?? explicitEnvironmentId ?? null;
  const canOperateHost = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const canOperatePreview = useEnvironmentScope(environmentId, AuthPreviewOperateScope);
  const remoteOpen = useRemoteOpenResolution(environmentId);
  const canUseShellActions =
    canOperateHost &&
    canUseMarkdownFileShellActions(environmentId, remoteOpen.state.mode, remoteOpen.isResolved);
  const preparedConnection = usePreparedConnection(environmentId);
  const openMarkdownMedia = useCallback(
    (source: string, resolvedFilePath?: string, clickedImage?: HTMLImageElement | null) => {
      const requestId = ++mediaRequestId.current;
      void resolveMarkdownMediaPreview({
        source,
        resolvedFilePath,
        cwd,
        threadRef,
        httpBaseUrl:
          preparedConnection._tag === "Some" ? preparedConnection.value.httpBaseUrl : undefined,
        createAssetUrl,
        onOpenFile: threadRef
          ? (path) => useRightPanelStore.getState().openFile(threadRef, path)
          : undefined,
      }).then(
        (preview) => {
          if (preview && mediaRequestId.current === requestId) {
            const selected = preview.images[preview.index];
            expandMedia(
              selected && selected.type !== "video" && markdownRef.current
                ? markdownImageGallery(clickedImage ?? markdownRef.current, selected)
                : preview,
            );
          }
        },
        (error: unknown) => {
          if (mediaRequestId.current !== requestId) return;
          toastManager.add(
            stackedThreadToast({
              type: "error",
              title: "Media unavailable",
              description:
                error instanceof Error
                  ? error.message
                  : "The file could not be loaded. It may have been moved or deleted.",
            }),
          );
        },
      );
    },
    [createAssetUrl, cwd, expandMedia, preparedConnection, threadRef],
  );
  const serverConfig = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const pullRequestsEnabled = serverConfig?.environment.capabilities.pullRequests === true;
  const availableEditors = serverConfig?.availableEditors ?? [];
  const [preferredEditor] = usePreferredEditor(availableEditors);
  const preferredEditorMenuLabel = openInEditorMenuLabel(preferredEditor);
  const openInPreferredEditor = useOpenInPreferredEditor(environmentId, availableEditors);
  const openInEditor = useAtomCommand(shellEnvironment.openInEditor, {
    reportFailure: false,
  });
  const revealInFileManagerLabel =
    environmentId !== null &&
    serverConfig?.shellRevealInFileManager === true &&
    serverConfig.availableEditors.includes("file-manager")
      ? serverConfig.shellRevealInFileManagerKind === undefined
        ? revealInFileExplorerLabelForOs(serverConfig.environment.platform.os)
        : revealInFileExplorerLabelForKind(serverConfig.shellRevealInFileManagerKind)
      : undefined;
  const revealFileInFileManager = useCallback(
    (filePath: string) => {
      if (environmentId === null) {
        return Promise.resolve(
          AsyncResult.failure<void, PreferredEditorEnvironmentRequiredError>(
            Cause.fail(new PreferredEditorEnvironmentRequiredError({ targetPath: filePath })),
          ),
        );
      }
      if (!readEnvironmentScope(environmentId, AuthOrchestrationOperateScope)) {
        return Promise.resolve(
          AsyncResult.failure<void, Error>(
            Cause.fail(new Error("This connection cannot reveal files on this computer.")),
          ),
        );
      }
      return openInEditor({
        environmentId,
        input: { cwd: filePath, editor: "file-manager", reveal: true },
      });
    },
    [environmentId, openInEditor],
  );
  const diffThemeName = resolveDiffThemeName(resolvedTheme);
  const fileLinksKey = useMemo(
    () => fileLinkSourcesKey(text, plainValues && !externalContent, cwd, imageBaseDir),
    [text, plainValues, externalContent, cwd, imageBaseDir],
  );
  const { markdownFileLinkMetaByHref, inlineCodeFileLinkMetaByText, fileLinkParentSuffixByPath } =
    useMemo(
      () => resolveFileLinkSources(fileLinksKey, cwd, imageBaseDir),
      [fileLinksKey, cwd, imageBaseDir],
    );
  const handleCopy = useCallback((event: ReactClipboardEvent<HTMLDivElement>) => {
    const selection = window.getSelection();
    if (!selection || selection.isCollapsed || !event.clipboardData) return;
    const payload = chatMarkdownClipboardPayload(selection);
    if (!payload) return;
    event.preventDefault();
    event.clipboardData.setData("text/plain", payload.text);
    const fragment = event.clipboardData.getData(COMPOSER_CONTEXT_CLIPBOARD_MIME);
    event.clipboardData.setData(
      "text/html",
      fragment
        ? encodeComposerContextClipboardHtml(payload.text, fragment, payload.html)
        : payload.html,
    );
  }, []);
  const openChangeRequestLink = useOpenChangeRequestLink(threadRef, pullRequestPanelRef);
  const openDeferredMarkdownLink = useOpenLink(threadRef);
  // Subscribed rather than read at click time: the anchor has to decide
  // synchronously whether to intercept its `_blank`, and a subscription is what
  // makes a persisted "app" apply once settings hydrate after launch.
  const linkTargetPreference = useClientSettings((settings) => settings.browserLinkTarget);
  const resolveThreadPullRequest = useCallback(
    (href: string): (ThreadPullRequestKey & { readonly url: string }) | null => {
      if (
        threadRef === undefined ||
        readThreadShell(threadRef) === null ||
        !pullRequestLinking.canLink(href)
      )
        return null;
      const parsed = parseChangeRequestUrl(href);
      return parsed === null ? null : { ...parsed, url: href };
    },
    [pullRequestLinking, threadRef],
  );
  const linkedThreadPullRequestFor = useCallback(
    (href: string) => {
      if (threadRef === undefined || !pullRequestLinking.isLinked(readThreadShell(threadRef), href))
        return null;
      const parsed = parseChangeRequestUrl(href);
      return parsed === null ? null : { ...parsed, url: href };
    },
    [pullRequestLinking, threadRef],
  );
  const updateThreadPullRequestLink = useCallback(
    async (href: string, linked: boolean) => {
      if (threadRef === undefined || (!linked && linkedThreadPullRequestFor(href) === null)) return;
      if (!readEnvironmentScope(threadRef.environmentId, AuthOrchestrationOperateScope)) return;
      await pullRequestLinking.changeLink(threadRef, href, linked);
    },
    [linkedThreadPullRequestFor, pullRequestLinking, threadRef],
  );
  const openExternalLinkInPreview = useCallback(
    (url: string) => {
      if (!threadRef || !canOperatePreview) {
        return Promise.resolve(
          AsyncResult.failure<void, BrowserPreviewUnavailableError>(
            Cause.fail(
              new BrowserPreviewUnavailableError({
                message: "This device may not open the browser panel of that computer.",
              }),
            ),
          ),
        );
      }
      return openUrlInPreview({ threadRef, url, openPreview }).then((result) => {
        if (result._tag === "Success") recordVisitForThread(threadRef, url);
        else if (!isAtomCommandInterrupted(result)) {
          const error = squashAtomCommandFailure(result);
          if (error instanceof BrowserSettingsReadError) {
            toastManager.add(
              stackedThreadToast({
                type: "error",
                title: "Could not open link in browser",
                description: error.message,
              }),
            );
          }
        }
        return result;
      });
    },
    [canOperatePreview, openPreview, threadRef],
  );
  const encrypted = preparedConnection._tag === "Some" && preparedConnection.value.e2e === true;
  const openMarkdownFileInPreview = useCallback(
    (path: string) => {
      if (
        !threadRef ||
        preparedConnection._tag === "None" ||
        (!canOperatePreview && !(encrypted && opensAsEncryptedDownload(path)))
      ) {
        return Promise.resolve(
          AsyncResult.failure<void, BrowserPreviewUnavailableError>(
            Cause.fail(
              new BrowserPreviewUnavailableError({
                message: "Computer is not connected.",
              }),
            ),
          ),
        );
      }
      return openFileInPreview({
        threadRef,
        filePath: path,
        workspaceRoot: cwd,
        httpBaseUrl: preparedConnection.value.httpBaseUrl,
        createAssetUrl,
        openPreview,
      });
    },
    [canOperatePreview, createAssetUrl, cwd, encrypted, openPreview, preparedConnection, threadRef],
  );
  const findLinkedFile = useCallback(
    async (workspaceRelativePath: string) => {
      if (
        !cwd ||
        environmentId === null ||
        !readEnvironmentScope(environmentId, AuthFilesystemReadScope)
      ) {
        return null;
      }
      return findWorkspaceLinkedFile(workspaceRelativePath, cwd, {
        isMissing: async (path) => {
          const metadata = await readFileMetadata({
            environmentId,
            input: { path, ...(threadRef ? { threadId: threadRef.threadId } : {}) },
          });
          return metadata._tag === "Success" && metadata.value === null;
        },
        search: async (query) => {
          const result = await searchProjectEntries({
            environmentId,
            input: { cwd, query, limit: WORKSPACE_BASENAME_LOOKUP_LIMIT, kind: "file" },
          });
          return result._tag === "Success" ? result.value.entries : [];
        },
      });
    },
    [cwd, environmentId, readFileMetadata, searchProjectEntries, threadRef],
  );
  // Absolute host paths open as-is.
  const openFileInPanel = useCallback(
    (panelPath: string, place: number | string | undefined) => {
      if (!threadRef) return;
      // Claimed on every open so a synchronous one supersedes a lookup already
      // in flight.
      const isLatestLookup = claimWorkspaceBasenameLookup();
      const openAt = (path: string) =>
        useRightPanelStore.getState().openFile(threadRef, path, place);
      if (!cwd || workspaceLinkLookupQuery(panelPath, cwd) === null) {
        openAt(panelPath);
        return;
      }
      void (async () => {
        const match = await findLinkedFile(panelPath);
        if (!isLatestLookup()) return;
        openAt(match ?? panelPath);
      })();
    },
    [cwd, findLinkedFile, threadRef],
  );
  const linkedHostPath = useCallback(
    async (fileLinkMeta: MarkdownFileLinkMeta) => {
      const match = fileLinkMeta.workspaceRelativePath
        ? await findLinkedFile(fileLinkMeta.workspaceRelativePath)
        : null;
      return match && cwd ? resolvePathLinkTarget(match, cwd) : fileLinkMeta.filePath;
    },
    [cwd, findLinkedFile],
  );
  const revealMarkdownFileInFileManager = useCallback(
    async (fileLinkMeta: MarkdownFileLinkMeta) =>
      revealFileInFileManager(await linkedHostPath(fileLinkMeta)),
    [linkedHostPath, revealFileInFileManager],
  );
  const openMarkdownFileInEditor = useCallback(
    async (fileLinkMeta: MarkdownFileLinkMeta) =>
      openInPreferredEditor(
        (await linkedHostPath(fileLinkMeta)) +
          fileLinkMeta.targetPath.slice(fileLinkMeta.filePath.length),
      ),
    [linkedHostPath, openInPreferredEditor],
  );
  const fileLinkChip = useCallback(
    (
      fileLinkMeta: MarkdownFileLinkMeta,
      copyMarkdown: string,
      mediaSource?: string,
      calledBy?: string,
    ) => {
      const mediaPath = mediaSource ?? fileLinkMeta.filePath;
      const canPreviewMedia =
        mediaMimeTypeFromExtension(
          fileLinkMeta.basename.slice(fileLinkMeta.basename.lastIndexOf(".")),
        ) !== null;
      // Media outside the workspace keeps the expanded preview; other host
      // files (a report in a temp dir) open read-only in the files panel.
      const panelPath =
        fileLinkMeta.workspaceRelativePath ??
        (!canPreviewMedia && isAbsolutePath(fileLinkMeta.filePath) ? fileLinkMeta.filePath : null);

      return (
        <MarkdownFileLink
          environmentId={environmentId}
          href={fileLinkMeta.targetPath}
          targetPath={fileLinkMeta.targetPath}
          iconPath={fileLinkMeta.filePath}
          displayPath={fileLinkMeta.displayPath}
          panelPath={panelPath}
          place={fileLinkMeta.line ?? fileLinkMeta.heading}
          label={fileLinkLabel(
            {
              path: fileLinkMeta.filePath,
              ...(fileLinkMeta.line !== undefined ? { line: fileLinkMeta.line } : {}),
              ...(fileLinkMeta.column !== undefined ? { column: fileLinkMeta.column } : {}),
              ...(fileLinkMeta.endLine !== undefined ? { endLine: fileLinkMeta.endLine } : {}),
            },
            fileLinkParentSuffixByPath,
            calledBy,
          )}
          copyMarkdown={copyMarkdown}
          theme={resolvedTheme}
          threadRef={threadRef}
          {...(canUseShellActions ? { onOpen: () => openMarkdownFileInEditor(fileLinkMeta) } : {})}
          onOpenInPanel={openFileInPanel}
          onOpenMedia={
            threadRef && canPreviewMedia
              ? () => openMarkdownMedia(mediaPath, fileLinkMeta.filePath)
              : undefined
          }
          openInEditorMenuLabel={preferredEditorMenuLabel}
          onReveal={
            canUseShellActions && revealInFileManagerLabel !== undefined
              ? () => revealMarkdownFileInFileManager(fileLinkMeta)
              : undefined
          }
          revealLabel={revealInFileManagerLabel}
          onOpenInBrowser={
            threadRef &&
            (encrypted
              ? opensAsEncryptedDownload(fileLinkMeta.filePath)
              : canOperatePreview &&
                isPreviewAvailableFor(threadRef.environmentId) &&
                isBrowserPreviewFile(fileLinkMeta.filePath))
              ? () => openMarkdownFileInPreview(fileLinkMeta.filePath)
              : undefined
          }
        />
      );
    },
    [
      canUseShellActions,
      canOperatePreview,
      encrypted,
      environmentId,
      fileLinkParentSuffixByPath,
      openFileInPanel,
      openMarkdownFileInEditor,
      openMarkdownFileInPreview,
      openMarkdownMedia,
      preferredEditorMenuLabel,
      resolvedTheme,
      revealInFileManagerLabel,
      revealMarkdownFileInFileManager,
      threadRef,
    ],
  );

  const componentState = useMemo(
    () => ({
      canOperateHost,
      canOperatePreview,
      cwd,
      diffThemeName,
      environmentId,
      expandMedia,
      fileLinkChip,
      githubMedia,
      externalContent,
      renderContextReference,
      headingLevelOffset,
      imageBaseDir,
      assetScope,
      inlineCodeFileLinkMetaByText,
      isStreaming,
      previewMarkdownFences,
      parseRawHtml,
      linkTargetPreference,
      markdownFileLinkMetaByHref,
      onTaskListChange,
      onUseArtifactTemplate,
      onRunShellCommand,
      plainValues,
      openChangeRequestLink,
      openDeferredMarkdownLink,
      openExternalLinkInPreview,
      openMarkdownMedia,
      linkedThreadPullRequestFor,
      pullRequestsEnabled,
      resolveThreadPullRequest,
      resolvedTheme,
      skills,
      threadRef,
      updateThreadPullRequestLink,
    }),
    [
      canOperateHost,
      canOperatePreview,
      cwd,
      diffThemeName,
      environmentId,
      expandMedia,
      fileLinkChip,
      githubMedia,
      externalContent,
      renderContextReference,
      headingLevelOffset,
      imageBaseDir,
      assetScope,
      inlineCodeFileLinkMetaByText,
      isStreaming,
      previewMarkdownFences,
      parseRawHtml,
      linkTargetPreference,
      markdownFileLinkMetaByHref,
      onTaskListChange,
      onUseArtifactTemplate,
      onRunShellCommand,
      plainValues,
      openChangeRequestLink,
      openDeferredMarkdownLink,
      openExternalLinkInPreview,
      openMarkdownMedia,
      linkedThreadPullRequestFor,
      pullRequestsEnabled,
      resolveThreadPullRequest,
      resolvedTheme,
      skills,
      threadRef,
      updateThreadPullRequestLink,
    ],
  );
  return {
    componentState,
    handleCopy,
    markdownRef,
    localMediaPreview,
    setLocalMediaPreview,
  };
}

function MarkdownPullRequestAnchorPreview({
  environmentId,
  pullRequestCandidateUrl,
  presentedLink,
  href,
  confirmBeforeOpen,
  openChangeRequestLink,
  openDeferredMarkdownLink,
}: {
  readonly environmentId: EnvironmentId | null;
  readonly pullRequestCandidateUrl: string;
  readonly presentedLink: React.ReactElement<React.ComponentPropsWithoutRef<"a">>;
  readonly href: string;
  readonly confirmBeforeOpen: boolean;
  readonly openChangeRequestLink: ReturnType<typeof useOpenChangeRequestLink>;
  readonly openDeferredMarkdownLink: ReturnType<typeof useOpenLink>;
}) {
  const privateLabel = usePrivacyLabel();
  const projects = useProjects();
  const pullRequestPreviewTarget = resolvePullRequestPreviewTarget({
    environmentId,
    projects,
    pullRequestsEnabled: true,
    url: pullRequestCandidateUrl,
  });
  if (pullRequestPreviewTarget !== null) {
    return (
      <PullRequestLinkPreview
        link={presentedLink}
        originalUrl={href}
        target={pullRequestPreviewTarget}
        confirmBeforeOpen={confirmBeforeOpen}
        onOpenPullRequest={(targetUrl) =>
          openChangeRequestLink(
            {
              metaKey: false,
              ctrlKey: false,
              preventDefault: () => undefined,
              stopPropagation: () => undefined,
            },
            targetUrl,
            undefined,
            environmentId ?? undefined,
          )
        }
        onOpenFallback={openDeferredMarkdownLink}
      />
    );
  }
  return (
    <Tooltip>
      <TooltipTrigger render={presentedLink} />
      <TooltipPopup side="top">{privateLabel("Site", href, href)}</TooltipPopup>
    </Tooltip>
  );
}

const ChatMarkdownTextContext = React.createContext("");

const ChatMarkdownRendererContext = React.createContext<
  ReturnType<typeof useChatMarkdownState>["componentState"]
>(null!);

// A streamed answer is split into independently cached blocks. Only the
// last one can still grow at its end.
const StreamingTailContext = React.createContext(false);

// Native word selection stops at spaces, dots and hyphens, so a double-click takes the whole snippet.
function selectInlineCode(event: ReactMouseEvent<HTMLElement>) {
  const code = (event.target as Element).closest("code[data-inline-code]");
  if (code) event.currentTarget.ownerDocument.getSelection()?.selectAllChildren(code);
}

// Screen readers take a heading's level from its tag, which would let a `#` in a
// message outrank the heading placed above it. Override only the exposed level:
// the tag keeps driving the stylesheet and copy-as-markdown.
function markdownHeadingRenderer(level: 1 | 2 | 3 | 4 | 5 | 6) {
  const Tag = `h${level}` as const;
  return function MarkdownHeading({
    node: _node,
    ...props
  }: ComponentProps<typeof Tag> & ReactMarkdownExtraProps) {
    const { headingLevelOffset } = use(ChatMarkdownRendererContext);
    return (
      <Tag
        {...props}
        aria-level={headingLevelOffset > 0 ? Math.min(level + headingLevelOffset, 6) : undefined}
      />
    );
  };
}

// Keep component types stable when streaming changes the message state.
const CHAT_MARKDOWN_COMPONENTS = {
  h1: markdownHeadingRenderer(1),
  h2: markdownHeadingRenderer(2),
  h3: markdownHeadingRenderer(3),
  h4: markdownHeadingRenderer(4),
  h5: markdownHeadingRenderer(5),
  h6: markdownHeadingRenderer(6),
  div: function MarkdownDiv({ node, children, ...props }) {
    const { externalContent, onUseArtifactTemplate } = use(ChatMarkdownRendererContext);
    const artifactTemplate = externalContent
      ? null
      : artifactTemplateFromHastProperties(node?.properties);
    if (artifactTemplate) {
      return (
        <CodexArtifactTemplateCard template={artifactTemplate} onUse={onUseArtifactTemplate} />
      );
    }
    return <div {...props}>{children}</div>;
  },
  p: function MarkdownParagraph({ node: _node, children, ...props }) {
    const state = use(ChatMarkdownRendererContext);
    return (
      <p {...props}>
        {renderSkillInlineMarkdownChildren(children, state.skills, state.environmentId)}
      </p>
    );
  },
  blockquote: function MarkdownBlockquote({ node: _node, children, ...props }) {
    const alertKind = String((props as Record<string, unknown>)["data-alert"] ?? "");
    const alert = GITHUB_ALERT_PRESENTATIONS[alertKind];
    if (!alert) {
      return <blockquote {...props}>{children}</blockquote>;
    }
    // Not a <blockquote>: the stylesheet mutes those, and an alert's body is ordinary
    // text under a colored title — which is how the host renders it.
    return (
      <div
        role="note"
        data-markdown-alert={alertKind}
        className={cn("my-1 border-l-2 pl-3", alert.borderClassName)}
      >
        <p
          data-thread-find-ignore="true"
          className={cn("flex items-center gap-1.5 font-medium", alert.titleClassName)}
        >
          <alert.Icon aria-hidden className="size-3.5 shrink-0" />
          {alert.label}
        </p>
        {children}
      </div>
    );
  },
  ol: function MarkdownOrderedList({ node, start, style, ...props }) {
    const itemValues =
      node?.children?.flatMap((child) =>
        child.type === "element" && child.tagName === "li" ? [child.properties.value] : [],
      ) ?? [];
    const gutterStyle = orderedListGutterStyle(itemValues, start);
    return (
      <ol {...props} start={start} style={gutterStyle ? { ...style, ...gutterStyle } : style} />
    );
  },
  li: function MarkdownListItem({ node, children, ...props }) {
    const text = use(ChatMarkdownTextContext);
    const state = use(ChatMarkdownRendererContext);
    const listItemStart = node?.position?.start.offset;
    const markerOffset =
      typeof listItemStart === "number" ? findTaskListMarkerOffset(text, listItemStart) : null;
    return (
      <li {...props} data-task-marker-offset={markerOffset ?? undefined}>
        {renderSkillInlineMarkdownChildren(children, state.skills, state.environmentId)}
      </li>
    );
  },
  input: function MarkdownInput({ node: _node, type, checked, disabled: _disabled, ...props }) {
    const { onTaskListChange } = use(ChatMarkdownRendererContext);
    if (type !== "checkbox" || !onTaskListChange) {
      return (
        <input
          {...props}
          type={type}
          checked={checked}
          disabled={_disabled}
          readOnly={type === "checkbox"}
        />
      );
    }
    return (
      <input
        {...props}
        type="checkbox"
        name="markdown-task"
        aria-label="Toggle task"
        checked={checked}
        onChange={(event) => {
          const markerOffset = Number(event.currentTarget.closest("li")?.dataset.taskMarkerOffset);
          if (!Number.isSafeInteger(markerOffset)) return;
          onTaskListChange({ markerOffset, checked: event.currentTarget.checked });
        }}
      />
    );
  },
  a: function MarkdownAnchor({ node, href, children, title: _title, ...props }) {
    const privateLabel = usePrivacyLabel();
    const text = use(ChatMarkdownTextContext);
    const {
      canOperateHost,
      canOperatePreview,
      cwd,
      environmentId,
      imageBaseDir,
      markdownFileLinkMetaByHref,
      threadRef,
      openMarkdownMedia,
      openChangeRequestLink,
      openDeferredMarkdownLink,
      linkTargetPreference,
      openExternalLinkInPreview,
      linkedThreadPullRequestFor,
      pullRequestsEnabled,
      resolveThreadPullRequest,
      updateThreadPullRequestLink,
      fileLinkChip,
      renderContextReference,
      externalContent,
    } = use(ChatMarkdownRendererContext);
    const citation = href ? parseAssistantCitationHref(href) : null;
    if (citation) {
      return externalContent ? (
        <span>{hastPlainTextDeep(node) || href}</span>
      ) : (
        <AssistantCitationChip citation={citation} cwd={cwd} />
      );
    }
    const linkedModel = href ? parseModelLinkHref(href) : null;
    if (linkedModel) {
      const label = hastPlainTextDeep(node) || linkedModel.model;
      return externalContent ? (
        <span>{label}</span>
      ) : (
        <ModelMentionChip
          environmentId={environmentId}
          {...linkedModel}
          source={formatModelLink(linkedModel.instanceId, linkedModel.model, label)}
        />
      );
    }
    // A thread link names a thread in this message's environment and opens it in the app.
    const linkedThreadId = href ? parseThreadLinkHref(href) : null;
    if (linkedThreadId) {
      const label = hastPlainTextDeep(node) || linkedThreadId;
      return !externalContent && environmentId ? (
        <MarkdownThreadLink environmentId={environmentId} threadId={linkedThreadId} label={label} />
      ) : (
        <span>{label}</span>
      );
    }
    const contextReference = href ? parseComposerContextHref(href) : null;
    if (contextReference) {
      const label = hastPlainTextDeep(node) || contextReference.contextId;
      return !externalContent && renderContextReference ? (
        renderContextReference({ ...contextReference, label })
      ) : (
        <span>{label}</span>
      );
    }
    if (externalContent && isExternalBlockedLocalHref(href)) {
      return <span>{children}</span>;
    }
    const normalizedHref = href
      ? resolveHrefInFile(normalizeMarkdownLinkHrefKey(href), cwd, imageBaseDir)
      : "";
    const fileLinkMeta = normalizedHref
      ? (markdownFileLinkMetaByHref.get(normalizedHref) ??
        resolveMarkdownFileLinkMeta(normalizedHref, cwd, imageBaseDir ?? cwd))
      : null;
    if (!fileLinkMeta) {
      const faviconHost = resolveExternalWebLinkHost(href);
      const hasText = hastHasText(node);
      const pullRequestAutolink = String(
        (props as Record<string, unknown>)["data-pull-request-autolink"] ?? "",
      );
      const pullRequestCopy =
        pullRequestAutolink === "commit"
          ? /\/commit\/([0-9a-f]{40})$/iu.exec(href ?? "")?.[1]
          : pullRequestAutolink === "reference"
            ? plainHastText(node)
            : undefined;
      const isPullRequestAutolink = pullRequestCopy !== undefined;
      const site = href ? privateLabel("Site", href, href) : href;
      const plainText = plainHastText(node);
      const plainAddress = !!href && plainText === href;
      const hideAddress = plainAddress && site !== href;
      const githubLink = plainAddress ? parseLinkChip(href) : null;
      const confirmBeforeOpen = pullRequestAutolink === "reference";
      const pullRequestCandidateUrl =
        confirmBeforeOpen && href ? pullRequestCandidateUrlFromReferenceAutolink(href) : href;
      const isPullRequestCandidate =
        pullRequestsEnabled &&
        pullRequestCandidateUrl != null &&
        parseChangeRequestUrl(pullRequestCandidateUrl) !== null;
      const isSameDocumentLink = href?.startsWith("#") ?? false;
      const onClick = props.onClick;
      const canOpenInPreview =
        canOperatePreview && Boolean(threadRef && isPreviewAvailableFor(threadRef.environmentId));
      const linkChildren = <MarkdownLinkContext value>{children}</MarkdownLinkContext>;
      const link = (
        <a
          {...props}
          className={cn(
            props.className,
            pullRequestAutolink === "commit" && "font-mono",
            // Finding a word boundary on each line of a long URL is expensive.
            plainAddress && !hideAddress && !githubLink && "break-all",
          )}
          data-markdown-copy={githubLink || hideAddress ? href : pullRequestCopy}
          aria-label={githubLink ? `Open ${site}` : props["aria-label"]}
          data-markdown-image-link={!hasText || undefined}
          href={href}
          target={isSameDocumentLink ? undefined : "_blank"}
          rel={isSameDocumentLink ? undefined : "noopener noreferrer"}
          onClick={(event) => {
            onClick?.(event);
            if (isSameDocumentLink && href) {
              handleMarkdownFragmentClick(event, href);
              return;
            }
            if (
              href &&
              faviconHost !== null &&
              linkedMediaKind(href) !== null &&
              !event.defaultPrevented &&
              !event.metaKey &&
              !event.ctrlKey &&
              !event.shiftKey &&
              !event.altKey
            ) {
              event.preventDefault();
              event.stopPropagation();
              openMarkdownMedia(
                href,
                undefined,
                event.target instanceof HTMLImageElement
                  ? event.target
                  : event.currentTarget.querySelector("img"),
              );
              return;
            }
            // A link to a change request in a workspace project opens beside the
            // conversation instead of in a browser: it is the thing being talked about, and
            // the panel it opens offers the browser as one of its actions.
            if (
              !href ||
              openChangeRequestLink(event, href, undefined, environmentId ?? undefined)
            ) {
              return;
            }
            // Anything else follows the "Open links in" setting. The system browser
            // keeps the `_blank` the shell already handles; the in-app browser needs
            // the click intercepted here. A modifier click is the way out of the
            // in-app default, so it is left to the shell too.
            if (event.defaultPrevented) return;
            if (
              resolveLinkTarget({
                url: href,
                event,
                preference: linkTargetPreference,
                canOpenInApp: canOpenInPreview,
              }) !== "app"
            ) {
              // Chromium turns an Option/Alt-click into a download that never reaches the
              // shell. On desktop, open the link here while the key is still down, so link
              // routers such as Finicky can still read it.
              if (isElectron && event.altKey) {
                event.preventDefault();
                event.stopPropagation();
                void readLocalApi()
                  ?.shell.openExternal(href)
                  .catch((cause) =>
                    reportMarkdownActionFailure(
                      { operation: "open-link-external", target: href },
                      cause,
                    ),
                  );
              }
              return;
            }
            event.preventDefault();
            event.stopPropagation();
            // Keep the link here if saved settings could not be read.
            void openExternalLinkInPreview(href).then((result) => {
              if (result._tag === "Success" || isAtomCommandInterrupted(result)) return;
              reportMarkdownActionFailure(
                { operation: "open-link-in-preview", target: href },
                result.cause,
              );
              if (squashAtomCommandFailure(result) instanceof BrowserSettingsReadError) return;
              void readLocalApi()?.shell.openExternal(href);
            });
          }}
          onContextMenu={(event) => {
            if (!href || !faviconHost) return;
            event.preventDefault();
            event.stopPropagation();
            const api = readLocalApi();
            if (!api) return;
            const threadLinkAction = !canOperateHost
              ? undefined
              : linkedThreadPullRequestFor(href) !== null
                ? "unlink-from-thread"
                : resolveThreadPullRequest(href) === null
                  ? undefined
                  : "link-to-thread";
            void showExternalLinkContextMenu({
              href,
              canOpenInPreview,
              threadLinkAction,
              position: { x: event.clientX, y: event.clientY },
              showContextMenu: (items, position) => api.contextMenu.show(items, position),
              openInPreview: async (target) => {
                const result = await openExternalLinkInPreview(target);
                if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
                  reportMarkdownActionFailure(
                    { operation: "open-link-in-preview", target },
                    result.cause,
                  );
                }
              },
              openExternal: (target) => api.shell.openExternal(target),
              copyLink: (target) => writeTextToClipboard(target, "link"),
              updateThreadLink: updateThreadPullRequestLink,
              reportFailure: (operation, cause) => {
                reportMarkdownActionFailure({ operation, target: href }, cause);
                if (
                  operation === "link-pull-request-to-thread" ||
                  operation === "unlink-pull-request-from-thread"
                ) {
                  toastManager.add(
                    stackedThreadToast({
                      type: "error",
                      title:
                        operation === "link-pull-request-to-thread"
                          ? "Could not link pull request"
                          : "Could not unlink pull request",
                      description: cause instanceof Error ? cause.message : "The request failed.",
                    }),
                  );
                }
              },
            });
          }}
        >
          {githubLink ? (
            <>
              {githubLink.site === "huggingface" ? <HuggingFaceIcon /> : <GitHubIcon />}
              <ContextChipLabel>{hideAddress ? site : githubLink.label}</ContextChipLabel>
            </>
          ) : faviconHost && hasText && !isPullRequestAutolink ? (
            <MarkdownExternalLinkContent
              host={faviconHost}
              plainText={hideAddress ? (site ?? null) : plainText}
            >
              {linkChildren}
            </MarkdownExternalLinkContent>
          ) : (
            linkChildren
          )}
        </a>
      );
      const presentedLink = githubLink ? <ContextChip render={link} /> : link;
      if (!faviconHost || !href) {
        return presentedLink;
      }
      if (isPullRequestCandidate && pullRequestCandidateUrl != null) {
        return (
          <MarkdownPullRequestAnchorPreview
            environmentId={environmentId}
            pullRequestCandidateUrl={pullRequestCandidateUrl}
            presentedLink={presentedLink}
            href={href}
            confirmBeforeOpen={confirmBeforeOpen}
            openChangeRequestLink={openChangeRequestLink}
            openDeferredMarkdownLink={openDeferredMarkdownLink}
          />
        );
      }
      return (
        <Tooltip>
          <TooltipTrigger render={presentedLink} />
          <TooltipPopup side="top">{site}</TooltipPopup>
        </Tooltip>
      );
    }

    const label = nodeToPlainText(children);
    const start = node?.position?.start.offset;
    const end = node?.position?.end.offset;
    const source = start !== undefined && end !== undefined ? text.slice(start, end) : "";
    const copyMarkdown =
      source.startsWith("[") && source.includes("](")
        ? source
        : `[${(label || fileLinkMeta.basename).replace(/[\\[\]]/g, "\\$&")}](${normalizedHref})`;
    const chip = fileLinkChip(fileLinkMeta, copyMarkdown, normalizedHref, label);
    return isMarkdownFileLinkLabel(label, normalizedHref) ||
      storedAttachmentName(fileLinkMeta.filePath) !== undefined ? (
      chip
    ) : (
      <span data-markdown-copy={copyMarkdown}>
        {children} {chip}
      </span>
    );
  },
  code: function MarkdownCode({ node, children, className, ...props }) {
    const text = use(ChatMarkdownTextContext);
    const {
      cwd,
      externalContent,
      imageBaseDir,
      inlineCodeFileLinkMetaByText,
      isStreaming,
      fileLinkChip,
      plainValues,
    } = use(ChatMarkdownRendererContext);
    if (
      className?.includes("language-math") &&
      (className.includes("math-inline") || className.includes("math-display"))
    ) {
      const start = node?.position?.start.offset;
      const end = node?.position?.end.offset;
      const source =
        start !== undefined && end !== undefined
          ? text.slice(start, end)
          : nodeToPlainText(children);
      return (
        <MarkdownMath
          tex={nodeToPlainText(children)}
          source={source}
          display={className.includes("math-display")}
        />
      );
    }
    const start = node?.position?.start.offset;
    const end = node?.position?.end.offset;
    const atTail = isStreaming && end === text.length && use(StreamingTailContext);
    if (node?.properties?.dataFileLocation !== undefined) {
      const path = nodeToPlainText(children);
      if (!plainValues || externalContent || !cwd || atTail) return path;
      const meta =
        inlineCodeFileLinkMetaByText.get(path) ?? resolveInlineCodeFileLinkMeta(path, cwd);
      return meta ? fileLinkChip(meta, path) : path;
    }
    // The source starts with a backtick for inline Markdown, including inside links.
    const valueSource =
      plainValues && start !== undefined && end !== undefined && text[start] === "`";
    // A path at the end of streaming text may still grow; it becomes a link once text follows.
    const fileLinkEligible = node?.properties?.dataInlineCode != null && !atTail;
    if (valueSource || fileLinkEligible) {
      const codeText = nodeToPlainText(children);
      if (valueSource && isMarkdownPlainValue(codeText)) {
        return (
          <span className="tabular-nums" data-markdown-copy={text.slice(start, end)}>
            {codeText}
          </span>
        );
      }
      if (fileLinkEligible && !(externalContent && isExternalBlockedLocalHref(codeText))) {
        const fileLinkMeta =
          inlineCodeFileLinkMetaByText.get(codeText.trim()) ??
          resolveInlineCodeFileLinkMeta(codeText, cwd, imageBaseDir ?? cwd);
        if (fileLinkMeta) {
          return fileLinkChip(
            fileLinkMeta,
            `\`${codeText}\``,
            inlineCodeFilePathCandidate(codeText) ?? codeText.trim(),
          );
        }
      }
    }
    return (
      <code {...props} className={className}>
        {children}
      </code>
    );
  },
  /** The browser would go by the system's theme, and look for a README's own files at our address. */
  picture: function MarkdownPicture({ node, children, ...props }) {
    const { resolvedTheme } = use(ChatMarkdownRendererContext);
    const themed = node?.children.find(
      (child) =>
        child.type === "element" &&
        child.tagName === "source" &&
        /prefers-color-scheme:\s*(dark|light)/i.exec(String(child.properties.media))?.[1] ===
          resolvedTheme,
    );
    const src =
      themed?.type === "element"
        ? /^\s*(\S+?),?(?:\s|$)/.exec(String(themed.properties.srcSet ?? ""))?.[1]
        : undefined;
    return (
      <picture {...props}>
        {Children.map(children, (child) => {
          if (!isValidElement<{ src?: string }>(child)) return child;
          if (child.type === "source") return null;
          return src === undefined ? child : cloneElement(child, { src });
        })}
      </picture>
    );
  },
  img: function MarkdownImage({ node, title, src, alt, ...props }) {
    const {
      assetScope,
      expandMedia,
      cwd,
      environmentId,
      externalContent,
      githubMedia,
      imageBaseDir,
      threadRef,
      renderContextReference,
    } = use(ChatMarkdownRendererContext);
    const imageExpand = use(MarkdownLinkContext) ? undefined : expandMedia;
    const contextReference = typeof src === "string" ? parseComposerContextHref(src) : null;
    if (contextReference) {
      const label = alt || contextReference.contextId;
      return !externalContent && renderContextReference ? (
        renderContextReference({ ...contextReference, label })
      ) : (
        <span>{label}</span>
      );
    }
    const localSrc = node?.properties?.dataLocalSrc;
    const markdownTitle = node?.properties?.dataMarkdownTitle;
    const standalone = node?.properties?.dataStandalone === true;
    const authoredSrc = typeof localSrc === "string" ? localSrc : src;
    const authoredTitle = typeof markdownTitle === "string" ? markdownTitle : title;
    const srcString =
      typeof authoredSrc === "string" ? normalizeMarkdownLinkDestination(authoredSrc) : "";
    const classifiedSrc =
      typeof localSrc === "string" ? srcString.replaceAll("\\", "/") : srcString;
    const altText = alt ?? "";
    const copyMarkdown = markdownImageCopy(altText, srcString, authoredTitle);
    const { className, style: _style, width, height, ...imageProps } = props;
    const authoredSizeStyle = authoredImageSizeStyle(width, height);
    const imageSource = classifyMarkdownImageSource(
      resolveHrefInFile(classifiedSrc, cwd, imageBaseDir),
      imageBaseDir ?? cwd,
      cwd,
    );
    const kind = isAuthoredAudio(classifiedSrc)
      ? "audio"
      : (mediaKindFromPath(classifiedSrc) ?? "image");
    const directUri = imageSource._tag === "Direct" ? imageSource.uri : null;
    const githubMediaUrl =
      directUri === null ? null : githubMediaFetchUrl(resolveProtocolRelativeMediaUrl(directUri));
    if (
      githubMedia &&
      cwd !== undefined &&
      environmentId !== null &&
      directUri !== null &&
      githubMediaUrl !== null
    ) {
      return (
        <ChatMarkdownAssetImage
          environmentId={environmentId}
          resource={{ _tag: "github-media", cwd, url: githubMediaUrl }}
          alt={altText}
          kind={kind}
          copyMarkdown={copyMarkdown}
          standalone={standalone}
          className={className}
          style={authoredSizeStyle}
          imageProps={imageProps}
          srcFragment={markdownImageSourceFragment(classifiedSrc)}
          originalUrl={resolveProtocolRelativeMediaUrl(directUri)}
          // A pull request body draws its own boxes; keep the author's, not the workspace frame.
          framed={false}
          // A server too old to sign this resource, or one with no route to GitHub, still leaves
          // the public half of these working exactly as it did before. The canonical URL, not the
          // authored one: a `blob` link addresses the page, and only the raw host has the bytes.
          fallbackSrc={githubMediaUrl}
          onImageExpand={imageExpand}
        />
      );
    }
    if (imageSource._tag === "Direct") {
      const mediaSrc = resolveProtocolRelativeMediaUrl(imageSource.uri);
      const originalUrl =
        resolveExternalWebLinkHost(imageSource.uri) !== null ? imageSource.uri : undefined;
      const reference = mediaUrlReference(imageSource.uri);
      const actionsSource: MediaActionSource = {
        kind,
        name: altText || kind,
        src: mediaSrc,
        ...(environmentId ? { environmentId } : {}),
        ...(reference ? { reference } : {}),
      };
      if (kind === "audio") {
        return (
          <MediaAudioPlayer
            key={mediaSrc}
            src={mediaSrc}
            label={altText}
            copyMarkdown={copyMarkdown}
            actionsSource={actionsSource}
          />
        );
      }
      if (kind === "video") {
        return (
          <ChatMarkdownVideo
            src={mediaSrc}
            alt={altText}
            copyMarkdown={copyMarkdown}
            originalUrl={originalUrl}
            style={authoredSizeStyle}
            actionsSource={actionsSource}
          />
        );
      }
      return (
        <ChatMarkdownImage
          key={mediaSrc}
          src={mediaSrc}
          alt={altText}
          copyMarkdown={copyMarkdown}
          standalone={standalone}
          className={className}
          style={authoredSizeStyle}
          imageProps={imageProps}
          actionsSource={actionsSource}
          originalUrl={originalUrl}
          onImageExpand={imageExpand}
        />
      );
    }
    if (!externalContent && imageSource._tag === "WorkspaceFile" && threadRef) {
      return (
        <ChatMarkdownAssetImage
          environmentId={threadRef.environmentId}
          resource={{
            _tag: "media-file",
            threadId: threadRef.threadId,
            path: imageSource.path,
            ...(assetScope ? { scope: assetScope } : {}),
            ...(imageSource.relative ? { hostOnly: true as const } : {}),
          }}
          alt={altText}
          kind={kind}
          copyMarkdown={copyMarkdown}
          srcFragment={markdownImageSourceFragment(classifiedSrc)}
          standalone={standalone}
          style={authoredSizeStyle}
          workspaceRoot={cwd}
          onImageExpand={imageExpand}
        />
      );
    }
    // A source that can never load is not shown.
    return null;
  },
  table: function MarkdownTableRenderer({ node: _node, ...props }) {
    return <MarkdownTable {...props} />;
  },
  th: function MarkdownTableHeaderCell({ node: _node, children, ...props }) {
    const { skills, environmentId } = use(TableCellContext);
    return <th {...props}>{renderSkillInlineMarkdownChildren(children, skills, environmentId)}</th>;
  },
  td: function MarkdownTableCell({ node: _node, children, ...props }) {
    const { skills, environmentId } = use(TableCellContext);
    return <td {...props}>{renderSkillInlineMarkdownChildren(children, skills, environmentId)}</td>;
  },
  details: function MarkdownDetailsRenderer({ node, children, open: detailsOpen }) {
    const text = use(ChatMarkdownTextContext);
    const { assetScope } = use(ChatMarkdownRendererContext);
    // Its first words name a section: its place moves when the finished text
    // is no longer rendered in the blocks it streamed in.
    const start = node?.position?.start.offset ?? 0;
    const sectionKey = `section:${assetScope ?? ""}:${text.slice(start, start + 300)}`;
    return (
      <MarkdownDetails open={detailsOpen} sectionKey={sectionKey}>
        {children}
      </MarkdownDetails>
    );
  },
  pre: function MarkdownPre({ node, children, ...props }) {
    const text = use(ChatMarkdownTextContext);
    const {
      resolvedTheme,
      diffThemeName,
      expandMedia,
      isStreaming,
      onRunShellCommand,
      previewMarkdownFences,
    } = use(ChatMarkdownRendererContext);
    const codeBlock = extractCodeBlock(children);
    if (!codeBlock) {
      return <pre {...props}>{children}</pre>;
    }

    const language = extractFenceLanguage(codeBlock.className);
    if (codeBlock.className?.includes("math-display")) {
      const start = node?.position?.start.offset;
      const end = node?.position?.end.offset;
      const source =
        start !== undefined && end !== undefined ? text.slice(start, end) : codeBlock.code;
      return <MarkdownMath tex={codeBlock.code} source={source} display />;
    }
    const fenceTitle = extractFenceTitle(extractPreCodeMeta(node));
    const fenceStreaming = isStreaming && !isClosedCodeFence(node, text);
    const highlightedCode = codeBlock.code.includes("\u001b[") ? (
      <MarkdownTerminalOutput code={codeBlock.code} theme={resolvedTheme} />
    ) : (
      <RenderErrorBoundary
        resetKeys={[codeBlock.code, language, diffThemeName, isStreaming]}
        fallback={<pre {...props}>{children}</pre>}
      >
        {/* Reserve the block's height but stay hidden for a moment, so plain text
           doesn't flash before the coloured version. When the colours are slow
           (first use, a remote computer) the plain text shows until they come. */}
        <Suspense
          fallback={
            <pre {...props} className="chat-markdown-code-pending">
              {children}
            </pre>
          }
        >
          <SuspenseShikiCodeBlock
            className={codeBlock.className}
            code={codeBlock.code}
            themeName={diffThemeName}
            isStreaming={fenceStreaming}
          />
        </Suspense>
      </RenderErrorBoundary>
    );
    if (language.toLowerCase() === "mermaid") {
      return (
        <MarkdownMermaidCodeBlock
          code={codeBlock.code}
          fenceTitle={fenceTitle}
          theme={resolvedTheme}
          isStreaming={fenceStreaming}
          onExpand={(src) => expandMedia({ images: [{ src, name: "Mermaid diagram" }], index: 0 })}
        >
          {highlightedCode}
        </MarkdownMermaidCodeBlock>
      );
    }
    if (previewMarkdownFences && /^(?:markdown|md)$/i.test(language)) {
      return (
        <PreviewableMarkdownFence
          code={codeBlock.code}
          language={language}
          fenceTitle={fenceTitle}
          isStreaming={isStreaming}
        >
          {highlightedCode}
        </PreviewableMarkdownFence>
      );
    }
    return (
      <MarkdownCodeBlock
        code={codeBlock.code}
        language={language}
        fenceTitle={fenceTitle}
        theme={resolvedTheme}
        onRunShellCommand={
          onRunShellCommand && !isStreaming && isClosedCodeFence(node, text)
            ? onRunShellCommand
            : undefined
        }
        isStreaming={isStreaming}
      >
        {highlightedCode}
      </MarkdownCodeBlock>
    );
  },
} satisfies Components;

const LEADING_MARKDOWN_FRONTMATTER =
  /^\uFEFF?---[ \t]*(?:\r\n|\r|\n)(?:[\s\S]*?(?:\r\n|\r|\n))??(?:---|\.\.\.)[ \t]*(?=\r\n|\r|\n|$)/;

function PreviewableMarkdownFence({
  code,
  language,
  fenceTitle,
  isStreaming,
  children,
}: {
  code: string;
  language: string;
  fenceTitle: string | null;
  isStreaming: boolean;
  children: ReactNode;
}) {
  const [showPreview, setShowPreview] = useState(false);
  const rendered = showPreview && !isStreaming;
  const {
    assetScope,
    cwd,
    environmentId,
    expandMedia,
    githubMedia,
    headingLevelOffset,
    imageBaseDir,
    parseRawHtml,
    resolvedTheme,
    skills,
    threadRef,
  } = use(ChatMarkdownRendererContext);
  const label = rendered ? "Show Markdown source" : "Show rendered Markdown";
  const ViewIcon = rendered ? CodeIcon : EyeIcon;

  return (
    <MarkdownCodeBlock
      code={code}
      language={language}
      fenceTitle={fenceTitle}
      theme={resolvedTheme}
      isStreaming={isStreaming}
      canWrap={!rendered}
      viewToggle={
        isStreaming ? null : (
          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  type="button"
                  variant="ghost-muted"
                  size="icon-xs"
                  onClick={() => setShowPreview((value) => !value)}
                  aria-label={label}
                  aria-pressed={rendered}
                  data-scroll-anchor-ignore
                />
              }
            >
              <ViewIcon className="size-3" />
            </TooltipTrigger>
            <TooltipPopup side="top">{label}</TooltipPopup>
          </Tooltip>
        )
      }
    >
      {rendered ? (
        <ChatMarkdown
          text={code.replace(LEADING_MARKDOWN_FRONTMATTER, "")}
          cwd={cwd}
          environmentId={environmentId ?? undefined}
          threadRef={threadRef}
          assetScope={assetScope}
          imageBaseDir={imageBaseDir}
          githubMedia={githubMedia}
          parseRawHtml={parseRawHtml}
          skills={skills}
          headingLevelOffset={headingLevelOffset}
          onImageExpand={expandMedia}
          className="mt-1 border-t border-border/70 bg-background px-3 py-3"
        />
      ) : (
        children
      )}
    </MarkdownCodeBlock>
  );
}

type MathMarkdownNode = {
  type?: string;
  value?: string;
  position?: unknown;
  children?: MathMarkdownNode[];
};

function remarkLiteralMathSpans() {
  return (tree: MathMarkdownNode, file: { value?: unknown }) => {
    if (typeof file.value !== "string") return;
    const source = file.value;
    const visit = (node: MathMarkdownNode, inLabel = false) => {
      if (!node.children) return;
      for (let index = 0; index < node.children.length; index++) {
        const child = node.children[index]!;
        if (child.type === "inlineMath") {
          const position = child.position as
            | { start?: { offset?: number }; end?: { offset?: number } }
            | undefined;
          const start = position?.start?.offset;
          const end = position?.end?.offset;
          if (start !== undefined && end !== undefined) {
            const formulaSource = source.slice(start, end);
            // The math extension also reads escaped brackets in labels like [notes \[v2\]].
            const bracketLabel =
              inLabel &&
              formulaSource.startsWith("\\[") &&
              /^[\p{L}\p{N} ._-]+$/u.test(child.value ?? "");
            if (bracketLabel || isNonFormulaShellDollarSpan(formulaSource, source[end])) {
              node.children[index] = {
                type: "text",
                value: bracketLabel ? `[${child.value}]` : formulaSource,
                position: child.position,
              };
            }
          }
        }
        visit(child, inLabel || child.type === "link" || child.type === "linkReference");
      }
    };
    visit(tree);
  };
}

const sharedMarkdownPlugins = new Map<unknown, Map<string, PluggableList>>();

const combinedPlugins = new WeakMap<PluggableList, WeakMap<PluggableList, PluggableList>>();

// One combined list per pair, so a stable extra list shares a renderer and its parse cache.
function withExtraPlugins(shared: PluggableList, extra: PluggableList): PluggableList {
  if (extra.length === 0) return shared;
  let byShared = combinedPlugins.get(extra);
  if (!byShared) combinedPlugins.set(extra, (byShared = new WeakMap()));
  let combined = byShared.get(shared);
  if (!combined) byShared.set(shared, (combined = [...shared, ...extra]));
  return combined;
}

const markdownRenderers = new WeakMap<
  PluggableList,
  WeakMap<PluggableList, ReturnType<typeof createMarkdownRenderer>>
>();

function markdownRenderer(remarkPlugins: PluggableList, rehypePlugins: PluggableList) {
  let byRehype = markdownRenderers.get(remarkPlugins);
  if (!byRehype) markdownRenderers.set(remarkPlugins, (byRehype = new WeakMap()));
  let renderer = byRehype.get(rehypePlugins);
  if (!renderer) {
    renderer = createMarkdownRenderer({
      remarkPlugins,
      rehypePlugins,
      components: CHAT_MARKDOWN_COMPONENTS,
      urlTransform: markdownUrlTransform,
    });
    byRehype.set(rehypePlugins, renderer);
  }
  return renderer;
}

const TableRows = memo(function TableRows({
  text,
  render,
  cache,
}: {
  cache: boolean;
  text: string;
  render: ReturnType<typeof createMarkdownRenderer>;
}) {
  const rows = useMemo(() => render.tableSection(text, false), [render, text]);
  useEffect(() => {
    if (cache && rows) render.remember(text, rows, true);
  }, [cache, render, text, rows]);
  return (
    <StreamingTailContext value={!cache}>
      <ChatMarkdownTextContext value={text}>{rows}</ChatMarkdownTextContext>
    </StreamingTailContext>
  );
});

const MarkdownSource = memo(function MarkdownSource({
  text,
  remarkPlugins,
  rehypePlugins,
  shared,
  cache,
}: {
  text: string;
  remarkPlugins: PluggableList;
  rehypePlugins: PluggableList;
  /** The plugins are one of the shared sets. */
  shared: boolean;
  /** The text will not change again; streamed text would only fill the cache with prefixes. */
  cache: boolean;
}) {
  // Per-instance plugins, such as the incremental parser, set up their state on every render.
  const render = shared
    ? markdownRenderer(remarkPlugins, rehypePlugins)
    : createMarkdownRenderer({
        remarkPlugins,
        rehypePlugins,
        components: CHAT_MARKDOWN_COMPONENTS,
        urlTransform: markdownUrlTransform,
      });
  const element = render(text);
  // Caching during render would make React Compiler rebuild the element when `cache` flips.
  useEffect(() => {
    if (shared && cache) render.remember(text, element);
  }, [render, text, element, shared, cache]);
  return (
    <StreamingTailContext value={!cache}>
      <ChatMarkdownTextContext value={text}>{element}</ChatMarkdownTextContext>
    </StreamingTailContext>
  );
});

const MarkdownBlock = memo(function MarkdownBlock({
  splitTables,
  ...props
}: ComponentProps<typeof MarkdownSource> & { splitTables: boolean }) {
  // A letter anywhere in the table can determine the direction of all its columns.
  // Use the same table from the first streamed rows so adding a section preserves
  // selection, column wrapping and horizontal scroll.
  const parts = splitTables && !RTL_LETTER.test(props.text) ? splitTableSections(props.text) : null;
  const first = parts?.[0]?.text;
  if (!first || !parts) return <MarkdownSource {...props} />;
  const render = markdownRenderer(props.remarkPlugins, props.rehypePlugins);
  const section = render.tableSection(first, true, props.cache || parts.length > 1);
  if (!section) return <MarkdownSource {...props} />;
  return (
    <MarkdownTable>
      <ChatMarkdownTextContext value={first}>{section}</ChatMarkdownTextContext>
      {parts.slice(1).map((part) => (
        <TableRows
          key={part.start}
          text={part.text}
          render={render}
          cache={props.cache || part !== parts.at(-1)}
        />
      ))}
    </MarkdownTable>
  );
});

function ChatMarkdown({
  text,
  className,
  lineBreaks = false,
  writtenListNumbers = false,
  parseRawHtml = true,
  extraRemarkPlugins = EMPTY_REMARK_PLUGINS,
  ...props
}: ChatMarkdownProps) {
  const isStreaming = props.isStreaming === true;
  // Defer streaming text so typing or clicking in the composer preempts
  // incremental Markdown re-parses; once settled, commit the final text immediately.
  const deferredText = useDeferredValue(text);
  const settledText = useMemo(
    () => (isStreaming ? settleStreamingMarkdown(deferredText) : null),
    [deferredText, isStreaming],
  );
  const renderedText = settledText ?? text;
  const [hasStreamed, setHasStreamed] = useState(isStreaming);
  if (isStreaming && !hasStreamed) setHasStreamed(true);
  const emojiSupport = useEmojiSupport(renderedText);
  const [mathPlugin, setMathPlugin] = useState<RemarkMath | null>(null);
  const mayContainMath =
    renderedText.includes("$") || renderedText.includes("\\(") || renderedText.includes("\\[");
  if (mayContainMath && mathPlugin === null && loadedRemarkMath !== null) {
    setMathPlugin(() => loadedRemarkMath);
  }
  useEffect(() => {
    if (!mayContainMath || mathPlugin) return;
    let active = true;
    void loadRemarkMath()
      .then((plugin) => {
        if (active) setMathPlugin(() => plugin);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [mayContainMath, mathPlugin]);
  const emojiOnly = isEmojiOnlyMessage(emojiSupport?.emojiText(renderedText) ?? renderedText);
  const { componentState, handleCopy, markdownRef, localMediaPreview, setLocalMediaPreview } =
    useChatMarkdownState({ text: renderedText, parseRawHtml, ...props });
  // Keep the settled blocks mounted when the final text can still be split safely.
  const streamingBlocks =
    (isStreaming || hasStreamed || mayHaveLongTable(renderedText)) &&
    extraRemarkPlugins.length === 0 &&
    !props.onTaskListChange
      ? splitMarkdownBlocks(renderedText)
      : null;
  const incrementalParsing =
    isStreaming &&
    streamingBlocks === null &&
    extraRemarkPlugins.length === 0 &&
    /(?:^|\n) {0,3}(?:`{3}|~{3})/.test(renderedText);
  const sharedRemarkPlugins = useMemo(() => {
    const key = `${mathPlugin !== null}:${lineBreaks}:${writtenListNumbers}`;
    const emojiPlugin = emojiSupport?.remarkEmojiShortcodes;
    let byOptions = sharedMarkdownPlugins.get(emojiPlugin);
    if (!byOptions) sharedMarkdownPlugins.set(emojiPlugin, (byOptions = new Map()));
    let plugins = byOptions.get(key);
    if (!plugins) {
      plugins = [
        ...(mathPlugin
          ? [
              [mathPlugin, { singleDollarTextMath: true }] as [
                typeof mathPlugin,
                { singleDollarTextMath: boolean },
              ],
              remarkLiteralMathSpans,
            ]
          : []),
        ...(writtenListNumbers ? [remarkKeepListNumbers] : []),
        ...(lineBreaks ? CHAT_MARKDOWN_REMARK_PLUGINS_WITH_BREAKS : CHAT_MARKDOWN_REMARK_PLUGINS),
        ...(emojiPlugin ? [emojiPlugin] : []),
      ];
      byOptions.set(key, plugins);
    }
    return plugins;
  }, [emojiSupport, lineBreaks, mathPlugin, writtenListNumbers]);
  const uncachedPlugins = incrementalParsing;
  const remarkPlugins = useMemo(
    () =>
      incrementalParsing
        ? [...sharedRemarkPlugins, ...extraRemarkPlugins, createIncrementalMarkdownPlugin()]
        : withExtraPlugins(sharedRemarkPlugins, extraRemarkPlugins),
    [sharedRemarkPlugins, extraRemarkPlugins, incrementalParsing],
  );
  const blocks = streamingBlocks ?? [
    writtenListNumbers ? withLiteralBareMarkers(renderedText) : renderedText,
  ];

  // react-markdown converts unparsed HTML nodes to text when skipHtml is false.
  // Keep that behavior explicit because literal mode depends on escaping the
  // complete source token instead of dropping it from the rendered message.
  return (
    <div
      ref={markdownRef}
      className={cn(
        "chat-markdown w-full min-w-0 text-sm leading-relaxed text-foreground/[calc(80%+var(--appearance-contrast-boost)/5)] [overflow-wrap:anywhere] [word-break:break-word]",
        emojiOnly && "[&_p]:text-3xl [&_p]:leading-relaxed",
        className,
      )}
      // Gates the fade-in for blocks that arrive while the response streams. Text that has to
      // render whole rebuilds what is already on screen, which must not fade in again.
      data-streaming={isStreaming && streamingBlocks ? "" : undefined}
      onCopy={handleCopy}
      onDoubleClick={selectInlineCode}
    >
      <ChatMarkdownRendererContext value={componentState}>
        {blocks.map((source, index) => (
          <MarkdownBlock
            // oxlint-disable-next-line react/no-array-index-key -- streamed blocks only change at the end
            key={index}
            text={source}
            remarkPlugins={remarkPlugins}
            rehypePlugins={
              parseRawHtml
                ? CHAT_MARKDOWN_RENDER_REHYPE_PLUGINS
                : CHAT_MARKDOWN_LITERAL_HTML_REHYPE_PLUGINS
            }
            shared={!uncachedPlugins}
            splitTables={streamingBlocks !== null}
            cache={!isStreaming || index < blocks.length - 1}
          />
        ))}
      </ChatMarkdownRendererContext>
      {localMediaPreview ? (
        <ExpandedImageDialog
          preview={localMediaPreview}
          onClose={() => setLocalMediaPreview(null)}
        />
      ) : null}
    </div>
  );
}

export default memo(ChatMarkdown);
