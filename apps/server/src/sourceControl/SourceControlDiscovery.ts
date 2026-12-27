import {
  type SourceControlDiscoveryInput,
  type SourceControlDiscoveryResult,
  type SourceControlProviderDiscoveryItem,
  type SourceControlProviderKind,
  type VcsDiscoveryItem,
  type VcsDriverKind,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import { BUILT_IN_SOURCE_CONTROL_KINDS } from "./builtInDrivers.ts";
import * as ServerConfig from "../config.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import { detailFromCause, firstNonEmptyLine } from "@t3tools/source-control-core/server/discovery";
import * as SourceControlProviderRegistry from "./SourceControlProviderRegistry.ts";

interface DiscoveryProbe {
  readonly label: string;
  readonly executable?: string;
  readonly versionArgs?: ReadonlyArray<string>;
  readonly implemented: boolean;
  readonly installHint: string;
}

type VcsProbe = DiscoveryProbe & {
  readonly kind: VcsDriverKind;
  readonly executable: string;
  readonly versionArgs: ReadonlyArray<string>;
};

interface DiscoveryProbeResult<Kind extends string> {
  readonly kind: Kind;
  readonly label: string;
  readonly executable?: string;
  readonly implemented: boolean;
  readonly status: "available" | "missing";
  readonly version: Option.Option<string>;
  readonly installHint: string;
  readonly detail: Option.Option<string>;
}

const VCS_PROBES: ReadonlyArray<VcsProbe> = [
  {
    kind: "git",
    label: "Git",
    executable: "git",
    versionArgs: ["--version"],
    implemented: true,
    installHint: "Install Git from https://git-scm.com/downloads or with your package manager.",
  },
  {
    kind: "jj",
    label: "Jujutsu",
    executable: "jj",
    versionArgs: ["--version"],
    implemented: false,
    installHint: "Install Jujutsu with `brew install jj` or from https://github.com/jj-vcs/jj.",
  },
];

export class SourceControlDiscovery extends Context.Service<
  SourceControlDiscovery,
  {
    readonly discover: Effect.Effect<SourceControlDiscoveryResult>;
    readonly scan: (
      input: SourceControlDiscoveryInput,
    ) => Effect.Effect<SourceControlDiscoveryResult>;
    readonly cached: Effect.Effect<SourceControlDiscoveryResult | null>;
  }
>()("t3/sourceControl/SourceControlDiscovery") {}

/** @public Service construction is part of the canonical Effect module API. */
export const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const platform = yield* HostProcess.Platform;
  const process = yield* VcsProcess.VcsProcess;
  const sourceControlProviders = yield* SourceControlProviderRegistry.SourceControlProviderRegistry;
  // Snapshot readers need a complete inventory even when Settings checks
  // tools separately. Replace each row as it answers, in registry order.
  const systems = new Map<VcsDriverKind, VcsDiscoveryItem>();
  const providers = new Map<SourceControlProviderKind, SourceControlProviderDiscoveryItem>();
  const remember = (result: SourceControlDiscoveryResult) =>
    Effect.sync(() => {
      for (const item of result.versionControlSystems) systems.set(item.kind, item);
      for (const item of result.sourceControlProviders) providers.set(item.kind, item);
      return result;
    });
  const cached = Effect.sync(() => {
    const versionControlSystems = VCS_PROBES.flatMap(({ kind }) => systems.get(kind) ?? []);
    const sourceControlProviders = BUILT_IN_SOURCE_CONTROL_KINDS.flatMap(
      (kind) => providers.get(kind) ?? [],
    );
    return versionControlSystems.length === VCS_PROBES.length &&
      sourceControlProviders.length === BUILT_IN_SOURCE_CONTROL_KINDS.length
      ? { versionControlSystems, sourceControlProviders }
      : null;
  });

  const probe = <Kind extends VcsDriverKind>(
    input: DiscoveryProbe & { readonly kind: Kind },
  ): Effect.Effect<DiscoveryProbeResult<Kind>> => {
    const executable = input.executable;
    const versionArgs = input.versionArgs;

    if (!executable || !versionArgs) {
      return Effect.succeed({
        kind: input.kind,
        label: input.label,
        implemented: input.implemented,
        status: "missing" as const,
        version: Option.none<string>(),
        installHint: input.installHint,
        detail: Option.some(input.installHint),
      } satisfies DiscoveryProbeResult<Kind>);
    }

    return process
      .run({
        operation: "source-control.discovery.probe",
        command: executable,
        args: versionArgs,
        cwd: config.cwd,
        timeoutMs: 5_000,
        maxOutputBytes: 8_000,
        appendTruncationMarker: true,
      })
      .pipe(
        Effect.map(
          (result) =>
            ({
              kind: input.kind,
              label: input.label,
              executable,
              implemented: input.implemented,
              status: "available" as const,
              version: Option.orElse(firstNonEmptyLine(result.stdout), () =>
                firstNonEmptyLine(result.stderr),
              ),
              installHint: input.installHint,
              detail: Option.none<string>(),
            }) satisfies DiscoveryProbeResult<Kind>,
        ),
        Effect.catch((cause) =>
          Effect.succeed({
            kind: input.kind,
            label: input.label,
            executable,
            implemented: input.implemented,
            status: "missing" as const,
            version: Option.none<string>(),
            installHint: input.installHint,
            detail: detailFromCause(cause),
          } satisfies DiscoveryProbeResult<Kind>),
        ),
      );
  };

  const vcsProbes = VCS_PROBES.map((entry) => ({
    kind: entry.kind,
    run: probe(
      entry.kind === "git" && platform === "darwin"
        ? { ...entry, installHint: "Run `xcode-select --install` in Terminal to install Git." }
        : entry,
    ),
  }));
  const discover = Effect.all(
    {
      versionControlSystems: Effect.all(
        vcsProbes.map((entry) => entry.run),
        { concurrency: "unbounded" },
      ),
      sourceControlProviders: sourceControlProviders.discover,
    },
    { concurrency: "unbounded" },
  ).pipe(Effect.flatMap(remember));

  const scan: SourceControlDiscovery["Service"]["scan"] = Effect.fnUntraced(function* ({ probe }) {
    if (probe === undefined) return yield* discover;
    if (probe === "list") {
      return {
        probes: [
          ...vcsProbes.map(({ kind }) => ({ vcs: kind })),
          ...BUILT_IN_SOURCE_CONTROL_KINDS.map((provider) => ({ provider })),
        ],
        versionControlSystems: [],
        sourceControlProviders: [],
      };
    }
    if ("vcs" in probe) {
      const entry = vcsProbes.find(({ kind }) => kind === probe.vcs);
      return yield* remember({
        versionControlSystems: entry ? [yield* entry.run] : [],
        sourceControlProviders: [],
      });
    }
    const host = yield* (
      sourceControlProviders.discoverProvider?.(probe.provider) ?? Effect.undefined
    );
    return yield* remember({
      versionControlSystems: [],
      sourceControlProviders: host ? [host] : [],
    });
  });

  return SourceControlDiscovery.of({ cached, discover, scan });
});

export const layer = Layer.effect(SourceControlDiscovery, make);
