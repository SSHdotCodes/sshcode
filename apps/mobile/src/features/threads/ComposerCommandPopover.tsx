import { ProviderIcon } from "../../components/ProviderIcon";
import { modelOptionIconSource, type ModelOption } from "../../lib/modelOptions";
import {
  resolveProviderSkillSourceKind,
  type ProviderSkillSourceKind,
} from "@t3tools/client-runtime/providerSkills";
import type {
  PullRequestContextMetadata,
  ScopedThreadRef,
  ServerProviderSkill,
  ServerProviderSlashCommand,
  WorkflowDefinition,
} from "@t3tools/contracts";
import type { ComposerTriggerKind } from "@t3tools/shared/composerTrigger";
import { memo, useCallback, useLayoutEffect, useRef, useState, type RefObject } from "react";
import {
  FlatList,
  Platform,
  Pressable,
  StyleSheet,
  View,
  useWindowDimensions,
  type ViewInstance,
  type ViewStyle,
} from "react-native";
import { ComposerPopoverAnchor } from "./ComposerPopoverAnchor";

import { SymbolView, type AppSymbolName } from "../../components/AppSymbol";
import { AppText as Text } from "../../components/AppText";
import { GlassSurface } from "../../components/GlassSurface";
import { PierreEntryIcon } from "../../components/PierreEntryIcon";
export type ComposerCommandItem =
  | {
      readonly id: string;
      readonly type: "model";
      readonly option: ModelOption;
      readonly label: string;
      readonly description: string;
    }
  | {
      readonly id: string;
      readonly type: "pull-request";
      readonly pullRequest: PullRequestContextMetadata;
      readonly label: string;
      readonly description: string;
    }
  | {
      readonly id: string;
      readonly type: "path";
      readonly path: string;
      readonly kind: "file" | "directory";
      readonly label: string;
      readonly description: string;
    }
  | {
      readonly id: string;
      readonly type: "thread";
      readonly thread: ScopedThreadRef;
      readonly label: string;
      readonly description: string;
    }
  | {
      readonly id: string;
      readonly type: "workflow";
      readonly workflow: WorkflowDefinition;
      readonly label: string;
      readonly description: string;
    }
  | {
      readonly id: string;
      readonly type: "slash-command";
      readonly command: string;
      readonly label: string;
      readonly description: string;
    }
  | {
      readonly id: string;
      readonly type: "provider-slash-command";
      readonly command: ServerProviderSlashCommand;
      readonly label: string;
      readonly description: string;
    }
  | {
      readonly id: string;
      readonly type: "skill";
      readonly skill: ServerProviderSkill;
      readonly label: string;
      readonly description: string;
    };

interface ComposerCommandPopoverProps {
  readonly screenRef: RefObject<ViewInstance | null>;
  readonly draftDock?: { readonly keyboardOpenedOffset: number };
  readonly query: string;
  readonly items: ReadonlyArray<ComposerCommandItem>;
  readonly triggerKind: ComposerTriggerKind | null;
  readonly isLoading: boolean;
  readonly error?: string | null;
  readonly onSelect: (item: ComposerCommandItem) => void;
}

function PopoverSurface(props: { readonly children: React.ReactNode }) {
  const baseStyle: ViewStyle = {
    borderRadius: 16,
    overflow: "hidden",
    flexShrink: 1,
    borderWidth: 1,
  };

  // The window overlay can cover native title text as well as feed content.
  // Clear glass leaves both readable through the results.
  if (Platform.OS === "ios") {
    return (
      <View className="bg-sheet-solid border-border" style={baseStyle}>
        {props.children}
      </View>
    );
  }
  return (
    <GlassSurface
      glassEffectStyle="clear"
      tintColorClassName="accent-glass-surface"
      style={baseStyle}
    >
      {props.children}
    </GlassSurface>
  );
}

const SKILL_SOURCE_SYMBOL_BY_KIND: Record<ProviderSkillSourceKind, AppSymbolName> = {
  app: "square.grid.2x2",
  repo: "folder",
  project: "folder",
  personal: "person.crop.circle",
  system: "gearshape",
  other: "cube",
};

