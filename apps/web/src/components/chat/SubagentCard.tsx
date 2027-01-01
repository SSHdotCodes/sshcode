import { use, type MouseEvent, type ReactNode } from "react";
import type {
  OrchestrationV2LiveProgress,
  OrchestrationV2TurnItem,
  OrchestrationV2UsageLimitPause,
  ProviderDriverKind,
  ServerProvider,
  ThreadId,
} from "@t3tools/contracts";
import type { SubagentSpeed } from "@t3tools/client-runtime/state/subagent-display";
import {
  BotIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  GlobeIcon,
  ImageIcon,
  ZapIcon,
} from "lucide-react";
import {
  TEAM_RING_MAX,
  teamRingSlots,
  subagentUsageLimitStatusLine,
  subagentStatusLabel,
} from "@t3tools/client-runtime/state/subagent-display";
import { UltrafastIcon } from "../Icons";
import { cn } from "~/lib/utils";
import { modelIconSource } from "@t3tools/client-runtime/model-makers";
import { AUTO_MODEL_LABEL } from "@t3tools/client-runtime/auto-model";
import { ProviderInstanceIcon } from "./ProviderInstanceIcon";
import { QuietTag } from "./QuietTag";
import { MiddleTruncate } from "../ui/middle-truncate";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { ThreadHoverCardPopup } from "../ThreadHoverCard";
import { StatusCrossfade } from "../StatusCrossfade";
import { Skeleton } from "../ui/skeleton";
import { LiveProgressCompact } from "./LiveProgress";
import { MarkdownToggledSectionsContext } from "./markdownFindContext";
import { usePersistentDisclosure } from "./usePersistentDisclosure";
import { threadFindEntryProps } from "./threadFindHighlights";

const STATUS_VISUALS: Record<
  OrchestrationV2TurnItem["status"],
  { dotClass: string; textClass: string; pulse?: boolean }
> = {
  pending: { dotClass: "bg-info", textClass: "text-info-foreground", pulse: true },
  running: {
    dotClass: "bg-info",
    textClass: "text-info-foreground",
    pulse: true,
  },
  waiting: { dotClass: "bg-info", textClass: "text-info-foreground" },
  idle: {
    dotClass: "bg-muted-foreground/50",
    textClass: "text-muted-foreground",
  },
  completed: {
    dotClass: "bg-success",
    textClass: "text-success-foreground",
  },
  failed: { dotClass: "bg-destructive", textClass: "text-destructive" },
  cancelled: {
    dotClass: "bg-muted-foreground/60",
    textClass: "text-muted-foreground",
  },
  interrupted: {
    dotClass: "bg-muted-foreground/60",
    textClass: "text-muted-foreground",
  },
};

export function subagentStatusVisual(status: OrchestrationV2TurnItem["status"]) {
  return { ...STATUS_VISUALS[status], label: subagentStatusLabel(status) };
}

