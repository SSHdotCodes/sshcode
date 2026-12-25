import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { resolveThreadProviderStack } from "@t3tools/client-runtime/state/models";
import { presentSessionBox } from "@t3tools/client-runtime/state/session-boxes";
import { useMemo } from "react";

import { useClientSettings } from "../hooks/useSettings";
import { shouldShowInstanceBadge } from "../providerInstances";
import type { RowProviderEntry } from "../state/rowProviders";
import { useThreadAppearance } from "../state/threadAppearance";
import type { SidebarThreadSummary } from "../types";
import { ProviderInstanceIcon } from "./chat/ProviderInstanceIcon";
import { auraLookProps } from "./sessionAura/RowAura";
import { SessionAvatar } from "./sessionAura/SessionAvatar";
import { SessionBoxPainting, type SessionBoxPaint } from "./sessionBoxes/SessionBox";

// The pieces every chat row draws, in the sidebar and in Settings: the chat's picture and
// its agent's logo.

/** A real picture (found logo or upload) wins; otherwise the chat's painting. A chat set to
 * no picture shows neither; "Paintings only" keeps the original paintings. */
export function ChatRowPicture(props: {
  appearance: ReturnType<typeof useThreadAppearance>;
  paint: SessionBoxPaint | undefined;
  size: number;
  showBadge?: boolean;
}) {
  const rowLook = useClientSettings((settings) => settings.chatRowLook);
  if (props.paint === undefined || props.appearance.picture.kind === "none") return null;
  const picture = auraLookProps(props.appearance).picture;
  return picture && rowLook !== "classic" ? (
    <SessionAvatar picture={picture} size={props.size} />
  ) : (
    <SessionBoxPainting box={props.paint} size={props.size} showBadge={props.showBadge ?? true} />
  );
}

/** The picture of a chat outside the sidebar's list, such as an archived one. */
export function ChatRowPictureOf(props: {
  thread: EnvironmentThreadShell;
  now: number;
  size: number;
}) {
  const { thread, now } = props;
  const appearance = useThreadAppearance(thread.environmentId, thread.id, "list", thread);
  const paint = useMemo(() => {
    const { hue, face, badge, tone } = presentSessionBox(thread, {
      now,
      unseen: false,
      compact: true,
    });
    return { hue, face, badge, tone };
  }, [thread, now]);
  return <ChatRowPicture appearance={appearance} paint={paint} size={props.size} />;
}

/** The agent's logo, after any agents the chat was handed from (dimmed). */
export function ChatAgentLogo(props: {
  thread: SidebarThreadSummary;
  providerEntryByInstanceId: ReadonlyMap<string, RowProviderEntry>;
  /** The logo stands alone at the end of a picture row, a size up from an inline mark. */
  column?: boolean;
}) {
  const stack = resolveThreadProviderStack(props.thread);
  const currentInstanceId = stack[stack.length - 1]!;
  const currentEntry = props.providerEntryByInstanceId.get(currentInstanceId) ?? null;
  if (currentEntry === null) return null;
  const showInstanceBadge = shouldShowInstanceBadge(
    currentEntry,
    props.providerEntryByInstanceId.values(),
  );
  const current = (
    <ProviderInstanceIcon
      model={props.thread.modelSelection.model}
      driverKind={currentEntry.driverKind}
      displayName={currentEntry.displayName}
      accentColor={currentEntry.accentColor}
      acpRegistryAgentId={currentEntry.acpRegistryAgentId}
      acpRegistryIconUrl={currentEntry.acpRegistryIconUrl}
      showBadge={showInstanceBadge}
      // Glyph dims, badge stays saturated; offset matches the composer trigger.
      iconClassName={props.column ? "size-4 opacity-80" : "size-3.5 opacity-60"}
    />
  );
  if (stack.length === 1) {
    return <span className="inline-flex shrink-0 items-center">{current}</span>;
  }
  return (
    <span className="inline-flex shrink-0 items-center gap-1.5">
      {stack.slice(0, -1).map((instanceId) => {
        const entry = props.providerEntryByInstanceId.get(instanceId);
        if (entry === undefined) return null;
        return (
          <ProviderInstanceIcon
            key={instanceId}
            driverKind={entry.driverKind}
            displayName={entry.displayName}
            acpRegistryAgentId={entry.acpRegistryAgentId}
            acpRegistryIconUrl={entry.acpRegistryIconUrl}
            iconClassName={
              props.column ? "size-3.5 opacity-35 grayscale" : "size-3 opacity-35 grayscale"
            }
          />
        );
      })}
      <span className="relative z-10 inline-flex items-center">{current}</span>
    </span>
  );
}
