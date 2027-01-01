import { usePrivacyLabel, usePrivacyMode } from "../../hooks/usePrivacyMode";
import { useAccountName } from "../../hooks/useAccountName";
import type {
  EnvironmentId,
  OrchestrationV2ProjectedTurnItem,
  RunId,
  ScopedThreadRef,
  ThreadId,
} from "@t3tools/contracts";
import {
  toolCallLines,
  turnItemDetailRevision,
  turnItemNeedsDetailFetch,
  turnItemOutputImages,
  turnItemOutputText,
} from "@t3tools/client-runtime/work-log/item-detail";
import { formatDiffCount } from "@t3tools/client-runtime/diff-count";
import { isJavaScriptReplTool } from "@t3tools/shared/toolActivity";
import { resolveT3McpToolId } from "@t3tools/shared/t3McpToolPresentation";
import { xPostLinkMatches } from "@t3tools/shared/xPostLinks";
import { ExternalLinkIcon, GitBranchIcon, ArchiveRestoreIcon } from "lucide-react";
import { memo, type ReactNode, Suspense, use, useMemo } from "react";

import { canOpenLinksInApp, resolveLinkTarget } from "../../browser/browserLinkTarget";
import { useOpenLink } from "../../browser/useOpenLink";
import { useClientSettings } from "../../hooks/useSettings";
import { useResolvedTheme } from "../../hooks/useTheme";
import { cn } from "../../lib/utils";
import { getRenderablePatch, resolveDiffThemeName } from "../../lib/diffRendering";
import { getSyntaxHighlighterPromise } from "../../lib/syntaxHighlighting";
import { useTurnItemDetail } from "../../state/queries";
import { useV2ItemSupport } from "../../state/v2ItemSupport";
import { formatWorkspaceRelativePath } from "../../filePathDisplay";
import { Button } from "../ui/button";
import ChatMarkdown, { ChatMarkdownAssetImage } from "../ChatMarkdown";
import { InlineDiff } from "./lazyPanels";
import { RenderErrorBoundary } from "../RenderErrorBoundary";
import { CommandOutputPanel, useCommandOutputStreaming } from "./CommandOutputPanel";
import { resolveExternalWebLinkHref, webSearchPatternHref } from "./externalLinkContextMenu";
import type { ExpandedImagePreview } from "./ExpandedImagePreview";
import { ShellCommandBlock } from "./ShellCommandBlock";
import { ToolOutputText } from "./ToolOutputText";

interface V2ItemInspectorProps {
  readonly projectedItem: OrchestrationV2ProjectedTurnItem;
  readonly environmentId: EnvironmentId;
  readonly cwd?: string | undefined;
  readonly workspaceRoot?: string | undefined;
  readonly onOpenThread: (threadId: ThreadId) => void;
  readonly onOpenTurnDiff: (runId: RunId, filePath?: string) => void;
  readonly onRollbackCheckpoint?: (input: {
    readonly checkpointId: string;
    readonly scopeId: string;
  }) => void;
  readonly onImageExpand?: ((preview: ExpandedImagePreview) => void) | undefined;
}

function SyntaxTokens({
  text,
  language,
}: {
  readonly text: string;
  readonly language: "json" | "typescript";
}) {
  const resolvedTheme = useResolvedTheme();
  const highlighter = use(getSyntaxHighlighterPromise(language));
  const { tokens } = useMemo(
    () =>
      highlighter.codeToTokens(text, {
        lang: language,
        theme: resolveDiffThemeName(resolvedTheme),
      }),
    [highlighter, text, language, resolvedTheme],
  );
  return tokens.flatMap((line, lineIndex) => [
    lineIndex > 0 ? "\n" : "",
    ...line.map((token) => (
      <span key={token.offset} style={{ color: token.color }}>
        {token.content}
      </span>
    )),
  ]);
}

const monoClassName =
  "font-mono text-(length:--font-size-code,var(--text-2xs)) leading-relaxed whitespace-pre-wrap break-words select-text";

