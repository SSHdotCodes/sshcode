import type { OrchestrationV2TurnItem } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";
import * as DateTime from "effect/DateTime";
import { MessageId, RunId } from "@t3tools/contracts";

import {
  mergeMonitorUpdates,
  monitorNotificationLabel,
  privateSubagentSummary,
  monitorNotificationParts,
  monitorUpdateContinues,
  notificationWakeStamp,
} from "./monitorNotification.ts";

type NotificationItem = Extract<OrchestrationV2TurnItem, { type: "notification" }>;

it("distinguishes a monitor wake from an update during work and timestamps the actual start", () => {
  const at = "2026-12-15T18:51:00.000Z";
  const reported = "2026-12-15T18:50:00.000Z";
  const item = notification({ id: "turn-item:message:message%3Amonitor%3A1", event: "output" });
  const run = {
    id: RunId.make("run-1"),
    userMessageId: MessageId.make("message:monitor:1"),
    startedAt: DateTime.makeUnsafe(at),
  };
  expect(notificationWakeStamp(item, [run], reported)).toEqual({ label: "Woken by monitor", at });
  const update = { label: "Monitor update", at: reported };
  expect(notificationWakeStamp(item, [{ ...run, startedAt: null }], reported)).toEqual(update);
  expect(
    notificationWakeStamp(item, [{ ...run, userMessageId: MessageId.make("other") }], reported),
  ).toEqual(update);
  expect(notificationWakeStamp(item, undefined, reported)).toEqual(update);
  const merged = mergeMonitorUpdates([item, notification({ id: "second", event: "output" })]);
  expect(notificationWakeStamp(merged, [run], reported)).toEqual({ label: "Woken by monitor", at });
  const result = { ...item, source: { kind: "delegated_task" as const, taskIds: [] } };
  expect(notificationWakeStamp(result, [run], reported)).toEqual({
    label: "Woken by subagent",
    at,
  });
  expect(notificationWakeStamp(result, [], reported)).toBeNull();
});

it("draws a moved chat's wake as the original's, though its runs stayed behind", () => {
  const at = "2026-12-15T18:51:00.000Z";
  const reported = "2026-12-15T18:50:00.000Z";
  const row = (id: string, woke: boolean): NotificationItem => ({
    ...notification({ id, event: "output", detail: id }),
    runId: null,
    ...(woke ? { wokeAt: DateTime.makeUnsafe(at) } : {}),
  });
  const [wake, joined, nextWake] = [row("wake", true), row("joined", false), row("next", true)];
  expect(notificationWakeStamp(wake, [], reported)).toEqual({ label: "Woken by monitor", at });
  expect(notificationWakeStamp(joined, [], reported)?.label).toBe("Monitor update");
  // An update during the woken turn joins its row; another wake began a turn of its own.
  expect(monitorUpdateContinues(wake, joined)).toBe(true);
  expect(monitorUpdateContinues(wake, nextWake)).toBe(false);
  const merged = mergeMonitorUpdates([wake, joined]);
  expect(notificationWakeStamp(merged, [], reported)).toEqual({ label: "Woken by monitor", at });
});

const description = "RL rollouts it1a-method: B5 with the hidden method on 59 tasks x2";

function notification(input: {
  readonly id: string;
  readonly event: string;
  readonly outcome?: NotificationItem["outcome"];
  readonly detail?: string;
  readonly runId?: string;
  readonly kind?: "monitor" | "background_task" | "delegated_task";
  readonly summary?: string;
}): NotificationItem {
  return {
    id: input.id,
    type: "notification",
    runId: input.runId ?? "run-1",
    source: { kind: input.kind ?? "monitor" },
    outcome: input.outcome ?? "updated",
    summary: input.summary ?? `${description}: ${input.event}`,
    detail: input.detail,
    ordinal: Number(input.id.replace(/\D/g, "")),
    startedAt: `2026-11-12T18:49:0${input.id.replace(/\D/g, "")}.000Z`,
  } as unknown as NotificationItem;
}