/** One line of a markdown result: drop list bullets, code ticks, and link targets. */
export function plainDetail(text: string): string {
  return text
    .replace(/!?\[([^\]]+)\]\((?:\\.|[^\\()]|\((?:\\.|[^\\()])*\))*\)/g, "$1")
    .replace(/`/g, "")
    .replace(/^[ \t]*[-*][ \t]+/gm, "")
    .replace(/\s+/g, " ")
    .trim();
}

interface SubagentIdentity {
  readonly model?: string | null | undefined;
  readonly driver?: ProviderDriverKind | undefined;
  readonly provider?: ServerProvider | undefined;
}

function SubagentIcon({
  model,
  driver,
  provider,
  className,
}: SubagentIdentity & { className: string }) {
  return driver ? (
    <ProviderInstanceIcon
      model={modelIconSource(model, provider)}
      driverKind={driver}
      displayName={provider?.displayName ?? driver}
      acpRegistryIconUrl={provider?.iconUrl}
      className="z-auto"
      iconClassName={className}
    />
  ) : (
    <BotIcon className={cn(className, "text-muted-foreground")} />
  );
}

/** Centred, not on the text's baseline, so a card with it is as tall as one without. */
const AutoTag = () => (
  <span className="flex shrink-0 self-center">
    <QuietTag>{AUTO_MODEL_LABEL}</QuietTag>
  </span>
);

export interface TeamRingMember extends SubagentIdentity {
  readonly key: string;
  /** Finished, failed or stopped: its logo steps back. */
  readonly settled: boolean;
}

/**
 * A group of subagents as a ring of their models' logos. The ring turns slowly while any of
 * them works and stands still once they all settle; a settled member's logo fades back.
 */
export function SubagentTeamRing(props: {
  readonly members: ReadonlyArray<TeamRingMember>;
  readonly working: boolean;
  readonly needsYou: boolean;
  readonly className?: string;
}) {
  const shown = props.members.slice(0, TEAM_RING_MAX);
  const slots = teamRingSlots(shown.length);
  return (
    <span
      aria-hidden
      data-subagent-team-ring
      data-working={props.working || undefined}
      className={cn(
        "relative inline-flex size-8 shrink-0 rounded-full border border-border/70 bg-muted ring-2 ring-background",
        props.className,
      )}
    >
      <span
        className={cn(
          "absolute inset-0 rounded-full",
          props.working && "motion-safe:animate-team-orbit",
        )}
      >
        {shown.map((member, index) => (
          <span
            key={member.key}
            className={cn(
              "absolute flex size-3.5 -translate-x-1/2 -translate-y-1/2 items-center justify-center transition-opacity duration-300 ease-out motion-reduce:transition-none",
              member.settled && "opacity-40 grayscale",
            )}
            style={{ left: `${slots[index]!.left}%`, top: `${slots[index]!.top}%` }}
          >
            <span
              className={cn(
                "flex items-center justify-center",
                props.working && "motion-safe:animate-team-orbit-upright",
              )}
            >
              <SubagentIcon
                model={member.model}
                driver={member.driver}
                provider={member.provider}
                className="size-2.5"
              />
            </span>
          </span>
        ))}
      </span>
      {props.needsYou || props.working ? (
        <span
          className={cn(
            "absolute -right-px -bottom-px size-2 rounded-full ring-2 ring-background",
            props.needsYou ? "bg-warning" : "bg-info motion-safe:animate-status-pulse",
          )}
        />
      ) : null}
    </span>
  );
}

export function SubagentAvatar({
  model,
  driver,
  provider,
  status,
  speed,
  needsYou = false,
  className,
}: SubagentIdentity & {
  /** Omitted inside an overlapped stack, where a covered dot would only add noise. */
  status?: OrchestrationV2TurnItem["status"] | undefined;
  /** Started at Fast or Ultrafast: the composer's own speed mark sits on the corner. */
  speed?: SubagentSpeed | null | undefined;
  /** Waits on the owner: outranks what it is doing. */
  needsYou?: boolean | undefined;
  className?: string;
}) {
  return (
    <span
      aria-hidden
      className={cn(
        "relative inline-flex size-6 shrink-0 items-center justify-center rounded-full border border-border/70 bg-muted ring-2 ring-background",
        className,
      )}
    >
      <SubagentIcon model={model} driver={driver} provider={provider} className="size-3.5" />
      {status ? (
        <span
          className={cn(
            "absolute -right-px -bottom-px size-2 rounded-full ring-2 ring-background transition-colors duration-160 ease-motion motion-reduce:transition-none",
            needsYou ? "bg-warning" : subagentStatusVisual(status).dotClass,
            !needsYou && subagentStatusVisual(status).pulse && "motion-safe:animate-status-pulse",
          )}
        />
      ) : null}
      {speed ? (
        <span
          data-subagent-speed={speed}
          className="absolute -top-1 -right-1 flex size-3.5 items-center justify-center rounded-full bg-background text-foreground ring-1 ring-border/70"
        >
          {speed === "ultrafast" ? (
            <UltrafastIcon className="size-2.5" />
          ) : (
            <ZapIcon className="size-2 fill-current" />
          )}
        </span>
      ) : null}
    </span>
  );
}

export interface SubagentInlineDetails {
  /** The subagent's id, so what was opened is still open after scrolling away and back. */
  readonly id?: string | undefined;
  readonly prompt: string | null;
  readonly output: string | null;
}

/** Whether a subagent without a chat has anything to open in place. */
export const hasSubagentInlineDetails = (
  details: SubagentInlineDetails | undefined,
): details is SubagentInlineDetails =>
  details !== undefined && (details.prompt !== null || details.output !== null);

/** Whether a subagent without a chat stands open in place. */
export const useSubagentInlineOpen = (details: SubagentInlineDetails | undefined) =>
  usePersistentDisclosure(
    use(MarkdownToggledSectionsContext) ?? undefined,
    details?.id === undefined ? null : `subagent:${details.id}`,
  );

/** What a harness's own subagent was asked and has said, under its card. Text stays selectable. */
export function SubagentInlinePanel(props: {
  readonly details: SubagentInlineDetails;
  readonly detailEntryId?: string | undefined;
  readonly status: OrchestrationV2TurnItem["status"] | null;
}) {
  const idle = props.status === "idle";
  const settled =
    idle ||
    props.status === "completed" ||
    props.status === "failed" ||
    props.status === "cancelled" ||
    props.status === "interrupted";
  const outputLabel =
    props.status === "failed" ? "Error" : settled && !idle ? "Result" : "Latest output";
  const block =
    "mt-0.5 overflow-y-auto whitespace-pre-wrap break-words text-xs leading-relaxed text-foreground/90 select-text";
  return (
    <div className="mt-2.5 space-y-2.5 border-t border-border/45 pt-2.5 ps-10">
      {props.details.prompt !== null ? (
        <div>
          <p className="text-2xs font-medium text-muted-foreground">Task</p>
          <p className={cn(block, "max-h-40")}>{props.details.prompt}</p>
        </div>
      ) : null}
      <div>
        <p className="text-2xs font-medium text-muted-foreground">{outputLabel}</p>
        {props.details.output !== null ? (
          <p
            className={cn(block, "max-h-72", props.status === "failed" && "text-destructive")}
            {...threadFindEntryProps(props.detailEntryId)}
          >
            {props.details.output}
          </p>
        ) : (
          <p className="mt-0.5 text-xs text-muted-foreground">
            {settled ? "It left no output." : "Nothing yet."}
          </p>
        )}
      </div>
    </div>
  );
}

/** The same transcript card for delegated work and independent created chats. */
export function SubagentCard(
  props: SubagentIdentity & {
    readonly title: string;
    readonly status: OrchestrationV2TurnItem["status"] | null;
    readonly statusLabel: string;
    readonly usageLimitPause?: OrchestrationV2UsageLimitPause | undefined;
    readonly formatClockTime?: (ms: number) => string;
    /** The status label says what it needs from the owner. */
    readonly needsYou?: boolean | undefined;
    readonly detail: string | null;
    /** What find in chat counts the title for, and the detail once that is the result. */
    readonly titleEntryId?: string | undefined;
    readonly detailEntryId?: string | undefined;
    readonly preview?: string | null;
    readonly modelLabel: string;
    /** Auto picked the model it runs on; the hover card says why. */
    readonly autoPicked?: boolean | undefined;
    readonly speed?: SubagentSpeed | null | undefined;
    readonly elapsed: ReactNode;
    readonly threadId: ThreadId | null;
    readonly onOpenThread: (threadId: ThreadId) => void;
    readonly itemType: "subagent" | "thread_created";
    /** Token use High: the subagent's bar, time left and latest update. */
    readonly liveProgress?: OrchestrationV2LiveProgress | undefined;
    /**
     * A harness's own subagent has no chat to open, so the card opens in place instead and shows
     * the task it was given and what it has said so far (or its result once done).
     */
    readonly inline?: SubagentInlineDetails | undefined;
    readonly children?: ReactNode;
  },
) {
  const [open, setOpen] = useSubagentInlineOpen(props.inline);
  const paused = props.usageLimitPause !== undefined;
  const status = paused ? null : props.status;
  const statusLabel =
    props.usageLimitPause === undefined
      ? props.statusLabel
      : subagentUsageLimitStatusLine(props.usageLimitPause, props.formatClockTime);
  const failed = status === "failed";
  const statusTextClass = props.needsYou
    ? "text-warning-foreground"
    : status
      ? subagentStatusVisual(status).textClass
      : "text-muted-foreground";
  const inlineShown = hasSubagentInlineDetails(props.inline);
  const errorInPanel =
    failed && open && props.threadId === null && props.detail === props.inline?.output;
  const content = (
    <>
      <SubagentAvatar
        model={props.model}
        driver={props.driver}
        provider={props.provider}
        status={status ?? undefined}
        needsYou={props.needsYou}
        speed={props.speed}
        className="size-7"
      />
      <span className="min-w-0 flex-1 space-y-0.5">
        {/* The time shares the title's line and the status sits with the model:
            beside a cut-off title the status read as part of the time. */}
        <span className="flex items-baseline gap-2">
          <span
            className="min-w-0 flex-1 truncate text-xs font-medium leading-snug text-foreground"
            {...threadFindEntryProps(props.titleEntryId)}
          >
            {props.title}
          </span>
          <span className="shrink-0 text-2xs text-muted-foreground tabular-nums">
            {paused ? null : props.elapsed}
          </span>
        </span>
        <span className="flex items-baseline gap-1 text-xs text-muted-foreground">
          <StatusCrossfade
            scopeKey={props.threadId ?? props.title}
            statusKey={`${status ?? "none"}:${statusLabel}`}
            snapshot={
              <span className={cn("shrink-0 font-medium", statusTextClass)}>{statusLabel}</span>
            }
            className="shrink-0"
          >
            <span className={cn("shrink-0 font-medium", statusTextClass)}>{statusLabel}</span>
          </StatusCrossfade>
          {paused ? null : (
            <>
              <span aria-hidden className="shrink-0 text-muted-foreground/60">
                ·
              </span>
              <span className="min-w-0 truncate">
                {props.itemType === "thread_created" ? "Chat · " : ""}
                {props.modelLabel}
              </span>
              {props.autoPicked ? <AutoTag /> : null}
            </>
          )}
        </span>
        {!paused && !errorInPanel && props.detail ? (
          <span
            className={cn(
              "block truncate text-xs leading-snug transition-colors duration-160 ease-motion motion-reduce:transition-none",
              failed ? "text-destructive" : "text-muted-foreground",
            )}
            {...threadFindEntryProps(props.detailEntryId)}
          >
            {props.detail.includes("/") && !props.detail.includes(" ") ? (
              <MiddleTruncate value={props.detail} showTitle={false} className="flex" />
            ) : (
              props.detail
            )}
          </span>
        ) : null}
        {props.preview ? (
          <span className="block truncate text-xs leading-snug text-muted-foreground">
            {plainDetail(props.preview)}
          </span>
        ) : null}
        {!paused && props.liveProgress ? (
          <LiveProgressCompact progress={props.liveProgress} />
        ) : null}
      </span>
      {props.threadId !== null ? (
        <ChevronRightIcon
          aria-hidden
          className="size-3.5 shrink-0 text-muted-foreground/55 transition-[color,transform] duration-150 ease-out motion-reduce:transition-none group-hover/subagent:translate-x-0.5 group-hover/subagent:text-foreground motion-reduce:group-hover/subagent:translate-x-0"
        />
      ) : inlineShown ? (
        <ChevronDownIcon
          aria-hidden
          className={cn(
            "size-3.5 shrink-0 text-muted-foreground/55 transition-[color,rotate] duration-150 ease-out motion-reduce:transition-none group-hover/subagent:text-foreground",
            open && "rotate-180",
          )}
        />
      ) : null}
    </>
  );
  const className =
    "group/subagent my-1 flex w-full min-w-0 items-center gap-3 rounded-xl border border-border/55 bg-card/50 px-3 py-2.5 text-left shadow-2xs/10 dark:inset-shadow-card-highlight";
  if (props.threadId === null && inlineShown) {
    const header = (
      <button
        type="button"
        data-v2-item-type={props.itemType}
        data-scroll-anchor-ignore
        aria-expanded={open}
        aria-label={`${open ? "Hide" : "Show"} ${props.title}'s task and output`}
        aria-description={statusLabel}
        onClick={() => setOpen(!open)}
        className="group/subagent flex w-full min-w-0 cursor-pointer items-center gap-3 rounded-lg text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70"
      >
        {content}
      </button>
    );
    return (
      <div
        className={cn(
          "my-1 w-full min-w-0 rounded-xl border border-border/55 bg-card/50 px-3 py-2.5 shadow-2xs/10 transition-[border-color] duration-120 ease-out motion-reduce:transition-none hover:border-border/90 dark:inset-shadow-card-highlight",
        )}
      >
        {props.children ? (
          <Tooltip>
            <TooltipTrigger delay={200} render={header} />
            <ThreadHoverCardPopup>{props.children}</ThreadHoverCardPopup>
          </Tooltip>
        ) : (
          header
        )}
        {open ? (
          <SubagentInlinePanel
            details={props.inline!}
            status={props.status}
            detailEntryId={errorInPanel ? props.detailEntryId : undefined}
          />
        ) : null}
      </div>
    );
  }
  const target =
    props.threadId === null ? (
      <div data-v2-item-type={props.itemType} aria-description={statusLabel} className={className}>
        {content}
      </div>
    ) : (
      <button
        type="button"
        data-v2-item-type={props.itemType}
        aria-label={`Open ${props.title}`}
        aria-description={statusLabel}
        onClick={() => props.onOpenThread(props.threadId!)}
        className={cn(
          className,
          "cursor-pointer transition-[background-color,border-color,scale] duration-120 ease-out motion-reduce:transition-none hover:border-border/90 hover:bg-accent/35 active:scale-[0.995] active:bg-accent/50 motion-reduce:active:scale-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70",
        )}
      >
        {content}
      </button>
    );
  return props.children ? (
    <Tooltip>
      <TooltipTrigger delay={200} render={target} />
      <ThreadHoverCardPopup>{props.children}</ThreadHoverCardPopup>
    </Tooltip>
  ) : (
    target
  );
}