function itemIcon(item: ComposerCommandItem): AppSymbolName | null {
  switch (item.type) {
    case "pull-request":
      return { ios: "arrow.triangle.pull", android: "merge" };
    case "slash-command":
    case "provider-slash-command":
      return "terminal";
    case "skill":
      return SKILL_SOURCE_SYMBOL_BY_KIND[resolveProviderSkillSourceKind(item.skill)];
    case "path":
    case "model":
      return null;
    case "thread":
      return "text.bubble";
    case "workflow":
      return "arrow.triangle.branch";
  }
}

function mentionGroup(item: ComposerCommandItem | undefined) {
  return item?.type === "model" ? "Models" : item?.type === "path" ? "Files" : "Mentions";
}

function groupLabel(
  triggerKind: ComposerTriggerKind | null,
  items: ReadonlyArray<ComposerCommandItem>,
): string | null {
  switch (triggerKind) {
    case "pull-request":
      return "Pull requests";
    case "slash-command":
      return "Commands";
    case "slash-model":
      return "Models";
    case "skill":
      return "Skills";
    case "path":
      return items.every((item) => item.type === "path") ? "Files" : "Mentions";
    case "chat":
      return "Chats";
    default:
      return null;
  }
}

function emptyText(triggerKind: ComposerTriggerKind | null, isLoading: boolean): string {
  if (isLoading) {
    if (triggerKind === "chat") return "Finding the chat you mean…";
    return triggerKind === "path" ? "Searching files…" : "Loading…";
  }
  switch (triggerKind) {
    case "pull-request":
      return "No matching pull requests.";
    case "path":
      return "No matching files or folders.";
    case "chat":
      return "No matching chats";
    case "skill":
      return "No skills found.";
    case "slash-command":
      return "No matching commands.";
    default:
      return "No results.";
  }
}

/**
 * Slash commands and skills read like the Claude Code and Codex menus: the
 * `/name` on top and what it does underneath, with no icons.
 */
const SlashCommandRow = memo(function SlashCommandRow(props: {
  readonly item: ComposerCommandItem;
  readonly onPress: () => void;
  readonly isLast: boolean;
}) {
  const hint =
    props.item.type === "provider-slash-command" ? props.item.command.input?.hint : undefined;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={
        props.item.description ? `${props.item.label}, ${props.item.description}` : props.item.label
      }
      onPress={props.onPress}
      className="min-h-11 justify-center gap-0.5 border-border px-3.5 py-2 active:opacity-60"
      style={{ borderBottomWidth: props.isLast ? 0 : StyleSheet.hairlineWidth }}
    >
      <Text className="text-base font-t3-medium text-foreground" numberOfLines={1}>
        {props.item.label}
        {hint ? <Text className="font-sans text-foreground-muted"> {hint}</Text> : null}
      </Text>
      {props.item.description ? (
        <Text className="text-xs leading-normal text-foreground-muted" numberOfLines={2}>
          {props.item.description}
        </Text>
      ) : null}
    </Pressable>
  );
});

const CommandRow = memo(function CommandRow(props: {
  readonly item: ComposerCommandItem;
  readonly onPress: () => void;
  readonly isLast: boolean;
}) {
  const iconName = itemIcon(props.item);

  return (
    <Pressable
      accessibilityRole="button"
      onPress={props.onPress}
      className="min-h-11 flex-row items-center gap-2.5 border-border px-3.5 py-2.5 active:opacity-60"
      style={{ borderBottomWidth: props.isLast ? 0 : StyleSheet.hairlineWidth }}
    >
      {props.item.type === "path" ? (
        <PierreEntryIcon path={props.item.path} kind={props.item.kind} size={16} />
      ) : props.item.type === "model" ? (
        <ProviderIcon
          model={modelOptionIconSource(props.item.option)}
          provider={props.item.option.providerDriver}
          iconUrl={props.item.option.providerIconUrl}
          size={16}
        />
      ) : iconName ? (
        <SymbolView
          name={iconName}
          size={14}
          tintColorClassName={"accent-icon-subtle"}
          type="monochrome"
        />
      ) : null}
      <Text className="shrink-0 text-base font-t3-medium text-foreground" numberOfLines={1}>
        {props.item.label}
      </Text>
      {props.item.description ? (
        <Text className="min-w-0 flex-1 text-xs text-foreground-muted" numberOfLines={1}>
          {props.item.description}
        </Text>
      ) : null}
    </Pressable>
  );
});

