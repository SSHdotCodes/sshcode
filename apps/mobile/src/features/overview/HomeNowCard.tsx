import { useFocusEffect, useNavigation } from "@react-navigation/native";
import {
  formatOverviewTime,
  overviewSummaryPlainText,
} from "@t3tools/client-runtime/overview-digest";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts";
import { useCallback, useState } from "react";
import { AppState, Pressable, View } from "react-native";

import { AppText as Text } from "../../components/AppText";
import { HarnessMascot } from "../../components/HarnessMascot";
import { useEnvironmentScope } from "../../state/session";
import { ShimmeringWorkContent } from "../threads/thread-work-log";
import { NeedsYouList } from "./NeedsYouList";
import { useOverviewBriefing } from "./useOverviewBriefing";
import { useOverviewEnabled, useOverviewEnvironmentId } from "./useOverview";

/** Overview runs on Claude, so it wears Clawd. */
const OVERVIEW_DRIVER = "claudeAgent";
const HOME_NEEDS_YOU_LIMIT = 2;
/** A question that has waited three days is not "now"; Overview still lists it. */
const HOME_NEEDS_YOU_MAX_AGE_MS = 3 * 24 * 60 * 60_000;
const NO_BREAK_SPACE = "\u00a0";
const TWO_LINES = `${NO_BREAK_SPACE}\n${NO_BREAK_SPACE}`;
const NO_STUCK_ROWS: ReadonlyArray<never> = [];
const ignoreRows = () => {};

/**
 * Asks again whenever the home is shown or the app comes back. The server writes the summary
 * at most every two minutes, and only when something changed, so asking is cheap.
 */
function useLookTick(): number | null {
  const [tick, setTick] = useState<number | null>(null);
  useFocusEffect(
    useCallback(() => {
      setTick(Date.now());
      const subscription = AppState.addEventListener("change", (state) => {
        if (state === "active") setTick(Date.now());
      });
      return () => subscription.remove();
    }, []),
  );
  return tick;
}

/**
 * What's happening now, at the top of the phone's chat list: the server's short summary and
 * the first recent questions agents wait on. The running chats are the list right below.
 *
 * The card keeps one height from the first frame to the last: it sits above the chat list,
 * and anything above a list that grows while the owner scrolls pushes the list back down.
 * The summary is plain text, not the selectable native view, so a drag that starts on it
 * scrolls the list.
 */
export function HomeNowCard() {
  const [enabled] = useOverviewEnabled();
  const environmentId = useOverviewEnvironmentId();
  const mayOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const tick = useLookTick();
  const briefing = useOverviewBriefing(environmentId, enabled ? tick : null, mayOperate);
  const navigation = useNavigation();
  if (!enabled) return null;

  const openOverview = () => navigation.navigate("Overview");
  const text = briefing.text === null ? null : overviewSummaryPlainText(briefing.text);
  const showsSummary = mayOperate && (text !== null || !briefing.failed);

  return (
    <View className="gap-3 px-4 pb-3 pt-1">
      {showsSummary ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={text ?? "Reading your chats"}
          accessibilityHint="Opens Overview"
          onPress={openOverview}
          className="flex-row gap-3 rounded-[20px] border border-border bg-card-alt px-4 py-3 active:opacity-80"
        >
          <View className="pt-0.5">
            <HarnessMascot driver={OVERVIEW_DRIVER} size={20} still />
          </View>
          <View className="min-w-0 flex-1 gap-1">
            <View>
              {/* Holds two lines whatever is shown, so the list below never moves. */}
              <Text
                numberOfLines={2}
                className="text-sm leading-5 opacity-0"
                accessibilityElementsHidden
                importantForAccessibility="no-hide-descendants"
              >
                {TWO_LINES}
              </Text>
              <View className="absolute inset-0">
                {text !== null ? (
                  <Text numberOfLines={2} className="text-sm leading-5 text-foreground">
                    {text}
                  </Text>
                ) : (
                  <View className="flex-row">
                    <ShimmeringWorkContent
                      icon="arrow.clockwise"
                      iconSubtleColor="transparent"
                      showIcon={false}
                      label="Reading your chats…"
                      textClassName="text-sm text-foreground-muted"
                    />
                  </View>
                )}
              </View>
            </View>
            <Text numberOfLines={1} className="text-xs text-foreground-muted">
              {briefing.generatedAt !== null
                ? `Updated ${formatOverviewTime(briefing.generatedAt)}`
                : NO_BREAK_SPACE}
            </Text>
          </View>
        </Pressable>
      ) : null}
      <NeedsYouList
        onRowsChange={ignoreRows}
        stuckRows={NO_STUCK_ROWS}
        limit={HOME_NEEDS_YOU_LIMIT}
        maxAgeMs={HOME_NEEDS_YOU_MAX_AGE_MS}
        compact
        onMore={openOverview}
      />
    </View>
  );
}
