import { useAtomValue } from "@effect/atom-react";
import * as Option from "effect/Option";
import { useCallback, useLayoutEffect, useMemo, useRef, useState } from "react";
import { FlatList, Pressable, View } from "react-native";
import { Gesture, GestureDetector } from "react-native-gesture-handler";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { AppText as Text } from "../../components/AppText";
import { appAtomRegistry } from "../../state/atom-registry";
import { useThreadDetail } from "../../state/use-thread-detail";
import { getComposerDraftSnapshot, insertComposerDraftText } from "../../state/use-composer-drafts";
import { besideDraftAtom } from "./beside-draft";
import { besideMessages, besideQuote, droppedBeside } from "./beside-chat";
import { LiveWorkIndicator } from "./LiveWorkIndicator";

function quoteGesture(
  startDrag: () => void,
  finishDrag: (x: number, y: number, dx: number, success: boolean) => void,
) {
  return Gesture.Pan()
    .activeOffsetX(10)
    .failOffsetY([-16, 16])
    .runOnJS(true)
    .shouldCancelWhenOutside(false)
    .onStart(startDrag)
    .onFinalize((event, success) =>
      finishDrag(event.absoluteX, event.absoluteY, event.translationX, success),
    );
}

function QuoteButton(props: {
  onQuote: () => void;
  column: React.RefObject<React.ComponentRef<typeof View> | null>;
}) {
  const [dragging, setDragging] = useState(false);
  const drag = useRef<{
    onQuote: () => void;
    frame: { right: number; top: number; bottom: number } | null;
  } | null>(null);
  const latest = useRef(props);
  useLayoutEffect(() => {
    latest.current = props;
  });
  // Capture the destination at drag start. A thread change mid-gesture must
  // never redirect a quote into a different draft.
  const startDrag = useCallback(() => {
    const pending = { onQuote: latest.current.onQuote, frame: null };
    drag.current = pending;
    setDragging(true);
    latest.current.column.current?.measureInWindow((x, y, width, height) => {
      if (drag.current === pending) {
        drag.current.frame = { right: x + width, top: y, bottom: y + height };
      }
    });
  }, []);
  const finishDrag = useCallback((x: number, y: number, dx: number, success: boolean) => {
    const pending = drag.current;
    drag.current = null;
    setDragging(false);
    if (pending && success && droppedBeside(x, y, dx, pending.frame)) pending.onQuote();
  }, []);
  const gesture = useMemo(() => quoteGesture(startDrag, finishDrag), [startDrag, finishDrag]);
  return (
    <GestureDetector gesture={gesture}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel="Quote in current draft"
        accessibilityHint="Tap or drag right into the open chat"
        onPress={props.onQuote}
        className="min-h-11 justify-center px-2 active:opacity-60"
      >
        <Text className="text-xs font-t3-medium text-adaptive-blue-600-400">
          {dragging ? "Drop in chat →" : "Quote →"}
        </Text>
      </Pressable>
    </GestureDetector>
  );
}

/** A read-only live view in the primary column. It doesn't take keyboard focus,
 * change read receipts or mount a second composer. */
