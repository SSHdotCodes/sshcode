/** The early Codex reset OpenAI announced: when it is due, or the way to say that one is. */
import { ProviderDriverKind } from "@t3tools/contracts";
import { announcedResetWhen, endOfDayIn } from "@t3tools/shared/usageLimitForecast";
import {
  announcedResetMillis,
  formatReadTime,
  type LimitAccount,
  type LimitPresentations,
} from "@t3tools/shared/usageLimits";
import { xPostLinks } from "@t3tools/shared/xPostLinks";
import * as DateTime from "effect/DateTime";
import { RotateCcwIcon } from "lucide-react";

import { usePrimarySettings, useUpdatePrimarySettings } from "../../hooks/useSettings";
import { formatClockTime } from "../../timestampFormat";
import { Button } from "../ui/button";
import {
  Menu,
  MenuCheckboxItem,
  MenuItem,
  MenuPopup,
  MenuSeparator,
  MenuTrigger,
} from "../ui/menu";

const CODEX = ProviderDriverKind.make("codex");

export function AnnouncedReset({
  accounts,
  presentations,
  now,
}: {
  readonly accounts: ReadonlyArray<LimitAccount>;
  readonly presentations: LimitPresentations;
  readonly now: number;
}) {
  const timestampFormat = usePrimarySettings((settings) => settings.timestampFormat);
  const saved = usePrimarySettings((settings) => settings.announcedResets?.[CODEX]);
  const watching = usePrimarySettings((settings) => settings.watchAnnouncedResets === true);
  const updateSettings = useUpdatePrimarySettings();
  const codex = accounts.filter((account) => account.driver === "codex");
  if (codex.length === 0) return null;
  const due = codex
    .flatMap((account) => account.limits.windows)
    .find((window) => announcedResetMillis(window, now) !== null)?.announcedResetAt;
  const save = (by: string | null) => {
    const saidAt = DateTime.formatIso(DateTime.nowUnsafe());
    updateSettings({
      announcedResets: {
        [CODEX]: {
          by: by ?? saidAt,
          saidAt,
          // Kept, so that the search does not bring the same post back.
          ...(by === null && saved?.url ? { url: saved.url } : {}),
        },
      },
    });
  };
  if (due !== undefined) {
    const post = saved?.url === undefined ? undefined : xPostLinks(saved.url, 1)[0]?.url;
    const when = announcedResetWhen(due, now, (ms) => formatClockTime(ms, timestampFormat));
    return (
      <p className="mb-2 flex flex-wrap items-center gap-x-2 gap-y-1 px-2 text-xs text-muted-foreground">
        <RotateCcwIcon aria-hidden className="size-3.5 shrink-0" />
        <span className="font-medium text-foreground">Early Codex reset {when}.</span>
        {post ? (
          <a
            href={post}
            target="_blank"
            rel="noreferrer"
            className="underline-offset-2 hover:underline"
          >
            See the post
          </a>
        ) : null}
        <Button size="xs" variant="ghost-muted" onClick={() => save(null)}>
          Not coming
        </Button>
      </p>
    );
  }
  // The same plan may have a fresher quota reading on another computer.
  let failedAt = 0;
  if (watching) {
    for (const { serverConfig, connection } of presentations.values()) {
      if (connection && connection.phase !== "connected") continue;
      for (const provider of serverConfig?.providers ?? []) {
        const at = provider.usageLimits?.announcedResetCheckFailedAt;
        if (provider.enabled && provider.driver === CODEX && at)
          failedAt = Math.max(failedAt, Date.parse(at));
      }
    }
  }
  return (
    <Menu>
      <MenuTrigger render={<Button size="sm" variant="ghost-muted" className="mb-2" />}>
        <RotateCcwIcon aria-hidden className="size-3.5" />
        Early Codex reset?
        {failedAt > 0
          ? ` · Last check failed at ${formatReadTime(failedAt, now, (ms) => formatClockTime(ms, timestampFormat))}`
          : null}
      </MenuTrigger>
      <MenuPopup align="start">
        <MenuItem onClick={() => save(endOfDayIn(0, Date.now()))}>Announced for today</MenuItem>
        <MenuItem onClick={() => save(endOfDayIn(1, Date.now()))}>Announced for tomorrow</MenuItem>
        <MenuSeparator />
        <MenuCheckboxItem
          variant="switch"
          checked={watching}
          onCheckedChange={(checked) => updateSettings({ watchAnnouncedResets: checked === true })}
        >
          Look for the post on X
        </MenuCheckboxItem>
      </MenuPopup>
    </Menu>
  );
}
