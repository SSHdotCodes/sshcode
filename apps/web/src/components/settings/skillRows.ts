import type { AgentToolsSkill, ServerProvider, SharedSkill } from "@t3tools/contracts";
import { isSkillDisabled } from "@t3tools/shared/agentTools";

/**
 * Who starts with a skill: every agent, only a chat that turns it on, or none. Agents that read
 * the library folder by themselves, such as Cursor and Grok, can't be told to skip one.
 */
export type SkillUse = "on" | "asked" | "off";

export const SKILL_USE_LABELS: Record<SkillUse, string> = {
  on: "On",
  asked: "When a chat turns it on",
  off: "Off",
};

export interface SkillRow {
  readonly key: string;
  readonly name: string;
  readonly description: string | undefined;
  readonly use: SkillUse;
  /** Off in the defaults chats start with, also while the library keeps it from everybody. */
  readonly startsOff: boolean;
  /** Its folder in the shared library; absent for a skill an agent brings itself. */
  readonly shared: SharedSkill | undefined;
  /** Where it comes from and who skips it, when that is worth a line. */
  readonly note: string | undefined;
}

const SKIPPED_AT_START = "Claude Code, Codex and OpenCode start without it.";
const note = (...parts: ReadonlyArray<string | undefined>) =>
  parts.filter(Boolean).join(" · ") || undefined;

/** The library's skills and those only an agent has, by name. */
export function skillRows(input: {
  readonly library: ReadonlyArray<SharedSkill>;
  readonly found: ReadonlyArray<AgentToolsSkill>;
  readonly disabledSkills: ReadonlyArray<string>;
  readonly providers: ReadonlyArray<ServerProvider>;
}): SkillRow[] {
  const inLibrary = new Set(input.library.map((skill) => skill.name.toLowerCase()));
  const providerName = (id: string) => {
    const provider = input.providers.find((candidate) => candidate.instanceId === id);
    return provider?.displayName ?? provider?.driver ?? id;
  };
  return [
    ...input.library.map((skill): SkillRow => {
      const startsOff = isSkillDisabled(input.disabledSkills, skill.name);
      return {
        key: `library:${skill.directoryName}`,
        name: skill.name,
        description: skill.description,
        use: !skill.enabled ? "off" : startsOff ? "asked" : "on",
        startsOff,
        shared: skill,
        note: note(
          skill.source === "elsewhere" ? undefined : skill.origin,
          skill.enabled ? (startsOff ? SKIPPED_AT_START : undefined) : skill.harnesses,
        ),
      };
    }),
    ...input.found
      .filter((skill) => !inLibrary.has(skill.name.toLowerCase()))
      .map((skill): SkillRow => {
        const startsOff = isSkillDisabled(input.disabledSkills, skill.name);
        return {
          key: `agent:${skill.name}`,
          name: skill.name,
          description: skill.description,
          use: startsOff ? "asked" : "on",
          startsOff,
          shared: undefined,
          note: note(
            skill.providers.length === 0
              ? undefined
              : `Only for ${skill.providers.map(providerName).join(", ")}`,
            startsOff ? SKIPPED_AT_START : undefined,
          ),
        };
      }),
  ].sort((left, right) => left.name.localeCompare(right.name));
}

/** Rows whose name or description holds every word. */
export function filterSkillRows(rows: ReadonlyArray<SkillRow>, search: string) {
  const words = search.toLowerCase().split(/\s+/).filter(Boolean);
  return rows.filter((row) => {
    const text = `${row.name} ${row.description ?? ""}`.toLowerCase();
    return words.every((word) => text.includes(word));
  });
}
