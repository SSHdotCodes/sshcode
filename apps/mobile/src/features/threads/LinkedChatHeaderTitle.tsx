import { Pressable, View } from "react-native";
import { useResolveClassNames } from "uniwind";

import { SymbolView } from "../../components/AppSymbol";
import { AppText as Text } from "../../components/AppText";

/** A linked chat's header title: its own title, then "Linked with “…”", which opens the peer. */
export function LinkedChatHeaderTitle(props: {
  readonly title: string;
  readonly linkedLabel: string;
  readonly maxWidth?: number;
  readonly onOpenLinked: () => void;
}) {
  const { color: headerColor } = useResolveClassNames("text-header-foreground");
  const label = props.linkedLabel;
  return (
    <View
      className="shrink"
      style={props.maxWidth === undefined ? undefined : { maxWidth: props.maxWidth }}
    >
      <Text
        className="text-[16px] font-t3-semibold leading-5"
        style={{ color: typeof headerColor === "string" ? headerColor : undefined }}
        numberOfLines={1}
      >
        {props.title}
      </Text>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={label}
        accessibilityHint="Opens the linked chat"
        onPress={props.onOpenLinked}
        hitSlop={6}
        className="flex-row items-center gap-1 active:opacity-60"
      >
        {/* With two or more links the label itself is the count ("2 linked chats"). */}
        <SymbolView name="link" size={11} tintColorClassName="accent-foreground-muted" />
        <Text className="shrink text-[12px] leading-4 text-foreground-muted" numberOfLines={1}>
          {label}
        </Text>
      </Pressable>
    </View>
  );
}
