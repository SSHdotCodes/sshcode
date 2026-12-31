import type { MonitorInfo } from "@t3tools/contracts";
import { announceBoxChange } from "../sessionBoxes/boxNamerCache.ts";

type MonitorSummary = Pick<
  MonitorInfo,
  | "monitorId"
  | "description"
  | "lastEventAt"
  | "lastEventSummary"
  | "state"
  | "durable"
  | "logPath"
  | "adoptedFrom"
> & {
  readonly threadId: string;
};

function monitorTask(info: MonitorSummary) {
  return {
    kind: "monitor" as const,
    taskId: `app-monitor:${info.monitorId}`,
    description: info.description,
    lastEventAt: info.lastEventAt,
    lastEventSummary: info.lastEventSummary,
  };
}

let byThread = new Map<string, Array<ReturnType<typeof monitorTask>>>();
export const appMonitorTasks = (threadId: string) => byThread.get(threadId) ?? [];
export const appMonitorCount = (threadId: string) => appMonitorTasks(threadId).length;
export const appMonitorThreadIds = (): ReadonlyArray<string> => [...byThread.keys()];

let jobs: ReadonlyArray<MonitorSummary> = [];
/** The durable jobs of a chat that run or are being taken back, for what a restarted agent is told. */
export const appDurableJobs = (threadId: string) =>
  jobs.filter((job) => job.threadId === threadId && job.state !== "stopping");

/** Output is streamed separately. Only roster changes and notifications invalidate chat rows. */
export function publishAppMonitors(monitors: ReadonlyArray<MonitorSummary>): void {
  jobs = monitors.filter((monitor) => monitor.durable);
  const previous = byThread;
  byThread = new Map();
  for (const monitor of monitors) {
    const tasks = byThread.get(monitor.threadId) ?? [];
    tasks.push(monitorTask(monitor));
    byThread.set(monitor.threadId, tasks);
  }
  for (const id of new Set([...previous.keys(), ...byThread.keys()])) {
    const before = previous.get(id);
    const after = byThread.get(id);
    if (
      before?.length !== after?.length ||
      after?.some((task, i) => {
        const prior = before?.[i];
        return (
          task.taskId !== prior?.taskId ||
          task.description !== prior.description ||
          task.lastEventAt !== prior.lastEventAt ||
          task.lastEventSummary !== prior.lastEventSummary
        );
      })
    )
      announceBoxChange(id);
  }
}
