import { usePrivacyLabel } from "../../state/use-privacy-mode";
import { useAtomValue } from "@effect/atom-react";
import { useNavigation } from "@react-navigation/native";
import type { LimitAccount } from "@t3tools/shared/usageLimits";
import {
  planActivity,
  planPace,
  planPaceLabel,
  planPointsLabel,
} from "@t3tools/client-runtime/state/usage-contributors";
import { type ReactNode, useState } from "react";
import { Pressable, View } from "react-native";

import { SymbolView } from "../../components/AppSymbol";
import { AppText as Text } from "../../components/AppText";
import { useThreadShells } from "../../state/entities";
import { planActivityAtom } from "../../state/usage";

type ChatLink = Pick<
  ReturnType<typeof planActivity>["running"][number],
  "environmentId" | "threadId" | "title" | "subagent"
>;

/** A plain titled group of rows; the title is the section's only emphasis. */
function Section({ title, children }: { readonly title: string; readonly children: ReactNode }) {
  return (
    <View className="rounded-[24px] border-continuous bg-grouped-card px-4 py-3">
      <Text accessibilityRole="header" className="pb-2 text-sm font-t3-medium text-foreground">
        {title}
      </Text>
      {children}
    </View>
  );
}

/**
 * Collapsed until asked for: counts, technical notes and update times that
 * explain the answers above without competing with them.
 */
export function PlanDetails({
  lines,
  children,
}: {
  readonly lines: readonly (string | null | undefined)[];
  readonly children?: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const shown = [...new Set(lines.filter((line): line is string => Boolean(line)))];
  if (!shown.length && !children) return null;
  return (
    <View className="rounded-[24px] border-continuous bg-grouped-card px-4">
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded: open }}
        accessibilityHint={open ? "Hides counts and update times" : "Shows counts and update times"}
        onPress={() => setOpen((value) => !value)}
        className="min-h-[44px] flex-row items-center gap-2 py-3 active:opacity-60"
      >
        <Text className="min-w-0 flex-1 text-sm font-t3-medium text-foreground">Details</Text>
        <SymbolView
          name={open ? "chevron.up" : "chevron.down"}
          size={12}
          tintColorClassName="accent-icon-muted"
        />
      </Pressable>
      {open ? (
        <View className="gap-1.5 border-t border-border-subtle pb-4 pt-3">
          {shown.map((line) => (
            <Text key={line} selectable className="text-xs tabular-nums text-foreground-muted">
              {line}
            </Text>
          ))}
          {children}
        </View>
      ) : null}
    </View>
  );
}

/**
 * Who is using this plan: chats running now with their estimated pace, the
 * week's biggest users in estimated plan points, then collapsed details.
 * `details` are the screen's own update times, listed after the activity's.
 */
export function PlanActivity({
  query,
  account,
  now,
  details,
}: {
  readonly query: string;
  readonly account: LimitAccount;
  readonly now: number;
  readonly details: readonly (string | null | undefined)[];
}) {
  const navigation = useNavigation();
  const privateLabel = usePrivacyLabel();
  const snapshot = useAtomValue(planActivityAtom(query));
  const { running, points, leaders, liveLabel, volume, breakdown, period, note, explanation } =
    planActivity(snapshot, useThreadShells(), { account, now, privateLabel });
  const row = (chat: ChatLink, lines: readonly (string | null | undefined)[]) => {
    const title = privateLabel("Chat", chat.threadId, chat.title);
    const detail = lines.filter((line): line is string => Boolean(line));
    return (
      <Pressable
        key={`${chat.environmentId}:${chat.threadId}`}
        accessibilityRole="button"
        accessibilityLabel={[chat.subagent ? "Subagent" : null, title, ...detail]
          .filter(Boolean)
          .join(", ")}
        className="min-h-[44px] flex-row items-center gap-2 border-t border-border-subtle py-2.5 active:opacity-60"
        onPress={() =>
          navigation.navigate("Thread", {
            environmentId: chat.environmentId,
            threadId: chat.threadId,
          })
        }
      >
        {chat.subagent ? (
          <SymbolView
            name="arrow.triangle.branch"
            size={13}
            tintColorClassName="accent-icon-muted"
          />
        ) : null}
        <View className="min-w-0 flex-1 gap-0.5">
          <Text className="text-sm text-foreground">{title}</Text>
          {detail.map((line) => (
            <Text key={line} className="text-xs tabular-nums text-foreground-muted">
              {line}
            </Text>
          ))}
        </View>
        <SymbolView name="chevron.right" size={12} tintColorClassName="accent-icon-muted" />
      </Pressable>
    );
  };
  const pointLeaders = points?.leaders ?? [];
  const withheld = points?.withheld;
  const otherPoints = points?.otherEstimatedPoints;
  const paceWithheld = running.length ? (points?.paceWithheld ?? null) : null;
  const estimated =
    pointLeaders.length > 0 || running.some((chat) => chat.estimatedPointsPerHour !== undefined);
  return (
    <>
      <Section title="Using it now">
        {running.length ? null : (
          <Text className="pb-1 text-sm text-foreground-muted">
            {liveLabel === "No chats running now" ? "Nothing running on this account." : liveLabel}
          </Text>
        )}
        {running.map((chat) =>
          row(chat, [
            chat.estimatedPointsPerHour === undefined
              ? null
              : planPaceLabel(chat.estimatedPointsPerHour),
            chat.suggestion,
          ]),
        )}
        {paceWithheld ? (
          <Text className="border-t border-border-subtle pt-2 text-xs text-foreground-muted">
            {paceWithheld}
          </Text>
        ) : null}
      </Section>
      {points ? (
        <Section title="This week’s biggest users">
          {withheld ? <Text className="pb-2 text-xs text-foreground-muted">{withheld}</Text> : null}
          {pointLeaders.map((chat) => row(chat, [planPointsLabel(chat.estimatedPoints)]))}
          {otherPoints != null && !withheld ? (
            <View
              accessible
              className="min-h-[44px] justify-center gap-0.5 border-t border-border-subtle py-2.5"
            >
              <Text className="text-sm text-foreground">Everything else</Text>
              <Text className="text-xs tabular-nums text-foreground-muted">
                {planPointsLabel(otherPoints)}
              </Text>
            </View>
          ) : null}
          {estimated && pointLeaders.length > 0 ? (
            <Text className="text-xs text-foreground-muted">
              Estimated from saved replies. Includes use outside SSHCode.
            </Text>
          ) : null}
        </Section>
      ) : null}
      <PlanDetails
        lines={[
          period,
          volume ? [volume, breakdown].filter(Boolean).join(" · ") : null,
          ...(note?.split("\n") ?? []).filter((line) => line !== withheld && line !== paceWithheld),
          volume ? explanation : null,
          points?.perHour === null || points?.perHour === undefined
            ? null
            : `Measured pace · ${planPaceLabel(points.perHour)}`,
          ...planPace(account, now),
          estimated ? points?.estimateNote : null,
          ...details,
        ]}
      >
        {leaders.map((chat) => row(chat, [`${chat.amount} tokens · ${chat.share}`]))}
      </PlanDetails>
    </>
  );
}
