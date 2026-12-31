import { useAtomValue } from "@effect/atom-react";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import type {
  EnvironmentId,
  ServerProvider,
  SharedSkill,
  SharedSkillsCommand,
} from "@t3tools/contracts";
import { SearchIcon } from "lucide-react";
import { useState } from "react";

import { requestConfirmDialog } from "../../confirmDialog";
import { isElectron } from "../../env";
import { ensureLocalApi } from "../../localApi";
import { usePrimaryEnvironmentId } from "../../state/environments";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useSharedSkillsCatalog } from "../../state/useSharedSkills";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { InputGroup, InputGroupAddon, InputGroupInput } from "../ui/input-group";
import { ListState } from "../ui/list-state";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import {
  filterSkillRows,
  skillRows,
  SKILL_USE_LABELS,
  type SkillRow,
  type SkillUse,
} from "./skillRows";
import { SettingsRow, SettingsSection } from "./settingsLayout";
import { useEnvironmentSettingsSave } from "./useEnvironmentSettingsSave";

/** More rows than this start folded, so MCP servers and tools below stay within reach. */
const SHOWN_SKILLS = 10;
const NO_PROVIDERS: ReadonlyArray<ServerProvider> = [];

function commandError(result: AtomCommandResult<unknown, unknown>): string | null {
  if (result._tag === "Success" || isAtomCommandInterrupted(result)) return null;
  const cause = squashAtomCommandFailure(result);
  return cause instanceof Error ? cause.message : "Could not update skills.";
}

interface SkillsProps {
  readonly environmentLabel: string | null;
  readonly showMachineNote: boolean;
  readonly providers?: ReadonlyArray<ServerProvider> | undefined;
  /** False on older servers, which only know the shared library. */
  readonly defaults?: boolean;
}

export function SharedSkillsSettings({
  environmentId,
  ...props
}: SkillsProps & { readonly environmentId: EnvironmentId | null }) {
  return environmentId === null ? (
    <SettingsSection id="skills" title="Skills">
      <ListState
        size="compact"
        title="No computer connected"
        description="Connect a computer to manage skills."
      />
    </SettingsSection>
  ) : (
    <ComputerSkills key={environmentId} environmentId={environmentId} {...props} />
  );
}

/**
 * Every skill agents on one computer can load, once: those in the shared library and those an
 * agent brings itself. One choice per skill covers the library's own switch and the defaults
 * chats start with.
 */