function StructuredValue({
  value,
  highlightJson = false,
  language,
}: {
  readonly value: unknown;
  readonly highlightJson?: boolean;
  readonly language?: "typescript";
}) {
  const text = typeof value === "string" ? value : JSON.stringify(value, null, 2);
  const isJson = useMemo(() => {
    if (!highlightJson || !text) return false;
    try {
      JSON.parse(text);
      return true;
    } catch {
      return false;
    }
  }, [highlightJson, text]);
  if (!text) return null;
  return (
    <pre className={cn("max-h-80 overflow-auto text-muted-foreground", monoClassName)}>
      {language || isJson ? (
        <RenderErrorBoundary fallback={text}>
          <Suspense fallback={text}>
            <SyntaxTokens text={text} language={language ?? "json"} />
          </Suspense>
        </RenderErrorBoundary>
      ) : (
        text
      )}
    </pre>
  );
}

/**
 * The item behind a projected row, with the output the timeline withheld
 * fetched while the row is open.
 */
function useFetchedTurnItem(
  projectedItem: OrchestrationV2ProjectedTurnItem,
  environmentId: EnvironmentId,
  skip = false,
) {
  const wireItem = projectedItem.item;
  const fetches = !skip && turnItemNeedsDetailFetch(wireItem);
  const detail = useTurnItemDetail(
    fetches
      ? {
          environmentId,
          threadId: projectedItem.sourceThreadId,
          itemId: projectedItem.sourceItemId,
          revision: turnItemDetailRevision(wireItem),
        }
      : null,
  );
  const fetchedItem = detail.data?.item;
  const item = fetchedItem?.type === wireItem.type ? fetchedItem : wireItem;
  return {
    item,
    output: {
      output: turnItemOutputText(item),
      images: turnItemOutputImages(item),
      environmentId,
      pending: item === wireItem && detail.isPending,
      error:
        item !== wireItem
          ? null
          : detail.data?.item === null
            ? "Output is no longer available."
            : detail.error,
      empty: fetches && item !== wireItem,
    },
  };
}

interface ToolOutputState {
  readonly output: string | null;
  readonly images: ReturnType<typeof turnItemOutputImages>;
  readonly environmentId: EnvironmentId;
  readonly pending: boolean;
  readonly error: string | null;
  readonly empty: boolean;
  readonly xPostThread?: ScopedThreadRef | undefined;
  readonly onImageExpand?: ((preview: ExpandedImagePreview) => void) | undefined;
}

function ToolOutput(props: ToolOutputState) {
  const privateLabel = usePrivacyLabel();
  const images = props.images.map((resource) => (
    <ChatMarkdownAssetImage
      key={resource.index}
      environmentId={props.environmentId}
      resource={resource}
      alt="Tool output image"
      onImageExpand={props.onImageExpand}
    />
  ));
  const { output, xPostThread } = props;
  const text = output ? (
    <ToolOutputText
      text={output}
      renderText={(visible) =>
        xPostThread ? linkedPosts(output, visible, xPostThread, privateLabel) : visible
      }
    />
  ) : props.pending ? (
    <div className="text-muted-foreground italic">Loading output…</div>
  ) : props.error ? (
    <div className="text-destructive">Couldn&apos;t load output: {props.error}</div>
  ) : props.empty && images.length === 0 ? (
    <div className="text-muted-foreground italic">No output.</div>
  ) : null;
  return (
    <>
      {/* One lightbox gallery per tool result, so its screenshots page together. */}
      {images.length > 0 ? (
        <div data-image-gallery="" className="space-y-1.5">
          {images}
        </div>
      ) : null}
      {text}
    </>
  );
}

/** Fetched output for rows that show their own plain text instead of the inspector. */
export function FetchedToolOutput(props: {
  readonly projectedItem: OrchestrationV2ProjectedTurnItem;
  readonly environmentId: EnvironmentId;
  readonly onImageExpand?: ((preview: ExpandedImagePreview) => void) | undefined;
}) {
  const { output } = useFetchedTurnItem(props.projectedItem, props.environmentId);
  return (
    <div className={cn("mt-1.5 space-y-1.5", monoClassName)}>
      <ToolOutput {...output} onImageExpand={props.onImageExpand} />
    </div>
  );
}