describe("monitorNotificationLabel", () => {
  it("leads with the memory warning even if the shell returned success", () => {
    const warning = "Linux closed a program of this job because memory ran out.";
    const item = notification({
      id: "n1",
      outcome: "failed",
      event: `${warning} (exited with code 0)`,
    });
    expect(monitorNotificationLabel(item)).toBe(`${warning} (exited with code 0) · ${description}`);
  });

  it("keeps a description that has colons of its own in one piece", () => {
    expect(monitorNotificationParts(notification({ id: "n1", event: "output" }))).toEqual({
      description,
      event: "output",
    });
    expect(
      monitorNotificationParts(
        notification({ id: "n1", event: "stopped: output rate limit exceeded" }),
      ),
    ).toEqual({ description, event: "stopped: output rate limit exceeded" });
  });

  it("drops the word that says nothing from a single output report", () => {
    expect(monitorNotificationLabel(notification({ id: "n1", event: "output" }))).toBe(description);
  });

  it("leads with what happened, which a cut-off row would otherwise hide", () => {
    expect(
      monitorNotificationLabel(
        notification({ id: "n1", event: "exited with code 1", outcome: "failed" }),
      ),
    ).toBe(`Exited with code 1 · ${description}`);
    expect(
      monitorNotificationLabel(
        notification({ id: "n1", event: "exited with code 0", outcome: "completed" }),
      ),
    ).toBe(`Finished · ${description}`);
    expect(
      monitorNotificationLabel(
        notification({
          id: "n1",
          event: "stopped because this chat no longer has full access",
          outcome: "failed",
        }),
      ),
    ).toBe(`Stopped because this chat no longer has full access · ${description}`);
    expect(monitorNotificationLabel(notification({ id: "n1", event: "no output for 10m" }))).toBe(
      `No output for 10m · ${description}`,
    );
    expect(monitorNotificationLabel(notification({ id: "n1", event: "output" }), 5)).toBe(
      `5 updates · ${description}`,
    );
  });

  it("calls the server's delegated tasks subagents", () => {
    const label = (summary: string) =>
      monitorNotificationLabel(
        notification({ id: "n1", event: "", kind: "delegated_task", summary }),
      );
    expect(label("3 delegated tasks finished: Sol, Neon, Opus")).toBe(
      "3 subagents finished: Sol, Neon, Opus",
    );
    expect(label("2 of 3 delegated tasks failed")).toBe("2 of 3 subagents failed");
    expect(label('Delegated task "Review" finished')).toBe('Subagent "Review" finished');
  });

  it("leaves titles out of a report when recording, even with quotes or colons", () => {
    const shown = (summary: string) =>
      privateSubagentSummary(
        notification({ id: "n1", event: "", kind: "delegated_task", summary }),
      );
    expect(shown('Delegated task "Fix "test" on Tuesday" finished')).toBe("Subagent finished");
    expect(shown("2 delegated tasks stopped: Plan: start, Tests")).toBe("2 subagents stopped");
    expect(shown("2 of 12 delegated tasks failed: One, Two")).toBe("2 of 12 subagents failed");
  });

  it("leaves other notifications and unknown wording as they are", () => {
    expect(
      monitorNotificationLabel(
        notification({ id: "n1", event: "output", kind: "background_task" }),
      ),
    ).toBe(`${description}: output`);
    expect(
      monitorNotificationLabel(notification({ id: "n1", event: "", summary: "Build finished" })),
    ).toBe("Build finished");
  });
});

describe("monitorUpdateContinues", () => {
  const first = notification({ id: "n1", event: "output" });

  it("joins output reports from the same monitor in the same run", () => {
    expect(monitorUpdateContinues(first, notification({ id: "n2", event: "output" }))).toBe(true);
  });

  it("keeps an exit, another monitor and another run apart", () => {
    expect(
      monitorUpdateContinues(
        first,
        notification({ id: "n2", event: "exited with code 1", outcome: "failed" }),
      ),
    ).toBe(false);
    expect(
      monitorUpdateContinues(
        first,
        notification({ id: "n2", event: "output", summary: "Other monitor: output" }),
      ),
    ).toBe(false);
    expect(
      monitorUpdateContinues(first, notification({ id: "n2", event: "output", runId: "run-2" })),
    ).toBe(false);
    expect(
      monitorUpdateContinues(
        notification({ id: "n1", event: "no output for 10m" }),
        notification({ id: "n2", event: "no output for 10m" }),
      ),
    ).toBe(false);
  });
});

describe("mergeMonitorUpdates", () => {
  it("keeps the first report's identity and every report's output, in order", () => {
    const merged = mergeMonitorUpdates([
      notification({ id: "n1", event: "output", detail: "worker espocrm-020 failed" }),
      notification({ id: "n2", event: "output", detail: "  " }),
      notification({ id: "n3", event: "output", detail: "worker erpnext-007 failed\n" }),
    ]);
    expect(merged.id).toBe("n1");
    expect(merged.ordinal).toBe(1);
    expect(merged.summary).toBe(`3 updates · ${description}`);
    expect(merged.detail).toBe("worker espocrm-020 failed\nworker erpnext-007 failed");
    // The merged summary is final: reading it as a label again changes nothing.
    expect(monitorNotificationLabel(merged)).toBe(merged.summary);
  });

  it("returns a lone report untouched", () => {
    const only = notification({ id: "n1", event: "output", detail: "line" });
    expect(mergeMonitorUpdates([only])).toBe(only);
  });
});
