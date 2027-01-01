import { SideStripBackground } from "../../components/SideStripBackground";
import { useNavigation } from "@react-navigation/native";
import { overviewModelCandidates, overviewAskModel } from "@t3tools/client-runtime/overview";
import {
  formatOverviewTime,
  overviewDigestByEnvironment,
  overviewListRows,
  OVERVIEW_INITIAL_LOOKBACK_MS,
  overviewAttention,
} from "@t3tools/client-runtime/overview-digest";
import type { NeedsYouRow } from "@t3tools/client-runtime/needsYou";
import { AuthOrchestrationOperateScope, type EnvironmentId } from "@t3tools/contracts";
import { parseThreadLinkHref } from "@t3tools/shared/threadLinks";
import * as Haptics from "expo-haptics";
import { useCallback, useMemo, useRef, useState } from "react";
import {
  Platform,
  Pressable,
  ScrollView,
  View,
  type LayoutChangeEvent,
  type ScrollViewInstance,
} from "react-native";
import { KeyboardAvoidingView } from "react-native-keyboard-controller";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { SymbolView } from "../../components/AppSymbol";
import { AppText as Text, AppTextInput as TextInput } from "../../components/AppText";
import { ControlPill } from "../../components/ControlPill";
import { HarnessMascot } from "../../components/HarnessMascot";
import { SelectableMarkdownText } from "../../native/SelectableMarkdownText";
import { useOpenPullRequest } from "../../native/useOpenPullRequest";
import { useMarkdownPreviewStyles } from "../files/FileMarkdownPreview";
import {
  MOBILE_AGENTS_SETTINGS_EXTENSIONS,
  useExtensionEnvironmentId,
} from "../settings/agents/extensions";
import {
  HarnessThemeScope,
  useAppearancePreferences,
} from "../settings/appearance/AppearancePreferencesProvider";
import { useHarnessProseStyle } from "../settings/appearance/useHarnessProseStyle";
import { useServerConfigs, useThreadShells } from "../../state/entities";
import { useEnvironmentDisplayLabel } from "../../state/environment-labels";
import { usePrivacyMode } from "../../state/use-privacy-mode";
import { useEnvironmentScope } from "../../state/session";
import { useWorkspaceState } from "../../state/workspace";
import { isSecondTap } from "../../lib/secondTap";
import { OverviewActionCard } from "./OverviewActionCard";
import { OverviewDigestSection, OverviewStuckChat } from "./OverviewDigestSections";
import { useOverviewBriefing, useOverviewLook } from "./useOverviewBriefing";
import { ShimmeringWorkContent } from "../threads/thread-work-log";
import { NeedsYouList, useMinuteClock } from "./NeedsYouList";
import { overviewNamesComputers } from "./overviewRows";
import { useOverview, useOverviewEnvironmentId } from "./useOverview";

/**
 * The sheet opens at 60% height: at the largest text sizes an unscaled header
 * and footer would fill it and hide the list. Rows keep the full text size.
 */
const HEADER_MAX_FONT_SCALE = 1.4;

/** Overview runs on Claude, so it wears Clawd and the Claude look. */
const OVERVIEW_DRIVER = "claudeAgent";

export function OverviewSheet() {
  const environmentId = useOverviewEnvironmentId();
  return (
    <HarnessThemeScope driver={OVERVIEW_DRIVER}>
      <OverviewContent key={environmentId} environmentId={environmentId} />
    </HarnessThemeScope>
  );
}

/**
 * Overview as the detail beside the chat list when no chat is open (the unfolded iPhone Duo):
 * the same live updates and questions, without the sheet's close button.
 */
export function OverviewPane() {
  const environmentId = useOverviewEnvironmentId();
  return (
    <HarnessThemeScope driver={OVERVIEW_DRIVER}>
      <OverviewContent key={environmentId} environmentId={environmentId} embedded />
    </HarnessThemeScope>
  );
}