function linkedPosts(
  output: string,
  visible: string,
  threadRef: ScopedThreadRef,
  privateLabel: ReturnType<typeof usePrivacyLabel>,
) {
  const parts: ReactNode[] = [];
  let offset = 0;
  // Matching only the preview could turn a cut-off post ID into a different link.
  for (const match of xPostLinkMatches(output)) {
    if (match.index >= visible.length) break;
    const end = match.index + match[0].length;
    if (end > visible.length) {
      // A partial address still contains the account name.
      parts.push(
        visible.slice(offset, match.index),
        privateLabel("Site", match[0], visible.slice(match.index)),
      );
      return parts;
    }
    parts.push(
      visible.slice(offset, match.index),
      <WebSearchResultLink key={match.index} href={match[0]} threadRef={threadRef}>
        {privateLabel("Site", match[0], match[0])}
      </WebSearchResultLink>,
    );
    offset = end;
  }
  parts.push(visible.slice(offset));
  return parts;
}

function WebSearchResultLink(props: {
  readonly href: string;
  readonly threadRef: ScopedThreadRef;
  readonly children: ReactNode;
}) {
  const openLink = useOpenLink(props.threadRef);
  // Subscribe so the synchronous _blank decision sees hydrated settings, as ChatMarkdown does.
  const linkTargetPreference = useClientSettings((settings) => settings.browserLinkTarget);
  return (
    <a
      href={props.href}
      target="_blank"
      rel="noreferrer"
      className="inline-flex max-w-full items-center gap-1 font-medium text-foreground hover:underline"
      onClick={(event) => {
        if (
          resolveLinkTarget({
            url: props.href,
            event,
            preference: linkTargetPreference,
            canOpenInApp: canOpenLinksInApp(props.threadRef),
          }) !== "app"
        ) {
          return;
        }
        event.preventDefault();
        void openLink(props.href, { event }).catch(console.error);
      }}
    >
      {props.children}
      <ExternalLinkIcon className="size-3" />
    </a>
  );
}

/** A tool call's body: the call itself in the foreground, its result muted below. */
function ToolCallBody(
  props: ToolOutputState & {
    readonly command?: string;
    readonly args?: unknown;
    readonly toolName?: string | null;
    readonly exitCode?: number | undefined;
    /** Replaces the fetched output, e.g. with a command's live output. */
    readonly outputSlot?: ReactNode;
  },
) {
  const call = toolCallLines({ command: props.command, args: props.args });
  const privateLabel = usePrivacyLabel();
  return (
    <div className={cn("space-y-1.5", monoClassName)}>
      {call.command ? <ShellCommandBlock command={call.command} /> : null}
      {call.args ? (
        <div className="text-foreground/85">
          {call.args.map(([key, value]) => (
            <div key={key}>
              <span className="text-muted-foreground">{key} </span>
              {key === "code" && isJavaScriptReplTool(props.toolName) ? (
                <StructuredValue value={value} language="typescript" />
              ) : key === "url" && props.xPostThread ? (
                privateLabel("Site", value, value)
              ) : (
                value
              )}
            </div>
          ))}
        </div>
      ) : null}
      {call.argsText ? <StructuredValue value={call.argsText} highlightJson /> : null}
      {props.outputSlot ?? <ToolOutput {...props} />}
      {props.exitCode !== undefined && props.exitCode !== 0 ? (
        <div className="text-destructive">exit {props.exitCode}</div>
      ) : null}
    </div>
  );
}

function ToolPatch({ text }: { readonly text: string }) {
  const resolvedTheme = useResolvedTheme();
  const patch = useMemo(() => getRenderablePatch(text, "tool-edit"), [text]);
  if (patch?.kind !== "files") return <StructuredValue value={text} />;
  return <InlineDiff files={patch.files} theme={resolvedTheme} />;
}