function ComputerSkills({
  environmentId,
  environmentLabel,
  showMachineNote,
  providers = NO_PROVIDERS,
  defaults = false,
}: SkillsProps & { readonly environmentId: EnvironmentId }) {
  const catalog = useSharedSkillsCatalog(environmentId, { listed: true });
  const tools = useEnvironmentQuery(
    defaults ? serverEnvironment.toolsList({ environmentId, input: {} }) : null,
  );
  const settings = useAtomValue(serverEnvironment.settingsValueAtom(environmentId));
  const { save, busy: saving, error, setError } = useEnvironmentSettingsSave(environmentId);
  const run = useAtomCommand(serverEnvironment.sharedSkillsCommand, { reportFailure: false });
  const [folderPath, setFolderPath] = useState("");
  const [gitUrl, setGitUrl] = useState("");
  const [running, setRunning] = useState(false);
  const [adding, setAdding] = useState(false);
  const [search, setSearch] = useState("");
  const [showAll, setShowAll] = useState(false);
  // Agents are only asked for their skills now and then, so their lists still hold a removed one.
  const [removed, setRemoved] = useState<ReadonlyArray<string>>([]);
  // Both kinds of change ask for the same permission.
  const canChange = useAtomValue(serverEnvironment.updateSettings.permissionAtom(environmentId));
  const busy = running || saving || !canChange;
  // The picker shows the folders of this machine, so another computer's path is typed.
  const canPickFolder = usePrimaryEnvironmentId() === environmentId && isElectron;

  const command = async (input: SharedSkillsCommand): Promise<boolean> => {
    if (busy) return false;
    setRunning(true);
    setError("");
    try {
      const result = await run({ environmentId, input });
      const message = commandError(result);
      if (message) {
        setError(message);
        return false;
      }
      return true;
    } finally {
      setRunning(false);
    }
  };

  const addFolder = async () => {
    let folder = folderPath.trim();
    if (canPickFolder) {
      const picked = await ensureLocalApi().dialogs.pickFolder();
      if (!picked) return;
      folder = picked;
    }
    if (folder.length === 0) return;
    if (await command({ type: "addFolder", path: folder }))
      setFolderPath((current) => (current === folderPath ? "" : current));
  };

  const remove = async (skill: SharedSkill) => {
    const confirmed = await requestConfirmDialog(
      `Remove ${skill.name}?\nIts folder is deleted from the shared library on this computer. No agent gets it anymore.`,
      { variant: "destructive" },
    );
    if (!confirmed) return;
    const gone = await command({
      type: "remove",
      name: skill.name,
      directoryName: skill.directoryName,
    });
    if (gone) setRemoved((names) => [...names, skill.name.toLowerCase()]);
  };

  const setDefault = (name: string, on: boolean) => {
    const others = (settings?.disabledSkills ?? []).filter(
      (other) => other.toLowerCase() !== name.toLowerCase(),
    );
    return save({ disabledSkillName: name, disabledSkills: on ? others : [...others, name] });
  };

  const choose = async (row: SkillRow, use: SkillUse) => {
    setError("");
    if (use === "off") {
      await command({ type: "setSharing", name: row.name, enabled: false });
      return;
    }
    // The default first, so a skill that comes back "when a chat asks" is never on in between.
    if (row.startsOff !== (use === "asked") && !(await setDefault(row.name, use === "on"))) return;
    if (row.use === "off") await command({ type: "setSharing", name: row.name, enabled: true });
  };

  const rows = skillRows({
    library: catalog?.skills ?? [],
    found: (tools.data?.skills ?? []).filter(
      (skill) => !removed.includes(skill.name.toLowerCase()),
    ),
    disabledSkills: settings?.disabledSkills ?? [],
    providers,
  });
  const matching = filterSkillRows(rows, search);
  const folds = search.trim() === "" && !showAll && matching.length > SHOWN_SKILLS + 2;
  const shown = folds ? matching.slice(0, SHOWN_SKILLS) : matching;
  const sharedWith = catalog?.skills.find((skill) => skill.enabled)?.harnesses;
  const addForm = adding || (catalog !== null && rows.length === 0);

  return (
    <SettingsSection
      id="skills"
      title="Skills"
      headerAction={
        addForm !== adding ? undefined : (
          <Button size="xs" variant="outline" onClick={() => setAdding(!adding)}>
            {adding ? "Done" : "Add skill"}
          </Button>
        )
      }
    >
      <SettingsRow
        title="What agents know how to do"
        description={
          <>
            {showMachineNote
              ? `Skills are stored on each computer. This list is from ${environmentLabel ?? "the first selected computer"}. `
              : ""}
            {sharedWith
              ? `The shared library goes to ${sharedWith}. `
              : "Installed once, then shared with the agents SSHCode runs. "}
            {defaults
              ? "Claude Code, Codex and OpenCode can start without a skill, and a chat can turn it on or off for itself."
              : ""}
          </>
        }
      />
      {addForm ? (
        <SettingsRow
          title="Add a skill"
          description="A folder with a SKILL.md is copied in. A Git URL is cloned."
        >
          <div className="mt-2.5 flex flex-col gap-2 pb-2">
            {canPickFolder ? (
              <Button
                size="sm"
                variant="outline"
                className="self-start"
                disabled={busy}
                onClick={() => void addFolder()}
              >
                Add from a folder
              </Button>
            ) : (
              <div className="flex gap-2">
                <Input
                  size="sm"
                  value={folderPath}
                  placeholder="Folder path"
                  aria-label="Skill folder path"
                  onChange={(event) => setFolderPath(event.target.value)}
                />
                <Button
                  size="sm"
                  variant="outline"
                  className="w-28 shrink-0"
                  disabled={busy || folderPath.trim().length === 0}
                  onClick={() => void addFolder()}
                >
                  Add folder
                </Button>
              </div>
            )}
            <div className="flex gap-2">
              <Input
                size="sm"
                value={gitUrl}
                placeholder="https:// or git@"
                aria-label="Git URL"
                onChange={(event) => setGitUrl(event.target.value)}
              />
              <Button
                size="sm"
                variant="outline"
                className="w-28 shrink-0"
                disabled={busy || gitUrl.trim().length === 0}
                onClick={() => {
                  const url = gitUrl.trim();
                  if (url.length === 0) return;
                  void command({ type: "addGit", url }).then((added) => {
                    if (added) setGitUrl((current) => (current === gitUrl ? "" : current));
                  });
                }}
              >
                Add Git URL
              </Button>
            </div>
          </div>
        </SettingsRow>
      ) : null}
      {error ? (
        <p role="alert" className="px-3 py-2 text-xs text-destructive sm:px-4">
          {error}
        </p>
      ) : null}
      {catalog === null ? (
        <ListState
          loading
          size="compact"
          title="Loading skills"
          description="Reading the shared library."
        />
      ) : rows.length === 0 ? (
        <SettingsRow
          title="No skills yet"
          description="Add a folder that contains SKILL.md, or a Git URL."
        />
      ) : (
        <>
          {rows.length > SHOWN_SKILLS ? (
            <div className="px-3 py-2 sm:px-4">
              <InputGroup>
                <InputGroupAddon align="inline-start">
                  <SearchIcon aria-hidden className="size-4 text-muted-foreground" />
                </InputGroupAddon>
                <InputGroupInput
                  type="search"
                  value={search}
                  onChange={(event) => setSearch(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key !== "Escape" || search === "") return;
                    event.preventDefault();
                    setSearch("");
                  }}
                  placeholder={`Search ${rows.length} skills`}
                  aria-label="Search skills"
                />
              </InputGroup>
            </div>
          ) : null}
          {tools.error ? <SettingsRow title="Could not load the skills agents bring" /> : null}
          {shown.map((row) => (
            <SkillSettingsRow
              key={row.key}
              row={row}
              busy={busy || (defaults && !settings)}
              onChoose={(use) => void choose(row, use)}
              onUpdate={(skill) =>
                void command({
                  type: "update",
                  name: skill.name,
                  directoryName: skill.directoryName,
                })
              }
              onRemove={(skill) => void remove(skill)}
              defaults={defaults}
            />
          ))}
          {matching.length === 0 ? (
            <ListState size="compact" title="No skill matches" description="Try another word." />
          ) : null}
          {folds ? (
            <div className="px-3 py-2 sm:px-4">
              <Button size="xs" variant="ghost" onClick={() => setShowAll(true)}>
                Show all {matching.length} skills
              </Button>
            </div>
          ) : null}
        </>
      )}
    </SettingsSection>
  );
}