/** agy's built-in image generator: the picture is the result, so the card shows it. */
export const IMAGE_GENERATOR_NATIVE_TYPE = "image-generator";

/**
 * A subagent that only paints. The header reads like a subagent card, but the
 * status talks about the picture and the picture itself sits under it: a soft
 * placeholder while it is painted, then the final image large, with earlier
 * tries as small thumbnails. The header opens the subagent's chat; the images
 * stay outside that button so each can be opened and saved on its own.
 */
export function ImageGenerationCard(
  props: SubagentIdentity & {
    readonly title: string;
    readonly status: OrchestrationV2TurnItem["status"];
    readonly titleEntryId?: string | undefined;
    readonly imageCount: number;
    readonly elapsed: ReactNode;
    readonly threadId: ThreadId | null;
    readonly onOpenThread: (threadId: ThreadId) => void;
    /** Renders the final image large and earlier tries small; null while there are none. */
    readonly images: ReactNode;
  },
) {
  const working =
    props.status === "pending" || props.status === "running" || props.status === "waiting";
  // A picture counts as done, however the run ended, unless the card says it failed.
  const status =
    props.imageCount > 0 && !working && props.status !== "failed" ? "completed" : props.status;
  const visual = subagentStatusVisual(status);
  const statusLabel = working
    ? "Generating image…"
    : props.status === "failed"
      ? "Failed"
      : props.imageCount > 0
        ? "Image ready"
        : props.status === "cancelled" || props.status === "interrupted"
          ? "Stopped"
          : "No image";
  const detail =
    props.imageCount > 1 ? `${props.imageCount} tries · last one kept` : "Image generation";
  const header = (
    <>
      <SubagentAvatar
        model={props.model}
        driver={props.driver}
        provider={props.provider}
        className="size-7"
        status={status}
      />
      <span className="min-w-0 flex-1 space-y-0.5">
        <span className="flex items-baseline gap-2">
          <span
            className="min-w-0 flex-1 truncate text-xs font-medium leading-snug text-foreground"
            {...threadFindEntryProps(props.titleEntryId)}
          >
            {props.title}
          </span>
          <span className="shrink-0 text-2xs text-muted-foreground tabular-nums">
            {props.elapsed}
          </span>
        </span>
        <span className="flex items-baseline gap-1 text-xs text-muted-foreground">
          <StatusCrossfade
            scopeKey={props.threadId ?? props.title}
            statusKey={statusLabel}
            snapshot={
              <span className={cn("shrink-0 font-medium", visual.textClass)}>{statusLabel}</span>
            }
            className="shrink-0"
          >
            <span className={cn("shrink-0 font-medium", visual.textClass)}>{statusLabel}</span>
          </StatusCrossfade>
          <span aria-hidden className="shrink-0 text-muted-foreground/60">
            ·
          </span>
          <span className="min-w-0 truncate">{detail}</span>
        </span>
      </span>
      {props.threadId !== null ? (
        <ChevronRightIcon
          aria-hidden
          className="size-3.5 shrink-0 text-muted-foreground/55 transition-[color,transform] duration-150 ease-out motion-reduce:transition-none group-hover/subagent:translate-x-0.5 group-hover/subagent:text-foreground motion-reduce:group-hover/subagent:translate-x-0"
        />
      ) : null}
    </>
  );
  const headerClass = "group/subagent flex w-full min-w-0 items-center gap-3 rounded-lg text-left";
  return (
    <div
      data-v2-item-type="subagent"
      data-image-generation=""
      className="my-1 w-full min-w-0 rounded-xl border border-border/55 bg-card/50 px-3 py-2.5 shadow-2xs/10 dark:inset-shadow-card-highlight"
    >
      {props.threadId === null ? (
        <div aria-description={statusLabel} className={headerClass}>
          {header}
        </div>
      ) : (
        <button
          type="button"
          aria-label={`Open ${props.title}`}
          aria-description={statusLabel}
          onClick={() => props.onOpenThread(props.threadId!)}
          className={cn(
            headerClass,
            "cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70",
          )}
        >
          {header}
        </button>
      )}
      {props.imageCount > 0 ? (
        <div className="mt-2.5 ps-10">{props.images}</div>
      ) : working ? (
        <div className="mt-2.5 ps-10">
          <Skeleton
            shape="card"
            aria-label="Generating image"
            className="flex aspect-[4/3] w-full max-w-72 items-center justify-center"
          >
            <ImageIcon aria-hidden className="size-6 text-muted-foreground/35" />
          </Skeleton>
        </div>
      ) : null}
    </div>
  );
}

