import {
  agentBehaviorLevels,
  type ServerConfig,
  type ModelSelection,
  type ServerProvider,
} from "@t3tools/contracts";
import {
  defaultModelOptions,
  turnEffortOptionId,
  desktopPluginReasons,
} from "@t3tools/shared/harnessDefaults";

export interface HarnessComputer {
  readonly label: string;
  readonly serverConfig: Pick<ServerConfig, "settings" | "providers" | "environment"> | null;
}

type Value = { text: string; key?: string; note?: string; reason?: string };
const value = (text: string, key = text, note?: string): Value => ({
  text,
  key,
  ...(note ? { note } : {}),
});
const unknown: Value = { text: "Not reported" };

/** SSHCode's explicit Claude window wins at launch. A probe tells us what
 * was configured for a new session, never what an older session picked up. */
export function launchCompaction(provider: ServerProvider, config: unknown) {
  const override =
    provider.driver === "claudeAgent" &&
    config &&
    typeof config === "object" &&
    "autoCompactWindow" in config
      ? Number(config.autoCompactWindow)
      : 0;
  if (Number.isSafeInteger(override) && override > 0)
    return { tokens: override, source: "SSHCode" };
  const tokens = provider.nativeAutoCompactTokens;
  if (tokens === undefined) return undefined;
  return tokens === null
    ? null
    : {
        tokens,
        source: provider.driver === "claudeAgent" ? "settings.json" : "Codex config",
      };
}

export function defaultEffort(provider: ServerProvider, slug?: string) {
  const model =
    slug === undefined
      ? (provider.models.find((item) => item.isDefault) ?? provider.models[0])
      : provider.models.find((item) => item.slug === slug);
  const id = turnEffortOptionId(provider.driver, model);
  if (!id || !model) return undefined;
  return defaultModelOptions(model).find((option) => option.id === id)?.value;
}

function field(label: string, cells: readonly Value[]) {
  // Never announce a mismatch just because an older server omitted a field.
  const known = new Set(cells.flatMap((cell) => (cell.key === undefined ? [] : [cell.key])));
  return {
    label,
    different: known.size > 1,
    values: cells.map(({ text, note, reason }) => ({ text, note, ...(reason ? { reason } : {}) })),
  };
}

function inventory(
  label: string,
  lists: readonly (readonly string[] | undefined)[],
  showNames = false,
) {
  const sets = lists.map((list) => list && new Set(list));
  return field(
    label,
    sets.map((set) => {
      if (!set) return unknown;
      const sorted = [...set].sort();
      const extras = sorted.filter((name) => sets.some((other) => other && !other.has(name)));
      const names = showNames ? sorted : extras;
      const detail =
        names.slice(0, 3).join(", ") + (names.length > 3 ? ` +${names.length - 3}` : "");
      return value(
        showNames ? detail || "None" : String(set.size),
        sorted.join("\n"),
        !showNames && detail ? "Extra here · " + detail : undefined,
      );
    }),
  );
}

/** Separate an entire machine-bound integration from a missing item within
 * one that both machines have. The latter must remain a real difference. */
function sharedInventory(
  label: string,
  roles: readonly string[],
  lists: readonly (readonly string[] | undefined)[],
  local: (name: string, index: number) => boolean,
) {
  const common = lists.map((entries, i) => entries?.filter((name) => !local(name, i)));
  const row = inventory(label, common);
  return {
    ...row,
    values: row.values.map((cell, i) => {
      const extra = [...new Set(lists[i]?.filter((name) => local(name, i)))];
      if (!extra.length) return cell;
      const head = extra.slice(0, 2).join(", ");
      const detail =
        "Connected on " +
        roles[i] +
        " · " +
        head +
        (extra.length > 2 ? " +" + (extra.length - 2) : "");
      return { ...cell, note: cell.note ? cell.note + " · " + detail : detail };
    }),
  };
}

