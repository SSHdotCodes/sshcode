import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProviderUsageLimits,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as DateTime from "effect/DateTime";
import * as FileSystem from "effect/FileSystem";
import * as PlatformError from "effect/PlatformError";
import * as TestClock from "effect/testing/TestClock";

import { makeUsageLimitRecorder, readUsageLimitRecordings } from "./usageLimitRecorder.ts";

const HOUR = 3_600_000;
const driver = ProviderDriverKind.make("codex");
const instanceId = ProviderInstanceId.make("codex_personal");
const reading = (hour: number) => ({
  checkedAt: DateTime.formatIso(DateTime.makeUnsafe(hour * HOUR)),
  credentialFingerprint: "private-credential-identity",
  windows: [
    {
      id: "weekly",
      label: "private-account-name",
      kind: "weekly" as const,
      usedPercent: hour,
      resetsAt: DateTime.formatIso(DateTime.makeUnsafe(7 * 24 * HOUR)),
    },
  ],
});

it.layer(NodeServices.layer)("usage limit recorder", (it) => {
  it.effect("keeps readings across recorder restarts without recording account identities", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      yield* TestClock.setTime(0);
      const dir = yield* fs.makeTempDirectoryScoped();
      const filePath = `${dir}/readings.ndjson`;
      const first = yield* makeUsageLimitRecorder({ filePath });
      yield* first.append(instanceId, driver, reading(0));
      const restarted = yield* makeUsageLimitRecorder({ filePath });
      yield* restarted.append(instanceId, driver, reading(0));
      yield* TestClock.setTime(HOUR);
      yield* restarted.append(instanceId, driver, reading(1));
      const raw = yield* fs.readFileString(filePath);
      const saved = readUsageLimitRecordings(raw);
      assert.strictEqual(saved.length, 2);
      assert.deepStrictEqual(
        saved.map((row) => row.usedPercent),
        [0, 1],
      );
      assert.strictEqual(saved[0]?.instanceId, saved[1]?.instanceId);
      assert.ok(!raw.includes(instanceId));
      assert.ok(!raw.includes("private-"));
      assert.ok(!raw.includes("credentialFingerprint"));
      assert.strictEqual(saved[1]?.driver, driver);
      assert.strictEqual(saved[1]?.windowId, "weekly");
    }),
  );

  it.effect("drops the oldest readings before the file exceeds its byte cap", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      yield* TestClock.setTime(0);
      const dir = yield* fs.makeTempDirectoryScoped();
      const filePath = `${dir}/readings.ndjson`;
      const recorder = yield* makeUsageLimitRecorder({ filePath, maxBytes: 1600 });
      for (let hour = 0; hour < 30; hour++) {
        yield* TestClock.setTime(hour * HOUR);
        yield* recorder.append(instanceId, driver, reading(hour));
        assert.ok(Number((yield* fs.stat(filePath)).size) <= 1600);
      }
      const rows = readUsageLimitRecordings(yield* fs.readFileString(filePath));
      assert.ok(rows.length > 1);
      assert.ok(rows[0]!.usedPercent > 0);
      assert.strictEqual(rows.at(-1)?.usedPercent, 29);
      assert.deepStrictEqual(
        rows.map((row) => row.usedPercent),
        Array.from({ length: rows.length }, (_, index) => 30 - rows.length + index),
      );
    }),
  );

  it.effect("expires readings after 28 days, including on restart", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      yield* TestClock.setTime(0);
      const dir = yield* fs.makeTempDirectoryScoped();
      const filePath = `${dir}/readings.ndjson`;
      const recorder = yield* makeUsageLimitRecorder({ filePath });
      yield* recorder.append(instanceId, driver, reading(0));
      yield* TestClock.setTime(28 * 24 * HOUR + 1);
      yield* makeUsageLimitRecorder({ filePath });
      assert.deepStrictEqual(readUsageLimitRecordings(yield* fs.readFileString(filePath)), []);
    }),
  );

  it.effect("starts cleanly when the archive disappears between exists and open", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      yield* TestClock.setTime(0);
      const dir = yield* fs.makeTempDirectoryScoped();
      const filePath = `${dir}/readings.ndjson`;
      const racyFs = FileSystem.makeNoop({
        ...fs,
        exists: (target) => (target === filePath ? Effect.succeed(true) : fs.exists(target)),
      });
      const recorder = yield* makeUsageLimitRecorder({ filePath }).pipe(
        Effect.provideService(FileSystem.FileSystem, racyFs),
      );
      yield* recorder.append(instanceId, driver, reading(0));
      assert.strictEqual(readUsageLimitRecordings(yield* fs.readFileString(filePath)).length, 1);
    }),
  );

  it.effect(
    "ignores repeated snapshots and failed probes, but records unchanged fresh readings",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        yield* TestClock.setTime(0);
        const dir = yield* fs.makeTempDirectoryScoped();
        const filePath = `${dir}/readings.ndjson`;
        const recorder = yield* makeUsageLimitRecorder({ filePath });
        yield* recorder.append(instanceId, driver, reading(0));
        yield* recorder.append(instanceId, driver, reading(0));
        yield* recorder.append(instanceId, driver, {
          ...reading(1),
          unavailable: { reason: "probeFailed" },
        });
        yield* TestClock.setTime(HOUR);
        yield* recorder.append(instanceId, driver, { ...reading(1), windows: reading(0).windows });
        assert.strictEqual(readUsageLimitRecordings(yield* fs.readFileString(filePath)).length, 2);
      }),
  );

  it.effect("writes an unmoved counter again only every half hour, a moved one at once", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      yield* TestClock.setTime(0);
      const dir = yield* fs.makeTempDirectoryScoped();
      const filePath = `${dir}/readings.ndjson`;
      const recorder = yield* makeUsageLimitRecorder({ filePath });
      const at = (minute: number, usedPercent: number, resetShiftSeconds = 0) => ({
        ...reading(0),
        checkedAt: DateTime.formatIso(DateTime.makeUnsafe(minute * 60_000)),
        windows: [
          {
            ...reading(0).windows[0]!,
            usedPercent,
            resetsAt: DateTime.formatIso(
              DateTime.makeUnsafe(7 * 24 * HOUR + resetShiftSeconds * 1000),
            ),
          },
        ],
      });
      const saved = Effect.map(fs.readFileString(filePath), (raw) =>
        readUsageLimitRecordings(raw).map((row) => Date.parse(row.checkedAt) / 60_000),
      );
      yield* recorder.append(instanceId, driver, at(0, 4));
      for (const minute of [5, 10, 15, 20, 25]) {
        yield* TestClock.setTime(minute * 60_000);
        // Rolling resets move by seconds between checks; that is not a new period.
        yield* recorder.append(instanceId, driver, at(minute, 4, minute));
      }
      assert.deepStrictEqual(yield* saved, [0]);
      yield* TestClock.setTime(30 * 60_000);
      yield* recorder.append(instanceId, driver, at(30, 4));
      yield* TestClock.setTime(35 * 60_000);
      yield* recorder.append(instanceId, driver, at(35, 5));
      yield* TestClock.setTime(40 * 60_000);
      yield* recorder.append(instanceId, driver, at(40, 5, 3600));
      // A restart must not write the unmoved counter again either.
      const restarted = yield* makeUsageLimitRecorder({ filePath });
      yield* TestClock.setTime(45 * 60_000);
      yield* restarted.append(instanceId, driver, at(45, 5, 3600));
      assert.deepStrictEqual(yield* saved, [0, 30, 35, 40]);
    }),
  );

  it.effect("repairs an incomplete final append before the next reading", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      yield* TestClock.setTime(0);
      const dir = yield* fs.makeTempDirectoryScoped();
      const filePath = `${dir}/readings.ndjson`;
      const recorder = yield* makeUsageLimitRecorder({ filePath });
      yield* recorder.append(instanceId, driver, reading(0));
      yield* fs.writeFileString(filePath, '{"incomplete":', { flag: "a" });
      const restarted = yield* makeUsageLimitRecorder({ filePath });
      yield* TestClock.setTime(HOUR);
      yield* restarted.append(instanceId, driver, reading(1));
      assert.strictEqual(readUsageLimitRecordings(yield* fs.readFileString(filePath)).length, 2);
    }),
  );

  it.effect("keeps the next reading after the disk fills halfway through an append", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      yield* TestClock.setTime(0);
      const dir = yield* fs.makeTempDirectoryScoped();
      const filePath = `${dir}/readings.ndjson`;
      let full = false;
      const recorder = yield* makeUsageLimitRecorder({ filePath }).pipe(
        Effect.provideService(
          FileSystem.FileSystem,
          FileSystem.FileSystem.of({
            ...fs,
            writeFileString: (target, text, options) =>
              full && target === filePath && options?.flag === "a"
                ? fs.writeFileString(target, text.slice(0, 25), options).pipe(
                    Effect.andThen(
                      Effect.fail(
                        PlatformError.systemError({
                          _tag: "Unknown",
                          module: "FileSystem",
                          method: "writeFileString",
                          pathOrDescriptor: filePath,
                          description: "disk full",
                        }),
                      ),
                    ),
                  )
                : fs.writeFileString(target, text, options),
          }),
        ),
      );
      yield* recorder.append(instanceId, driver, reading(0));
      full = true;
      yield* recorder.append(instanceId, driver, reading(1));
      full = false;
      yield* recorder.append(instanceId, driver, reading(1));
      yield* recorder.append(instanceId, driver, reading(2));
      yield* makeUsageLimitRecorder({ filePath });
      const saved = readUsageLimitRecordings(yield* fs.readFileString(filePath));
      assert.deepStrictEqual(
        saved.map((row) => row.usedPercent),
        [0, 1, 2],
      );
    }),
  );

  it.effect("keeps the newest complete readings when a restart reduces the cap", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(0);
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped();
      const filePath = `${dir}/readings.ndjson`;
      const recorder = yield* makeUsageLimitRecorder({ filePath });
      for (let hour = 0; hour < 12; hour++)
        yield* recorder.append(instanceId, driver, reading(hour));
      yield* makeUsageLimitRecorder({ filePath, maxBytes: 1000 });
      const raw = yield* fs.readFileString(filePath);
      const rows = readUsageLimitRecordings(raw);
      assert.ok(Buffer.byteLength(raw) <= 1000);
      assert.ok(rows.length > 0);
      assert.ok(rows[0]!.usedPercent > 0);
      assert.strictEqual(rows.at(-1)?.usedPercent, 11);
    }),
  );

  it.effect("keeps a complete reading that starts exactly at the archive cutoff", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(0);
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped();
      const filePath = `${dir}/readings.ndjson`;
      const recorder = yield* makeUsageLimitRecorder({ filePath });
      for (const hour of [0, 1, 2]) yield* recorder.append(instanceId, driver, reading(hour));
      const all = yield* fs.readFileString(filePath);
      const newestTwo = all.slice(all.indexOf("\n") + 1);
      yield* makeUsageLimitRecorder({ filePath, maxBytes: Buffer.byteLength(newestTwo) });
      const kept = readUsageLimitRecordings(yield* fs.readFileString(filePath));
      assert.deepStrictEqual(
        kept.map((row) => row.usedPercent),
        [1, 2],
      );
    }),
  );

  it.effect("drops oldest by reading time when concurrent sources arrive out of order", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(0);
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped();
      const filePath = `${dir}/readings.ndjson`;
      const recorder = yield* makeUsageLimitRecorder({ filePath, maxBytes: 700 });
      for (const hour of [8, 9, 10, 0]) yield* recorder.append(instanceId, driver, reading(hour));
      const rows = readUsageLimitRecordings(yield* fs.readFileString(filePath));
      assert.ok(rows.length > 0);
      assert.ok(rows.every((row) => row.usedPercent >= 8));
      yield* recorder.append(instanceId, driver, {
        ...reading(11),
        credentialFingerprint: "different-private-account",
      });
      const changed = readUsageLimitRecordings(yield* fs.readFileString(filePath));
      assert.notStrictEqual(changed.at(-1)?.instanceId, rows.at(-1)?.instanceId);
    }),
  );
});