/** Shown site chips before the rest fold into "+N". */
const RESEARCH_SITE_CHIPS = 4;

/**
 * A subagent that finds things out. While it works the card says what it is reading;
 * once done, the report's opening and the sites it cites sit under the header, so the
 * answer is visible without opening the subagent. The header opens its chat; each
 * site chip opens its page.
 */
export function ResearchCard(
  props: SubagentIdentity & {
    readonly title: string;
    readonly status: OrchestrationV2TurnItem["status"];
    readonly titleEntryId?: string | undefined;
    /** "Researching…", a wait label, or the settled status. */
    readonly statusLabel: string;
    readonly modelLabel: string;
    /** Auto picked the model it runs on. */
    readonly autoPicked?: boolean | undefined;
    readonly elapsed: ReactNode;
    readonly threadId: ThreadId | null;
    readonly onOpenThread: (threadId: ThreadId) => void;
    readonly progress: string | null;
    readonly preview: string | null;
    readonly failure: string | null;
    readonly sources: {
      readonly sites: ReadonlyArray<{ readonly url: string; readonly site: string }>;
      readonly pages: number;
    };
    readonly onOpenSource: (url: string, event: MouseEvent<HTMLAnchorElement>) => void;
  },
) {
  const working =
    props.status === "pending" || props.status === "running" || props.status === "waiting";
  const visual = subagentStatusVisual(props.status);
  const pages =
    !working && props.sources.pages > 0
      ? `${props.sources.pages} ${props.sources.pages === 1 ? "page" : "pages"}`
      : null;
  const detail = [props.modelLabel || null, pages].filter(Boolean).join(" · ");
  const header = (
    <>
      <SubagentAvatar
        model={props.model}
        driver={props.driver}
        provider={props.provider}
        className="size-7"
        status={props.status}
      />
      <span className="min-w-0 flex-1 space-y-0.5">
        <span className="flex items-baseline gap-2">
          <span
            className="min-w-0 flex-1 truncate text-xs font-medium leading-snug text-foreground"
            {...threadFindEntryProps(props.titleEntryId)}
          >
            {props.title}
          </span>
          <span className="shrink-0 text-2xs text-muted-foreground tabular-nums">
            {props.elapsed}
          </span>
        </span>
        <span className="flex items-baseline gap-1 text-xs text-muted-foreground">
          <StatusCrossfade
            scopeKey={props.threadId ?? props.title}
            statusKey={`${props.status}:${props.statusLabel}`}
            snapshot={
              <span className={cn("shrink-0 font-medium", visual.textClass)}>
                {props.statusLabel}
              </span>
            }
            className="shrink-0"
          >
            <span className={cn("shrink-0 font-medium", visual.textClass)}>
              {props.statusLabel}
            </span>
          </StatusCrossfade>
          {detail ? (
            <>
              <span aria-hidden className="shrink-0 text-muted-foreground/60">
                ·
              </span>
              <span className="min-w-0 truncate">{detail}</span>
            </>
          ) : null}
          {props.autoPicked ? <AutoTag /> : null}
        </span>
      </span>
      {props.threadId !== null ? (
        <ChevronRightIcon
          aria-hidden
          className="size-3.5 shrink-0 text-muted-foreground/55 transition-[color,transform] duration-150 ease-out motion-reduce:transition-none group-hover/subagent:translate-x-0.5 group-hover/subagent:text-foreground motion-reduce:group-hover/subagent:translate-x-0"
        />
      ) : null}
    </>
  );
  const headerClass = "group/subagent flex w-full min-w-0 items-center gap-3 rounded-lg text-left";
  const shownSites = props.sources.sites.slice(0, RESEARCH_SITE_CHIPS);
  const hiddenSites = props.sources.sites.length - shownSites.length;
  return (
    <div
      data-v2-item-type="subagent"
      data-research=""
      className="my-1 w-full min-w-0 rounded-xl border border-border/55 bg-card/50 px-3 py-2.5 shadow-2xs/10 dark:inset-shadow-card-highlight"
    >
      {props.threadId === null ? (
        <div aria-description={props.statusLabel} className={headerClass}>
          {header}
        </div>
      ) : (
        <button
          type="button"
          aria-label={`Open ${props.title}`}
          aria-description={props.statusLabel}
          onClick={() => props.onOpenThread(props.threadId!)}
          className={cn(
            headerClass,
            "cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70",
          )}
        >
          {header}
        </button>
      )}
      {working ? (
        <div className="mt-2 ps-10">
          {props.progress ? (
            <p className="truncate text-2xs leading-snug text-muted-foreground">{props.progress}</p>
          ) : (
            <Skeleton role="img" aria-label="Researching" shape="pill" className="h-2.5 w-2/5" />
          )}
        </div>
      ) : props.failure ? (
        <p className="mt-2 line-clamp-2 ps-10 text-2xs leading-snug text-destructive">
          {props.failure}
        </p>
      ) : props.preview || shownSites.length > 0 ? (
        <div className="mt-2 space-y-2 ps-10">
          {props.preview ? (
            <p className="line-clamp-3 text-xs leading-relaxed text-muted-foreground">
              {props.preview}
            </p>
          ) : null}
          {shownSites.length > 0 ? (
            <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="Sources">
              {shownSites.map((source) => (
                <Tooltip key={source.site}>
                  <TooltipTrigger
                    render={
                      <a
                        href={source.url}
                        target="_blank"
                        rel="noreferrer"
                        onClick={(event) => props.onOpenSource(source.url, event)}
                        className="inline-flex max-w-48 items-center gap-1 rounded-full border border-border/60 bg-background/60 px-2 py-0.5 text-2xs text-muted-foreground no-underline transition-colors duration-120 ease-out hover:border-border hover:bg-accent/50 hover:text-foreground motion-reduce:transition-none"
                      />
                    }
                  >
                    <GlobeIcon aria-hidden className="size-3 shrink-0 opacity-70" />
                    <span className="truncate">{source.site}</span>
                  </TooltipTrigger>
                  <TooltipPopup side="top">{source.url}</TooltipPopup>
                </Tooltip>
              ))}
              {hiddenSites > 0 ? (
                <span className="text-2xs text-muted-foreground">+{hiddenSites}</span>
              ) : null}
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
