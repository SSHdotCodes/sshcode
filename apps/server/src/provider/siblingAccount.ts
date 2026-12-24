import type { ProviderInstanceId, ServerProvider } from "@t3tools/contracts";
import {
  type AccountSelection,
  type AccountStanding,
  accountPickReason,
  accountStandingForModel,
  isConfirmedReadyProvider,
  pickAccountForNewSession,
} from "@t3tools/shared/accountBalance";
import {
  modelFamilySupersessions,
  modelRankingFamily,
  modelRankingSelectionKey,
} from "@t3tools/shared/modelRankings";

import { heldAsBackup } from "./accountAvailability.ts";
import { accountRefusal } from "./accountRefusal.ts";

const ROOM: Record<AccountStanding["state"], number> = { open: 3, unknown: 2, tight: 1, out: 0 };

/**
 * The user's other account of the same provider that should run a new session
 * of `model` in place of `current`. Two accounts that share their chats are
 * one provider to the agent that starts work on them, so the work goes where
 * `pickAccountForNewSession` would start one of the user's own new chats.
 * An account the agent named itself is its choice: it is kept while it can
 * take the work, and left only once it is out or refusing on a usage limit.
 * With balancing off the caller keeps its account, including any refusal.
 */
export function preferSiblingAccount(input: {
  readonly current: ServerProvider;
  /** Accounts the caller would accept in its place; unrelated ones are ignored. */
  readonly candidates: ReadonlyArray<ServerProvider>;
  readonly model: string;
  readonly options?: AccountSelection["options"];
  readonly accepts?: (provider: ServerProvider) => boolean;
  /** `current` is refusing work because it ran into a usage limit. */
  readonly limitReached: boolean;
  /** The agent asked for `current` by its id, rather than inheriting or leaving it open. */
  readonly named?: boolean;
  /** The user's `balanceAccounts` setting. */
  readonly balance: boolean;
  readonly now: number;
}): { readonly provider: ServerProvider; readonly notice: string } | undefined {
  if (!input.balance) return undefined;
  const { current } = input;
  const pool = [current, ...input.candidates];
  const pick = pickAccountForNewSession(
    pool.filter(
      (account) =>
        account === current ||
        input.limitReached ||
        heldAsBackup(account, pool, input.now, input.model) === undefined,
    ),
    { instanceId: current.instanceId, model: input.model, options: input.options },
    { now: input.now, accepts: input.accepts },
  );
  if (pick === null) return undefined;
  const asked = pick.standings.find((entry) => entry.instanceId === current.instanceId);
  if (input.named && !input.limitReached && asked?.state !== "out") return undefined;
  // The limit shows in no figure: any sibling not known to be out is the better place.
  const unseenLimit = input.limitReached && asked?.state !== "out";
  let instanceId: string = pick.instanceId;
  if (unseenLimit && instanceId === current.instanceId) {
    let best: AccountStanding | undefined;
    for (const candidate of pick.standings) {
      if (candidate.instanceId === current.instanceId || candidate.state === "out") continue;
      const candidateProvider = input.candidates.find(
        (entry) => entry.instanceId === candidate.instanceId,
      );
      if (!candidateProvider || !isConfirmedReadyProvider(candidateProvider)) continue;
      const room = best === undefined ? 1 : ROOM[candidate.state] - ROOM[best.state];
      if (room > 0 || (room === 0 && candidate.spare > best!.spare)) best = candidate;
    }
    if (best) instanceId = best.instanceId;
  }
  const provider = input.candidates.find((candidate) => candidate.instanceId === instanceId);
  if (!provider) return undefined;

  const nameOf = (id: string) =>
    (id === current.instanceId
      ? current
      : input.candidates.find((candidate) => candidate.instanceId === id)
    )?.displayName ?? id;
  const reason = unseenLimit
    ? `${nameOf(current.instanceId)} reached its usage limit`
    : (accountPickReason(pick, nameOf) ??
      (current.auth.status === "unauthenticated"
        ? `${nameOf(current.instanceId)} is signed out`
        : null));
  return {
    provider,
    notice: `Started on ${nameOf(instanceId)}${reason === null ? "" : `: ${reason}`}.`,
  };
}

