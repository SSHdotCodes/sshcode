import { useAtomValue } from "@effect/atom-react";
import { memo, startTransition, useEffect, useMemo, useOptimistic, useState } from "react";
import { Alert, Pressable, View } from "react-native";
import { ProviderInstanceId, type ServerProvider, type ServerSettings } from "@t3tools/contracts";
import { betterPlanTip, type PlanTip as PlanTipData } from "@t3tools/shared/planTip";
import {
  chatAccountTipState,
  nextPlanTipDisplay,
  planTipCopy,
  planTipKey,
  runningChatAccountTip,
  type AccountTipThread,
  type PlanTipDisplay,
} from "@t3tools/client-runtime/plan-tip";
import { isAtomCommandInterrupted } from "@t3tools/client-runtime/state/runtime";

import { AppText as Text } from "../../components/AppText";
import { SymbolView } from "../../components/AppSymbol";
import { useCoarseNow } from "../../lib/useCoarseNow";
import { serverEnvironment } from "../../state/server";
import { threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";

const shownPairs = new Set<string>();

/** In-memory, once per chat/pair, including composer unmounts. No selection side effects. */
function usePlanTip(chatKey: string, tip: PlanTipData | null, blocked: boolean) {
  const key = tip === null ? null : planTipKey(chatKey, tip);
  const [active, setActive] = useState<PlanTipDisplay | null>(null);
  useEffect(() => {
    const next = nextPlanTipDisplay(key, active, blocked, shownPairs, Date.now());
    if (next === active) return;
    if (next !== null) shownPairs.add(next.key);
    setActive(next);
  }, [key, active, blocked]);
  const visible = key !== null && key === active?.key && !blocked;
  useEffect(() => {
    if (!visible || active === null) return;
    const timer = setTimeout(() => setActive(null), Math.max(0, active.expiresAt - Date.now()));
    return () => clearTimeout(timer);
  }, [active, visible]);
  return { visible, dismiss: () => setActive(null) };
}

export const PlanTip = memo(function PlanTip(props: {
  chatKey: string;
  providers: ReadonlyArray<ServerProvider>;
  selection: { instanceId: string; model: string };
  blocked: boolean;
  /** Existing chats use a durable, per-chat dismissal. Draft tips are temporary. */
  thread?: AccountTipThread | undefined;
  settings?: ServerSettings | undefined;
  onSelect: (instanceId: ProviderInstanceId, model: string) => void;
}) {
  const { thread, settings } = props;
  const [closingChat, setClosingChat] = useOptimistic<string | null>(null);
  const dismissAccountTip = useAtomCommand(threadEnvironment.updateMetadata, "dismiss account tip");
  const dismissLegacyTip = useAtomCommand(serverEnvironment.updateSettings, "dismiss account tip");
  const config = useAtomValue(serverEnvironment.configValueAtom(thread?.environmentId ?? null));
  const capabilities = config?.environment.capabilities;
  const supportsMetadata = capabilities?.threadAccountTipDismissal;
  const running = useMemo(
    () => (thread === undefined ? null : chatAccountTipState(thread, settings)),
    [settings, thread],
  );
  const now = useCoarseNow();
  const tip = useMemo(
    () => (running ? null : betterPlanTip(props.providers, props.selection, { now })),
    [now, props.providers, props.selection, running],
  );
  const accepts = running?.accepts;
  const dismissed = running?.dismissed === true || closingChat === props.chatKey;
  const runningTip = useMemo(
    () =>
      running && !dismissed
        ? runningChatAccountTip(
            props.providers,
            props.selection,
            now,
            accepts ? (provider) => accepts(provider, props.selection.model) : undefined,
          )
        : null,
    [accepts, dismissed, now, props.providers, props.selection, running],
  );
  const { visible, dismiss } = usePlanTip(props.chatKey, tip, props.blocked);
  const copy =
    runningTip !== null
      ? props.blocked
        ? null
        : runningTip
      : visible && tip
        ? {
            ...planTipCopy(props.providers, props.selection.model, tip),
            toInstanceId: tip.toInstanceId,
          }
        : null;
  if (copy === null) return null;
  const close = () => {
    if (thread === undefined) {
      dismiss();
      return;
    }
    startTransition(async () => {
      setClosingChat(props.chatKey);
      const result =
        supportsMetadata === true
          ? await dismissAccountTip({
              environmentId: thread.environmentId,
              input: { threadId: thread.id, accountTipDismissed: true },
            })
          : await dismissLegacyTip({
              environmentId: thread.environmentId,
              input: { patch: { dismissAccountTipForThread: thread.id } },
            });
      if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
        Alert.alert("Couldn't dismiss the tip");
      }
    });
  };
  return (
    <View className="mb-2 flex-row items-center gap-2 rounded-2xl border border-border bg-card px-3 py-1">
      <Text className="min-w-0 flex-1 text-xs text-foreground-muted">{copy.message}</Text>
      <Pressable
        accessibilityRole="button"
        hitSlop={8}
        onPress={() => {
          // Taking a running chat's tip is not closing it: the same chat may later be
          // better off back on this account.
          if (runningTip === null) dismiss();
          props.onSelect(ProviderInstanceId.make(copy.toInstanceId), props.selection.model);
        }}
        className="min-h-11 justify-center px-2 py-2 active:opacity-70"
      >
        <Text className="font-t3-medium text-xs text-primary">Use {copy.to}</Text>
      </Pressable>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel="Dismiss tip"
        hitSlop={12}
        onPress={close}
        className="p-1 active:opacity-60"
      >
        <SymbolView
          name="xmark"
          size={14}
          tintColorClassName="accent-icon-muted"
          type="monochrome"
        />
      </Pressable>
    </View>
  );
});