export function compareHarnesses(computers: readonly HarnessComputer[]) {
  const hosts = computers.flatMap(({ label, serverConfig }) =>
    serverConfig
      ? [
          {
            label,
            settings: serverConfig.settings,
            providers: serverConfig.providers,
            environment: serverConfig.environment,
          },
        ]
      : [],
  );
  const roles = hosts.map(({ environment }) =>
    environment.platform?.os === "darwin"
      ? "Mac"
      : environment.platform?.os === "linux"
        ? "Linux"
        : "",
  );
  const paired = hosts.length === 2 && roles.includes("Mac") && roles.includes("Linux");
  const levels = hosts.map((host) => agentBehaviorLevels(host.settings.agentBehavior));
  const agents = [
    field(
      "Server",
      hosts.map((host, i) =>
        value(
          host.environment.serverVersion,
          paired && roles[i] === "Linux"
            ? host.environment.serverVersion.replace(/\+[a-f0-9]{16}$/, "")
            : host.environment.serverVersion,
        ),
      ),
    ),
    ...(
      [
        ["tokens", "Token use"],
        ["subagents", "Subagents"],
        ["verification", "Verification"],
        ["questions", "Questions"],
        ["replies", "Reply length"],
      ] as const
    ).map(([key, label]) =>
      field(
        label,
        levels.map((settings) => value(settings[key])),
      ),
    ),
  ];
  const groups = [{ id: "sshcode", name: "SSHCode", rows: agents }];
  const byHost = hosts.map((host) => new Map(host.providers.map((p) => [p.instanceId, p])));
  const ids = new Set(
    hosts.flatMap(({ providers }) => providers.filter((p) => p.enabled).map((p) => p.instanceId)),
  );
  for (const id of ids) {
    const providers = byHost.map((items) => items.get(id));
    const first = providers.find((p) => p?.enabled);
    if (!first) continue;
    const owner = providers.findIndex((p) => p?.enabled);
    const localOnly = paired && providers[1 - owner] === undefined;
    const ready = providers.map((p) =>
      p?.enabled && p.installed && p.availability !== "unavailable" ? p : undefined,
    );
    const read = (label: string, f: (p: ServerProvider, index: number) => Value) =>
      field(
        label,
        ready.map((provider, i) => (provider ? f(provider, i) : unknown)),
      );
    const rows = [
      field(
        "Availability",
        providers.map((p, i) =>
          localOnly
            ? p
              ? value(p.status, undefined, "Configured on " + roles[i])
              : unknown
            : value(
                !p
                  ? "Not configured"
                  : !p.enabled
                    ? "Disabled"
                    : p.availability === "unavailable"
                      ? "Unavailable"
                      : !p.installed
                        ? "Not installed"
                        : p.status,
              ),
        ),
      ),
      read("Version", (p) => (p.version ? value(p.version) : unknown)),
      read("Default model", (p) => {
        const model = p.models.find((m) => m.isDefault) ?? p.models[0];
        return model
          ? value(
              model.name,
              model.slug,
              p.nativeModelDefaults?.model && model.slug !== p.nativeModelDefaults.model
                ? "SSHCode override"
                : undefined,
            )
          : unknown;
      }),
    ];
    const tracked = new Set(
      ready.flatMap(
        (p) =>
          p?.models
            .filter((m) =>
              m.capabilities?.optionDescriptors?.some(
                (d) => d.type === "select" && d.effortSource === "personal",
              ),
            )
            .map((m) => m.slug) ?? [],
      ),
    );
    const effortCell = (provider: ServerProvider, slug?: string) => {
      const model =
        slug === undefined
          ? (provider.models.find((m) => m.isDefault) ?? provider.models[0])
          : provider.models.find((m) => m.slug === slug);
      if (!model) return unknown;
      const effort = defaultEffort(provider, model.slug);
      const descriptor = model.capabilities?.optionDescriptors?.find(
        (o) => o.id === turnEffortOptionId(provider.driver, model),
      );
      const source = descriptor?.type === "select" ? descriptor.effortSource : undefined;
      const fallback = descriptor?.type === "select" ? descriptor.harnessValue : undefined;
      return effort
        ? value(
            String(effort),
            [effort, source ?? "native", fallback].join("/"),
            source === "personal"
              ? fallback
                ? "Your choice · SSHCode default " + fallback
                : "Your choice"
              : source === "harness"
                ? "SSHCode default"
                : undefined,
          )
        : unknown;
    };
    if (
      ready.some(
        (p) => p && turnEffortOptionId(p.driver, p.models.find((m) => m.isDefault) ?? p.models[0]),
      ) ||
      tracked.size
    ) {
      rows.push(
        read("Default effort", (p) => effortCell(p)),
        ...[...tracked].flatMap((slug) => {
          if (
            ready.every(
              (p) => !p || (p.models.find((m) => m.isDefault) ?? p.models[0])?.slug === slug,
            )
          )
            return [];
          const name =
            ready.flatMap((p) => p?.models.find((m) => m.slug === slug)?.name ?? [])[0] ?? slug;
          return [read(name + " effort", (p) => effortCell(p, slug))];
        }),
        read("Auto-compact", (p, i) => {
          const compact = launchCompaction(p, hosts[i]?.settings.providerInstances[id]?.config);
          if (compact === undefined) return unknown;
          return compact === null
            ? value("Harness default")
            : value(compact.tokens.toLocaleString("en-US"), String(compact.tokens), compact.source);
        }),
        read("Home instructions", (p) => {
          const home = p.homeInstructions;
          if (home === undefined) return unknown;
          const label = home?.signature ? home.name : "None";
          return value(
            label,
            home?.signature ?? "none",
            home?.machineNote ? "Plus machine notes" : undefined,
          );
        }),
      );
    }
    const models = ready.map((p) =>
      p?.models.filter((m) => !m.unavailableReason && !m.isLegacy).map((m) => m.slug),
    );
    const routes = models.map((list) => new Set(list?.map((slug) => slug.split("/")[0])));
    rows.push(
      sharedInventory("Models", roles, models, (name, i) => {
        if (!paired || first.driver !== "opencode" || !ready[1 - i]) return false;
        const integration = name.split("/")[0]!;
        // Local engines and account-backed catalogs are per-machine. Never
        // infer a login, and keep model drift within a shared route visible.
        return (
          /^(?:ollama|github-copilot|mistral)$/.test(integration) &&
          !routes[1 - i]?.has(integration)
        );
      }),
    );
    if (first.driver === "codex") {
      rows.push(
        inventory(
          "Audio input",
          ready.map((p) =>
            p?.models
              .filter((m) => m.capabilities?.audioInput === true && !m.unavailableReason)
              .map((m) => m.slug),
          ),
          true,
        ),
      );
    }
    const skills = ready.map((p) =>
      p?.skills
        .filter((s) => s.enabled)
        .map((s) => {
          // ACP can expose the same shared skill under each discovery root.
          if (first.driver === "acpRegistry" && s.path?.startsWith("acp://skill/")) {
            const plain = s.name.replace(/^(?:agents|claude|codex|cursor):/, "");
            if (
              plain !== s.name &&
              ready.some(
                (other) => other !== p && other?.skills.some((x) => x.enabled && x.name === plain),
              ) &&
              p.skills.some(
                (x) =>
                  x.enabled &&
                  x.name !== s.name &&
                  x.name.replace(/^(?:agents|claude|codex|cursor):/, "") === plain,
              )
            )
              return plain;
          }
          return s.name;
        }),
    );
    // A vendor-managed folder does not imply a platform requirement.
    // Count missing portable skills even when one CLI installed them itself.
    rows.push(inventory("Enabled skills", skills));
    groups.push({
      id: "provider:" + id,
      name:
        first.displayName &&
        !hosts.some((host) =>
          host.providers.some(
            (p) => p.enabled && p.instanceId !== id && p.displayName === first.displayName,
          ),
        )
          ? first.displayName
          : first.displayName
            ? first.displayName + " · " + id
            : id,
      rows: rows.filter((row) => row.values.some(({ text }) => text !== unknown.text)),
    });
  }
  const mac = roles.indexOf("Mac");
  if (paired && mac >= 0) {
    const enabled = new Set(
      hosts[mac]!.providers.flatMap((p) =>
        p.enabled && p.driver === "codex" ? (p.desktopPlugins ?? []) : [],
      ),
    );
    if (enabled.size)
      groups.push({
        id: "desktop-plugins",
        name: "Desktop plugins",
        rows: [...enabled].map((id) => {
          const plugin = desktopPluginReasons[id];
          return field(
            plugin.label,
            roles.map((role) =>
              role === "Mac" ? { text: "Mac only", reason: plugin.reason } : { text: "—" },
            ),
          );
        }),
      });
  }
  return {
    hosts: hosts.map(({ label }) => label),
    ids: hosts.map(({ environment }) => environment.environmentId),
    groups,
    differences: groups.reduce(
      (sum, group) => sum + group.rows.filter((row) => row.different).length,
      0,
    ),
    refreshing: hosts.some((host) => host.providers.some((p) => p.enabled && p.refreshing)),
  };
}