export function ComposerCommandPopover(props: ComposerCommandPopoverProps) {
  const isSlashMenu = props.triggerKind === "slash-command";
  const hasModels =
    props.triggerKind === "path" && props.items.some((item) => item.type === "model");
  const Row = isSlashMenu ? SlashCommandRow : CommandRow;
  const list = useRef<FlatList<ComposerCommandItem>>(null);
  const [visibleGroup, setVisibleGroup] = useState<string | null>(null);
  const onViewableItemsChanged = useCallback(
    ({ viewableItems }: { viewableItems: readonly { item: ComposerCommandItem }[] }) => {
      if (hasModels && viewableItems.length) setVisibleGroup(mentionGroup(viewableItems[0]?.item));
    },
    [hasModels],
  );
  const label = hasModels
    ? (visibleGroup ?? mentionGroup(props.items[0]))
    : groupLabel(props.triggerKind, props.items);

  // A refined search can reuse the same list and even the same leading match.
  const { triggerKind, query } = props;
  const firstId = props.items[0]?.id;
  const previousSearch = useRef({ triggerKind, query, firstId });
  useLayoutEffect(() => {
    const previous = previousSearch.current;
    if (
      previous.triggerKind === triggerKind &&
      previous.query === query &&
      previous.firstId === firstId
    )
      return;
    previousSearch.current = { triggerKind, query, firstId };
    list.current?.scrollToOffset({ offset: 0, animated: false });
  }, [triggerKind, query, firstId]);

  const { height, fontScale } = useWindowDimensions();
  const [labelHeight, setLabelHeight] = useState(27);
  const [heights, setHeights] = useState<readonly number[]>([]);
  // Only measure the opening viewport. Descriptions, text size and wrapping
  // can change how many complete results fit above the composer.
  const minimumRowHeight = 38.5; // h-11 at the mobile 14pt rem
  const count = Math.min(Math.max(1, props.items.length), Math.ceil(height / minimumRowHeight));
  const measureRow = (index: number, height: number) => {
    setHeights((old) => {
      if (old[index] === height) return old;
      const next = old.slice();
      next[index] = height;
      return next;
    });
  };
  const rowHeights = Array.from(
    { length: count },
    (_, index) => heights[index] ?? Math.ceil(23 * fontScale + 18),
  );
  return (
    <ComposerPopoverAnchor
      screenRef={props.screenRef}
      draftDock={props.draftDock}
      labelHeight={labelHeight + 2}
      rowHeights={rowHeights}
    >
      <PopoverSurface>
        <View
          className="px-3.5 pt-2.5 pb-1"
          onLayout={(event) => setLabelHeight(event.nativeEvent.layout.height)}
        >
          <Text className="text-3xs font-t3-bold tracking-[0.8px] uppercase text-foreground-muted">
            {label}
          </Text>
        </View>
        {props.items.length > 0 ? (
          <FlatList
            ref={list}
            style={
              Platform.OS === "ios"
                ? { flexShrink: 1, flexGrow: 0 }
                : { maxHeight: isSlashMenu ? 232 : 180 }
            }
            data={props.items}
            keyExtractor={(item) => item.id}
            initialNumToRender={8}
            maxToRenderPerBatch={8}
            windowSize={3}
            keyboardShouldPersistTaps="always"
            contentInsetAdjustmentBehavior="never"
            automaticallyAdjustContentInsets={false}
            showsVerticalScrollIndicator={false}
            onViewableItemsChanged={onViewableItemsChanged}
            renderItem={({ item, index }) => (
              <View
                onLayout={
                  Platform.OS === "ios" && index < count
                    ? (event) => measureRow(index, event.nativeEvent.layout.height)
                    : undefined
                }
              >
                <Row
                  item={item}
                  onPress={() => props.onSelect(item)}
                  isLast={index === props.items.length - 1}
                />
              </View>
            )}
          />
        ) : (
          <View
            className="px-3.5 py-2.5"
            onLayout={(event) => measureRow(0, event.nativeEvent.layout.height)}
          >
            <Text className="text-xs text-foreground-tertiary">
              {props.error ?? emptyText(props.triggerKind, props.isLoading)}
            </Text>
          </View>
        )}
      </PopoverSurface>
    </ComposerPopoverAnchor>
  );
}
