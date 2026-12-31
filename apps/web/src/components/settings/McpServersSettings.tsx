import { usePrivacyLabel } from "../../hooks/usePrivacyMode";
import { useAtomValue } from "@effect/atom-react";
import {
  suggestMcpServerName,
  type AgentMcpServers,
  type EnvironmentId,
  type McpServerConfig,
  type McpServerProjectOverride,
  type McpServerTransport,
  type ProjectId,
  type ServerSettingsPatch,
} from "@t3tools/contracts";
import { CircleCheckIcon, InfoIcon, TriangleAlertIcon } from "lucide-react";
import { useMemo, useState } from "react";
import { cn } from "../../lib/utils";
import { requestConfirmDialog } from "../../confirmDialog";
import { useStableCallback } from "../../hooks/useStableCallback";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button, InlineButton } from "../ui/button";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Switch } from "../ui/switch";
import { Textarea } from "../ui/textarea";
import { searchableSetting } from "./settingsSearch";
import { useSettingsScope } from "./SettingsScopeContext";
import { SettingsRow, SettingsSection } from "./settingsLayout";
import { mcpFormText, readMcpForm, renamedProjectChoices } from "./mcpServerForm";
import { useEnvironmentSettingsSave } from "./useEnvironmentSettingsSave";
import { useMcpServerChecks, type McpServerCheckState } from "./useMcpServerChecks";

/** Where an edit lands: the environment's list, or one project's own entries. */
type Target = { readonly kind: "environment" } | { readonly kind: "project"; projectId: ProjectId };

interface Editor {
  readonly target: Target;
  readonly original?: string;
  readonly name: string;
  readonly text: string;
  readonly savedText?: string;
  readonly enabled: boolean;
  readonly notice?: string;
}

const PROJECT_SWITCH_LABELS = {
  default: "Same as everywhere",
  on: "On",
  off: "Off",
} as const;

const EXAMPLE = '{\n  "command": "my-mcp-server",\n  "args": [],\n  "env": {}\n}';

function transportSummary(transport: McpServerTransport): string {
  return transport.type === "stdio"
    ? [transport.command, ...transport.args].join(" ")
    : transport.url;
}

function ServerEditor({
  editor,
  busy,
  conflict,
  error,
  onChange,
  onSubmit,
  onCancel,
  onRemove,
}: {
  readonly editor: Editor;
  readonly busy: boolean;
  readonly conflict: boolean;
  readonly error: string;
  readonly onChange: (editor: Editor) => void;
  readonly onSubmit: () => void;
  readonly onCancel: () => void;
  readonly onRemove?: (() => void) | undefined;
}) {
  return (
    <div className="space-y-3 px-3 py-3 sm:px-4">
      <label className="block space-y-1.5">
        <span className="text-xs font-medium text-muted-foreground">Name</span>
        <Input
          aria-label="Server name"
          // A new server's form can open away from the button that asked for it.
          autoFocus={editor.original === undefined}
          disabled={busy}
          placeholder="github"
          value={editor.name}
          onChange={(event) => onChange({ ...editor, name: event.target.value })}
        />
      </label>
      {editor.notice ? (
        <p className="flex items-start gap-1.5 text-xs text-warning-foreground">
          <TriangleAlertIcon className="mt-px size-3.5 shrink-0" />
          Left out of the import, so fill these in: {editor.notice}.
        </p>
      ) : null}
      <label className="block space-y-1.5">
        <span className="text-xs font-medium text-muted-foreground">Configuration</span>
        <Textarea
          aria-label="Server configuration"
          disabled={busy}
          rows={8}
          value={editor.text}
          onChange={(event) => onChange({ ...editor, text: event.target.value })}
        />
      </label>
      <p className="text-xs text-muted-foreground">
        A command server uses command, args and env. It starts when an agent first uses it, or with
        every chat if you add "eager": true. A URL server uses url, headers and, for a registered
        OAuth app, oauth. Write keys as {"${ENV_VAR}"}.
      </p>
      {conflict || error ? (
        <p role="alert" className="text-xs text-destructive-foreground">
          {conflict
            ? "This configuration changed elsewhere. Copy your edits, then reopen the server."
            : error}
        </p>
      ) : null}
      <div className="flex items-center justify-between gap-2">
        <div className="flex gap-2">
          <Button size="sm" disabled={busy || conflict} onClick={onSubmit}>
            Save
          </Button>
          <Button size="sm" variant="outline" disabled={busy} onClick={onCancel}>
            Cancel
          </Button>
        </div>
        {onRemove ? (
          <Button
            size="sm"
            variant="destructive-outline"
            disabled={busy || conflict}
            onClick={onRemove}
          >
            Remove server
          </Button>
        ) : null}
      </div>
    </div>
  );
}