function SkillSettingsRow({
  row,
  busy,
  defaults,
  onChoose,
  onUpdate,
  onRemove,
}: {
  readonly row: SkillRow;
  readonly busy: boolean;
  readonly defaults: boolean;
  readonly onChoose: (use: SkillUse) => void;
  readonly onUpdate: (skill: SharedSkill) => void;
  readonly onRemove: (skill: SharedSkill) => void;
}) {
  const { shared } = row;
  const uses: readonly SkillUse[] = [
    "on",
    ...(defaults ? (["asked"] as const) : []),
    ...(shared ? (["off"] as const) : []),
  ];
  return (
    <SettingsRow
      serverScoped
      title={row.name}
      // What the skill does, cut to two lines; the whole text is in the tooltip.
      description={
        row.description ? (
          <Tooltip>
            <TooltipTrigger render={<span className="line-clamp-2" />}>
              {row.description}
            </TooltipTrigger>
            <TooltipPopup>{row.description}</TooltipPopup>
          </Tooltip>
        ) : undefined
      }
      status={row.note}
      control={
        <Select
          value={row.use}
          disabled={busy}
          onValueChange={(next) => {
            if (next !== null && next !== row.use) onChoose(next);
          }}
        >
          <SelectTrigger
            size="sm"
            className="w-full sm:w-48"
            aria-label={`Start agents with ${row.name}`}
          >
            <SelectValue>{SKILL_USE_LABELS[row.use]}</SelectValue>
          </SelectTrigger>
          <SelectPopup align="end" alignItemWithTrigger={false}>
            {uses.map((use) => (
              <SelectItem key={use} value={use}>
                {SKILL_USE_LABELS[use]}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
      }
    >
      {shared && (shared.canUpdate || shared.canRemove) ? (
        <div className="flex gap-2 pb-2">
          {shared.canUpdate ? (
            <Button size="sm" variant="outline" disabled={busy} onClick={() => onUpdate(shared)}>
              Update
            </Button>
          ) : null}
          {shared.canRemove ? (
            <Button size="sm" variant="outline" disabled={busy} onClick={() => onRemove(shared)}>
              Remove
            </Button>
          ) : null}
        </div>
      ) : null}
    </SettingsRow>
  );
}
