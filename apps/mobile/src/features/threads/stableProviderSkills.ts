import { resolveProviderSkillsForCwd } from "@t3tools/client-runtime/providerSkills";
import type { ServerProvider, ServerProviderSkill, SharedSkillsList } from "@t3tools/contracts";

const EMPTY_PROVIDER_SKILLS: ReadonlyArray<ServerProviderSkill> = [];
const STABLE_SKILLS_CACHE_LIMIT = 32;

interface CachedSkillsEntry {
  readonly provider: ServerProvider;
  readonly cwd: string | null | undefined;
  readonly catalog: SharedSkillsList | null | undefined;
  readonly agentId: string | null | undefined;
  readonly skills: ReadonlyArray<ServerProviderSkill>;
}

const stableSkillsCache = new Map<string, CachedSkillsEntry>();

function sameProviderSkills(
  left: ReadonlyArray<ServerProviderSkill>,
  right: ReadonlyArray<ServerProviderSkill>,
): boolean {
  if (left === right) return true;
  if (left.length !== right.length) return false;
  for (let index = 0; index < left.length; index += 1) {
    const a = left[index]!;
    const b = right[index]!;
    if (
      a.name !== b.name ||
      a.path !== b.path ||
      a.description !== b.description ||
      a.scope !== b.scope ||
      a.enabled !== b.enabled ||
      a.displayName !== b.displayName ||
      a.shortDescription !== b.shortDescription ||
      a.userInvocable !== b.userInvocable ||
      a.userInvocationOnly !== b.userInvocationOnly
    ) {
      return false;
    }
  }
  return true;
}

/**
 * Keeps the resolved skills array referentially stable across frequent
 * `config.providerStatuses` updates when the effective skills did not change,
 * avoiding `ThreadFeedSharedRowContext` invalidation on every mounted row.
 */
export function resolveStableProviderSkills(
  cacheKey: string,
  provider: ServerProvider | undefined,
  cwd: string | null | undefined,
  shared?: {
    readonly catalog: SharedSkillsList | null;
    readonly agentId?: string | null | undefined;
  },
): ReadonlyArray<ServerProviderSkill> {
  if (provider === undefined) return EMPTY_PROVIDER_SKILLS;
  const cached = stableSkillsCache.get(cacheKey);
  if (
    cached !== undefined &&
    cached.provider === provider &&
    cached.cwd === cwd &&
    cached.catalog === shared?.catalog &&
    cached.agentId === shared?.agentId
  ) {
    return cached.skills;
  }
  const resolved = resolveProviderSkillsForCwd(provider, cwd, shared);
  const nextSkills =
    resolved.length === 0
      ? EMPTY_PROVIDER_SKILLS
      : cached !== undefined && sameProviderSkills(cached.skills, resolved)
        ? cached.skills
        : resolved;
  if (stableSkillsCache.has(cacheKey)) {
    stableSkillsCache.delete(cacheKey);
  } else if (stableSkillsCache.size >= STABLE_SKILLS_CACHE_LIMIT) {
    const oldest = stableSkillsCache.keys().next().value;
    if (oldest !== undefined) stableSkillsCache.delete(oldest);
  }
  stableSkillsCache.set(cacheKey, {
    provider,
    cwd,
    catalog: shared?.catalog,
    agentId: shared?.agentId,
    skills: nextSkills,
  });
  return nextSkills;
}