function ServerCheckLine({
  state,
  onAgain,
}: {
  readonly state: McpServerCheckState;
  readonly onAgain: () => void;
}) {
  if (state === "checking") return "Checking…";
  const Icon = state.works ? CircleCheckIcon : state.works === null ? InfoIcon : TriangleAlertIcon;
  return (
    <span className="flex items-start gap-1.5">
      <Icon
        aria-hidden
        className={cn(
          "mt-px size-3.5 shrink-0",
          state.works ? "text-success" : state.works === false && "text-warning",
        )}
      />
      <span className="wrap-anywhere">
        {state.text}
        {state.works === true ? null : (
          <>
            {" "}
            <InlineButton onClick={onAgain}>Check again</InlineButton>
          </>
        )}
      </span>
    </span>
  );
}

/** MCP servers agents get next to SSHCode's own tools, for the environment and the selected project. */
export function McpServersSettings({ environmentId }: { environmentId: EnvironmentId }) {
  const settings = useAtomValue(serverEnvironment.settingsValueAtom(environmentId));
  const canManage = useAtomValue(serverEnvironment.agentMcpServers.permissionAtom(environmentId));
  const { scope } = useSettingsScope();
  const projects =
    scope.kind === "project" || scope.kind === "checkout"
      ? scope.members.filter((member) => member.environmentId === environmentId)
      : [];
  const [editor, setEditor] = useState<Editor | null>(null);
  const [imports, setImports] = useState<AgentMcpServers | null | "loading">(null);
  const privateLabel = usePrivacyLabel();
  const { save, busy, error, setError } = useEnvironmentSettingsSave(environmentId);
  const readAgents = useAtomCommand(serverEnvironment.agentMcpServers, {
    label: "Read agent configs",
    reportFailure: false,
  });

  const tools = useEnvironmentQuery(serverEnvironment.toolsList({ environmentId, input: {} }));
  const problems = new Map(tools.data?.mcpServers.map(({ name, problem }) => [name, problem]));

  const checks = useMcpServerChecks(environmentId, settings?.mcpServers);
  const servers = settings?.mcpServers ?? {};
  const issues = settings?.mcpServerIssues ?? [];
  const projectEntries = (projectId: ProjectId) =>
    settings?.projectSettingsOverrides?.[projectId]?.mcpServers ?? {};
  const edit = (value: Editor | null) => {
    setEditor(value?.original ? { ...value, savedText: value.text } : value);
    setError("");
  };
  // A rename should not put an old command back over one saved in another window.
  const stored =
    editor?.original === undefined
      ? undefined
      : editor.target.kind === "environment"
        ? servers[editor.original]
        : projectEntries(editor.target.projectId)[editor.original];
  const transport = stored?.transport;
  const savedText = useMemo(() => transport && mcpFormText(transport), [transport]);
  const changed = editor?.savedText !== savedText;
  if (editor && changed && savedText !== undefined && editor.text === editor.savedText) {
    setEditor({ ...editor, text: savedText, savedText });
  }
  const conflict = changed && editor?.text !== savedText;

  async function toggleImports() {
    if (imports !== null) {
      setImports(null);
      return;
    }
    setImports("loading");
    setError("");
    const result = await readAgents({ environmentId, input: {} });
    if (result._tag === "Success") setImports(result.value);
    else {
      setImports(null);
      setError("Could not read your agents' settings.");
    }
  }

  const writeProject = (
    projectId: ProjectId,
    next: Record<string, McpServerProjectOverride>,
    projectMcpServerEdit: NonNullable<ServerSettingsPatch["projectMcpServerEdit"]>,
  ) =>
    save({
      projectSettingsOverrideKeys: ["mcpServers"],
      projectMcpServerEdit,
      projectSettingsOverrides: {
        [projectId]: { ...settings?.projectSettingsOverrides[projectId], mcpServers: next },
      },
    });

  async function submit() {
    if (!editor || conflict) return;
    let config: McpServerConfig;
    try {
      config = readMcpForm(editor.name, editor.text, stored?.enabled ?? editor.enabled);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Check the configuration.");
      return;
    }
    const renamed = editor.original !== undefined && editor.name !== editor.original;
    if (editor.target.kind === "environment") {
      if (editor.name !== editor.original && Object.hasOwn(servers, editor.name)) {
        setError("A server with this name already exists.");
        return;
      }
      const saved = await save({
        mcpServers: {
          ...(renamed ? { [editor.original!]: null } : {}),
          [editor.name]: {
            ...config,
            ...(renamed ? { from: editor.original! } : {}),
            only: !editor.original
              ? "new"
              : editor.text === editor.savedText
                ? "none"
                : "transport",
          },
        },
        ...(renamed && {
          projectSettingsOverrideKeys: ["mcpServers"],
          projectMcpServerEdit: { from: editor.original!, name: editor.name, only: "none" },
          projectSettingsOverrides: renamedProjectChoices(
            settings?.projectSettingsOverrides ?? {},
            editor.original!,
            editor.name,
          ),
        }),
      });
      if (!saved) return;
      edit(null);
      if (checks.supported && canManage && config.enabled)
        void checks.check([[editor.name, config.transport]]);
      return;
    }
    const projectId = editor.target.projectId;
    const own = { ...projectEntries(projectId) };
    if (editor.name !== editor.original && Object.hasOwn(own, editor.name)) {
      setError("This project already has a server with this name.");
      return;
    }
    if (renamed) delete own[editor.original!];
    own[editor.name] = config;
    const saved = await writeProject(projectId, own, {
      name: editor.name,
      ...(renamed ? { from: editor.original! } : {}),
      ...(editor.original ? { only: editor.text === editor.savedText ? "none" : "transport" } : {}),
    });
    if (saved) edit(null);
  }

  // Older servers still replace the list. Read it after the question and check the editor.
  const removeNow = useStableCallback(async (asked: Editor) => {
    if (!canManage || !settings || editor !== asked || !editor.original || conflict) return;
    if (editor.target.kind === "environment") {
      if (await save({ mcpServers: { [editor.original]: null } })) edit(null);
      return;
    }
    const { [editor.original]: removed, ...rest } = projectEntries(editor.target.projectId);
    if (!removed?.transport) return;
    if (await writeProject(editor.target.projectId, rest, { name: editor.original })) edit(null);
  });

  async function remove() {
    if (!editor?.original) return;
    const message = `Remove ${editor.original}?\nAgents lose its tools, and its settings can't be brought back.`;
    const confirmed =
      (await requestConfirmDialog(message, { variant: "destructive" })) ?? window.confirm(message);
    if (confirmed) await removeNow(editor);
  }

  const editorFor = (target: Target, name?: string) =>
    editor &&
    editor.target.kind === target.kind &&
    (target.kind === "environment" ||
      (editor.target.kind === "project" && editor.target.projectId === target.projectId)) &&
    editor.original === name ? (
      <ServerEditor
        editor={editor}
        busy={busy}
        // The own save can come back over the live settings before its answer does.
        conflict={conflict && !busy}
        error={error}
        onChange={setEditor}
        onSubmit={() => void submit()}
        onCancel={() => edit(null)}
        onRemove={name === undefined ? undefined : () => void remove()}
      />
    ) : null;

  const serverNames = Object.keys(servers);
  const checkable = checks.supported
    ? serverNames.flatMap((name) => {
        const server = servers[name]!;
        return server.enabled && problems.get(name) === undefined
          ? [[name, server.transport] as const]
          : [];
      })
    : [];
  const found = checkable.map(
    ([name, transport]) => [name, checks.stateOf(name, transport)] as const,
  );
  const checking = found.some(([, state]) => state === "checking");
  const allChecked = found.length > 1 && !checking && found.every(([, state]) => state !== null);
  const notWorking = serverNames.filter(
    (name) =>
      servers[name]!.enabled &&
      (problems.get(name) !== undefined ||
        found.some(
          ([server, state]) => server === name && state !== "checking" && state?.works === false,
        )),
  );
  const hasEnvironmentContent = serverNames.length > 0 || issues.some((issue) => !issue.projectId);

  return (
    <>
      <SettingsSection
        {...searchableSetting("mcp-servers")}
        headerAction={
          <div className="flex items-center gap-1.5">
            <Button
              size="xs"
              variant="ghost"
              disabled={!canManage || busy}
              onClick={() => void toggleImports()}
            >
              {imports === null ? "Import" : "Hide import"}
            </Button>
            {checkable.length > 0 ? (
              <Button
                size="xs"
                variant="ghost"
                disabled={!canManage || checking}
                onClick={() => void checks.check(checkable)}
              >
                {checking ? "Checking…" : "Check servers"}
              </Button>
            ) : null}
            <Button
              size="xs"
              variant="outline"
              disabled={!canManage || !settings || busy}
              onClick={() =>
                edit({ target: { kind: "environment" }, name: "", text: EXAMPLE, enabled: true })
              }
            >
              Add server
            </Button>
          </div>
        }
      >
        {!hasEnvironmentContent && editor?.target.kind !== "environment" && imports === null ? (
          <SettingsRow
            title="No servers yet"
            description="Add a command or URL server, or import the ones your other agents use."
          />
        ) : null}
        {/* Right below their buttons: under a long list of servers nobody would see them open. */}
        {editorFor({ kind: "environment" })}
        {imports === "loading" ? (
          <SettingsRow title="Reading your agents' settings…" />
        ) : imports !== null && imports.servers.length === 0 ? (
          <SettingsRow
            title="Nothing to import"
            description="None of your other agents has an MCP server set up."
          />
        ) : imports !== null ? (
          imports.servers.map((found) => (
            <SettingsRow
              key={JSON.stringify([found.name, found.transport, found.unsupported])}
              title={found.name}
              description={`From ${[...new Set(found.sources.map((source) => source.agent))].join(", ")}`}
              control={
                <Button
                  size="xs"
                  variant="outline"
                  disabled={!found.transport || busy}
                  onClick={() =>
                    found.transport &&
                    edit({
                      target: { kind: "environment" },
                      name: suggestMcpServerName(found.name, new Set(serverNames)),
                      text: mcpFormText(found.transport),
                      enabled: !found.sources.every((source) => source.disabled),
                      notice: [...found.valuesToEnter, ...found.dropped].join(", "),
                    })
                  }
                >
                  {found.unsupported ? "Not supported" : "Review"}
                </Button>
              }
            />
          ))
        ) : null}
        {allChecked ? (
          <p role="status" className="px-3 py-2 text-xs text-muted-foreground sm:px-4">
            {notWorking.length > 0
              ? `Not working: ${notWorking.join(", ")}.`
              : "No problems found."}
          </p>
        ) : null}
        {serverNames.map((name) => {
          const server = servers[name]!;
          const problem = server.enabled ? problems.get(name) : undefined;
          const checked = server.enabled ? checks.stateOf(name, server.transport) : null;
          return (
            <div key={name}>
              <SettingsRow
                title={name}
                description={
                  <span className="font-mono text-2xs">{transportSummary(server.transport)}</span>
                }
                status={
                  problem === undefined ? (
                    checked === null ? undefined : (
                      <ServerCheckLine
                        state={checked}
                        onAgain={() => void checks.check([[name, server.transport]])}
                      />
                    )
                  ) : (
                    <span className="flex items-start gap-1.5">
                      <TriangleAlertIcon className="mt-px size-3.5 shrink-0 text-warning" />
                      Not loaded: {problem}.
                    </span>
                  )
                }
                control={
                  <div className="flex items-center gap-2">
                    <Button
                      size="xs"
                      variant="ghost-muted"
                      disabled={!canManage || busy}
                      onClick={() =>
                        edit({
                          target: { kind: "environment" },
                          original: name,
                          name,
                          enabled: server.enabled,
                          text: mcpFormText(server.transport),
                        })
                      }
                    >
                      Edit
                    </Button>
                    <Switch
                      aria-label={`Give agents ${name}`}
                      checked={server.enabled}
                      disabled={!canManage || busy}
                      onCheckedChange={(enabled) =>
                        void save({
                          mcpServers: { [name]: { ...server, enabled, only: "enabled" } },
                        })
                      }
                    />
                  </div>
                }
              />
              {editorFor({ kind: "environment" }, name)}
            </div>
          );
        })}
        {issues
          .filter((issue) => !issue.projectId)
          .map((issue) => (
            <SettingsRow
              key={`issue:${issue.name}`}
              title={
                <span className="flex items-center gap-1.5">
                  <TriangleAlertIcon className="size-3.5 text-warning" />
                  {issue.name}
                </span>
              }
              description={`Not loaded: ${issue.reason} Fix it in this computer's settings.json.`}
            />
          ))}
        {error && editor === null ? (
          <p role="alert" className="px-3 py-2 text-xs text-destructive-foreground sm:px-4">
            {error}
          </p>
        ) : null}
        <SettingsRow
          title="Agents that load them"
          description="All but Claude RC Terminal, outside OpenCode servers and older Pi and Step Code versions."
        />
      </SettingsSection>
      {projects.map((project) => {
        const projectId = project.id;
        const own = projectEntries(projectId);
        const ownNames = Object.keys(own).filter((name) => own[name]?.transport !== undefined);
        const target: Target = { kind: "project", projectId };
        return (
          <SettingsSection
            key={`${project.environmentId}:${projectId}`}
            title={`MCP servers for ${privateLabel("Project", project.id, project.title)}${project.environmentLabel ? ` on ${privateLabel("Computer", project.environmentId, project.environmentLabel)}` : ""}`}
            headerAction={
              <Button
                size="xs"
                variant="outline"
                disabled={!canManage || !settings || busy}
                onClick={() => edit({ target, name: "", text: EXAMPLE, enabled: true })}
              >
                Add for this project
              </Button>
            }
          >
            {editorFor(target)}
            {serverNames.map((name) => {
              const entry = own[name];
              const value: keyof typeof PROJECT_SWITCH_LABELS =
                entry === undefined || entry.transport !== undefined
                  ? "default"
                  : entry.enabled
                    ? "on"
                    : "off";
              return (
                <SettingsRow
                  key={name}
                  title={name}
                  description={
                    entry?.transport !== undefined
                      ? "Replaced by this project's own server below."
                      : `Everywhere else: ${servers[name]!.enabled ? "on" : "off"}`
                  }
                  control={
                    <Select
                      value={value}
                      disabled={!canManage || busy || entry?.transport !== undefined}
                      onValueChange={(next) => {
                        const { [name]: _old, ...rest } = own;
                        void writeProject(
                          projectId,
                          next === "default"
                            ? rest
                            : { ...rest, [name]: { enabled: next === "on" } },
                          { name, only: "inherited" },
                        );
                      }}
                    >
                      <SelectTrigger size="sm" aria-label={`${name} in this project`}>
                        <SelectValue>{PROJECT_SWITCH_LABELS[value]}</SelectValue>
                      </SelectTrigger>
                      <SelectPopup>
                        {(["default", "on", "off"] as const).map((option) => (
                          <SelectItem key={option} value={option}>
                            {PROJECT_SWITCH_LABELS[option]}
                          </SelectItem>
                        ))}
                      </SelectPopup>
                    </Select>
                  }
                />
              );
            })}
            {ownNames.map((name) => {
              const entry = own[name]!;
              return (
                <div key={`own:${name}`}>
                  <SettingsRow
                    title={name}
                    description={
                      <span className="font-mono text-2xs">
                        {transportSummary(entry.transport!)}
                      </span>
                    }
                    control={
                      <div className="flex items-center gap-2">
                        <Button
                          size="xs"
                          variant="ghost-muted"
                          disabled={!canManage || busy}
                          onClick={() =>
                            edit({
                              target,
                              original: name,
                              name,
                              enabled: entry.enabled,
                              text: mcpFormText(entry.transport!),
                            })
                          }
                        >
                          Edit
                        </Button>
                        <Switch
                          aria-label={`Give agents ${name} in this project`}
                          checked={entry.enabled}
                          disabled={!canManage || busy}
                          onCheckedChange={(enabled) =>
                            void writeProject(
                              projectId,
                              { ...own, [name]: { ...entry, enabled } },
                              { name, only: "enabled" },
                            )
                          }
                        />
                      </div>
                    }
                  />
                  {editorFor(target, name)}
                </div>
              );
            })}
            {issues
              .filter((issue) => issue.projectId === projectId)
              .map((issue) => (
                <SettingsRow
                  key={`issue:${issue.name}`}
                  title={
                    <span className="flex items-center gap-1.5">
                      <TriangleAlertIcon className="size-3.5 text-warning" />
                      {issue.name}
                    </span>
                  }
                  description={`Not loaded: ${issue.reason}`}
                />
              ))}
            {serverNames.length === 0 && ownNames.length === 0 ? (
              <SettingsRow
                title="No servers for this project"
                description="Servers added here load only in this project's chats."
              />
            ) : null}
          </SettingsSection>
        );
      })}
    </>
  );
}
