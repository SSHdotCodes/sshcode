/**
 * ACP Registry instance settings. Shared by the server driver and the client
 * settings form, so it holds only browser-safe schema code.
 *
 * @module provider-acp-registry/settings
 */
import { CustomModelSetting, TrimmedString, makeProviderSettingsSchema } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

export const AcpRegistryDistributionPreference = Schema.Literals(["auto", "binary", "npx", "uvx"]);
export type AcpRegistryDistributionPreference = typeof AcpRegistryDistributionPreference.Type;

export const AcpRegistrySettings = makeProviderSettingsSchema(
  {
    source: Schema.Literals(["registry", "local"]).pipe(
      Schema.withDecodingDefault(Effect.succeed("registry")),
      Schema.annotateKey({
        title: "ACP source",
        providerSettingsForm: {
          control: "select",
          options: [
            { value: "registry", label: "ACP Registry" },
            { value: "local", label: "Local command" },
          ],
        },
      }),
    ),
    enabled: Schema.Boolean.pipe(
      Schema.withDecodingDefault(Effect.succeed(true)),
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
    agentId: TrimmedString.pipe(
      Schema.withDecodingDefault(Effect.succeed("")),
      Schema.annotateKey({
        title: "Registry agent ID",
        description: "Agent identifier from the official ACP Registry, for example 'devin'.",
        providerSettingsForm: { placeholder: "devin", clearWhenEmpty: "persist" },
      }),
    ),
    registryIconUrl: Schema.optional(TrimmedString).annotateKey({
      providerSettingsForm: { hidden: true },
    }),
    copyOfRegistryAgent: Schema.optional(Schema.Boolean).annotateKey({
      providerSettingsForm: { hidden: true },
    }),
    commandPath: TrimmedString.pipe(
      Schema.withDecodingDefault(Effect.succeed("")),
      Schema.annotateKey({
        title: "Executable override",
        description:
          "Executable on this environment. For registry agents, this overrides the distribution executable while keeping its arguments and environment.",
        providerSettingsForm: { placeholder: "Registry default", clearWhenEmpty: "omit" },
      }),
    ),
    commandArgs: Schema.Array(Schema.String).pipe(
      Schema.withDecodingDefault(Effect.succeed([])),
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
    authMethodId: TrimmedString.pipe(
      Schema.withDecodingDefault(Effect.succeed("")),
      Schema.annotateKey({
        title: "Authentication method",
        description:
          "Optional ACP authentication method ID. By default, the first agent-managed method is selected.",
        providerSettingsForm: { placeholder: "auto", clearWhenEmpty: "omit" },
      }),
    ),
    distribution: AcpRegistryDistributionPreference.pipe(
      Schema.withDecodingDefault(Effect.succeed("auto")),
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
    customModels: Schema.Array(CustomModelSetting).pipe(
      Schema.withDecodingDefault(Effect.succeed([])),
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
    /**
     * Models the agent offers whose id starts with one of these are left out. An agent can
     * list models it reaches through a login that belongs to another harness on this
     * machine (Hermes lists `anthropic:` models from the Claude Code login); that work
     * belongs on the plan's own harness.
     */
    hiddenModelPrefixes: Schema.Array(Schema.String).pipe(
      Schema.withDecodingDefault(Effect.succeed([])),
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
  },
  {
    order: ["source", "agentId", "commandPath", "authMethodId"],
  },
);
export type AcpRegistrySettings = typeof AcpRegistrySettings.Type;
/** Whether settings represent a registry agent, either directly or copied to another machine. */
export function isRegistryAcpInstance(
  settings: Pick<AcpRegistrySettings, "source" | "copyOfRegistryAgent">,
): boolean {
  return settings.source === "registry" || settings.copyOfRegistryAgent === true;
}

/** The registry calls 2.x kimi-code. Existing kimi instances can also run 2.x. */
export function isKimiRegistryAgent(agentId: string | undefined) {
  return agentId === "kimi" || agentId === "kimi-code";
}

/** Local profiles can launch Hermes directly with no registry agent ID. */
export function isHermesAcpInstance(config: {
  readonly agentId?: unknown;
  readonly commandPath?: unknown;
}) {
  const agentId = typeof config.agentId === "string" ? config.agentId.trim() : "";
  return agentId
    ? agentId === "hermes"
    : typeof config.commandPath === "string" &&
        /(?:^|[/\\])hermes(?:-acp)?(?:\.exe)?$/iu.test(config.commandPath.trim());
}
