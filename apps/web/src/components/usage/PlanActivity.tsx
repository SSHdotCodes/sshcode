import { usePrivacyLabel } from "../../hooks/usePrivacyMode";
import { useAtomValue } from "@effect/atom-react";
import { Link } from "@tanstack/react-router";
import type { LimitAccount } from "@t3tools/shared/usageLimits";
import {
  planActivity,
  planPace,
  planPaceLabel,
  planPointsLabel,
} from "@t3tools/client-runtime/state/usage-contributors";
import { ChevronRightIcon, GitForkIcon } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { useThreadShells } from "../../state/entities";
import { planActivityAtom } from "../../state/usage";

type Props = {
  readonly query: string;
  readonly account: LimitAccount;
  readonly now: number;
  readonly label: string | null;
};

/** Reading contribution history is separate from reading the provider's own bars.
 * Wait for the card to approach the viewport, then keep it mounted while browsing. */
export function PlanActivity(props: Props) {
  const section = useRef<HTMLElement>(null);
  const [visible, setVisible] = useState(typeof IntersectionObserver === "undefined");
  useEffect(() => {
    const element = section.current;
    if (!element || visible) return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) setVisible(true);
      },
      { rootMargin: "200px 0px" },
    );
    observer.observe(element);
    return () => observer.disconnect();
  }, [visible]);

  return (
    <section
      ref={section}
      aria-label={props.label ? props.label + " activity" : "Plan activity"}
      className="min-w-0 space-y-3 border-t border-border/65 pt-3 text-xs"
    >
      {props.label ? <h3 className="font-medium">{props.label}</h3> : null}
      {visible ? (
        <ActivityRows {...props} />
      ) : (
        <p className="min-h-28 text-muted-foreground">Loading activity…</p>
      )}
    </section>
  );
}

type Chat = ReturnType<typeof planActivity>["running"][number];

function ChatLink({
  chat,
  value,
}: {
  readonly chat: Pick<Chat, "environmentId" | "threadId" | "title" | "subagent">;
  readonly value?: string | undefined;
}) {
  const privateLabel = usePrivacyLabel();
  const title = privateLabel("Chat", chat.threadId, chat.title);
  return (
    <Link
      to="/$environmentId/$threadId"
      params={{ environmentId: chat.environmentId, threadId: chat.threadId }}
      className="-mx-1.5 flex flex-wrap items-baseline gap-x-3 gap-y-0.5 rounded-md px-1.5 py-1 text-foreground/90 hover:bg-accent focus-visible:bg-accent"
    >
      <span className="flex min-w-0 flex-[1_1_9rem] items-center gap-1.5">
        {chat.subagent ? (
          <GitForkIcon className="size-3.5 shrink-0 text-muted-foreground" aria-label="Subagent" />
        ) : null}
        <span className="line-clamp-2 min-w-0 break-words">{title}</span>
      </span>
      {value ? (
        <span className="max-w-full shrink-0 text-muted-foreground tabular-nums">{value}</span>
      ) : null}
    </Link>
  );
}

function ActivityRows({ query, account, now }: Props) {
  const privateLabel = usePrivacyLabel();
  const snapshot = useAtomValue(planActivityAtom(query));
  const {
    running,
    points,
    leaders,
    other,
    liveLabel,
    volume,
    breakdown,
    period,
    note,
    explanation,
  } = planActivity(snapshot, useThreadShells(), { account, now, privateLabel });
  const pace = planPace(account, now);
  return (
    <>
      <div>
        <h3 className="mb-1 font-medium text-foreground">Using it now</h3>
        {running.length > 0 ? (
          <>
            <ul className="max-h-40 overflow-y-auto overflow-x-hidden px-1.5 -mx-1.5">
              {running.map((chat) => (
                <li key={`${chat.environmentId}:${chat.threadId}`}>
                  <ChatLink
                    chat={chat}
                    value={
                      chat.estimatedPointsPerHour === undefined
                        ? undefined
                        : planPaceLabel(chat.estimatedPointsPerHour)
                    }
                  />
                  {chat.suggestion ? (
                    <p className="pb-1 text-muted-foreground">{chat.suggestion}</p>
                  ) : null}
                </li>
              ))}
            </ul>
            {points?.paceWithheld ? (
              <p className="mt-1 text-muted-foreground">{points.paceWithheld}</p>
            ) : null}
          </>
        ) : (
          <p className="text-muted-foreground">
            {liveLabel === "No chats running now" ? "Nothing running on this account." : liveLabel}
          </p>
        )}
      </div>
      {points ? (
        <div>
          <h3 className="mb-1 font-medium text-foreground">This week’s biggest users</h3>
          {points.withheld ? (
            <p className="text-muted-foreground">{points.withheld}</p>
          ) : (
            <>
              <ol>
                {points.leaders.map((chat) => (
                  <li key={`${chat.environmentId}:${chat.threadId}`}>
                    <ChatLink chat={chat} value={planPointsLabel(chat.estimatedPoints)} />
                  </li>
                ))}
              </ol>
              {points.otherEstimatedPoints !== null ? (
                <p className="flex flex-wrap justify-between gap-x-3 py-1 text-muted-foreground">
                  <span>Everything else</span>
                  <span className="tabular-nums">
                    {planPointsLabel(points.otherEstimatedPoints)}
                  </span>
                </p>
              ) : null}
              <p className="mt-1 text-2xs text-muted-foreground">
                Estimated from saved replies. Includes use outside SSHCode.
              </p>
            </>
          )}
        </div>
      ) : null}
      <details className="group/details text-muted-foreground">
        <summary className="flex w-fit cursor-pointer list-none items-center gap-1 py-1 hover:text-foreground focus-visible:text-foreground">
          <ChevronRightIcon className="size-3.5 group-open/details:rotate-90" aria-hidden /> Details
        </summary>
        <div className="mt-2 space-y-1.5 leading-relaxed">
          {points && !points.withheld ? <p>{points.estimateNote}</p> : null}
          {pace.map((line) => (
            <p className="tabular-nums" key={line}>
              {line}
            </p>
          ))}
          <div className="flex flex-wrap justify-between gap-x-2 text-foreground">
            <span>{period}</span>
            <span className="tabular-nums">{volume}</span>
          </div>
          {breakdown ? <p>{breakdown}</p> : null}
          <ol>
            {leaders.map((chat) => (
              <li key={`${chat.environmentId}:${chat.threadId}`}>
                <ChatLink chat={chat} value={`${chat.amount} tokens · ${chat.share}`} />
              </li>
            ))}
          </ol>
          {other ? <p>Other activity · {other} tokens</p> : null}
          {note ? <p className="whitespace-pre-line">{note}</p> : null}
          <p>{explanation}</p>
        </div>
      </details>
    </>
  );
}
