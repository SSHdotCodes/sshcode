import { memo } from "react";
import { Pressable, View } from "react-native";

import { useAndroidControlSizing } from "./useAndroidControlSizing";
import { SymbolView } from "./AppSymbol";
import { AttachmentMenu } from "./AttachmentMenu";
import { composerAttachmentMenuActions } from "./composerAttachmentMenu";

export const ComposerAttachmentButton = memo(function ComposerAttachmentButton(props: {
  readonly disabled?: boolean;
  readonly accessibilityHidden?: boolean;
  readonly supportsFiles: boolean;
  readonly onScheduleMessage?: () => void;
  readonly scheduleUnavailableReason?: string | null;
  /** Opens Settings › Scheduled tasks, like the Mac's "Scheduled messages…". */
  readonly onManageScheduledMessages?: () => void;
  readonly onPickCamera?: () => Promise<void>;
  readonly onPickMedia: () => Promise<void>;
  readonly onPickFiles: () => Promise<void>;
  /** Absent hides the switch. On unless the chat has turned subagents off. */
  readonly subagentsEnabled?: boolean;
  readonly onSubagentsChange?: (enabled: boolean) => void;
  /** Opens the chat's Agents view, where the user can also start a subagent. Absent hides it. */
  readonly onOpenAgents?: () => void;
}) {
  const { scale } = useAndroidControlSizing();
  const hidden = props.accessibilityHidden === true;
  const showsMenu =
    props.supportsFiles ||
    props.onPickCamera !== undefined ||
    props.onScheduleMessage !== undefined ||
    props.onManageScheduledMessages !== undefined ||
    props.onSubagentsChange !== undefined ||
    props.onOpenAgents !== undefined;
  const icon = (
    <SymbolView
      name="plus"
      size={Math.round(20 * scale)}
      weight="regular"
      tintColorClassName="accent-icon"
      type="monochrome"
    />
  );

  if (props.disabled || !showsMenu) {
    return (
      <Pressable
        accessible={!hidden}
        accessibilityElementsHidden={hidden}
        importantForAccessibility={hidden ? "no-hide-descendants" : "auto"}
        accessibilityLabel={hidden ? undefined : "Add attachment"}
        accessibilityRole={hidden ? undefined : "button"}
        accessibilityState={{ disabled: props.disabled }}
        className="size-[44px] shrink-0 items-center justify-center rounded-full active:opacity-70 disabled:opacity-50"
        disabled={props.disabled}
        onPress={showsMenu ? undefined : () => void props.onPickMedia()}
      >
        {icon}
      </Pressable>
    );
  }

  return (
    <AttachmentMenu
      accessible={!hidden}
      accessibilityElementsHidden={hidden}
      importantForAccessibility={hidden ? "no-hide-descendants" : "auto"}
      accessibilityLabel={hidden ? undefined : "Add attachment"}
      accessibilityRole={hidden ? undefined : "button"}
      actions={composerAttachmentMenuActions({
        supportsFiles: props.supportsFiles,
        schedule: props.onScheduleMessage !== undefined,
        scheduleUnavailableReason: props.scheduleUnavailableReason,
        manageScheduled: props.onManageScheduledMessages !== undefined,
        camera: props.onPickCamera !== undefined,
        agents: props.onOpenAgents !== undefined,
        subagentsEnabled:
          props.onSubagentsChange === undefined ? null : props.subagentsEnabled !== false,
      })}
      onPressAction={({ nativeEvent }) => {
        if (nativeEvent.event === "schedule") {
          props.onScheduleMessage?.();
        } else if (nativeEvent.event === "scheduled") {
          props.onManageScheduledMessages?.();
        } else if (nativeEvent.event === "photos") {
          void props.onPickMedia();
        } else if (nativeEvent.event === "camera") {
          void props.onPickCamera?.();
        } else if (nativeEvent.event === "files") {
          void props.onPickFiles();
        } else if (nativeEvent.event === "agents") {
          props.onOpenAgents?.();
        } else if (nativeEvent.event === "subagents") {
          props.onSubagentsChange?.(props.subagentsEnabled === false);
        }
      }}
    >
      <View
        accessible={false}
        importantForAccessibility="no-hide-descendants"
        className="size-[44px] shrink-0 items-center justify-center rounded-full"
      >
        {icon}
      </View>
    </AttachmentMenu>
  );
});
