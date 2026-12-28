import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as References from "effect/References";
import * as Runtime from "effect/Runtime";
import { Argument, Command } from "effect/cli";
import * as CliError from "effect/cli/CliError";

import { dropInheritedAgentSessionMarkers } from "@t3tools/shared/agentSessionMarkers";
import * as NetService from "@t3tools/shared/Net";
import packageJson from "../package.json" with { type: "json" };
import { acpMcpBridgeCommand, acpMcpCallCommand } from "./cli/acpMcpBridge.ts";
import { authCommand } from "./cli/auth.ts";
import { appCommand, openCommand } from "./cli/app.ts";
import { browserCommand } from "./cli/browser.ts";
import { connectCommand } from "./cli/connect.ts";
import { pairCommand } from "./cli/pair.ts";
import { e2eCommand } from "./cli/e2e.ts";
import { heavyCommand } from "./cli/heavy.ts";
import { heavyCommandExitOverride } from "./heavy/queue.ts";
import { hasCloudPublicConfig } from "./cloud/publicConfig.ts";
import { extendConnectionAttemptTimeout, keepOutboundFetchOnHttp1 } from "./outboundHttp.ts";
import { sharedServerCommandFlags } from "./cli/config.ts";
import { projectCommand } from "./cli/project.ts";
import { runDefaultServerCommand, serveCommand, startCommand } from "./cli/server.ts";
import { updateCommand } from "./cli/update.ts";
import { uninstallCommand } from "./cli/uninstall.ts";
import { serviceLauncherCommand } from "./cli/serviceLauncher.ts";
import { claudeHistoryCommand } from "./cli/claudeHistory.ts";
import { sshHelperCommand } from "./cli/sshHelper.ts";
import { serviceCommand } from "./cli/service.ts";
import { servicePreflightCommand } from "./cli/servicePreflight.ts";
import { themeCommand } from "./cli/theme.ts";
import { secretCommand } from "./cli/secret.ts";
import { traceCommand } from "./cli/trace.ts";
import { triageCommand } from "./cli/triage.ts";

const layerCliRuntime = Layer.mergeAll(NodeServices.layer, NetService.layer);

const connectPublicConfigMissingMessage =
  "T3 Connect commands are unavailable: this build is missing T3 Connect public configuration.";

class ConnectPublicConfigMissingError extends CliError.UserError {
  override get message() {
    return connectPublicConfigMissingMessage;
  }
}

const connectUnavailableCommand = Command.make("connect", {
  command: Argument.String("command").pipe(Argument.variadic),
}).pipe(
  Command.withDescription("T3 Connect is unavailable in builds without public configuration."),
  Command.unlisted,
  Command.withHandler(() =>
    Effect.fail(
      new CliError.ShowHelp({
        commandPath: ["sshcode", "connect"],
        errors: [new ConnectPublicConfigMissingError({ cause: connectPublicConfigMissingMessage })],
      }),
    ),
  ),
);

/**
 * The command tree's combined error union is wide enough that inference
 * through it gives up and reports `any` requirements. Pin the type so runners
 * see the platform services the CLI actually needs.
 */
export type T3Cli = Command.Command<
  "sshcode",
  never,
  unknown,
  Error,
  NodeServices.NodeServices | NetService.NetService
>;

export const makeCli = ({ cloudEnabled = hasCloudPublicConfig } = {}): T3Cli =>
  Command.make("sshcode", { ...sharedServerCommandFlags }).pipe(
    Command.withDescription("Run the SSHCode server."),
    Command.withHandler(runDefaultServerCommand),
    Command.withSubcommands([
      Command.make("help").pipe(
        Command.withDescription("Show command help."),
        Command.withHandler(() =>
          Effect.fail(new CliError.ShowHelp({ commandPath: ["sshcode"], errors: [] })),
        ),
      ),
      acpMcpBridgeCommand,
      acpMcpCallCommand,
      startCommand,
      serveCommand,
      appCommand,
      openCommand,
      pairCommand,
      e2eCommand,
      heavyCommand,
      authCommand,
      browserCommand,
      projectCommand,
      serviceCommand,
      updateCommand,
      uninstallCommand,
      serviceLauncherCommand,
      claudeHistoryCommand,
      sshHelperCommand,

      servicePreflightCommand,
      themeCommand,
      traceCommand,
      secretCommand,
      triageCommand,
      cloudEnabled ? connectCommand : connectUnavailableCommand,
    ]),
    // Scripts consume the command result on stdout.
    Command.provideSync(References.LogToStderr, true),
  );

export const cli = makeCli();

export function runCli() {
  // Launched from inside an agent, SSHCode would pass that agent's markers to
  // every CLI, terminal and app it starts.
  dropInheritedAgentSessionMarkers(process.env);
  extendConnectionAttemptTimeout();
  keepOutboundFetchOnHttp1();
  const program = Command.run(cli, { version: packageJson.version }).pipe(
    Effect.scoped,
    Effect.provide(layerCliRuntime),
  );
  NodeRuntime.runMain(program, {
    teardown: (exit, onExit) => {
      const heavyExit = heavyCommandExitOverride();
      if (heavyExit !== undefined) {
        onExit(heavyExit);
        return;
      }
      Runtime.defaultTeardown(exit, onExit);
    },
  });
}
