import type { NativeStackHeaderItemMenu } from "@react-navigation/native-stack";
import { Pressable } from "react-native";
import { SymbolView } from "../../components/AppSymbol";
import { ControlPillMenu } from "../../components/ControlPillMenu";
import { withNativeGlassHeaderItem } from "../layout/native-glass-header-items";

interface ChatSearchHistoryMenuProps {
  readonly queries: ReadonlyArray<string>;
  readonly onRecall: (query: string) => void;
  readonly onClear: () => void;
}

const TITLE = "Recent searches";
const CLEAR_TITLE = "Clear search history";

export function ChatSearchHistoryMenu({ queries, onRecall, onClear }: ChatSearchHistoryMenuProps) {
  if (queries.length === 0) return null;
  return (
    <ControlPillMenu
      title={TITLE}
      actions={[
        ...queries.map((query, index) => ({ id: String(index), title: query })),
        { id: "clear", title: CLEAR_TITLE },
      ]}
      onPressAction={({ nativeEvent: { event } }) => {
        if (event === "clear") onClear();
        else {
          const query = queries[Number(event)];
          if (query !== undefined) onRecall(query);
        }
      }}
    >
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={TITLE}
        className="size-9 items-center justify-center"
      >
        <SymbolView name="clock" size={18} tintColorClassName="accent-icon-muted" />
      </Pressable>
    </ControlPillMenu>
  );
}

export function chatSearchHistoryHeaderItems({
  queries,
  onRecall,
  onClear,
}: ChatSearchHistoryMenuProps): NativeStackHeaderItemMenu[] {
  if (queries.length === 0) return [];
  return [
    withNativeGlassHeaderItem({
      type: "menu",
      label: TITLE,
      accessibilityLabel: TITLE,
      icon: { type: "sfSymbol", name: "clock" },
      menu: {
        title: TITLE,
        items: [
          ...queries.map((query) => ({
            type: "action" as const,
            label: query,
            onPress: () => onRecall(query),
          })),
          { type: "action", label: CLEAR_TITLE, onPress: onClear },
        ],
      },
    }),
  ];
}
