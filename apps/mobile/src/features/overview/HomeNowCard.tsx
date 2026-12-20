import { useNavigation } from "@react-navigation/native";
import { NeedsYouList } from "./NeedsYouList";
import { useOverviewEnabled } from "./useOverview";

const NO_STUCK_ROWS: ReadonlyArray<never> = [];
const ignoreRows = () => {};

/** Folded Home already lists the running chats. It only needs decisions
 * the owner can take right here. Opening the list never runs a model. */
export function HomeNowCard() {
  const [enabled] = useOverviewEnabled();
  const navigation = useNavigation();
  return enabled ? (
    <NeedsYouList
      onRowsChange={ignoreRows}
      stuckRows={NO_STUCK_ROWS}
      limit={2}
      compact
      onMore={() => navigation.navigate("Overview")}
    />
  ) : null;
}
