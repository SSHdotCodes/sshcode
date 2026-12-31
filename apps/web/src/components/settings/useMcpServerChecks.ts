import type {
  EnvironmentId,
  McpServerCheck,
  McpServerTransport,
  ServerSettings,
} from "@t3tools/contracts";
import { useLayoutEffect, useRef, useState } from "react";

import { useEnvironment } from "../../state/environments";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { mcpFormText } from "./mcpServerForm";

/** Commands started side by side: enough to be done soon, few enough for a laptop. */
const AT_ONCE = 4;

export type McpServerCheckState = McpServerCheck | "checking";

/** What starting each server once showed, kept while the page is open. */
export function useMcpServerChecks(
  environmentId: EnvironmentId,
  saved: ServerSettings["mcpServers"] | undefined,
) {
  const supported =
    useEnvironment(environmentId)?.serverConfig?.environment.capabilities.mcpServerCheck === true;
  const run = useAtomCommand(serverEnvironment.checkMcpServer, {
    label: "Check MCP server",
    reportFailure: false,
  });
  type Check = { readonly of: string; readonly controller: AbortController };
  const pending = useRef<Map<string, Check> | null>(null);
  const [checks, setChecks] = useState<
    Readonly<Record<string, { readonly check: Check; readonly state: McpServerCheckState | null }>>
  >({});

  useLayoutEffect(() => {
    const jobs = new Map<string, Check>();
    pending.current = jobs;
    return () => {
      pending.current = null;
      for (const job of jobs.values()) job.controller.abort();
    };
  }, []);

  // Another window can replace or switch off a command while it waits its turn.
  useLayoutEffect(() => {
    for (const [name, job] of pending.current ?? []) {
      const server = saved?.[name];
      if (!server?.enabled || mcpFormText(server.transport) !== job.of) job.controller.abort();
    }
  }, [saved]);

  const check = async (servers: ReadonlyArray<readonly [string, McpServerTransport]>) => {
    const jobs = pending.current;
    if (!jobs) return;
    const waiting = servers.flatMap(([name, transport]) => {
      const of = mcpFormText(transport);
      const previous = jobs.get(name);
      if (previous?.of === of && !previous.controller.signal.aborted) return [];
      previous?.controller.abort();
      const job = { of, controller: new AbortController() };
      jobs.set(name, job);
      setChecks((current) => ({ ...current, [name]: { check: job, state: "checking" } }));
      return [{ name, job }];
    });
    const next = async () => {
      for (let entry = waiting.shift(); entry; entry = waiting.shift()) {
        const { name, job } = entry;
        const { signal } = job.controller;
        const result = signal.aborted
          ? null
          : await run({ environmentId, input: { name, signal } });
        if (jobs.get(name) !== job || pending.current !== jobs) continue;
        jobs.delete(name);
        const state = signal.aborted
          ? null
          : result?._tag === "Success"
            ? result.value
            : { works: null, text: "This computer did not answer." };
        setChecks((current) =>
          current[name]?.check === job ? { ...current, [name]: { check: job, state } } : current,
        );
      }
    };
    await Promise.all(Array.from({ length: AT_ONCE }, next));
  };

  return {
    supported,
    check,
    /** Null once the server was changed since, here or in another window. */
    stateOf: (name: string, transport: McpServerTransport): McpServerCheckState | null => {
      const known = checks[name];
      return known !== undefined && known.check.of === mcpFormText(transport) ? known.state : null;
    },
  };
}