export const V2ItemInspector = memo(function V2ItemInspector(props: V2ItemInspectorProps) {
  const privateLabel = usePrivacyLabel();
  const accountName = useAccountName();
  const hidden = usePrivacyMode();
  const fileLabel = (path: string) =>
    privateLabel("File", path, formatWorkspaceRelativePath(path, props.workspaceRoot));
  // Command rows stream their output, including the final output, from the server.
  const streamsOutput =
    useCommandOutputStreaming(props.environmentId) &&
    props.projectedItem.item.type === "command_execution";
  const fetched = useFetchedTurnItem(props.projectedItem, props.environmentId, streamsOutput);
  const item = fetched.item;
  const outputState = fetched.output;
  const toolId = item.type === "dynamic_tool" ? resolveT3McpToolId(item.toolName) : null;
  const support = useV2ItemSupport({
    environmentId: props.environmentId,
    sourceThreadId: props.projectedItem.sourceThreadId,
    sourceItemId: props.projectedItem.sourceItemId,
  });
  return (
    <div className="space-y-2 text-xs" data-v2-item-inspector={item.type}>
      {item.type === "reasoning" && item.text ? (
        <div className="rounded-md border border-border/45 bg-muted/15 p-2 italic text-muted-foreground">
          <ChatMarkdown
            text={item.text}
            cwd={props.cwd}
            threadRef={{
              environmentId: props.environmentId,
              threadId: props.projectedItem.sourceThreadId,
            }}
            lineBreaks
          />
        </div>
      ) : null}

      {item.type === "command_execution" ? (
        <ToolCallBody
          command={item.input}
          exitCode={item.exitCode}
          {...outputState}
          onImageExpand={props.onImageExpand}
          outputSlot={
            streamsOutput ? (
              <CommandOutputPanel
                environmentId={props.environmentId}
                threadId={props.projectedItem.sourceThreadId}
                itemId={props.projectedItem.sourceItemId}
              />
            ) : undefined
          }
        />
      ) : null}

      {item.type === "file_change" ? (
        <div className="space-y-2">
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-mono text-muted-foreground">{fileLabel(item.fileName)}</span>
            {item.additions || item.deletions ? (
              <span>
                <span className="text-success-foreground">
                  +{formatDiffCount(item.additions ?? 0)}
                </span>{" "}
                <span className="text-destructive">-{formatDiffCount(item.deletions ?? 0)}</span>
              </span>
            ) : null}
            {item.runId !== null ? (
              <Button
                size="xs"
                variant="outline"
                onClick={() => props.onOpenTurnDiff(item.runId!, item.fileName)}
              >
                Open diff
              </Button>
            ) : null}
          </div>
          {item.diffStr?.trim() ? (
            item.status === "failed" ? (
              <StructuredValue value={item.diffStr} />
            ) : (
              <ToolPatch text={item.diffStr} />
            )
          ) : item.diffOmitted && outputState.pending ? (
            <div className="text-muted-foreground">Loading diff…</div>
          ) : item.diffOmitted && outputState.error ? (
            <div className="text-muted-foreground">Diff unavailable.</div>
          ) : null}
          {item.changes !== undefined && item.changes.length > 0 ? (
            <ul className="space-y-1 font-mono text-muted-foreground">
              {item.changes.map((change, index) => (
                <li key={`${change.operation}:${change.path}:${index}`}>
                  {change.operation}{" "}
                  {change.oldPath
                    ? `${privateLabel("File", change.oldPath, change.oldPath)} → `
                    : ""}
                  {fileLabel(change.path)}
                  {change.fileType || change.mimeType
                    ? ` (${[change.fileType, change.mimeType].filter(Boolean).join(", ")})`
                    : ""}
                </li>
              ))}
            </ul>
          ) : null}
        </div>
      ) : null}

      {item.type === "file_search" && item.pattern?.trim() ? (
        <div className={cn("text-foreground/85", monoClassName)}>{item.pattern}</div>
      ) : null}

      {item.type === "web_search" &&
        item.patterns?.map((pattern) => {
          const href = webSearchPatternHref(pattern);
          // A fetch often has the same address as its only result. Show the link once.
          if (href && item.results?.some((result) => result.url === pattern && !result.title))
            return null;
          return (
            <div key={pattern} className={cn("text-foreground/85", monoClassName)}>
              {href ? (
                <WebSearchResultLink
                  href={href}
                  threadRef={{
                    environmentId: props.environmentId,
                    threadId: props.projectedItem.sourceThreadId,
                  }}
                >
                  {privateLabel("Site", pattern, pattern)}
                </WebSearchResultLink>
              ) : (
                pattern
              )}
            </div>
          );
        })}

      {item.type === "file_search" && item.results?.length ? (
        <ul className="space-y-1">
          {item.results.map((result) => (
            <li key={JSON.stringify(result)}>
              <span className="font-mono text-foreground/80">
                {fileLabel(result.fileName)}
                {result.line === undefined ? "" : `:${result.line}`}
                {result.column === undefined ? "" : `:${result.column}`}
              </span>
              {result.preview ? (
                <p className="mt-0.5 whitespace-pre-wrap text-muted-foreground">{result.preview}</p>
              ) : null}
            </li>
          ))}
        </ul>
      ) : null}

      {item.type === "web_search" && item.results?.length ? (
        <ul className="space-y-1.5">
          {item.results.map((result) => {
            const safeHref = resolveExternalWebLinkHref(result.url);
            const title = result.title?.trim() || result.url;
            const shown = title == null ? null : privateLabel("Site", result.url ?? title, title);
            return (
              <li key={JSON.stringify(result)}>
                {safeHref ? (
                  <WebSearchResultLink
                    href={safeHref}
                    threadRef={{
                      environmentId: props.environmentId,
                      threadId: props.projectedItem.sourceThreadId,
                    }}
                  >
                    {shown}
                  </WebSearchResultLink>
                ) : shown || !result.snippet ? (
                  <p className="font-medium text-foreground">{shown ?? "Search result"}</p>
                ) : null}
                {result.snippet ? (
                  <p className="whitespace-pre-wrap break-words text-muted-foreground">
                    {result.snippet}
                  </p>
                ) : null}
              </li>
            );
          })}
        </ul>
      ) : null}

      {item.type === "dynamic_tool" ? (
        <ToolCallBody
          toolName={item.toolName}
          args={item.input}
          xPostThread={
            toolId === "search_x" || toolId === "read_x_post"
              ? { environmentId: props.environmentId, threadId: props.projectedItem.sourceThreadId }
              : undefined
          }
          {...outputState}
          onImageExpand={props.onImageExpand}
        />
      ) : null}

      {item.type === "approval_request" ? <StructuredValue value={item.prompt} /> : null}
      {item.type === "user_input_request" ? (
        <StructuredValue value={item.questions.map((question) => question.question).join("\n\n")} />
      ) : null}
      {item.type === "notification" ? <StructuredValue value={item.detail} /> : null}
      {item.type === "system_notice" ? <StructuredValue value={item.message} /> : null}
      {item.type === "error" ? (
        <StructuredValue value={hidden ? "Error details hidden." : item.failure.message} />
      ) : null}
      {item.type === "proposed_plan" ? <StructuredValue value={item.markdown} /> : null}
      {item.type === "todo_list" ? (
        <StructuredValue
          value={item.steps
            .map((step) => `${step.status === "completed" ? "✓" : "○"} ${step.text}`)
            .join("\n")}
        />
      ) : null}

      {item.type === "checkpoint" ? (
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-muted-foreground">
            {support.checkpoint?.status ?? item.status} · {item.files.length}{" "}
            {item.files.length === 1 ? "file" : "files"}
          </span>
          {props.onRollbackCheckpoint && support.checkpoint?.status === "ready" ? (
            <Button
              size="xs"
              variant="destructive"
              onClick={() =>
                props.onRollbackCheckpoint?.({
                  checkpointId: item.checkpointId,
                  scopeId: item.scopeId,
                })
              }
            >
              <ArchiveRestoreIcon className="size-3" />
              Restore checkpoint
            </Button>
          ) : null}
        </div>
      ) : null}

      {item.type === "fork" ? (
        <Button size="xs" variant="outline" onClick={() => props.onOpenThread(item.targetThreadId)}>
          <GitBranchIcon className="size-3" />
          Open fork
        </Button>
      ) : null}

      {item.type === "subagent" && item.childThreadId !== null ? (
        <Button size="xs" variant="outline" onClick={() => props.onOpenThread(item.childThreadId!)}>
          Open subagent chat
        </Button>
      ) : null}

      {item.type === "handoff" ? (
        <div className="space-y-1 text-muted-foreground">
          <p>
            {item.fromProviderInstanceIds.map((id) => accountName(id, id)).join(", ")} →{" "}
            {accountName(item.toProviderInstanceId, item.toProviderInstanceId)}
          </p>
          <p>
            {item.strategy.replaceAll("_", " ")} · {support.contextHandoff?.status ?? item.status}
          </p>
          {support.contextTransfer ? (
            <p>
              Transfer {support.contextTransfer.type.replaceAll("_", " ")} ·{" "}
              {support.contextTransfer.status}
            </p>
          ) : null}
        </div>
      ) : null}
    </div>
  );
});