/** By the name or id of a registry agent, such as `acpRegistry_devin`. */
const isAgent = ({ displayName, instanceId }: ServerProvider, name: "devin" | "hermes") =>
  `${displayName ?? ""} ${instanceId}`
    .toLowerCase()
    .split(/[^a-z]+/)
    .includes(name);
/** Routes that carry other makers' models only while the maker's own plans are out. */
const isOverflow = (provider: ServerProvider) =>
  provider.driver === "antigravity" || isAgent(provider, "devin");
/** Billed per token, not another plan of the user's. */
const isPerToken = (provider: ServerProvider) =>
  provider.driver === "opencode" || provider.driver === "pi" || isAgent(provider, "hermes");

/**
 * The user's other plans that can run `model` now, as one sentence for the agent whose account
 * and its siblings are all out; empty when there is none. The app never moves work to another
 * harness by itself, so the agent has to learn that it could.
 */
export function otherPlanNote(input: {
  readonly provider: ServerProvider;
  readonly model: string;
  readonly providers: ReadonlyArray<ServerProvider>;
  /** The rest of what `accountRefusal` needs to know. */
  readonly supportsOrchestrationV2: (provider: ServerProvider) => boolean;
  readonly acceptsModel: (provider: ServerProvider, model: string) => boolean;
  readonly now: number;
}): string {
  const { provider, model, providers, now } = input;
  const superseded = modelFamilySupersessions(providers);
  const isOld = (instanceId: ProviderInstanceId, slug: string) =>
    superseded.has(modelRankingSelectionKey({ instanceId, model: slug }));
  const familyOn = (candidate: ServerProvider, slug: string) =>
    modelRankingFamily(
      candidate.models.find((entry) => entry.slug === slug) ?? { slug },
      candidate,
    );
  const family = familyOn(provider, model);
  // Of an older version nobody can say that another harness's newest is the same model.
  if (/^(?:provider|instance):/.test(family) || isOld(provider.instanceId, model)) return "";
  const routes = providers.flatMap((candidate) => {
    const group = candidate.continuation?.groupKey;
    if (
      candidate.instanceId === provider.instanceId ||
      (candidate.driver === provider.driver &&
        group !== undefined &&
        group === provider.continuation?.groupKey) ||
      isPerToken(candidate)
    )
      return [];
    const slugs = candidate.models
      .map(({ slug }) => slug)
      .filter(
        (slug) =>
          familyOn(candidate, slug) === family &&
          accountRefusal(candidate, slug, {
            now,
            providers,
            supportsOrchestrationV2: input.supportsOrchestrationV2(candidate),
            acceptsModel: input.acceptsModel,
            userNamedModel: false,
            superseded: isOld(candidate.instanceId, slug),
          }) === undefined &&
          accountStandingForModel(candidate, slug, now).state !== "out",
      );
    // A harness can list a model once per effort. The plainest id is the model itself.
    const slug = slugs.includes(model)
      ? model
      : slugs.toSorted((a, b) => a.length - b.length || (a < b ? -1 : 1))[0];
    return slug === undefined ? [] : [{ candidate, slug }];
  });
  if (routes.length === 0) return "";
  const rank = (candidate: ServerProvider) =>
    candidate.driver === provider.driver ? 0 : isOverflow(candidate) ? 2 : 1;
  const names = routes
    .toSorted((a, b) => rank(a.candidate) - rank(b.candidate))
    .slice(0, 2)
    .map(({ candidate, slug }) =>
      slug === model ? candidate.instanceId : `${candidate.instanceId} (${slug})`,
    );
  return ` ${model} also runs on ${names.join(" and ")}.`;
}
