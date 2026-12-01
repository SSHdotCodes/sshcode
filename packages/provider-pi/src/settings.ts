/**
 * Pi instance settings. Shared by the server driver and the client settings
 * form, so it holds only browser-safe schema code.
 *
 * @module provider-pi/settings
 */
import {
  CustomModelSetting,
  makeBinaryPathSetting,
  makeProviderSettingsSchema,
  TrimmedString,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

function makePiSettings(label: string, command: string, enabled: boolean) {
  return makeProviderSettingsSchema(
    {
      enabled: Schema.Boolean.pipe(
        Schema.withDecodingDefault(Effect.succeed(enabled)),
        Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
      ),
      binaryPath: makeBinaryPathSetting(command).pipe(
        Schema.annotateKey({
          title: "Binary path",
          description: `Path to the ${label} binary.`,
          providerSettingsForm: { placeholder: command, clearWhenEmpty: "omit" },
        }),
      ),
      launchArgs: TrimmedString.pipe(
        Schema.withDecodingDefault(Effect.succeed("")),
        Schema.annotateKey({
          title: "Launch arguments",
          description: `Additional CLI arguments passed to ${command} --mode rpc on session start.`,
          providerSettingsForm: { clearWhenEmpty: "omit" },
        }),
      ),
      customModels: Schema.Array(CustomModelSetting).pipe(
        Schema.withDecodingDefault(Effect.succeed([])),
        Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
      ),
    },
    {
      order: ["binaryPath", "launchArgs"],
    },
  );
}

export const PiSettings = makePiSettings("Pi coding agent", "pi", false);
export const StepCodeSettings = makePiSettings("Step Code", "step", true);
export type PiSettings = typeof PiSettings.Type;