function OverviewContent({
  environmentId,
  embedded = false,
}: {
  readonly environmentId: EnvironmentId | null;
  readonly embedded?: boolean;
}) {
  const navigation = useNavigation();
  const insets = useSafeAreaInsets();
  const openLink = useOpenPullRequest();
  const configs = useServerConfigs();
  const config = environmentId === null ? undefined : configs.get(environmentId);
  const providers = config?.providers ?? null;
  const balanceAccounts = config?.settings.balanceAccounts ?? false;
  const now = useMinuteClock();
  const askModel = useMemo(
    () => overviewAskModel(providers, now, balanceAccounts),
    [providers, now, balanceAccounts],
  );
  const unavailable = askModel !== null && "unavailable" in askModel ? askModel.unavailable : null;
  const selection = askModel !== null && "selection" in askModel ? askModel.selection : null;
  const mayOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const briefingAvailable =
    providers !== null && overviewModelCandidates(providers, now, "briefing").length > 0;
  const canAsk = selection !== null && mayOperate;
  const overview = useOverview(
    environmentId,
    canAsk ? selection : null,
    now,
    askModel !== null && "selection" in askModel ? askModel.fallback : undefined,
  );
  const { entries, working, error, failure, send } = overview;
  const { since, opened } = useOverviewLook();
  const { environments } = useWorkspaceState();
  const extensionEnvironmentId = useExtensionEnvironmentId(
    environments
      .filter((entry) => entry.connectionState === "connected")
      .map((entry) => entry.environmentId),
  );
  const hidden = usePrivacyMode();
  const [asking, setAsking] = useState(false);
  const showAsk = asking && !hidden;
  const shells = useThreadShells();
  const [attention, setAttention] = useState<{ rows: ReadonlyArray<NeedsYouRow>; ready: boolean }>({
    rows: [],
    ready: false,
  });
  const onRowsChange = useCallback((rows: ReadonlyArray<NeedsYouRow>, ready: boolean) => {
    setAttention({ rows, ready });
  }, []);
  const digest = useMemo(
    () =>
      overviewListRows(
        overviewDigestByEnvironment(
          shells,
          attention.rows,
          Math.min(since ?? now, now - OVERVIEW_INITIAL_LOOKBACK_MS),
          now,
        ),
      ),
    [attention.rows, now, shells, since],
  );

  const machine = useEnvironmentDisplayLabel(environmentId);
  const canBrief = mayOperate && briefingAvailable && !hidden;
  const briefing = useOverviewBriefing(environmentId, canBrief);
  const [draft, setDraft] = useState("");
  const { current, earlier } = overviewAttention(attention.rows, now);
  const checks = digest.stuck.filter((row) => row.kind !== "failed");
  const stops = digest.stuck.filter((row) => row.kind === "failed");
  // One answer for every section, so a computer is named on all its rows or none.
  const namesComputers = overviewNamesComputers(
    environments
      .filter((environment) => environment.connectionState === "connected")
      .map((environment) => environment.environmentId),
    [...attention.rows, ...digest.working, ...digest.finished, ...digest.stuck],
  );
  const scrollRef = useRef<ScrollViewInstance>(null);
  // Like the side chat: follow a new question until it reaches the top, so a
  // long answer reads from its start. Dragging stops that until the next one.
  const followRef = useRef({ following: false, y: 0, question: 0, content: 0, viewport: 0 });
  const follow = () => {
    const scroll = followRef.current;
    if (!scroll.following) return;
    const y = Math.min(
      Math.max(0, scroll.content - scroll.viewport),
      Math.max(0, scroll.question - 8),
    );
    if (y > scroll.y + 1) scrollRef.current?.scrollTo({ y, animated: true });
  };
  const measureQuestion = (event: LayoutChangeEvent) => {
    followRef.current.question = event.nativeEvent.layout.y;
    follow();
  };

  const ask = (text: string) => {
    if (
      text.trim().length === 0 ||
      text.length > 4_000 ||
      environmentId === null ||
      working ||
      !canAsk
    )
      return;
    void Haptics.selectionAsync();
    followRef.current.following = true;
    setDraft("");
    void send(text);
  };
  const onLinkPress = (href: string) => {
    const linkedThreadId = parseThreadLinkHref(href);
    if (linkedThreadId && environmentId !== null) {
      if (!embedded) navigation.goBack();
      navigation.navigate("Thread", {
        environmentId: String(environmentId),
        threadId: String(linkedThreadId),
      });
      return;
    }
    void openLink(href);
  };

  const last = entries.at(-1);
  const lastQuestionId = entries.findLast((entry) => entry.role === "user")?.id;
  const looking =
    working && !overview.briefingWorking && !(last?.role === "assistant" && last.streaming);

  return (
    <View collapsable={false} className={embedded ? "flex-1 bg-screen" : "flex-1 bg-sheet"}>
      <SideStripBackground className={embedded ? "bg-screen" : "bg-sheet"} />
      {/* Beside the chat list the pane runs under the side rail; its content keeps to the safe
          area, as an open chat's column does. */}
      <KeyboardAvoidingView
        automaticOffset
        behavior="padding"
        className="flex-1"
        style={embedded ? { paddingLeft: insets.left, paddingRight: insets.right } : undefined}
      >
        <View
          className="flex-row items-center gap-2 px-4"
          style={{
            paddingTop: embedded ? insets.top : Platform.OS === "android" ? insets.top + 12 : 18,
          }}
        >
          <Text
            accessibilityRole="header"
            maxFontSizeMultiplier={HEADER_MAX_FONT_SCALE}
            numberOfLines={1}
            className="min-w-0 flex-1 text-lg font-t3-bold text-foreground"
          >
            {showAsk ? "Ask about your chats" : "Overview"}
          </Text>
          {!hidden && environmentId !== null && (mayOperate || entries.length > 0) ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={showAsk ? "Back to updates" : "Ask about your chats"}
              accessibilityState={{ expanded: showAsk }}
              onPress={() => {
                followRef.current.following = false;
                setAsking(!showAsk);
              }}
              className="min-h-11 flex-row items-center gap-1.5 px-2 active:opacity-60"
            >
              {!showAsk ? <HarnessMascot driver={OVERVIEW_DRIVER} size={18} still /> : null}
              <Text className="text-sm font-t3-semibold text-foreground">
                {showAsk ? "Updates" : "Ask"}
              </Text>
            </Pressable>
          ) : null}
          {embedded ? null : (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Close Overview"
              hitSlop={8}
              onPress={() => navigation.goBack()}
              className="h-8 w-8 items-center justify-center rounded-full bg-subtle active:opacity-60"
            >
              <SymbolView
                name="xmark"
                size={13}
                tintColorClassName="accent-icon"
                type="monochrome"
              />
            </Pressable>
          )}
        </View>

        <ScrollView
          key={showAsk ? "questions" : "updates"}
          ref={scrollRef}
          className="flex-1"
          contentContainerClassName="gap-4 px-4 pb-4 pt-1"
          keyboardDismissMode="interactive"
          keyboardShouldPersistTaps="handled"
          scrollEventThrottle={16}
          onScroll={(event) => {
            followRef.current.y = event.nativeEvent.contentOffset.y;
          }}
          onScrollBeginDrag={() => {
            followRef.current.following = false;
          }}
          onLayout={(event) => {
            followRef.current.viewport = event.nativeEvent.layout.height;
            follow();
          }}
          onContentSizeChange={(_width, height) => {
            followRef.current.content = height;
            follow();
          }}
        >
          {!showAsk ? (
            <>
              {since !== null &&
              overview.shellsReady &&
              attention.ready &&
              !current.length &&
              !checks.length &&
              !digest.working.length &&
              !digest.finished.length ? (
                <Text className="text-sm text-foreground-muted">
                  No active chats or recent results.
                </Text>
              ) : null}
              {/* What needs the owner leads; live work and recent results follow inside the list
                  so older requests and stops stay last. */}
              <NeedsYouList
                embedded={embedded}
                onRowsChange={onRowsChange}
                namesComputers={namesComputers}
                checks={checks.map((row, index) => (
                  <OverviewStuckChat
                    embedded={embedded}
                    key={row.environmentId + ":" + row.shell.id + ":" + row.kind}
                    row={row}
                    first={index === 0 && !current.length}
                    namesComputers={namesComputers}
                  />
                ))}
                stuckRows={stops.map((row, index) => (
                  <OverviewStuckChat
                    embedded={embedded}
                    key={row.environmentId + ":" + row.shell.id + ":" + row.kind}
                    row={row}
                    first={index === 0 && !earlier.length}
                    namesComputers={namesComputers}
                  />
                ))}
              >
                <OverviewDigestSection
                  title="In progress"
                  rows={digest.working}
                  now={now}
                  since={since}
                  opened={opened}
                  embedded={embedded}
                  namesComputers={namesComputers}
                />
                <OverviewDigestSection
                  title="Recently finished"
                  rows={digest.finished}
                  now={now}
                  since={since}
                  opened={opened}
                  embedded={embedded}
                  namesComputers={namesComputers}
                />
              </NeedsYouList>
              {extensionEnvironmentId === undefined
                ? null
                : MOBILE_AGENTS_SETTINGS_EXTENSIONS.map((ext) =>
                    ext.OverviewRow ? (
                      <ext.OverviewRow key={ext.id} environmentId={extensionEnvironmentId} />
                    ) : null,
                  )}
            </>
          ) : (
            <>
              {canBrief ? (
                <View className="flex-row items-center gap-3">
                  <Pressable
                    accessibilityRole="button"
                    accessibilityState={{ disabled: briefing.reading }}
                    disabled={briefing.reading}
                    onPress={() => void briefing.refresh()}
                    className="min-h-11 shrink justify-center rounded-full bg-subtle px-4 active:opacity-60 disabled:opacity-50"
                  >
                    <Text className="text-sm font-t3-semibold text-foreground">
                      {briefing.text ? "Brief me again" : "Brief me"}
                      {machine ? " · " + machine : ""}
                    </Text>
                  </Pressable>
                  {briefing.generatedAt !== null ? (
                    <Text className="text-xs text-foreground-muted">
                      Updated {formatOverviewTime(briefing.generatedAt)}
                    </Text>
                  ) : null}
                </View>
              ) : null}
              {canBrief && (briefing.reading || briefing.failed || briefing.text) ? (
                <View accessibilityLabel="Briefing" className="gap-1">
                  {briefing.reading ? (
                    <View className="min-h-6 flex-row" accessibilityLiveRegion="polite">
                      <ShimmeringWorkContent
                        icon="arrow.clockwise"
                        iconSubtleColor="transparent"
                        showIcon={false}
                        label="Reading your chats…"
                        textClassName="text-sm text-foreground-muted"
                      />
                    </View>
                  ) : briefing.failed ? (
                    <Text
                      accessibilityLiveRegion="polite"
                      className="text-sm text-foreground-muted"
                    >
                      Couldn't write the briefing.
                    </Text>
                  ) : briefing.text ? (
                    <OverviewProse
                      text={briefing.text}
                      onLinkPress={onLinkPress}
                      preserveSoftBreaks
                    />
                  ) : null}
                </View>
              ) : null}
              {entries.map((entry) =>
                entry.role === "user" ? (
                  <OverviewQuestion
                    key={entry.id}
                    text={entry.text}
                    onLinkPress={onLinkPress}
                    onLayout={entry.id === lastQuestionId ? measureQuestion : undefined}
                  />
                ) : (
                  <View key={entry.id} className="gap-2">
                    <OverviewProse text={entry.text} onLinkPress={onLinkPress} />
                    {environmentId && !entry.streaming && entry.actions?.length ? (
                      <View>
                        {entry.actions.map((offer, index) => (
                          <OverviewActionCard
                            key={offer.id}
                            environmentId={environmentId}
                            offer={offer}
                            first={index === 0}
                          />
                        ))}
                      </View>
                    ) : null}
                  </View>
                ),
              )}
              {looking ? (
                <View
                  accessible
                  accessibilityLabel="Looking"
                  className="flex-row items-center gap-2"
                >
                  <HarnessMascot driver={OVERVIEW_DRIVER} state="working" size={22} />
                  <Text className="text-sm text-foreground-muted">Looking…</Text>
                </View>
              ) : null}
              {error ? (
                <View className="rounded-2xl border border-danger-border bg-card px-3.5 py-2.5">
                  <Text className="text-sm leading-normal text-danger-foreground">{error}</Text>
                </View>
              ) : null}
              {failure && !error ? (
                <Text className="text-sm leading-normal text-foreground-muted">{failure}</Text>
              ) : null}
            </>
          )}
          {environmentId === null ? (
            <Text className="text-sm text-foreground-muted">
              Connect to a computer to see what your chats are doing.
            </Text>
          ) : null}
        </ScrollView>

        {!showAsk ? null : unavailable !== null ? (
          <View
            className="border-t border-border-subtle px-4 pt-3"
            style={{ paddingBottom: Math.max(insets.bottom, 12) }}
          >
            <Text
              maxFontSizeMultiplier={HEADER_MAX_FONT_SCALE}
              className="text-center text-sm leading-normal text-foreground-muted"
            >
              {unavailable}
            </Text>
          </View>
        ) : (
          <View
            className="flex-row items-end gap-2 border-t border-border-subtle px-4 pt-2"
            style={{ paddingBottom: Math.max(insets.bottom, 12) }}
          >
            <TextInput
              autoFocus
              multiline
              value={draft}
              onChangeText={setDraft}
              placeholder="Ask about your chats"
              accessibilityLabel="Ask about your chats"
              className="max-h-32 min-h-11 flex-1 rounded-[22px] py-2.5"
            />
            <View className="pb-1">
              {mayOperate && overview.stop ? (
                <ControlPill
                  accessibilityLabel="Stop"
                  icon="stop.fill"
                  variant="danger"
                  onPress={() => {
                    // The second tap of a double tap on Send lands here.
                    if (!isSecondTap()) void overview.stop?.();
                  }}
                />
              ) : (
                <ControlPill
                  accessibilityLabel="Send"
                  icon="arrow.up"
                  variant="primary"
                  disabled={draft.trim().length === 0 || draft.length > 4_000 || !canAsk || working}
                  onPress={() => {
                    if (!isSecondTap()) ask(draft);
                  }}
                />
              )}
            </View>
          </View>
        )}
      </KeyboardAvoidingView>
    </View>
  );
}