export function BesideChat({
  thread,
  mainKey,
  onClose,
  onOpen,
  top,
  bottom,
  left,
  right,
  visible = true,
}: {
  thread: EnvironmentThreadShell;
  mainKey: string;
  onClose: () => void;
  onOpen: () => void;
  top: number;
  bottom: number;
  left: number;
  right: number;
  visible?: boolean;
}) {
  const column = useRef<React.ComponentRef<typeof View>>(null);
  const state = useThreadDetail({ environmentId: thread.environmentId, threadId: thread.id });
  const projection = Option.getOrNull(state.data);
  const messages = useMemo(
    () => (projection && state.status !== "deleted" ? besideMessages(projection) : []),
    [projection, state.status],
  );
  const target = useAtomValue(besideDraftAtom);
  const [quoted, setQuoted] = useState<string | null>(null);
  const [visibleStreams, setVisibleStreams] = useState<ReadonlySet<string>>(() => new Set());
  const onViewableItemsChanged = useCallback(
    ({
      viewableItems,
    }: {
      viewableItems: readonly { key: string; item: { streaming: boolean } }[];
    }) => {
      const streams = viewableItems.filter(({ item }) => item.streaming);
      setVisibleStreams((previous) =>
        previous.size === streams.length && streams.every(({ key }) => previous.has(key))
          ? previous
          : new Set(streams.map(({ key }) => key)),
      );
    },
    [],
  );
  const quote = (id: string, text: string) => {
    if (!target || target.key !== mainKey || appAtomRegistry.get(besideDraftAtom) !== target)
      return;
    const draft = getComposerDraftSnapshot(mainKey).text;
    insertComposerDraftText(mainKey, besideQuote(draft, thread.id, thread.title, text), {
      text: draft,
      start: draft.length,
      end: draft.length,
    });
    setQuoted(id);
  };
  const status =
    state.status === "deleted"
      ? "Chat unavailable"
      : Option.isSome(state.error)
        ? "Connection interrupted"
        : state.status === "live"
          ? null
          : state.status === "cached"
            ? "Saved messages"
            : "Connecting…";
  return (
    <View
      ref={column}
      accessibilityViewIsModal
      className="absolute inset-0 bg-screen"
      style={{ paddingTop: top, paddingBottom: bottom, paddingLeft: left, paddingRight: right }}
    >
      <View className="flex-row items-center justify-between px-3">
        <Pressable
          accessibilityRole="button"
          onPress={onClose}
          className="min-h-12 justify-center pr-3"
        >
          <Text className="text-sm text-adaptive-blue-600-400">‹ Chats</Text>
        </Pressable>
        <Pressable
          accessibilityRole="button"
          onPress={onOpen}
          className="min-h-12 justify-center pl-3"
        >
          <Text className="text-sm text-adaptive-blue-600-400">Open chat</Text>
        </Pressable>
      </View>
      <Text numberOfLines={2} className="px-3 pb-2 text-base font-t3-semibold text-foreground">
        {thread.title}
      </Text>
      {status ? (
        <Text accessibilityLiveRegion="polite" className="px-3 pb-2 text-xs text-foreground-muted">
          {status}
        </Text>
      ) : null}
      {messages.length === 0 && !status ? (
        <Text className="p-3 text-sm text-foreground-muted">No messages yet.</Text>
      ) : null}
      <FlatList
        inverted
        data={messages}
        keyExtractor={(item) => item.id}
        onViewableItemsChanged={onViewableItemsChanged}
        maintainVisibleContentPosition={{ minIndexForVisible: 0, autoscrollToTopThreshold: 24 }}
        renderItem={({ item }) => (
          <View className="border-t border-border px-3 pb-3">
            <View className="min-h-11 flex-row items-center justify-between">
              {item.streaming ? (
                <LiveWorkIndicator
                  label="Writing"
                  startedAt={item.startedAt}
                  visible={visible && visibleStreams.has(item.id)}
                  compact
                />
              ) : (
                <Text className="text-xs font-t3-medium text-foreground-muted">
                  {item.mine ? "You" : "Agent"}
                </Text>
              )}
              {target?.key === mainKey && !item.streaming && item.text.length <= 12000 ? (
                <QuoteButton column={column} onQuote={() => quote(item.id, item.text)} />
              ) : null}
            </View>
            <Text selectable className="text-sm leading-relaxed text-foreground">
              {item.text.length > 12000 ? item.text.slice(0, 12000) + "…" : item.text}
            </Text>
            {quoted === item.id ? (
              <Text accessibilityLiveRegion="polite" className="mt-2 text-xs text-foreground-muted">
                Added to draft
              </Text>
            ) : null}
          </View>
        )}
      />
    </View>
  );
}
