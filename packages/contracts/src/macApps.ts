import * as Schema from "effect/Schema";

/**
 * Mac apps SSHCode can open on the computer its server runs on, by bundle id,
 * the way Spotlight or the Dock does. Only apps listed here can be opened.
 */
export const MacAppId = Schema.Literals(["skydive"]);
export type MacAppId = typeof MacAppId.Type;

export const MacAppInput = Schema.Struct({ app: MacAppId });
export type MacAppInput = typeof MacAppInput.Type;

export const MacAppStatus = Schema.Struct({
  app: MacAppId,
  name: Schema.String,
  installed: Schema.Boolean,
  running: Schema.Boolean,
  /** The app's own icon from the installed copy, as a small PNG data URL. */
  iconDataUrl: Schema.optional(Schema.String),
});
export type MacAppStatus = typeof MacAppStatus.Type;

export class MacAppError extends Schema.TaggedError<MacAppError>()("MacAppError", {
  message: Schema.String,
}) {}
