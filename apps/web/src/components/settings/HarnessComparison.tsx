import {
  compareHarnesses,
  comparisonSummary,
} from "@t3tools/client-runtime/state/harness-comparison";
import { ChevronDownIcon, Columns2Icon } from "lucide-react";
import { useMemo, useState } from "react";
import { usePrivacyMode } from "../../hooks/usePrivacyMode";
import { useEnvironments } from "../../state/environments";
import { SettingsSection } from "./settingsLayout";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";

/** This read-only view compares all connected hosts. The pickers below it
 * continue to edit only the machines selected in Settings. */
export function HarnessComparison() {
  const { environments } = useEnvironments();
  const privacy = usePrivacyMode();
  const [open, setOpen] = useState(false);
  const [all, setAll] = useState(false);
  const report = useMemo(
    () => compareHarnesses(environments.filter((env) => env.connection.phase === "connected")),
    [environments],
  );
  if (privacy || !report.hosts.length) return null;
  const comparing = report.hosts.length > 1;
  const filtered = !all && report.differences > 0;
  return (
    <SettingsSection title="Session configuration" id="harness-comparison">
      <div>
        <button
          type="button"
          aria-expanded={open}
          onClick={() => setOpen(!open)}
          className="flex min-h-12 w-full items-center gap-3 px-3 py-2 text-left text-sm hover:bg-muted/50 sm:px-4"
        >
          <Columns2Icon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
          <span className="min-w-0 flex-1">
            <span className="block font-medium">
              {comparing ? "Compare computers" : report.hosts[0]}
            </span>
            <span className="block text-xs text-muted-foreground">{comparisonSummary(report)}</span>
          </span>
          <ChevronDownIcon
            aria-hidden
            className={`size-4 shrink-0 text-muted-foreground ${open ? "rotate-180" : ""}`}
          />
        </button>
        {open ? (
          <div className="space-y-3 px-3 pb-4 sm:px-4">
            <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
              <span className="text-muted-foreground">New sessions on connected computers</span>
              {report.differences ? (
                <button
                  type="button"
                  className="rounded-md text-primary hover:underline"
                  onClick={() => setAll(!all)}
                >
                  {filtered ? "Show all settings" : "Show differences only"}
                </button>
              ) : null}
            </div>
            <div className="max-h-[55vh] overflow-auto rounded-lg border border-border/70">
              <table
                aria-label="Harness configuration"
                className="w-full table-fixed text-left text-xs leading-relaxed"
              >
                <thead className="sticky top-0 z-10 bg-card shadow-xs">
                  <tr>
                    <th scope="col" className="px-3 py-2 font-medium">
                      Setting
                    </th>
                    {report.hosts.map((host, i) => (
                      <th
                        scope="col"
                        key={report.ids[i]}
                        className="px-3 py-2 font-medium wrap-anywhere"
                      >
                        {host}
                      </th>
                    ))}
                  </tr>
                </thead>
                {report.groups.map((group) => {
                  const rows = group.rows.filter((row) => !filtered || row.different);
                  if (!rows.length) return null;
                  return (
                    <tbody key={group.id}>
                      <tr>
                        <th
                          scope="rowgroup"
                          className="bg-muted/60 px-3 py-1.5 font-medium wrap-anywhere"
                          colSpan={1 + report.hosts.length}
                        >
                          {group.name}
                        </th>
                      </tr>
                      {rows.map((row) => (
                        <tr key={row.label} className="border-t border-border/40 align-top">
                          <th
                            scope="row"
                            className="px-3 py-2 font-normal text-muted-foreground wrap-anywhere"
                          >
                            {row.different && (
                              <span
                                className="mr-1.5 inline-block size-1.5 rounded-full bg-warning"
                                role="img"
                                aria-label="Differs"
                              />
                            )}
                            {row.label}
                          </th>
                          {row.values.map((cell, index) => (
                            <td
                              key={report.ids[index]}
                              className="px-3 py-2 wrap-anywhere tabular-nums"
                            >
                              {cell.reason ? (
                                <Tooltip>
                                  <TooltipTrigger
                                    render={
                                      <button
                                        type="button"
                                        className="cursor-help underline decoration-dotted underline-offset-4"
                                        aria-label={row.label + " · " + cell.text}
                                      >
                                        {cell.text}
                                      </button>
                                    }
                                  />
                                  <TooltipPopup side="top">{cell.reason}</TooltipPopup>
                                </Tooltip>
                              ) : (
                                cell.text
                              )}
                              {cell.note && (
                                <div className="text-muted-foreground">{cell.note}</div>
                              )}
                            </td>
                          ))}
                        </tr>
                      ))}
                    </tbody>
                  );
                })}
              </table>
            </div>
            <p className="text-xs leading-relaxed text-muted-foreground">
              Defaults come from the last harness check. Chat choices and project settings can
              override them. Restarting a session picks up changes to home instructions and
              compaction. Machine-specific notes are listed separately.
            </p>
          </div>
        ) : null}
      </div>
    </SettingsSection>
  );
}
