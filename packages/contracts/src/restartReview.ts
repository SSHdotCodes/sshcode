import * as Schema from "effect/Schema";

/** One command, job or watcher a server restart touches. */
export const RestartWork = Schema.Struct({
  /** The same in a later review for as long as it runs, also once an agent moves it to the background. */
  id: Schema.String,
  /** What it is and in which chat. Never a command line. */
  name: Schema.String,
  /** How long it has run, on the clock of the computer it runs on. */
  ranSeconds: Schema.Number,
  /** Runs until somebody stops it, so nothing waits for its end. */
  persistent: Schema.optionalKey(Schema.Boolean),
  /** In `cut`: the server will try to hand it over while it stops, which can still fail. */
  mayContinue: Schema.optionalKey(Schema.Boolean),
});
export type RestartWork = typeof RestartWork.Type;

/** What restarting a server does to the work its agents started there, longest first. */
export const RestartReview = Schema.Struct({
  /** At risk until it finishes or the server takes it on as a durable job. */
  cut: Schema.Array(RestartWork),
  /** Goes on without the server, which follows it again once it is back. */
  kept: Schema.Array(RestartWork),
});
export type RestartReview = typeof RestartReview.Type;

/** From here on, waiting for a command is worth offering. */
export const RESTART_WAIT_AFTER_SECONDS = 120;
