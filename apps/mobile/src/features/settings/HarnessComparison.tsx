import {
  compareHarnesses,
  comparisonSummary,
} from "@t3tools/client-runtime/state/harness-comparison";
import { useMemo, useState } from "react";
import { Pressable, View } from "react-native";
import { SymbolView } from "../../components/AppSymbol";
import { AppText as Text } from "../../components/AppText";
import { usePrivacyMode } from "../../state/use-privacy-mode";
import { SettingsSection } from "./components/SettingsSection";
import { useSettingsEnvironmentFilter } from "./settings-environment-filter";

export function HarnessComparison() {
  const { availableTargets } = useSettingsEnvironmentFilter();
  const privacy = usePrivacyMode();
  const [open, setOpen] = useState(false);
  const [all, setAll] = useState(false);
  const report = useMemo(() => compareHarnesses(availableTargets), [availableTargets]);
  if (privacy || !report.hosts.length) return null;
  const filtered = !all && report.differences > 0;
  return (
    <SettingsSection title="Session configuration">
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded: open }}
        className="min-h-14 flex-row items-center gap-3 px-4 py-3 active:opacity-60"
        onPress={() => setOpen(!open)}
      >
        <View className="min-w-0 flex-1 gap-1">
          <Text className="text-base text-foreground">
            {report.hosts.length > 1 ? "Compare computers" : report.hosts[0]}
          </Text>
          <Text className="text-sm text-foreground-muted">{comparisonSummary(report)}</Text>
        </View>
        <SymbolView
          name={open ? "chevron.up" : "chevron.down"}
          size={14}
          tintColorClassName="accent-icon-muted"
        />
      </Pressable>
      {open ? (
        <View className="gap-3 px-4 pb-4">
          {report.differences ? (
            <Pressable
              accessibilityRole="button"
              className="min-h-11 justify-center"
              onPress={() => setAll(!all)}
            >
              <Text className="text-sm font-t3-medium text-foreground">
                {filtered ? "Show all settings" : "Show differences only"}
              </Text>
            </Pressable>
          ) : null}
          {report.groups.map((group) => {
            const rows = group.rows.filter((row) => !filtered || row.different);
            if (!rows.length) return null;
            return (
              <View key={group.id} className="gap-2">
                <Text
                  className="text-base font-t3-semibold text-foreground"
                  accessibilityRole="header"
                >
                  {group.name}
                </Text>
                {rows.map((row) => (
                  <View key={row.label} className="gap-1 rounded-xl bg-subtle px-3 py-2">
                    <Text className="font-t3-medium text-sm text-foreground">
                      {row.label}
                      {row.different && !filtered ? " · Differs" : ""}
                    </Text>
                    {row.values.map((cell, i) => (
                      <View key={report.ids[i]} className="flex-row items-start gap-3">
                        <Text className="min-w-0 flex-1 text-sm text-foreground-muted">
                          {report.hosts[i]}
                        </Text>
                        <View className="min-w-0 flex-2 items-end">
                          <Text className="text-right text-sm text-foreground tabular-nums">
                            {cell.text}
                          </Text>
                          {cell.reason ? (
                            <Text className="text-right text-xs text-foreground-muted">
                              {cell.reason}
                            </Text>
                          ) : null}
                          {cell.note ? (
                            <Text className="text-right text-xs text-foreground-muted">
                              {cell.note}
                            </Text>
                          ) : null}
                        </View>
                      </View>
                    ))}
                  </View>
                ))}
              </View>
            );
          })}
          <Text className="text-sm text-foreground-muted">
            New session defaults on connected computers. Chat choices and project settings can
            override them. Restarting a session picks up changes to home instructions and
            compaction. Machine-specific notes are listed separately.
          </Text>
        </View>
      ) : null}
    </SettingsSection>
  );
}
