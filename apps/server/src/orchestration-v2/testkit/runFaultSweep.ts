// @effect-diagnostics globalConsole:off - A command-line report.
/**
 * Runs the whole crash sweep outside vitest, which takes minutes and so is not part of
 * the suite: `node src/orchestration-v2/testkit/runFaultSweep.ts [kill|stop|twice|power|race|clock|clients|busy|full|...] [scenario] [shard/of] [commit]`.
 * `FAULT_SECONDS` is how long storage fails, or how far the clock moves.
 * `FAULT_LATER` moves it that many seconds after the commit.
 * `FAULT_STORAGE` is how storage fails while a server stops, such as `full`.
 * `FAULT_COMMITS` is how many of the newest commits a power cut loses.
 * Prints each commit after which the restarted server lost, repeated or stuck some work.
 */
import * as Effect from "effect/Effect";
import * as References from "effect/References";
import * as TestClock from "effect/testing/TestClock";

import { sweepClients } from "./faultClients.ts";
import {
  sweepClocks,
  sweepCrashes,
  sweepOutages,
  sweepPowerCuts,
  sweepRaces,
  sweepStops,
} from "./FaultSweep.ts";
import { faultScenarios } from "./faultScenarios.ts";
import { actedScenarios, raceActions, raceScenarios } from "./raceScenarios.ts";
import { type StorageFault, storageFaults } from "./SqliteFaultTap.ts";

// The servers under test listen for these themselves and would keep a stopped run going.
for (const signal of ["SIGINT", "SIGTERM"] as const)
  process.prependListener(signal, () => process.exit(1));
const [fault = "kill", only = "all", shard = "0/1", commit] = process.argv.slice(2);
const [part = 0, parts = 1] = shard.split("/").map(Number);
const pick = (index: number) =>
  commit === undefined ? index % parts === part : index === Number(commit);
const picked = (name: string) => only === "all" || only.split(",").includes(name);

const sweeps =
  fault === "race"
    ? raceScenarios.flatMap((scenario) =>
        raceActions
          .filter((action) => picked(action.name) || picked(`${scenario.name}+${action.name}`))
          .map((action) => ({
            name: `${scenario.name} + ${action.name}`,
            sweep: sweepRaces(scenario, action, { pick }),
          })),
      )
    : [...faultScenarios, ...actedScenarios]
        .filter((scenario) => picked(scenario.name))
        .map((scenario) => ({
          name: scenario.name,
          sweep:
            fault === "stop"
              ? sweepStops(scenario, {
                  pick,
                  ...(process.env.FAULT_STORAGE === undefined
                    ? {}
                    : { fault: process.env.FAULT_STORAGE as StorageFault }),
                })
              : fault === "power"
                ? sweepPowerCuts(scenario, Number(process.env.FAULT_COMMITS ?? 10), {
                    pick: (point) => pick(point.index),
                  })
                : fault === "clients"
                  ? sweepClients(scenario, { pick })
                  : fault === "clock"
                    ? sweepClocks(scenario, Number(process.env.FAULT_SECONDS ?? -7200), {
                        pick: (point) => pick(point.index),
                        ...(process.env.FAULT_LATER === undefined
                          ? {}
                          : { later: Number(process.env.FAULT_LATER) }),
                      })
                    : fault in storageFaults
                      ? sweepOutages(scenario, fault as StorageFault, {
                          pick: (point) => pick(point.index),
                          lasts: Number(process.env.FAULT_SECONDS ?? 5),
                        })
                      : sweepCrashes(scenario, {
                          pick: (point) => pick(point.index),
                          ...(fault === "twice" ? { again: (point) => point.index < 12 } : {}),
                        }),
        }));

let bad = 0;
for (const { name, sweep } of sweeps) {
  const started = performance.now();
  const result = await Effect.runPromise(
    sweep.pipe(
      Effect.provideService(
        References.MinimumLogLevel,
        process.env.FAULT_LOG === "1" ? "Info" : "Error",
      ),
      Effect.scoped,
      Effect.provide(TestClock.layer()),
    ),
  );
  for (const found of result.found) {
    bad += 1;
    console.log(
      `${name} #${found.point} after ${found.committed.slice(0, 100)}\n   - ${found.problems.join("\n   - ")}\n${found.prompts}`,
    );
  }
  console.log(
    `${name} ${shard}: ${result.found.length} bad of ${result.crashed} faults, ${Math.round(performance.now() - started)} ms`,
  );
}
process.exit(bad === 0 ? 0 : 1);