function OverviewQuestion(props: {
  readonly text: string;
  readonly onLinkPress: (href: string) => void;
  readonly onLayout?: ((event: LayoutChangeEvent) => void) | undefined;
}) {
  const { harnessThemePreset } = useAppearancePreferences();
  const bubble = harnessThemePreset?.view.userBubble;
  const styles = useMarkdownPreviewStyles("user");
  return (
    <View
      onLayout={props.onLayout}
      className="max-w-[85%] self-end rounded-[20px] bg-user-bubble px-3.5 py-2"
      style={
        bubble
          ? {
              borderRadius: bubble.radius,
              paddingHorizontal: bubble.paddingX,
              paddingVertical: bubble.paddingY,
            }
          : undefined
      }
    >
      <SelectableMarkdownText
        markdown={props.text}
        textStyle={styles.nativeTextStyle}
        preserveSoftBreaks
        onLinkPress={props.onLinkPress}
      />
    </View>
  );
}

export function OverviewProse(props: {
  readonly text: string;
  readonly preserveSoftBreaks?: boolean;
  readonly onLinkPress: (href: string) => void;
}) {
  const styles = useMarkdownPreviewStyles();
  const proseStyle = useHarnessProseStyle();
  return (
    <SelectableMarkdownText
      markdown={props.text}
      preserveSoftBreaks={props.preserveSoftBreaks}
      plainValues
      textStyle={{ ...styles.nativeTextStyle, ...proseStyle }}
      onLinkPress={props.onLinkPress}
    />
  );
}
