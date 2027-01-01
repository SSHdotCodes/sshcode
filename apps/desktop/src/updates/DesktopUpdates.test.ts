import { assert, describe, it } from "@effect/vitest";
import { DESKTOP_UPDATE_RESTART_MARKER_FILE } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as References from "effect/References";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as ElectronReleaseUpdater from "../electron/ElectronReleaseUpdater.ts";
import * as ElectronUpdater from "../electron/ElectronUpdater.ts";
import * as DesktopAppSettings from "../settings/DesktopAppSettings.ts";
import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as DesktopState from "../app/DesktopState.ts";
import * as DesktopUpdates from "./DesktopUpdates.ts";
import { createReleaseDmgUpdater, ReleaseUpdateError } from "./ReleaseDmgUpdater.ts";
import { flushCallbacks, makeHarness } from "./updatesTestHarness.ts";

describe("DesktopUpdates", () => {
  it("preserves complete causes for update poller and event failures", () => {
    const cause = Cause.combine(
      Cause.fail(new Error("updater failed")),
      Cause.die(new Error("updater defect")),
    );
    const pollerError = new DesktopUpdates.DesktopUpdatePollerError({
      poller: "startup",
      cause,
    });
    const eventError = new DesktopUpdates.DesktopUpdateEventHandlingError({
      event: "download-progress",
      cause,
    });
    const reportedError = new DesktopUpdates.DesktopUpdaterReportedError({
      operation: "download",
      cause,
    });
    const unexpectedActionError = new DesktopUpdates.DesktopUpdateUnexpectedActionError({
      action: "install",
      cause,
    });

    assert.strictEqual(pollerError.cause, cause);
    assert.equal(pollerError.poller, "startup");
    assert.equal(pollerError.message, "Desktop update startup poller failed.");
    assert.strictEqual(eventError.cause, cause);
    assert.equal(eventError.event, "download-progress");
    assert.equal(eventError.message, "Failed to handle desktop update download-progress event.");
    assert.strictEqual(reportedError.cause, cause);
    assert.equal(reportedError.operation, "download");
    assert.equal(reportedError.message, "Desktop updater download operation reported an error.");
    assert.strictEqual(unexpectedActionError.cause, cause);
    assert.equal(unexpectedActionError.action, "install");
    assert.equal(unexpectedActionError.message, "The update could not be installed. Try again.");
  });

  it.effect("configures the updater and runs startup checks on the test clock", () => {
    const harness = makeHarness();

    return Effect.gen(function* () {
      yield* Effect.scoped(
        Effect.gen(function* () {
          const updates = yield* DesktopUpdates.DesktopUpdates;
          yield* updates.configure;

          const state = yield* updates.getState;
          assert.equal(state.enabled, true);
          assert.equal(state.status, "idle");
          assert.deepEqual(harness.feedUrls(), [
            { provider: "generic", url: "http://localhost:4141" },
          ]);
          assert.equal(harness.listenerCount(), 6);
          assert.equal(harness.checkCount(), 0);

          yield* TestClock.adjust(Duration.millis(15_000));
          assert.equal(harness.checkCount(), 1);
        }),
      );

      assert.equal(harness.listenerCount(), 0);
    }).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
  });

  it.effect("keeps checking after a check that broke, as when a window is just closing", () => {
    let checks = 0;
    const harness = makeHarness({
      checkForUpdates: Effect.suspend(() =>
        ++checks === 2 ? Effect.die(new Error("Object has been destroyed")) : Effect.void,
      ),
    });
    return Effect.gen(function* () {
      const updates = yield* DesktopUpdates.DesktopUpdates;
      yield* updates.configure;
      yield* TestClock.adjust("5 minutes");
      assert.equal(checks, 2);
      yield* TestClock.adjust("4 minutes");
      assert.equal(checks, 3);
    }).pipe(Effect.scoped, Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
  });

  it.effect("updates Linux .deb installs and leaves other non-AppImage installs off", () =>
    Effect.gen(function* () {
      const linuxState = (packageType: string | undefined) =>
        Effect.scoped(
          Effect.gen(function* () {
            const updates = yield* DesktopUpdates.DesktopUpdates;
            yield* updates.configure;
            return yield* updates.getState;
          }),
        ).pipe(Effect.provide(makeHarness({ platform: "linux", packageType }).layer));

      const deb = yield* linuxState("deb\n");
      assert.equal(deb.status, "idle");

      const unmarked = yield* linuxState(undefined);
      assert.equal(unmarked.status, "disabled");
    }),
  );

  it.effect("never offers a .deb update to a repackaged copy outside dpkg", () =>
    Effect.gen(function* () {
      for (const dpkgSearchFinds of [false, true]) {
        const harness = makeHarness({
          platform: "linux",
          packageType: "deb",
          debFiles: "/opt/Another/t3code\n",
          dpkgSearchFinds,
        });
        const state = yield* Effect.gen(function* () {
          const updates = yield* DesktopUpdates.DesktopUpdates;
          yield* updates.configure;
          return yield* updates.getState;
        }).pipe(Effect.provide(harness.layer), Effect.scoped);
        assert.equal(state.status, dpkgSearchFinds ? "idle" : "disabled");
      }
    }),
  );

  it.effect("subscribe delivers the latest state plus subsequent changes", () => {
    const harness = makeHarness();

    return Effect.scoped(
      Effect.gen(function* () {
        const updates = yield* DesktopUpdates.DesktopUpdates;
        yield* updates.configure;

        const { latest, changes } = yield* updates.subscribe;
        assert.equal(latest.status, "idle");

        const nextState = yield* Stream.runHead(changes).pipe(Effect.forkChild);
        yield* flushCallbacks;
        harness.emit("update-available", { version: "1.2.4" });
        yield* flushCallbacks;

        const observed = yield* Fiber.join(nextState);
        assert.equal(Option.getOrThrow(observed).status, "available");
        assert.equal(Option.getOrThrow(observed).availableVersion, "1.2.4");
      }),
    ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
  });

  it.effect("updates and broadcasts state from updater events", () => {
    const harness = makeHarness();

    return Effect.scoped(
      Effect.gen(function* () {
        const updates = yield* DesktopUpdates.DesktopUpdates;
        yield* updates.configure;

        harness.emit("update-available", { version: "1.2.4" });
        yield* flushCallbacks;

        const state = yield* updates.getState;
        assert.equal(state.status, "available");
        assert.equal(state.availableVersion, "1.2.4");
        assert.isNotNull(state.checkedAt);
        assert.equal(harness.sentStates.at(-1)?.status, "available");
      }),
    ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
  });

  it.effect("enables nightly full changelog release notes and broadcasts summaries", () => {
    const harness = makeHarness();

    return Effect.scoped(
      Effect.gen(function* () {
        const updates = yield* DesktopUpdates.DesktopUpdates;
        yield* updates.configure;

        yield* updates.setChannel("nightly");
        assert.equal(harness.fullChangelog(), true);

        harness.emit("update-available", {
          version: "1.2.4-nightly.20260709.766",
          releaseNotes: [
            {
              version: "1.2.4-nightly.20260709.766",
              note: `<h2>What's Changed</h2><ul><li>feat(client): persist offline environment data by <a>@juliusmarminge</a> in <a>#3795</a></li></ul><h2>Full Changelog</h2>`,
            },
            {
              version: "1.2.4-nightly.20260709.765",
              note: "- [codex] Upgrade Clerk stack by @juliusmarminge in #3821",
            },
            { version: "1.2.4-nightly.20260709.764", note: "- Change 764" },
            { version: "1.2.4-nightly.20260709.763", note: "- Change 763" },
            { version: "1.2.4-nightly.20260709.762", note: "- Change 762" },
            { version: "1.2.4-nightly.20260709.761", note: "- Change 761" },
            { version: "1.2.4-nightly.20260709.760", note: "- Change 760" },
          ],
        });
        yield* flushCallbacks;

        const state = yield* updates.getState;
        assert.equal(state.status, "available");
        assert.deepEqual(state.releaseNotes, [
          {
            version: "1.2.4-nightly.20260709.766",
            items: ["feat(client): persist offline environment data by @juliusmarminge in #3795"],
            totalItems: 1,
          },
          {
            version: "1.2.4-nightly.20260709.765",
            items: ["[codex] Upgrade Clerk stack by @juliusmarminge in #3821"],
            totalItems: 1,
          },
          { version: "1.2.4-nightly.20260709.764", items: ["Change 764"], totalItems: 1 },
          { version: "1.2.4-nightly.20260709.763", items: ["Change 763"], totalItems: 1 },
          { version: "1.2.4-nightly.20260709.762", items: ["Change 762"], totalItems: 1 },
          { version: "1.2.4-nightly.20260709.761", items: ["Change 761"], totalItems: 1 },
        ]);
        assert.equal(state.omittedReleaseCount, 1);
        assert.deepEqual(harness.sentStates.at(-1)?.releaseNotes, state.releaseNotes);
        assert.equal(harness.sentStates.at(-1)?.omittedReleaseCount, 1);
      }),
    ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
  });

  it.effect("checks for newer releases after an update has been downloaded", () => {
    const harness = makeHarness();

    return Effect.scoped(
      Effect.gen(function* () {
        const updates = yield* DesktopUpdates.DesktopUpdates;
        yield* updates.configure;

        harness.emit("update-available", {
          version: "1.2.4",
          releaseNotes: "## What's changed\n- fix: queued update",
        });
        yield* flushCallbacks;
        harness.emit("update-downloaded", { version: "1.2.4" });
        yield* flushCallbacks;

        const result = yield* updates.check("poll");
        assert.isTrue(result.checked);

        harness.emit("update-available", { version: "1.2.4" });
        yield* flushCallbacks;

        const unchangedState = yield* updates.getState;
        assert.equal(unchangedState.status, "downloaded");
        assert.equal(unchangedState.downloadedVersion, "1.2.4");
        assert.deepEqual(unchangedState.releaseNotes, [
          { version: "1.2.4", items: ["fix: queued update"], totalItems: 1 },
        ]);
        assert.equal(unchangedState.omittedReleaseCount, 0);

        const nextResult = yield* updates.check("poll");
        assert.isTrue(nextResult.checked);

        harness.emit("update-available", { version: "1.2.5" });
        yield* flushCallbacks;

        const state = yield* updates.getState;
        assert.equal(state.status, "available");
        assert.equal(state.availableVersion, "1.2.5");
        assert.isNull(state.downloadedVersion);
      }),
    ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
  });

  it.effect("preserves a queued installer when the feed has no update", () => {
    const harness = makeHarness();

    return Effect.scoped(
      Effect.gen(function* () {
        const updates = yield* DesktopUpdates.DesktopUpdates;
        yield* updates.configure;

        harness.emit("update-available", {
          version: "1.2.4",
          releaseNotes: "## What's changed\n- fix: queued update",
        });
        yield* flushCallbacks;
        harness.emit("update-downloaded", { version: "1.2.4" });
        yield* flushCallbacks;

        yield* updates.check("poll");
        harness.emit("update-not-available");
        yield* flushCallbacks;

        const state = yield* updates.getState;
        assert.equal(state.status, "downloaded");
        assert.equal(state.availableVersion, "1.2.4");
        assert.equal(state.downloadedVersion, "1.2.4");
        assert.deepEqual(state.releaseNotes, [
          { version: "1.2.4", items: ["fix: queued update"], totalItems: 1 },
        ]);
        assert.equal(state.omittedReleaseCount, 0);
        assert.equal(state.downloadPercent, 100);
      }),
    ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
  });

  it.effect("preserves a queued installer when the feed offers another channel", () => {
    const harness = makeHarness();

    return Effect.scoped(
      Effect.gen(function* () {
        const updates = yield* DesktopUpdates.DesktopUpdates;
        yield* updates.configure;

        harness.emit("update-available", {
          version: "1.2.4",
          releaseNotes: "## What's changed\n- fix: queued update",
        });
        yield* flushCallbacks;
        harness.emit("update-downloaded", { version: "1.2.4" });
        yield* flushCallbacks;

        yield* updates.check("poll");
        harness.emit("update-available", { version: "1.2.5-nightly.20260710.1" });
        yield* flushCallbacks;

        const state = yield* updates.getState;
        assert.equal(state.status, "downloaded");
        assert.equal(state.availableVersion, "1.2.4");
        assert.equal(state.downloadedVersion, "1.2.4");
        assert.deepEqual(state.releaseNotes, [
          { version: "1.2.4", items: ["fix: queued update"], totalItems: 1 },
        ]);
        assert.equal(state.omittedReleaseCount, 0);
        assert.equal(state.downloadPercent, 100);
      }),
    ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
  });

  it.effect(
    "rejects install while a refresh check is in progress and releases the reservation",
    () =>
      Effect.gen(function* () {
        const checkStarted = yield* Deferred.make<void>();
        const releaseCheck = yield* Deferred.make<void>();
        const harness = makeHarness({
          checkForUpdates: Deferred.succeed(checkStarted, undefined).pipe(
            Effect.andThen(Deferred.await(releaseCheck)),
          ),
        });

        yield* Effect.scoped(
          Effect.gen(function* () {
            const updates = yield* DesktopUpdates.DesktopUpdates;
            yield* updates.configure;
            harness.emit("update-downloaded", { version: "1.2.4" });
            yield* flushCallbacks;

            const checkFiber = yield* updates.check("manual").pipe(Effect.forkScoped);
            yield* Deferred.await(checkStarted);

            const installResult = yield* updates.install;
            assert.isFalse(installResult.accepted);

            yield* Deferred.succeed(releaseCheck, undefined);
            const checkResult = yield* Fiber.join(checkFiber);
            assert.isTrue(checkResult.checked);

            const followUpCheck = yield* updates.check("manual");
            assert.isTrue(followUpCheck.checked);
            assert.equal(harness.checkCount(), 2);
          }),
        ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
      }),
  );

  it.effect("rejects refresh checks while install is in progress", () =>
    Effect.gen(function* () {
      const installStarted = yield* Deferred.make<void>();
      const releaseInstall = yield* Deferred.make<void>();
      const harness = makeHarness({
        stopBackend: Deferred.succeed(installStarted, undefined).pipe(
          Effect.andThen(Deferred.await(releaseInstall)),
        ),
      });

      yield* Effect.scoped(
        Effect.gen(function* () {
          const updates = yield* DesktopUpdates.DesktopUpdates;
          yield* updates.configure;
          harness.emit("update-downloaded", { version: "1.2.4" });
          yield* flushCallbacks;

          const installFiber = yield* updates.install.pipe(Effect.forkScoped);
          yield* Deferred.await(installStarted);

          const checkResult = yield* updates.check("manual");
          assert.isFalse(checkResult.checked);
          assert.equal(harness.checkCount(), 0);

          yield* Deferred.succeed(releaseInstall, undefined);
          const installResult = yield* Fiber.join(installFiber);
          assert.isTrue(installResult.accepted);
        }),
      ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
    }),
  );

  it.effect("keeps raw updater event failures out of update state", () => {
    const harness = makeHarness();
    const cause = new Error(
      "request failed for https://user:secret@example.com/update?token=secret",
    );

    return Effect.scoped(
      Effect.gen(function* () {
        const updates = yield* DesktopUpdates.DesktopUpdates;
        yield* updates.configure;

        harness.emit("error", cause);
        yield* flushCallbacks;

        const state = yield* updates.getState;
        assert.equal(state.status, "error");
        assert.equal(state.message, "Desktop updater background operation reported an error.");
        assert.notInclude(state.message ?? "", "secret");
      }),
    ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
  });

  it.effect("preserves a queued installer after a background updater error", () => {
    const harness = makeHarness();

    return Effect.scoped(
      Effect.gen(function* () {
        const updates = yield* DesktopUpdates.DesktopUpdates;
        yield* updates.configure;
        harness.emit("update-downloaded", { version: "1.2.4" });
        yield* flushCallbacks;

        harness.emit("error", new Error("background updater failure"));
        yield* flushCallbacks;

        const state = yield* updates.getState;
        assert.equal(state.status, "error");
        assert.equal(state.downloadedVersion, "1.2.4");
        assert.isNull(state.errorContext);

        const result = yield* updates.install;
        assert.isTrue(result.accepted);
      }),
    ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
  });

  it.effect("logs the redacted cause of a rejected update check", () => {
    const cause = Object.assign(
      new Error("request failed for https://user:secret@example.com/update?token=secret"),
      { code: "ERR_UPDATER_LATEST_VERSION_NOT_FOUND" },
    );
    const updaterError = new ElectronUpdater.ElectronUpdaterCheckForUpdatesError({
      channel: null,
      cause,
    });
    const harness = makeHarness({ checkForUpdates: Effect.fail(updaterError) });
    const loggedAnnotations: Array<Record<string, unknown>> = [];
    const logger = Logger.make(({ fiber }) => {
      const annotations = fiber.getRef(References.CurrentLogAnnotations);
      if (annotations.errorTag === "ElectronUpdaterCheckForUpdatesError") {
        loggedAnnotations.push(annotations);
      }
    });

    return Effect.scoped(
      Effect.gen(function* () {
        const updates = yield* DesktopUpdates.DesktopUpdates;
        yield* updates.configure;

        yield* updates.check("manual");

        const state = yield* updates.getState;
        const loggedAnnotation = loggedAnnotations.at(-1);
        assert.isDefined(loggedAnnotation);
        assert.equal(loggedAnnotation.errorTag, "ElectronUpdaterCheckForUpdatesError");
        assert.isNull(loggedAnnotation.channel);
        assert.equal(
          loggedAnnotation.cause,
          "Error [ERR_UPDATER_LATEST_VERSION_NOT_FOUND]: request failed for [redacted URL]",
        );
        assert.notProperty(loggedAnnotation, "error");
        assert.notInclude(Object.values(loggedAnnotation).map(String).join(" "), "secret");
        assert.equal(
          state.message,
          "SSHCode could not look for updates. Check the connection, then try again.",
        );
        assert.notInclude(state.message ?? "", "secret");
      }),
    ).pipe(
      Effect.provide(
        Layer.mergeAll(
          TestClock.layer(),
          harness.layer,
          Logger.layer([logger], { mergeWithExisting: false }),
        ),
      ),
    );
  });

  it.effect("logs the redacted cause of an updater error event", () => {
    const harness = makeHarness();
    const cause = Object.assign(new Error("404 Not Found\nHeaders: authorization=secret"), {
      code: "ERR_UPDATER_CHANNEL_FILE_NOT_FOUND",
    });
    const loggedAnnotations: Array<Record<string, unknown>> = [];
    const logger = Logger.make(({ fiber }) => {
      const annotations = fiber.getRef(References.CurrentLogAnnotations);
      if (annotations.errorTag === "DesktopUpdaterReportedError") {
        loggedAnnotations.push(annotations);
      }
    });

    return Effect.scoped(
      Effect.gen(function* () {
        const updates = yield* DesktopUpdates.DesktopUpdates;
        yield* updates.configure;

        harness.emit("error", cause);
        yield* flushCallbacks;

        const loggedAnnotation = loggedAnnotations.at(-1);
        assert.isDefined(loggedAnnotation);
        assert.equal(loggedAnnotation.operation, "background");
        assert.equal(
          loggedAnnotation.cause,
          "Error [ERR_UPDATER_CHANNEL_FILE_NOT_FOUND]: 404 Not Found",
        );
        assert.notInclude(JSON.stringify(loggedAnnotations), "secret");
        const state = yield* updates.getState;
        assert.equal(state.message, "Desktop updater background operation reported an error.");
      }),
    ).pipe(
      Effect.provide(
        Layer.mergeAll(
          TestClock.layer(),
          harness.layer,
          Logger.layer([logger], { mergeWithExisting: false }),
        ),
      ),
    );
  });

  it.effect("allows another check after an unreadable download result", () => {
    const harness = makeHarness();
    return Effect.scoped(
      Effect.gen(function* () {
        const updates = yield* DesktopUpdates.DesktopUpdates;
        yield* updates.configure;
        harness.emit("update-available", { version: "1.2.4" });
        yield* flushCallbacks;
        assert.isTrue((yield* updates.download).accepted);
        harness.emit("update-downloaded", {});
        yield* flushCallbacks;

        const state = yield* updates.getState;
        assert.equal(state.errorContext, "download");
        assert.isTrue(state.canRetry);
        assert.isTrue((yield* updates.check("manual")).checked);

        harness.emit("update-downloaded", { version: "1.2.4" });
        yield* flushCallbacks;
        harness.emit("update-downloaded", {});
        yield* flushCallbacks;
        assert.equal((yield* updates.getState).status, "downloaded");
      }),
    ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
  });

  it.effect("recovers download state after an unexpected setup failure", () => {
    let disableDifferentialCalls = 0;
    const harness = makeHarness({
      setDisableDifferentialDownload: Effect.suspend(() => {
        disableDifferentialCalls += 1;
        return disableDifferentialCalls === 1
          ? Effect.void
          : Effect.die(new Error("download setup failed"));
      }),
    });

    return Effect.scoped(
      Effect.gen(function* () {
        const updates = yield* DesktopUpdates.DesktopUpdates;
        yield* updates.configure;
        harness.emit("update-available", { version: "1.2.4" });
        yield* flushCallbacks;

        const result = yield* updates.download;
        assert.isTrue(result.accepted);
        assert.isFalse(result.completed);

        const failedState = yield* updates.getState;
        assert.equal(failedState.status, "available");
        assert.equal(failedState.errorContext, "download");
        assert.equal(failedState.message, "The update could not be downloaded. Try again.");

        const changedState = yield* updates.setChannel("nightly");
        assert.equal(changedState.channel, "nightly");
      }),
    ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
  });

  it.effect("restores download state and permits retry after interruption", () =>
    Effect.gen(function* () {
      const actionStarted = yield* Deferred.make<void>();
      let disableDifferentialCalls = 0;
      const harness = makeHarness({
        setDisableDifferentialDownload: Effect.suspend(() => {
          disableDifferentialCalls += 1;
          if (disableDifferentialCalls === 1) {
            return Effect.void;
          }
          if (disableDifferentialCalls === 2) {
            return Deferred.succeed(actionStarted, undefined).pipe(Effect.andThen(Effect.never));
          }
          return Effect.void;
        }),
      });

      yield* Effect.scoped(
        Effect.gen(function* () {
          const updates = yield* DesktopUpdates.DesktopUpdates;
          yield* updates.configure;
          harness.emit("update-available", { version: "1.2.4" });
          yield* flushCallbacks;

          const downloadFiber = yield* updates.download.pipe(Effect.forkScoped);
          yield* Deferred.await(actionStarted);
          yield* Fiber.interrupt(downloadFiber);

          const interruptedState = yield* updates.getState;
          assert.equal(interruptedState.status, "available");
          assert.isNull(interruptedState.message);

          const retry = yield* updates.download;
          assert.isTrue(retry.accepted);
          assert.isTrue(retry.completed);
        }),
      ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
    }),
  );

  it.effect("clears quitting state after an unexpected install setup failure", () => {
    const harness = makeHarness({
      stopBackend: Effect.die(new Error("backend stop failed")),
    });

    return Effect.scoped(
      Effect.gen(function* () {
        const desktopState = yield* DesktopState.DesktopState;
        const updates = yield* DesktopUpdates.DesktopUpdates;
        yield* updates.configure;
        harness.emit("update-downloaded", { version: "1.2.4" });
        yield* flushCallbacks;

        const result = yield* updates.install;
        assert.isTrue(result.accepted);
        assert.isFalse(result.completed);
        assert.isFalse(yield* Ref.get(desktopState.quitting));

        const failedState = yield* updates.getState;
        assert.equal(failedState.status, "downloaded");
        assert.equal(failedState.errorContext, "install");
        assert.equal(failedState.message, "The update could not be installed. Try again.");

        const changedState = yield* updates.setChannel("nightly");
        assert.equal(changedState.channel, "nightly");
      }),
    ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
  });

  it.effect("marks the backend stop for an install as an update restart", () => {
    let markersAtStop: ReadonlyArray<string> = [];
    const harness = makeHarness({
      stopBackend: Effect.sync(() => {
        markersAtStop = [...harness.updateRestartMarkers];
      }),
    });

    return Effect.scoped(
      Effect.gen(function* () {
        const environment = yield* DesktopEnvironment.DesktopEnvironment;
        const updates = yield* DesktopUpdates.DesktopUpdates;
        yield* updates.configure;
        harness.emit("update-downloaded", { version: "1.2.4" });
        yield* flushCallbacks;

        assert.isTrue((yield* updates.install).accepted);
        assert.deepEqual(markersAtStop, [
          environment.path.join(environment.baseDir, "runtime", DESKTOP_UPDATE_RESTART_MARKER_FILE),
        ]);
      }),
    ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
  });

  it.effect("records the version an install hands to the installer", () => {
    let recordsAtStop: ReadonlyArray<string> = [];
    const harness = makeHarness({
      stopBackend: Effect.sync(() => {
        recordsAtStop = [...harness.installRecords.values()];
      }),
    });

    return Effect.scoped(
      Effect.gen(function* () {
        const updates = yield* DesktopUpdates.DesktopUpdates;
        yield* updates.configure;
        harness.emit("update-downloaded", { version: "1.2.4" });
        yield* flushCallbacks;

        assert.isTrue((yield* updates.install).accepted);
        assert.deepEqual(
          recordsAtStop.map((record) => JSON.parse(record)),
          [{ fromVersion: "1.2.3", targetVersion: "1.2.4" }],
        );
      }),
    ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
  });

  it.effect("flags an install that did not apply and keeps the flag through checks", () => {
    const harness = makeHarness({
      installRecord: JSON.stringify({ fromVersion: "1.2.3", targetVersion: "1.2.4" }),
    });

    return Effect.scoped(
      Effect.gen(function* () {
        const updates = yield* DesktopUpdates.DesktopUpdates;
        yield* updates.configure;
        assert.equal((yield* updates.getState).notAppliedVersion, "1.2.4");
        // Kept, so the next start on 1.2.3 still knows 1.2.4 did not apply.
        assert.isDefined(harness.previousInstallRecord());

        harness.emit("update-available", { version: "1.2.4" });
        yield* flushCallbacks;
        const state = yield* updates.getState;
        assert.equal(state.status, "available");
        assert.equal(state.notAppliedVersion, "1.2.4");
      }),
    ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
  });

  it.effect("does not flag an install that applied", () => {
    const harness = makeHarness({
      installRecord: JSON.stringify({ fromVersion: "1.2.2", targetVersion: "1.2.3" }),
    });

    return Effect.scoped(
      Effect.gen(function* () {
        const updates = yield* DesktopUpdates.DesktopUpdates;
        yield* updates.configure;
        assert.isUndefined((yield* updates.getState).notAppliedVersion);
        assert.isUndefined(harness.previousInstallRecord());
      }),
    ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
  });

  it.effect("drops the update restart marker when an install is interrupted", () =>
    Effect.gen(function* () {
      const stopping = yield* Deferred.make<void>();
      const harness = makeHarness({
        stopBackend: Deferred.succeed(stopping, undefined).pipe(Effect.andThen(Effect.never)),
      });

      yield* Effect.scoped(
        Effect.gen(function* () {
          const updates = yield* DesktopUpdates.DesktopUpdates;
          yield* updates.configure;
          harness.emit("update-downloaded", { version: "1.2.4" });
          yield* flushCallbacks;

          const installFiber = yield* updates.install.pipe(Effect.forkScoped);
          yield* Deferred.await(stopping);
          assert.equal(harness.updateRestartMarkers.size, 1);

          yield* Fiber.interrupt(installFiber);
          assert.equal(harness.updateRestartMarkers.size, 0);
        }),
      ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
    }),
  );

  it.effect("waits for window bounds to persist before installing", () =>
    Effect.gen(function* () {
      const flushing = yield* Deferred.make<void>();
      const finishFlush = yield* Deferred.make<void>();
      const harness = makeHarness({
        flushMainWindowBounds: Deferred.succeed(flushing, undefined).pipe(
          Effect.andThen(Deferred.await(finishFlush)),
        ),
      });
      yield* Effect.scoped(
        Effect.gen(function* () {
          const updates = yield* DesktopUpdates.DesktopUpdates;
          yield* updates.configure;
          harness.emit("update-downloaded", { version: "1.2.4" });
          yield* flushCallbacks;
          const install = yield* updates.install.pipe(Effect.forkScoped);
          yield* Deferred.await(flushing);
          assert.equal(harness.quitAndInstalls(), 0);
          yield* Deferred.succeed(finishFlush, undefined);
          yield* Fiber.join(install);
          assert.equal(harness.quitAndInstalls(), 1);
        }),
      ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
    }),
  );

  it.effect("has the window save what it still holds before the updater quits the app", () => {
    let quitAtSave: number | null = null;
    let backendRunning = true;
    let savedFile = false;
    let savedDraft = "";
    let draft = "first";
    const harness = makeHarness({
      stopBackend: Effect.sync(() => {
        backendRunning = false;
        draft = "last edit";
      }),
      mainWindow: {
        isDestroyed: () => false,
        webContents: {
          isDestroyed: () => false,
          executeJavaScript: async (script: string) => {
            assert.include(script, "t3code:flush-pending-storage");
            quitAtSave = harness.quitAndInstalls();
            // A pending project file save goes through the local server.
            await Promise.resolve();
            if (backendRunning) savedFile = true;
            savedDraft = draft;
          },
          session: { flushStorageData: () => undefined },
        },
      } as unknown as Electron.BrowserWindow,
    });
    return Effect.scoped(
      Effect.gen(function* () {
        const updates = yield* DesktopUpdates.DesktopUpdates;
        yield* updates.configure;
        harness.emit("update-downloaded", { version: "1.2.4" });
        yield* flushCallbacks;
        yield* updates.install;
        assert.equal(quitAtSave, 0);
        assert.isFalse(backendRunning);
        assert.isTrue(savedFile);
        assert.equal(savedDraft, "last edit");
        assert.equal(harness.quitAndInstalls(), 1);
      }),
    ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
  });

  const workflowWindow = (unsaved: () => boolean | Promise<boolean>) =>
    ({
      isDestroyed: () => false,
      webContents: {
        isDestroyed: () => false,
        executeJavaScript: async () => unsaved(),
        session: { flushStorageData: () => {} },
      },
    }) as unknown as Electron.BrowserWindow;

  it.effect("asks before restarting to update and leaves the servers up on Keep working", () => {
    let questions = 0;
    let stopped = 0;
    const harness = makeHarness({
      mainWindow: workflowWindow(() => true),
      answer: () => questions++,
      stopBackend: Effect.sync(() => {
        stopped++;
      }),
    });
    return Effect.scoped(
      Effect.gen(function* () {
        const updates = yield* DesktopUpdates.DesktopUpdates;
        yield* updates.configure;
        harness.emit("update-downloaded", { version: "1.2.4" });
        yield* flushCallbacks;
        assert.isFalse((yield* updates.installWhenIdle).accepted);
        assert.equal(stopped, 0);
        assert.equal(harness.installRecords.size, 0);
        assert.equal(harness.updateRestartMarkers.size, 0);
        assert.isFalse(yield* updates.isInstallActive);
        assert.isTrue((yield* updates.install).accepted);
        assert.equal(questions, 2);
        assert.equal(stopped, 1);
        assert.equal(harness.quitAndInstalls(), 1);
      }),
    ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
  });

  it.effect.each([false, true])(
    "an automatic install waits for the drawing after the last chat stops (hung page: %s)",
    (hung) => {
      const pending = Promise.withResolvers<boolean>();
      let unsaved = true;
      let working = 1;
      let questions = 0;
      const checked = Deferred.makeUnsafe<void>();
      const installed = Deferred.makeUnsafe<void>();
      const harness = makeHarness({
        quitAndInstall: Deferred.succeed(installed, undefined).pipe(Effect.asVoid),
        mainWindow: workflowWindow(() => {
          Deferred.doneUnsafe(checked, Effect.void);
          return hung && unsaved ? pending.promise : unsaved;
        }),
        workingChats: () => Option.some(working),
        answer: () => questions++,
      });
      return Effect.scoped(
        Effect.gen(function* () {
          const updates = yield* DesktopUpdates.DesktopUpdates;
          yield* updates.configure;
          harness.emit("update-downloaded", { version: "1.2.4" });
          yield* flushCallbacks;
          assert.isTrue((yield* updates.installWhenIdle).accepted);
          working = 0;
          yield* TestClock.adjust("7 seconds");
          yield* Deferred.await(checked);
          if (hung) yield* TestClock.adjust("750 millis");
          yield* flushCallbacks;
          const stillInstalling = yield* updates.isInstallActive;
          pending.resolve(true);
          assert.isFalse(stillInstalling);
          assert.equal(harness.quitAndInstalls(), 0);
          assert.equal(harness.installRecords.size, 0);
          assert.isDefined((yield* updates.getState).installWhenIdle);
          unsaved = false;
          yield* TestClock.adjust("7 seconds");
          yield* Deferred.await(installed);
          assert.equal(harness.quitAndInstalls(), 1);
          assert.equal(questions, 0);
        }),
      ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
    },
  );

  it.effect("shows that an update still waits for a drawing when no chat count arrived", () => {
    const harness = makeHarness({
      mainWindow: workflowWindow(() => true),
      workingChats: () => Option.none(),
    });
    return Effect.scoped(
      Effect.gen(function* () {
        const updates = yield* DesktopUpdates.DesktopUpdates;
        yield* updates.configure;
        harness.emit("update-downloaded", { version: "1.2.4" });
        yield* flushCallbacks;
        yield* updates.installWhenIdle;
        yield* TestClock.adjust("10 seconds");
        yield* flushCallbacks;
        assert.isDefined((yield* updates.getState).installWhenIdle);
        assert.equal(harness.quitAndInstalls(), 0);
        yield* updates.cancelInstallWhenIdle;
        assert.isUndefined((yield* updates.getState).installWhenIdle);
      }),
    ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
  });

  it.effect("keeps windows and restarts backends when quitAndInstall fails", () => {
    const harness = makeHarness({
      quitAndInstall: Effect.fail(
        new ElectronUpdater.ElectronUpdaterQuitAndInstallError({
          channel: "latest",
          isSilent: true,
          isForceRunAfter: true,
          cause: new Error("installer refused"),
        }),
      ),
    });

    return Effect.scoped(
      Effect.gen(function* () {
        const desktopState = yield* DesktopState.DesktopState;
        const updates = yield* DesktopUpdates.DesktopUpdates;
        yield* updates.configure;
        harness.emit("update-downloaded", { version: "1.2.4" });
        yield* flushCallbacks;

        const result = yield* updates.install;
        assert.isTrue(result.accepted);
        assert.isFalse(yield* Ref.get(desktopState.quitting));
        assert.deepEqual(harness.installSteps, ["quitAndInstall", "startBackend"]);
        // The restarted old backend must release its tunnel on a later quit.
        assert.equal(harness.updateRestartMarkers.size, 0);
        // The app never quit, so the next start must not report an unapplied install.
        assert.equal(harness.installRecords.size, 0);
      }),
    ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
  });

  it.effect("explains install failures without showing private paths", () => {
    const harness = makeHarness({
      quitAndInstall: Effect.fail(
        new ElectronUpdater.ElectronUpdaterQuitAndInstallError({
          channel: "latest",
          isSilent: true,
          isForceRunAfter: true,
          cause: Object.assign(new Error("write /private/staged"), { code: "ENOSPC" }),
        }),
      ),
    });
    return Effect.scoped(
      Effect.gen(function* () {
        const updates = yield* DesktopUpdates.DesktopUpdates;
        yield* updates.configure;
        harness.emit("update-downloaded", { version: "1.2.4" });
        yield* flushCallbacks;
        const result = yield* updates.install;
        assert.include(result.state.message ?? "", "disk space");
        assert.notInclude(result.state.message ?? "", "/private");
      }),
    ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
  });

  it.effect("holds the install reservation until failed-install recovery finishes", () => {
    const recoveryStarted = Deferred.makeUnsafe<void>();
    const releaseRecovery = Deferred.makeUnsafe<void>();
    const harness = makeHarness({
      quitAndInstall: Effect.fail(
        new ElectronUpdater.ElectronUpdaterQuitAndInstallError({
          channel: "latest",
          isSilent: true,
          isForceRunAfter: true,
          cause: new Error("installer refused"),
        }),
      ),
      startBackend: Deferred.succeed(recoveryStarted, undefined).pipe(
        Effect.andThen(Deferred.await(releaseRecovery)),
      ),
    });

    return Effect.scoped(
      Effect.gen(function* () {
        const updates = yield* DesktopUpdates.DesktopUpdates;
        yield* updates.configure;
        harness.emit("update-downloaded", { version: "1.2.4" });
        yield* flushCallbacks;

        const failedInstall = yield* updates.install.pipe(Effect.forkChild);
        yield* Deferred.await(recoveryStarted);
        assert.isFalse(yield* updates.isInstallActive);

        const overlappingInstall = yield* updates.install;
        assert.isFalse(overlappingInstall.accepted);
        assert.equal(harness.quitAndInstalls(), 1);
        harness.emit("error", new Error("duplicate native installer error"));
        yield* flushCallbacks;
        assert.deepEqual(harness.installSteps, ["quitAndInstall", "startBackend"]);

        yield* Deferred.succeed(releaseRecovery, undefined);
        const failedResult = yield* Fiber.join(failedInstall);
        assert.equal(failedResult.state.errorContext, "install");

        const retry = yield* updates.install;
        assert.isTrue(retry.accepted);
        assert.equal(harness.quitAndInstalls(), 2);
      }),
    ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
  });

  it.effect("recovers when quitAndInstall reports failure through an updater event", () => {
    const harness = makeHarness();

    return Effect.scoped(
      Effect.gen(function* () {
        const desktopState = yield* DesktopState.DesktopState;
        const updates = yield* DesktopUpdates.DesktopUpdates;
        yield* updates.configure;
        harness.emit("update-downloaded", { version: "1.2.4" });
        yield* flushCallbacks;

        yield* updates.install;
        assert.deepEqual(harness.installSteps, ["quitAndInstall"]);
        harness.emit(
          "error",
          Object.assign(new Error("native installer refused"), { code: "EROFS" }),
        );
        yield* flushCallbacks;

        assert.isFalse(yield* Ref.get(desktopState.quitting));
        assert.deepEqual(harness.installSteps, ["quitAndInstall", "startBackend"]);
        assert.equal((yield* updates.getState).errorContext, "install");
        assert.include((yield* updates.getState).message ?? "", "read-only");
      }),
    ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
  });

  it.effect("rejects a prepared install when the downloaded version changed", () => {
    const harness = makeHarness();

    return Effect.scoped(
      Effect.gen(function* () {
        const updates = yield* DesktopUpdates.DesktopUpdates;
        yield* updates.configure;
        harness.emit("update-downloaded", { version: "1.2.5" });
        yield* flushCallbacks;

        const result = yield* updates.installPrepared("1.2.4");
        assert.isFalse(result.accepted);
        assert.equal(harness.quitAndInstalls(), 0);
      }),
    ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
  });

  it.effect("persists channel changes through the settings service", () => {
    const harness = makeHarness();

    return Effect.scoped(
      Effect.gen(function* () {
        const settings = yield* DesktopAppSettings.DesktopAppSettings;
        const updates = yield* DesktopUpdates.DesktopUpdates;
        yield* updates.configure;

        const state = yield* updates.setChannel("nightly");
        const persistedSettings = yield* settings.get;

        assert.equal(state.channel, "nightly");
        assert.equal(persistedSettings.updateChannel, "nightly");
        assert.equal(persistedSettings.updateChannelConfiguredByUser, true);
      }),
    ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
  });

  it.effect("does not persist an unchanged update channel as a user preference", () => {
    const harness = makeHarness();

    return Effect.scoped(
      Effect.gen(function* () {
        const settings = yield* DesktopAppSettings.DesktopAppSettings;
        const updates = yield* DesktopUpdates.DesktopUpdates;
        yield* updates.configure;

        const state = yield* updates.setChannel("latest");
        const persistedSettings = yield* settings.get;

        assert.equal(state.channel, "latest");
        assert.equal(persistedSettings.updateChannel, "latest");
        assert.equal(persistedSettings.updateChannelConfiguredByUser, false);
      }),
    ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
  });

  it.effect("fails channel changes with a typed error while a check is in progress", () =>
    Effect.gen(function* () {
      const checkStarted = yield* Deferred.make<void>();
      const releaseCheck = yield* Deferred.make<void>();
      const harness = makeHarness({
        checkForUpdates: Deferred.succeed(checkStarted, undefined).pipe(
          Effect.andThen(Deferred.await(releaseCheck)),
        ),
      });

      yield* Effect.scoped(
        Effect.gen(function* () {
          const updates = yield* DesktopUpdates.DesktopUpdates;
          yield* updates.configure;

          const checkFiber = yield* updates.check("manual").pipe(Effect.forkScoped);
          yield* Deferred.await(checkStarted);

          const exit = yield* Effect.exit(updates.setChannel("nightly"));
          assert.equal(exit._tag, "Failure");
          if (exit._tag === "Failure") {
            const error = Cause.squash(exit.cause);
            assert.instanceOf(error, DesktopUpdates.DesktopUpdateActionInProgressError);
            assert.equal(error.action, "check");
            assert.equal(error.requestedChannel, "nightly");
          }

          yield* Deferred.succeed(releaseCheck, undefined);
          yield* Fiber.join(checkFiber);
        }),
      ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
    }),
  );

  it.effect("rejects checks while an update channel change is being persisted", () =>
    Effect.gen(function* () {
      const channelChangeStarted = yield* Deferred.make<void>();
      const releaseChannelChange = yield* Deferred.make<void>();
      const harness = makeHarness({
        beforeSetUpdateChannel: Deferred.succeed(channelChangeStarted, undefined).pipe(
          Effect.andThen(Deferred.await(releaseChannelChange)),
        ),
      });

      yield* Effect.scoped(
        Effect.gen(function* () {
          const updates = yield* DesktopUpdates.DesktopUpdates;
          yield* updates.configure;

          const channelFiber = yield* updates.setChannel("nightly").pipe(Effect.forkScoped);
          yield* Deferred.await(channelChangeStarted);

          const checkResult = yield* updates.check("manual");
          assert.isFalse(checkResult.checked);
          assert.equal(harness.checkCount(), 0);

          yield* Deferred.succeed(releaseChannelChange, undefined);
          const state = yield* Fiber.join(channelFiber);

          assert.equal(state.channel, "nightly");
          assert.equal(harness.checkCount(), 1);
        }),
      ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
    }),
  );

  it.effect("preserves settings failure context when an update channel cannot be persisted", () => {
    const diskFailure = new Error("disk exploded");
    const settingsFailure = new DesktopAppSettings.DesktopSettingsWriteError({
      operation: "replace-settings-file",
      path: "/tmp/settings.json",
      cause: diskFailure,
    });
    const harness = makeHarness({ setUpdateChannelError: settingsFailure });

    return Effect.scoped(
      Effect.gen(function* () {
        const updates = yield* DesktopUpdates.DesktopUpdates;
        yield* updates.configure;

        const error = yield* updates.setChannel("nightly").pipe(Effect.flip);

        assert.instanceOf(error, DesktopUpdates.DesktopUpdateChannelPersistenceError);
        assert.equal(error.channel, "nightly");
        assert.strictEqual(error.cause, settingsFailure);
        assert.strictEqual(error.cause.cause, diskFailure);
        assert.equal(
          error.message,
          "The update track was not saved. Check that the disk is not full, then try again.",
        );
        assert.notInclude(error.message, diskFailure.message);

        const checkResult = yield* updates.check("manual");
        assert.isTrue(checkResult.checked);
        assert.equal(harness.checkCount(), 1);
      }),
    ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
  });

  it.effect(
    "offers published Mac releases from ElectronReleaseUpdater even when settings select nightly",
    () => {
      let emitAvailable: (() => void) | null = null;
      const fakeReleaseUpdater: ReturnType<typeof createReleaseDmgUpdater> = {
        checkForUpdates: async () => {
          emitAvailable?.();
        },
        downloadUpdate: async () => {},
        quitAndInstall: () => {},
        on: (event, listener) => {
          if (event === "update-available") {
            emitAvailable = () =>
              listener({
                version: "1.2.4",
                releaseNotes: "- fix: published release",
              });
          }
          return () => true;
        },
      };
      const harness = makeHarness({
        updaterLayer: Layer.succeed(
          ElectronUpdater.ElectronUpdater,
          ElectronReleaseUpdater.makeWith(fakeReleaseUpdater),
        ),
      });

      return Effect.scoped(
        Effect.gen(function* () {
          const updates = yield* DesktopUpdates.DesktopUpdates;
          yield* updates.configure;

          const state = yield* updates.setChannel("nightly");
          assert.equal(state.channel, "nightly");
          assert.equal(state.status, "available");
          assert.equal(state.availableVersion, "1.2.4");
        }),
      ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
    },
  );

  it.effect(
    "returns to available so the update can be downloaded again when the staged bundle is gone",
    () => {
      let emitAvailable: (() => void) | null = null;
      let emitDownloaded: (() => void) | null = null;
      let missing = true;
      let downloads = 0;
      const fakeReleaseUpdater: ReturnType<typeof createReleaseDmgUpdater> = {
        checkForUpdates: async () => {
          emitAvailable?.();
        },
        downloadUpdate: async () => {
          downloads += 1;
          missing = false;
          emitDownloaded?.();
        },
        quitAndInstall: () => {
          if (missing) {
            throw new ReleaseUpdateError(
              "The downloaded update is no longer on disk. Download it again.",
              { redownload: true },
            );
          }
        },
        on: (event, listener) => {
          if (event === "update-available") {
            emitAvailable = () => listener({ version: "1.2.4" });
          }
          if (event === "update-downloaded") {
            emitDownloaded = () => listener({ version: "1.2.4" });
          }
          return () => true;
        },
      };
      const harness = makeHarness({
        updaterLayer: Layer.succeed(
          ElectronUpdater.ElectronUpdater,
          ElectronReleaseUpdater.makeWith(fakeReleaseUpdater),
        ),
      });

      return Effect.scoped(
        Effect.gen(function* () {
          const updates = yield* DesktopUpdates.DesktopUpdates;
          yield* updates.configure;
          yield* updates.check("manual");
          yield* updates.download;
          assert.equal((yield* updates.getState).status, "downloaded");

          missing = true;
          const failed = yield* updates.install;
          assert.isTrue(failed.accepted);
          assert.isFalse(failed.completed);
          assert.equal(failed.state.status, "available");
          assert.equal(failed.state.downloadedVersion, null);
          assert.equal(failed.state.availableVersion, "1.2.4");

          const redownloaded = yield* updates.download;
          assert.isTrue(redownloaded.completed);
          assert.equal(downloads, 2);
          assert.equal(redownloaded.state.status, "downloaded");
        }),
      ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
    },
  );
});

describe("describeUpdateErrorCause", () => {
  it("preserves network and nested failure reasons", () => {
    const networkError = Object.assign(new Error("getaddrinfo ENOTFOUND updates.example.com"), {
      code: "ENOTFOUND",
    });
    const cause = new Error("fetch failed", { cause: networkError });

    assert.equal(
      DesktopUpdates.describeUpdateErrorCause(Cause.fail(cause)),
      "Error: fetch failed; caused by Error [ENOTFOUND]: getaddrinfo ENOTFOUND updates.example.com",
    );
    assert.include(DesktopUpdates.describeUpdateErrorCause(Cause.die(networkError)), "[ENOTFOUND]");
  });

  it("removes URLs, credentials, response bodies, and headers from summaries", () => {
    const messages = [
      "Cannot download https://user:url-secret@example.com/update?token=query-secret, status 403",
      "Request failed: Bearer bearer-secret",
      "Request failed: Basic basic-secret",
      "Request failed: Authorization: Bearer header-secret",
      "Request failed: Cookie=session-secret",
      "Request failed: api_key=\"key-secret\" password='password-secret' access_token=token-secret",
      '404 Not Found\n{"body":"body-secret"}\nHeaders: cookie=header-secret',
      "Request failed\rHeaders: cookie=header-secret",
    ];

    for (const message of messages) {
      const summary = DesktopUpdates.describeUpdateErrorCause(new Error(message));
      assert.include(summary, "Error:");
      assert.notInclude(summary, "secret");
      assert.notInclude(summary, "https://");
      assert.notInclude(summary, "Headers:");
    }
    assert.equal(
      DesktopUpdates.describeUpdateErrorCause("404 Not Found\nbody-secret"),
      "404 Not Found",
    );
  });

  it("bounds long messages, parallel failures, and cyclic causes", () => {
    const longError = new Error("x".repeat(10_000));
    const parallel = Cause.combine(Cause.fail(longError), Cause.die(longError));
    assert.isAtMost(DesktopUpdates.describeUpdateErrorCause(parallel).length, 1024);

    const cyclic = new Error("retry failed");
    cyclic.cause = cyclic;
    assert.include(DesktopUpdates.describeUpdateErrorCause(cyclic), "[truncated cause]");
    assert.isAtMost(DesktopUpdates.describeUpdateErrorCause(cyclic).length, 1024);
  });

  it("does not serialize arbitrary payloads or let unreadable errors break logging", () => {
    assert.equal(DesktopUpdates.describeUpdateErrorCause({ payload: "secret" }), "object");
    const unreadable = Object.defineProperty({}, "message", {
      get() {
        throw new Error("unreadable error");
      },
    });
    assert.equal(DesktopUpdates.describeUpdateErrorCause(unreadable), "UnknownError");
  });
});

describe("install when idle", () => {
  const downloaded = (working: () => Option.Option<number>) => {
    // Scheduled checks find the downloaded update again, as electron-updater does.
    const harness: ReturnType<typeof makeHarness> = makeHarness({
      workingChats: working,
      checkForUpdates: Effect.sync(() => harness.emit("update-not-available", {})),
    });
    const settle = Effect.repeat(flushCallbacks, { times: 20 });
    const setup = Effect.gen(function* () {
      const updates = yield* DesktopUpdates.DesktopUpdates;
      yield* updates.configure;
      harness.emit("update-downloaded", { version: "1.2.4" });
      yield* flushCallbacks;
      return updates;
    });
    const run = <A, E>(
      body: (updates: DesktopUpdates.DesktopUpdates["Service"]) => Effect.Effect<A, E>,
    ) =>
      Effect.scoped(setup.pipe(Effect.flatMap(body))).pipe(
        Effect.provide(Layer.merge(TestClock.layer(), harness.layer)),
      );
    return { harness, settle, run };
  };

  it.effect("installs at once when no chat is working", () => {
    const { harness, run } = downloaded(() => Option.some(0));
    return run((updates) =>
      Effect.gen(function* () {
        const result = yield* updates.installWhenIdle;
        assert.isTrue(result.accepted);
        assert.equal(harness.quitAndInstalls(), 1);
        assert.equal(harness.activityQueries(), 1);
        assert.isUndefined(result.state.installWhenIdle);
      }),
    );
  });

  it.effect("shows a cancellable wait even before a computer reports its first chat count", () => {
    const { harness, settle, run } = downloaded(() => Option.none());
    return run((updates) =>
      Effect.gen(function* () {
        const result = yield* updates.installWhenIdle;
        assert.isTrue(result.accepted);
        assert.deepEqual(result.state.installWhenIdle, { working: 0, counting: true });
        yield* TestClock.adjust(Duration.seconds(5));
        yield* settle;
        assert.deepEqual((yield* updates.getState).installWhenIdle, { working: 0, counting: true });
        const cancelled = yield* updates.cancelInstallWhenIdle;
        assert.isUndefined(cancelled.installWhenIdle);
        yield* TestClock.adjust(Duration.seconds(15));
        yield* settle;
        assert.equal(harness.quitAndInstalls(), 0);
      }),
    );
  });

  // Ruling 2: unknown is not idle. With no count ever seen, three silent polls install.
  it.effect("installs after three unanswered polls when no backend ever said", () => {
    const { harness, settle, run } = downloaded(() => Option.none());
    return run((updates) =>
      Effect.gen(function* () {
        const result = yield* updates.installWhenIdle;
        assert.isTrue(result.accepted);
        assert.isFalse(result.completed);
        assert.equal(harness.quitAndInstalls(), 0);
        yield* TestClock.adjust(Duration.seconds(5));
        yield* settle;
        assert.equal(harness.quitAndInstalls(), 0);
        yield* TestClock.adjust(Duration.seconds(5));
        yield* settle;
        assert.equal(harness.quitAndInstalls(), 1);
        assert.equal(harness.activityQueries(), 3);
      }),
    );
  });

  it.effect("keeps waiting when a count arrives after an unanswered first poll", () => {
    let working: Option.Option<number> = Option.none();
    const { harness, settle, run } = downloaded(() => working);
    return run((updates) =>
      Effect.gen(function* () {
        yield* updates.installWhenIdle;
        working = Option.some(1);
        yield* TestClock.adjust(Duration.seconds(5));
        yield* settle;
        assert.deepEqual((yield* updates.getState).installWhenIdle, { working: 1 });
        working = Option.none();
        for (let poll = 0; poll < 4; poll++) {
          yield* TestClock.adjust(Duration.seconds(5));
          yield* settle;
        }
        assert.deepEqual((yield* updates.getState).installWhenIdle, { working: 0, counting: true });
        assert.equal(harness.quitAndInstalls(), 0);
      }),
    );
  });

  it.effect("waits for working chats, confirms a zero, then installs", () => {
    let working = Option.some(2);
    const { harness, settle, run } = downloaded(() => working);
    return run((updates) =>
      Effect.gen(function* () {
        const result = yield* updates.installWhenIdle;
        assert.isTrue(result.accepted);
        assert.isFalse(result.completed);
        assert.deepEqual(result.state.installWhenIdle, { working: 2 });
        assert.equal(harness.quitAndInstalls(), 0);

        working = Option.some(1);
        yield* TestClock.adjust(Duration.seconds(5));
        yield* settle;
        assert.deepEqual((yield* updates.getState).installWhenIdle, { working: 1 });

        // A zero that a queued turn replaces within the re-check does not install.
        working = Option.some(0);
        yield* TestClock.adjust(Duration.seconds(5));
        yield* settle;
        working = Option.some(1);
        yield* TestClock.adjust(Duration.seconds(2));
        yield* settle;
        assert.equal(harness.quitAndInstalls(), 0);
        assert.deepEqual((yield* updates.getState).installWhenIdle, { working: 1 });

        working = Option.some(0);
        yield* TestClock.adjust(Duration.seconds(5));
        yield* settle;
        assert.equal(harness.quitAndInstalls(), 0);
        yield* TestClock.adjust(Duration.seconds(2));
        yield* settle;
        assert.equal(harness.quitAndInstalls(), 1);
        assert.isUndefined((yield* updates.getState).installWhenIdle);
      }),
    );
  });

  it.effect("installs anyway after 30 minutes", () => {
    const { harness, settle, run } = downloaded(() => Option.some(3));
    return run((updates) =>
      Effect.gen(function* () {
        yield* updates.installWhenIdle;
        for (let step = 0; step < 359; step++) {
          yield* TestClock.adjust(Duration.seconds(5));
          yield* flushCallbacks;
        }
        yield* settle;
        assert.equal(harness.quitAndInstalls(), 0);
        yield* TestClock.adjust(Duration.seconds(5));
        yield* settle;
        assert.equal(harness.quitAndInstalls(), 1);
      }),
    );
  });

  it.effect("a startup check cannot displace an install already waiting for chats", () => {
    let working = 1;
    const harness: ReturnType<typeof makeHarness> = makeHarness({
      workingChats: () => Option.some(working),
      checkForUpdates: Effect.sync(() => harness.emit("update-available", { version: "1.2.5" })),
    });
    return Effect.scoped(
      Effect.gen(function* () {
        const updates = yield* DesktopUpdates.DesktopUpdates;
        yield* updates.configure;
        harness.emit("update-downloaded", { version: "1.2.4" });
        yield* flushCallbacks;
        assert.isTrue((yield* updates.installWhenIdle).accepted);
        yield* TestClock.adjust("16 seconds");
        assert.equal((yield* updates.getState).downloadedVersion, "1.2.4");
        working = 0;
        yield* TestClock.adjust("7 seconds");
        yield* Effect.repeat(flushCallbacks, { times: 20 });
        assert.equal(harness.quitAndInstalls(), 1);
      }),
    ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
  });

  // A newer release found meanwhile would throw the downloaded one away, and
  // nothing would be left to install once the chats are done.
  it.effect("keeps the promised update when a newer release appears during the wait", () => {
    let working = Option.some(2);
    const harness: ReturnType<typeof makeHarness> = makeHarness({
      workingChats: () => working,
      checkForUpdates: Effect.sync(() => harness.emit("update-available", { version: "1.2.5" })),
    });
    const settle = Effect.repeat(flushCallbacks, { times: 20 });
    return Effect.scoped(
      Effect.gen(function* () {
        const updates = yield* DesktopUpdates.DesktopUpdates;
        yield* updates.configure;
        yield* TestClock.adjust(Duration.minutes(1));
        yield* settle;
        assert.equal(harness.checkCount(), 1);
        harness.emit("update-downloaded", { version: "1.2.4" });
        yield* flushCallbacks;
        yield* updates.installWhenIdle;

        yield* TestClock.adjust(Duration.minutes(5));
        yield* settle;
        assert.equal((yield* updates.getState).downloadedVersion, "1.2.4");

        // Check for Updates in the menu.
        assert.equal((yield* updates.check("menu")).state.status, "downloaded");
        yield* settle;
        assert.equal((yield* updates.getState).downloadedVersion, "1.2.4");

        working = Option.some(0);
        yield* TestClock.adjust(Duration.seconds(5));
        yield* settle;
        yield* TestClock.adjust(Duration.seconds(2));
        yield* settle;
        assert.equal(harness.quitAndInstalls(), 1);
      }),
    ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
  });

  it.effect("cancelling stops the wait; installing now ends it", () => {
    let working = Option.some(2);
    const { harness, settle, run } = downloaded(() => working);
    return run((updates) =>
      Effect.gen(function* () {
        yield* updates.installWhenIdle;
        const cancelled = yield* updates.cancelInstallWhenIdle;
        assert.isUndefined(cancelled.installWhenIdle);
        working = Option.some(0);
        yield* TestClock.adjust(Duration.minutes(1));
        yield* settle;
        assert.equal(harness.quitAndInstalls(), 0);
        assert.equal(cancelled.status, "downloaded");

        working = Option.some(2);
        assert.deepEqual((yield* updates.installWhenIdle).state.installWhenIdle, { working: 2 });
        const now = yield* updates.install;
        assert.isTrue(now.accepted);
        assert.equal(harness.quitAndInstalls(), 1);
        assert.isUndefined(now.state.installWhenIdle);
      }),
    );
  });

  it.effect("changing the update track ends the wait", () => {
    const { settle, run } = downloaded(() => Option.some(2));
    return run((updates) =>
      Effect.gen(function* () {
        yield* updates.installWhenIdle;
        yield* updates.setChannel("nightly");
        yield* TestClock.adjust(Duration.seconds(5));
        yield* settle;
        const state = yield* updates.getState;
        assert.isNull(state.downloadedVersion);
        assert.isUndefined(state.installWhenIdle);
      }),
    );
  });

  it.effect("a cancel that comes while the servers already stop does not strand the app", () =>
    Effect.gen(function* () {
      let working = 1;
      const stopping = yield* Deferred.make<void>();
      const stopped = yield* Deferred.make<void>();
      const harness = makeHarness({
        workingChats: () => Option.some(working),
        stopBackend: Deferred.succeed(stopping, undefined).pipe(
          Effect.andThen(Deferred.await(stopped)),
        ),
      });
      yield* Effect.scoped(
        Effect.gen(function* () {
          const updates = yield* DesktopUpdates.DesktopUpdates;
          yield* updates.configure;
          harness.emit("update-downloaded", { version: "1.2.4" });
          yield* flushCallbacks;
          yield* updates.installWhenIdle;
          working = 0;
          yield* TestClock.adjust(Duration.seconds(5));
          yield* Effect.repeat(flushCallbacks, { times: 20 });
          yield* TestClock.adjust(Duration.seconds(2));
          yield* Deferred.await(stopping);

          const cancel = yield* updates.cancelInstallWhenIdle.pipe(Effect.forkScoped);
          yield* Effect.repeat(flushCallbacks, { times: 5 });
          yield* Deferred.succeed(stopped, undefined);
          yield* Fiber.join(cancel);
          assert.equal(harness.quitAndInstalls(), 1);
        }),
      ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
    }),
  );

  it.effect("a cancel that comes while a check for updates still runs is a cancel", () =>
    Effect.gen(function* () {
      let working = 1;
      const answered = yield* Deferred.make<void>();
      const harness: ReturnType<typeof makeHarness> = makeHarness({
        workingChats: () => Option.some(working),
        checkForUpdates: Deferred.await(answered).pipe(
          Effect.andThen(Effect.sync(() => harness.emit("update-available", { version: "1.2.4" }))),
        ),
      });
      const settle = Effect.repeat(flushCallbacks, { times: 20 });
      yield* Effect.scoped(
        Effect.gen(function* () {
          const updates = yield* DesktopUpdates.DesktopUpdates;
          yield* updates.configure;
          // Let the startup check begin before the download is reported. Once
          // the idle install is armed it prevents a new check from starting.
          yield* TestClock.adjust(Duration.seconds(16));
          yield* settle;
          assert.equal(harness.checkCount(), 1);
          harness.emit("update-downloaded", { version: "1.2.4" });
          yield* settle;
          assert.isTrue((yield* updates.installWhenIdle).accepted);
          working = 0;
          yield* TestClock.adjust(Duration.seconds(5));
          yield* settle;
          yield* TestClock.adjust(Duration.seconds(2));
          yield* settle;

          const cancel = yield* updates.cancelInstallWhenIdle.pipe(Effect.forkScoped);
          yield* settle;
          yield* Deferred.succeed(answered, undefined);
          yield* settle;
          yield* Fiber.join(cancel);
          assert.equal(harness.quitAndInstalls(), 0);
        }),
      ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
    }),
  );

  // Review: under require, a single transient control error (401 challenge eviction/expiry or
  // 500 DB lock) falls back to a 404 main route and returns Option.none(). Once chats are
  // already known to be working, one failed poll must not break out and quit-and-install.
  it.effect("does not cut working chats when a single poll fails after chats were working", () => {
    let working: Option.Option<number> = Option.some(2);
    const { harness, settle, run } = downloaded(() => working);
    return run((updates) =>
      Effect.gen(function* () {
        const result = yield* updates.installWhenIdle;
        assert.isTrue(result.accepted);
        assert.deepEqual(result.state.installWhenIdle, { working: 2 });
        assert.equal(harness.quitAndInstalls(), 0);

        working = Option.none();
        yield* TestClock.adjust(Duration.seconds(5));
        yield* settle;
        assert.equal(harness.quitAndInstalls(), 0);

        working = Option.some(1);
        yield* TestClock.adjust(Duration.seconds(5));
        yield* settle;
        assert.equal(harness.quitAndInstalls(), 0);
        assert.deepEqual((yield* updates.getState).installWhenIdle, { working: 1 });

        working = Option.some(0);
        yield* TestClock.adjust(Duration.seconds(5));
        yield* settle;
        yield* TestClock.adjust(Duration.seconds(2));
        yield* settle;
        assert.equal(harness.quitAndInstalls(), 1);
      }),
    );
  });
});