export function comparisonSummary(comparison: ReturnType<typeof compareHarnesses>) {
  const { hosts, differences, refreshing } = comparison;
  // One computer has nothing to compare, so a check in progress changes nothing it says.
  if (hosts.length < 2) return "Versions, effort and compaction";
  if (differences === 0) return refreshing ? "Checking harnesses…" : "No differences found";
  return `${differences} ${differences === 1 ? "difference" : "differences"} across ${hosts.length} computers${refreshing ? " · checking…" : ""}`;
}

export interface SessionConfiguration {
  readonly title: string;
  readonly rows: readonly { label: string; text: string }[];
  readonly changed: boolean;
}

export interface ReportedContext {
  readonly maxTokens?: number | null | undefined;
  readonly autoCompactThreshold?: number | null | undefined;
  readonly compactsAutomatically?: boolean | null | undefined;
}

/** A saved preference isn't evidence that an already-running session uses it.
 * Keep native reports and the next launch's settings on distinct lines. */
export function sessionConfiguration(
  server: HarnessComputer["serverConfig"],
  selection: ModelSelection,
  reported: ModelSelection | null | undefined,
  usage: ReportedContext | null | undefined,
): SessionConfiguration | null {
  const provider = server?.providers.find((p) => p.instanceId === selection.instanceId);
  if (!provider || !server) return null;
  const observed = reported?.instanceId === selection.instanceId ? reported : null;
  const model = (choice: ModelSelection) =>
    provider.models.find((entry) => entry.slug === choice.model)?.name ?? choice.model;
  const id = turnEffortOptionId(
    provider.driver,
    provider.models.find((item) => item.slug === selection.model),
  );
  const effort = (choice: ModelSelection | null) => {
    if (!id) return undefined;
    const raw = choice?.options?.find((option) => option.id === id)?.value;
    return typeof raw === "string" ? raw : undefined;
  };
  const selected = effort(selection);
  const live = effort(observed);
  const fallback = defaultEffort(provider, selection.model);
  const compact = launchCompaction(
    provider,
    server.settings.providerInstances[selection.instanceId]?.config,
  );
  // Only a live Claude summary supplies the auto-compact flag. Older
  // readings put the catalog maximum in maxTokens. The trigger includes a
  // reserve and is never directly comparable to Claude's configured window.
  const matches = !reported || observed !== null;
  const automatic = matches ? usage?.compactsAutomatically : null;
  const trigger = matches && automatic !== false ? usage?.autoCompactThreshold : null;
  const window = provider.driver === "claudeAgent" && automatic != null ? usage?.maxTokens : null;
  const comparable = provider.driver === "claudeAgent" ? window : trigger;
  const changed = !!comparable && !!compact && comparable !== compact.tokens;
  const rows = [
    { label: observed ? "Reported model" : "Selected model", text: model(observed ?? selection) },
  ];
  if (observed && selection.model !== observed.model)
    rows.push({ label: "Selected model", text: model(selection) });
  if (live) rows.push({ label: "Reported effort", text: live });
  if (selected && selected !== live) rows.push({ label: "Selected effort", text: selected });
  if (fallback && !selected && !live)
    rows.push({ label: "Default effort", text: String(fallback) });
  if (window) rows.push({ label: "Reported window", text: window.toLocaleString("en-US") });
  if (trigger) rows.push({ label: "Compacts at", text: trigger.toLocaleString("en-US") });
  if (automatic === false) rows.push({ label: "Auto-compact", text: "Off" });
  if (compact)
    rows.push({
      label: provider.driver === "claudeAgent" ? "New session window" : "New session limit",
      text: compact.tokens.toLocaleString("en-US") + " · " + compact.source,
    });
  if (provider.version) rows.push({ label: "Installed version", text: provider.version });
  const name = provider.displayName ?? provider.driver;
  return { title: changed ? "Compaction differs" : name, rows, changed };
}
