import { describe, expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";

import { makeMacApps, type RunCommand } from "./macApps.ts";

function fakeRun(responses: Record<string, { code: number; stdout?: string }>) {
  const calls: string[][] = [];
  const run: RunCommand = async (command, args) => {
    calls.push([command, ...args]);
    const response = responses[command] ?? { code: 1 };
    return { code: response.code, stdout: response.stdout ?? "" };
  };
  return { run, calls };
}

const onMac = Effect.provideService(HostProcess.Platform, "darwin");

describe("makeMacApps", () => {
  it.effect("reports nothing installed off a Mac and runs no command", () =>
    Effect.gen(function* () {
      const { run, calls } = fakeRun({});
      const apps = makeMacApps({ run });
      expect(yield* apps.status("skydive")).toEqual({
        app: "skydive",
        name: "Skydive",
        installed: false,
        running: false,
      });
      const failure = yield* Effect.flip(apps.open("skydive"));
      expect(failure.message).toBe("Skydive opens only on a Mac.");
      expect(calls).toEqual([]);
    }).pipe(Effect.provideService(HostProcess.Platform, "linux")),
  );

  it.effect("opens the app by its bundle id only", () =>
    Effect.gen(function* () {
      const { run, calls } = fakeRun({ "/usr/bin/open": { code: 0 } });
      yield* makeMacApps({ run }).open("skydive");
      expect(calls).toEqual([["/usr/bin/open", "-b", "com.openai.sky.dive"]]);
    }).pipe(onMac),
  );

  it.effect("says so when the app is not installed", () =>
    Effect.gen(function* () {
      const { run } = fakeRun({ "/usr/bin/open": { code: 1 }, "/usr/bin/osascript": { code: 0 } });
      const apps = makeMacApps({ run });
      const failure = yield* Effect.flip(apps.open("skydive"));
      expect(failure.message).toBe("Skydive isn't installed on this Mac.");
      expect(yield* apps.status("skydive")).toMatchObject({ installed: false });
    }).pipe(onMac),
  );

  it.effect("checks whether it is open by exact process name for this user", () =>
    Effect.gen(function* () {
      const { run, calls } = fakeRun({
        "/usr/bin/osascript": { code: 0, stdout: "/Applications/Example/Skydive.app\n" },
        "/usr/bin/pgrep": { code: 0 },
      });
      const status = yield* makeMacApps({ run, uid: 501 }).status("skydive");
      expect(status).toMatchObject({ installed: true, running: true });
      expect(calls).toContainEqual(["/usr/bin/pgrep", "-x", "-U", "501", "Skydive"]);
      // Launch Services is asked for the folder by bundle id; nothing is opened.
      expect(calls.find((call) => call[0] === "/usr/bin/osascript")?.at(-1)).toBe(
        "com.openai.sky.dive",
      );
      expect(calls.some((call) => call[0] === "/usr/bin/open")).toBe(false);
    }).pipe(onMac),
  );

  it.effect("caches where the app lives for a minute", () =>
    Effect.gen(function* () {
      let time = 0;
      const { run, calls } = fakeRun({
        "/usr/bin/osascript": { code: 0, stdout: "/Applications/Example/Skydive.app" },
        "/usr/bin/pgrep": { code: 1 },
      });
      const apps = makeMacApps({ run, now: () => time });
      yield* apps.status("skydive");
      yield* apps.status("skydive");
      time = 61_000;
      yield* apps.status("skydive");
      expect(calls.filter((call) => call[0] === "/usr/bin/osascript")).toHaveLength(2);
    }).pipe(onMac),
  );
});