it.layer(NodeServices.layer)("weekly comparisons", (it) => {
  it.effect(
    "uses only a nearby earlier reading for the same account and reset, also after restart",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const dir = yield* fs.makeTempDirectoryScoped();
        const filePath = `${dir}/readings.ndjson`;
        const week = 168;
        yield* TestClock.setTime(41 * HOUR);
        const first = yield* makeUsageLimitRecorder({ filePath });
        yield* first.append(instanceId, driver, reading(41));
        yield* first.append(instanceId, driver, reading(41.3));
        yield* TestClock.setTime((week + 41.2) * HOUR);
        const restarted = yield* makeUsageLimitRecorder({ filePath });
        const now = (at: number, reset = 2 * week) => ({
          ...reading(week + at),
          windows: [
            {
              ...reading(0).windows[0]!,
              usedPercent: 54,
              resetsAt: DateTime.formatIso(DateTime.makeUnsafe(reset * HOUR)),
            },
          ],
        });
        for (const recorder of [first, restarted]) {
          const compare = (limits: ServerProviderUsageLimits = now(41.2), id = instanceId) =>
            recorder.compareWeek(id, driver, limits).windows[0]?.lastWeekUsedPercent;
          assert.equal(compare(), 41);
          assert.equal(compare(now(40.9)), undefined);
          assert.equal(compare(now(41.9)), undefined);
          assert.equal(compare(now(41.2, 2 * week - 1)), undefined);
          assert.equal(compare({ ...now(41.2), credentialFingerprint: "different" }), undefined);
          assert.equal(compare(now(41.2), ProviderInstanceId.make("other")), undefined);
          assert.equal(compare({ ...now(41.2), refreshing: true }), undefined);
          assert.equal(
            compare({
              ...now(41.2),
              windows: [{ ...now(41.2).windows[0]!, restartedAt: reading(200).checkedAt }],
            }),
            undefined,
          );
          assert.equal(
            compare({
              ...now(41.2),
              windows: [{ ...now(41.2).windows[0]!, windowDurationMins: 300 }],
            }),
            undefined,
          );
        }
      }),
  );

  it.effect("keeps sign-ins separate when the plan has no credential fingerprint", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const filePath = `${yield* fs.makeTempDirectoryScoped()}/readings.ndjson`;
      yield* TestClock.setTime(0);
      const recorder = yield* makeUsageLimitRecorder({ filePath });
      const limits = { ...reading(0), credentialFingerprint: undefined };
      const next = {
        ...limits,
        checkedAt: DateTime.formatIso(DateTime.makeUnsafe(168 * HOUR)),
        windows: [
          { ...limits.windows[0]!, resetsAt: DateTime.formatIso(DateTime.makeUnsafe(336 * HOUR)) },
        ],
      };
      const auth = { status: "authenticated" as const, email: "atlas@example.test" };
      yield* recorder.append(instanceId, driver, limits, auth);
      assert.equal(
        recorder.compareWeek(instanceId, driver, next, auth).windows[0]?.lastWeekUsedPercent,
        0,
      );
      assert.equal(
        recorder.compareWeek(instanceId, driver, next, { ...auth, workspaceId: "another" })
          .windows[0]?.lastWeekUsedPercent,
        undefined,
      );
      assert.equal(
        recorder.compareWeek(instanceId, driver, next).windows[0]?.lastWeekUsedPercent,
        undefined,
      );
      assert.notInclude(yield* fs.readFileString(filePath), "atlas@example.test");
    }),
  );

  it.effect("compares every weekly window on an account, not only the first", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const filePath = `${yield* fs.makeTempDirectoryScoped()}/readings.ndjson`;
      const week = 168;
      yield* TestClock.setTime(40 * HOUR);
      const recorder = yield* makeUsageLimitRecorder({ filePath });
      const lastWeek: ServerProviderUsageLimits = {
        checkedAt: DateTime.formatIso(DateTime.makeUnsafe(40 * HOUR)),
        credentialFingerprint: "claude-account",
        windows: [
          {
            id: "seven_day",
            label: "All models",
            kind: "weekly",
            usedPercent: 32,
            resetsAt: DateTime.formatIso(DateTime.makeUnsafe(week * HOUR)),
          },
          {
            id: "seven_day_sonnet",
            label: "Sonnet",
            kind: "weekly",
            usedPercent: 18,
            resetsAt: DateTime.formatIso(DateTime.makeUnsafe(week * HOUR)),
          },
        ],
      };
      yield* recorder.append(instanceId, driver, lastWeek);
      yield* TestClock.setTime((week + 40.1) * HOUR);
      const thisWeek: ServerProviderUsageLimits = {
        checkedAt: DateTime.formatIso(DateTime.makeUnsafe((week + 40.1) * HOUR)),
        credentialFingerprint: "claude-account",
        windows: [
          {
            ...lastWeek.windows[0]!,
            usedPercent: 45,
            resetsAt: DateTime.formatIso(DateTime.makeUnsafe(2 * week * HOUR)),
          },
          {
            ...lastWeek.windows[1]!,
            usedPercent: 25,
            resetsAt: DateTime.formatIso(DateTime.makeUnsafe(2 * week * HOUR)),
          },
        ],
      };
      const compared = recorder.compareWeek(instanceId, driver, thisWeek);
      assert.strictEqual(compared.windows[0]?.lastWeekUsedPercent, 32);
      assert.strictEqual(compared.windows[1]?.lastWeekUsedPercent, 18);
    }),
  );

  it.effect("still compares with readings saved before the plan was part of the series", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const filePath = `${yield* fs.makeTempDirectoryScoped()}/readings.ndjson`;
      const week = 168;
      const auth = { status: "authenticated" as const, type: "chatgpt", label: "Plan" };
      const at = (hour: number, usedPercent: number, resetHour: number) => ({
        checkedAt: DateTime.formatIso(DateTime.makeUnsafe(hour * HOUR)),
        credentialFingerprint: "same-token-fingerprint",
        windows: [
          {
            ...reading(0).windows[0]!,
            usedPercent,
            resetsAt: DateTime.formatIso(DateTime.makeUnsafe(resetHour * HOUR)),
          },
        ],
      });
      yield* TestClock.setTime(10 * HOUR);
      const older = yield* makeUsageLimitRecorder({ filePath });
      // The build before this one named a series by its credential alone.
      yield* older.append(instanceId, driver, at(10, 25, week));
      yield* TestClock.setTime((week + 10.1) * HOUR);
      const recorder = yield* makeUsageLimitRecorder({ filePath });
      const lastWeek = (now: ServerProviderUsageLimits) =>
        recorder.compareWeek(instanceId, driver, now, auth).windows[0]?.lastWeekUsedPercent;
      assert.strictEqual(lastWeek(at(week + 10.1, 5, 2 * week)), 25);
      yield* recorder.append(instanceId, driver, at(week + 10.1, 5, 2 * week), auth);
      yield* TestClock.setTime((week + 10.2) * HOUR);
      assert.strictEqual(lastWeek(at(week + 10.2, 6, 2 * week)), 25);
    }),
  );
  it.effect("does not compare across a plan size change, workspace switch, or budget change", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const filePath = `${yield* fs.makeTempDirectoryScoped()}/readings.ndjson`;
      const week = 168;
      yield* TestClock.setTime(10 * HOUR);
      const recorder = yield* makeUsageLimitRecorder({ filePath });
      const plusAuth = {
        status: "authenticated" as const,
        email: "atlas@example.test",
        type: "chatgpt",
        workspaceId: "ws-1",
        label: "ChatGPT Plus Subscription",
      };
      const base = (hour: number, resetHour: number, amount = 20): ServerProviderUsageLimits => ({
        checkedAt: DateTime.formatIso(DateTime.makeUnsafe(hour * HOUR)),
        credentialFingerprint: "same-token-fingerprint",
        windows: [
          {
            ...reading(0).windows[0]!,
            usedPercent: 25,
            resetsAt: DateTime.formatIso(DateTime.makeUnsafe(resetHour * HOUR)),
            includedBudget: { amount, currency: "USD" },
          },
        ],
      });
      yield* recorder.append(instanceId, driver, base(10, week, 20), plusAuth);
      yield* TestClock.setTime((week + 10.1) * HOUR);
      const next = base(week + 10.1, 2 * week, 20);
      assert.strictEqual(
        recorder.compareWeek(instanceId, driver, next, plusAuth).windows[0]?.lastWeekUsedPercent,
        25,
      );
      // Upgraded plan on the same login/fingerprint must not compare against the smaller plan.
      assert.strictEqual(
        recorder.compareWeek(instanceId, driver, next, {
          ...plusAuth,
          label: "ChatGPT Pro 20x Subscription",
        }).windows[0]?.lastWeekUsedPercent,
        undefined,
      );
      // Switched workspace on the same fingerprint must not compare.
      assert.strictEqual(
        recorder.compareWeek(instanceId, driver, next, {
          ...plusAuth,
          workspaceId: "ws-2",
        }).windows[0]?.lastWeekUsedPercent,
        undefined,
      );
      // Changed included budget on the same plan must not compare.
      assert.strictEqual(
        recorder.compareWeek(instanceId, driver, base(week + 10.1, 2 * week, 200), plusAuth)
          .windows[0]?.lastWeekUsedPercent,
        undefined,
      );
      // Plan label change without credentialFingerprint also starts a separate series.
      const noFp = { ...base(10, week, 20), credentialFingerprint: undefined };
      const noFpNext = { ...next, credentialFingerprint: undefined };
      yield* recorder.append(instanceId, driver, noFp, plusAuth);
      assert.strictEqual(
        recorder.compareWeek(instanceId, driver, noFpNext, {
          ...plusAuth,
          label: "ChatGPT Pro 20x Subscription",
        }).windows[0]?.lastWeekUsedPercent,
        undefined,
      );
    }),
  );

  it.effect(
    "refuses comparison when either week dropped mid-period (early reset or plan resize), even without restartedAt",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const dir = yield* fs.makeTempDirectoryScoped();
        const week = 168;
        const snap = (hour: number, usedPercent: number, resetHour: number) => ({
          checkedAt: DateTime.formatIso(DateTime.makeUnsafe(hour * HOUR)),
          credentialFingerprint: "account-reset-check",
          windows: [
            {
              ...reading(0).windows[0]!,
              usedPercent,
              resetsAt: DateTime.formatIso(DateTime.makeUnsafe(resetHour * HOUR)),
            },
          ],
        });

        // Case 1: Last week had a mid-week drop (e.g. banked reset or plan grew) without restartedAt.
        const file1 = `${dir}/last-week-drop.ndjson`;
        yield* TestClock.setTime(20 * HOUR);
        const rec1 = yield* makeUsageLimitRecorder({ filePath: file1 });
        yield* rec1.append(instanceId, driver, snap(20, 60, week));
        yield* TestClock.setTime(21 * HOUR);
        yield* rec1.append(instanceId, driver, snap(21, 10, week));
        yield* TestClock.setTime(40 * HOUR);
        yield* rec1.append(instanceId, driver, snap(40, 70, week));
        yield* TestClock.setTime((week + 40.1) * HOUR);
        assert.strictEqual(
          rec1.compareWeek(instanceId, driver, snap(week + 40.1, 50, 2 * week)).windows[0]
            ?.lastWeekUsedPercent,
          undefined,
        );

        // Case 2: This week had a mid-week drop (e.g. plan grew so restartedAt was not set).
        const file2 = `${dir}/this-week-drop.ndjson`;
        yield* TestClock.setTime(40 * HOUR);
        const rec2 = yield* makeUsageLimitRecorder({ filePath: file2 });
        yield* rec2.append(instanceId, driver, snap(40, 35, week));
        yield* TestClock.setTime((week + 20) * HOUR);
        yield* rec2.append(instanceId, driver, snap(week + 20, 60, 2 * week));
        yield* TestClock.setTime((week + 21) * HOUR);
        yield* rec2.append(instanceId, driver, snap(week + 21, 15, 2 * week));
        yield* TestClock.setTime((week + 40.1) * HOUR);
        assert.strictEqual(
          rec2.compareWeek(instanceId, driver, snap(week + 40.1, 40, 2 * week)).windows[0]
            ?.lastWeekUsedPercent,
          undefined,
        );

        // Case 3: A transient zero bounce that reverted within 15 minutes does NOT hide comparison.
        const file3 = `${dir}/transient-bounce.ndjson`;
        yield* TestClock.setTime(20 * HOUR);
        const rec3 = yield* makeUsageLimitRecorder({ filePath: file3 });
        yield* rec3.append(instanceId, driver, snap(20, 50, week));
        yield* TestClock.setTime(20 * HOUR + 5 * 60_000);
        yield* rec3.append(instanceId, driver, snap(20 + 5 / 60, 0, week));
        yield* TestClock.setTime(20 * HOUR + 10 * 60_000);
        yield* rec3.append(instanceId, driver, snap(20 + 10 / 60, 51, week));
        yield* TestClock.setTime(40 * HOUR);
        yield* rec3.append(instanceId, driver, snap(40, 62, week));
        yield* TestClock.setTime((week + 40.1) * HOUR);
        assert.strictEqual(
          rec3.compareWeek(instanceId, driver, snap(week + 40.1, 55, 2 * week)).windows[0]
            ?.lastWeekUsedPercent,
          62,
        );
      }),
  );

  it.effect("picks the latest reading at or before target even when disk rows are unsorted", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const filePath = `${yield* fs.makeTempDirectoryScoped()}/unsorted.ndjson`;
      const week = 168;
      yield* TestClock.setTime(40 * HOUR);
      const first = yield* makeUsageLimitRecorder({ filePath });
      yield* first.append(instanceId, driver, reading(39));
      yield* first.append(instanceId, driver, reading(40));
      // Swap the two lines on disk to simulate out-of-order archive rows.
      const lines = (yield* fs.readFileString(filePath)).trim().split("\n");
      yield* fs.writeFileString(filePath, `${lines[1]}\n${lines[0]}\n`);
      yield* TestClock.setTime((week + 40.1) * HOUR);
      const restarted = yield* makeUsageLimitRecorder({ filePath });
      const now = {
        ...reading(week + 40.1),
        windows: [
          {
            ...reading(0).windows[0]!,
            usedPercent: 55,
            resetsAt: DateTime.formatIso(DateTime.makeUnsafe(2 * week * HOUR)),
          },
        ],
      };
      assert.strictEqual(
        restarted.compareWeek(instanceId, driver, now).windows[0]?.lastWeekUsedPercent,
        40,
      );
    }),
  );
});
