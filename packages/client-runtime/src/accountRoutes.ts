/**
 * The picker's side of account balancing: which of the user's accounts of one
 * provider a model's row opens on, and which picks are worth remembering.
 *
 * @module accountRoutes
 */
import type { ServerProvider } from "@t3tools/contracts";
import {
  type AccountSelection,
  type AccountStanding,
  accountPickSummary,
  accountStandingForModel,
  accountPool,
  byRoomForNewSessions,
  pickAccountForNewSession,
} from "@t3tools/shared/accountBalance";

import {
  modelRouteHasSlug,
  type ModelRoute,
  type ModelRouteRef,
  type ModelRouteSource,
} from "./modelMakers.ts";

/** The chat a route is being chosen for. */
export interface AccountRouteSession {
  readonly now: number;
  /** Selected options only belong to this model and its own account pool. */
  readonly selection?: AccountSelection | null | undefined;
  /**
   * The account the chat stays on: the one a running chat is on, or the one the user put a
   * new chat on by hand (its account pin). Null or absent for a new chat nobody chose an
   * account for, which starts on the account with the most to spare. A running chat keeps
   * its account when its model changes, since another account would re-read the chat
   * without its cache. A model that account cannot run is chosen as for a new chat.
   */
  readonly instanceId?: string | null | undefined;
  /** False where the user picks accounts by hand: nothing moves to the account with room. */
  readonly balance?: boolean | undefined;
}

/**
 * Whether a chat's account is still one the user picked by hand, after a pick. An account
 * is picked where accounts are listed by name (Runs in, the Usage card). A model picked
 * afterwards keeps the pin while it stays on that account; a model picked alone never sets
 * it, so the chat follows the balance until it is sent.
 */
export function accountPinAfterPick(input: {
  readonly pinned: boolean;
  readonly previousInstanceId: string | null | undefined;
  readonly nextInstanceId: string;
  /** The pick named the account, not only the model. */
  readonly accountPick: boolean;
}): boolean {
  return input.accountPick || (input.pinned && input.previousInstanceId === input.nextInstanceId);
}

const naturalCollator = new Intl.Collator("en-US", { numeric: true, sensitivity: "base" });
const compareExact = (left: string, right: string) => (left < right ? -1 : left > right ? 1 : 0);

/**
 * Groups plans of the same provider for one model (for example, Home and Work), while keeping
 * distinct harnesses (Claude Code vs Antigravity vs Devin), distinct gateways
 * (OpenCode Go vs OpenRouter) as separate rows.
 */
export function providerPlanGroupKey(route: ModelRoute<ModelRouteSource>): string {
  if (route.source.driver === "acpRegistry") return route.key;
  return `${route.source.driver}\u0000${route.source.slug.toLowerCase()}`;
}

function compareCanonicalRoutes<T extends ModelRouteSource>(
  left: ModelRoute<T>,
  right: ModelRoute<T>,
): number {
  const leftMain = left.source.instanceId === left.source.driver ? 0 : 1;
  const rightMain = right.source.instanceId === right.source.driver ? 0 : 1;
  return (
    leftMain - rightMain ||
    naturalCollator.compare(left.source.instanceName, right.source.instanceName) ||
    naturalCollator.compare(left.source.instanceId, right.source.instanceId) ||
    compareExact(left.source.instanceId, right.source.instanceId)
  );
}

/**
 * Picks the single plan route to display and select for a provider-plan group.
 * A running chat or hand-picked pin (`session.instanceId`) always wins when present
 * in the group — even if that plan is temporarily unavailable, disabled, or out — so
 * tapping the row never stages a sibling or clears the pin. Otherwise the balancer picks
 * order-independently among runnable plans; when balancing is off, `preferredInstanceId`
 * (e.g. remembered route) or the canonical main account wins.
 */
export function pickProviderPlanRoute<T extends ModelRouteSource>(
  group: ReadonlyArray<ModelRoute<T>>,
  providers: ReadonlyArray<ServerProvider>,
  session: AccountRouteSession | null | undefined,
  isRunnable: (route: ModelRoute<T>) => boolean = () => true,
  preferredInstanceId?: string | null | undefined,
): ModelRoute<T> | null {
  if (group.length === 0) return null;

  const current = session?.instanceId;
  if (current !== null && current !== undefined) {
    const kept = group.find((candidate) => candidate.source.instanceId === current);
    if (kept !== undefined) return kept;
  }

  const runnable = group.filter(isRunnable);
  const candidates = runnable.length > 0 ? runnable : group;
  if (candidates.length === 1) return candidates[0]!;

  const ordered = candidates.slice().sort(compareCanonicalRoutes);
  if (!session || session.balance === false) {
    if (preferredInstanceId !== null && preferredInstanceId !== undefined) {
      const remembered = candidates.find(
        (candidate) => candidate.source.instanceId === preferredInstanceId,
      );
      if (remembered !== undefined) return remembered;
    }
    return ordered[0]!;
  }

  const seed = ordered[0]!;
  const active = session.selection;
  const activeInGroup =
    active !== null &&
    active !== undefined &&
    active.options !== undefined &&
    active.options.length > 0 &&
    active.model === seed.source.slug &&
    candidates.some((candidate) => candidate.source.instanceId === active.instanceId);
  const selected: AccountSelection = activeInGroup
    ? active
    : { instanceId: seed.source.instanceId, model: seed.source.slug };

  const allowedIds = new Set(candidates.map((candidate) => candidate.source.instanceId));
  const pick = pickAccountForNewSession(providers, selected, {
    now: session.now,
    accepts: (provider) => allowedIds.has(provider.instanceId),
    preferAsked: false,
  });
  if (pick !== null) {
    const picked = candidates.find((candidate) => candidate.source.instanceId === pick.instanceId);
    if (picked !== undefined) return picked;
  }
  if (activeInGroup) {
    const activeRoute = candidates.find(
      (candidate) => candidate.source.instanceId === active.instanceId,
    );
    if (activeRoute !== undefined) return activeRoute;
  }
  return ordered[0]!;
}

export interface FoldedProviderPlanRoute<T extends ModelRouteSource> {
  /** The chosen plan's route for this model on this provider. */
  readonly route: ModelRoute<T>;
  /** Every plan route in this provider group (for stars, checkmarks, and search matching). */
  readonly routes: ReadonlyArray<ModelRoute<T>>;
}

/**
 * Collapses plans of the same provider into one row per model per provider while keeping
 * different harnesses separate.
 */
export function foldProviderPlanRoutes<T extends ModelRouteSource>(
  routes: ReadonlyArray<ModelRoute<T>>,
  providers: ReadonlyArray<ServerProvider>,
  session: AccountRouteSession | null | undefined,
  isRunnable: (route: ModelRoute<T>) => boolean = () => true,
  preferredInstanceId?: string | null | undefined,
): ReadonlyArray<FoldedProviderPlanRoute<T>> {
  const groups = new Map<string, Array<ModelRoute<T>>>();
  for (const route of routes) {
    const key = providerPlanGroupKey(route);
    const list = groups.get(key);
    if (list) list.push(route);
    else groups.set(key, [route]);
  }
  const folded: Array<FoldedProviderPlanRoute<T>> = [];
  for (const group of groups.values()) {
    const chosen = pickProviderPlanRoute(
      group,
      providers,
      session,
      isRunnable,
      preferredInstanceId,
    );
    if (chosen !== null) folded.push({ route: chosen, routes: group });
  }
  return folded;
}

/** The `account` step for `defaultModelRoute` — uses the exact same `pickProviderPlanRoute` rule as Search & Favorites, whether balancing is on or off. */
export function accountRouteStep<T extends ModelRouteSource>(
  providers: ReadonlyArray<ServerProvider>,
  session: AccountRouteSession,
): (
  route: ModelRoute<T>,
  candidates: ReadonlyArray<ModelRoute<T>>,
  allRoutes?: ReadonlyArray<ModelRoute<T>>,
  preferredInstanceId?: string | null | undefined,
) => ModelRoute<T> | null {
  return (route, candidates, allRoutes, preferredInstanceId) => {
    const key = providerPlanGroupKey(route);
    const pool = allRoutes ?? candidates;
    const group = pool.filter((candidate) => providerPlanGroupKey(candidate) === key);
    if (group.length < 2) return null;
    const candidateKeys = allRoutes ? new Set(candidates.map((candidate) => candidate.key)) : null;
    const chosen = pickProviderPlanRoute(
      group,
      providers,
      session,
      candidateKeys ? (candidate) => candidateKeys.has(candidate.key) : undefined,
      preferredInstanceId,
    );
    return chosen !== null && chosen.key !== route.key ? chosen : null;
  };
}

/** Whether two routes are the user's accounts of one provider, for `rememberChosenModelRoute`. */
export function sameAccountPool(
  providers: ReadonlyArray<ServerProvider>,
): (left: ModelRouteRef, right: ModelRouteRef) => boolean {
  return (left, right) =>
    left.instanceId !== right.instanceId &&
    accountPool(providers, { instanceId: left.instanceId, model: left.slug }).some(
      (provider) => provider.instanceId === right.instanceId,
    );
}

/**
 * Where each of the user's accounts stands for a model, for the rows that let
 * them pick one: empty when the model runs on a single account.
 */
export function accountStandings(
  providers: ReadonlyArray<ServerProvider>,
  selection: AccountSelection,
  now: number,
  nameOf: (instanceId: string) => string = (instanceId) => instanceId,
  /** Leaves out accounts a new chat could not start the model on. */
  accepts?: (provider: ServerProvider) => boolean,
): {
  readonly pickedInstanceId: string | null;
  readonly byInstance: ReadonlyMap<string, AccountStanding>;
  /** For under the account rows of a new chat: "New chats start on Personal: it has …." */
  readonly newChatNote: string | null;
} {
  const pick = pickAccountForNewSession(providers, selection, {
    now,
    accepts,
    preferAsked: false,
  });
  // The named rows remain available for an intentional change of account and options.
  const rows = selection.options?.length
    ? pickAccountForNewSession(
        providers,
        { instanceId: selection.instanceId, model: selection.model },
        { now, accepts, preferAsked: false },
      )
    : pick;
  // The note names the account this draft will really start on: a draft keeps its account on
  // a near-tie (ChatView's draft follow), so a tie-broken pick would contradict "This chat".
  const draftPick = pickAccountForNewSession(providers, selection, { now, accepts });
  const why = draftPick === null ? null : accountPickSummary(draftPick, nameOf);
  return {
    pickedInstanceId: pick?.instanceId ?? null,
    byInstance: new Map((rows?.standings ?? []).map((standing) => [standing.instanceId, standing])),
    newChatNote:
      draftPick === null || why === null
        ? null
        : `New chats start on ${nameOf(draftPick.instanceId)}: ${why}.`,
  };
}

/**
 * `items` with the user's accounts of one provider listed the way new sessions prefer them,
 * the one with the most to spare first. Anything that is not one of those accounts keeps
 * its place. The order does not follow the account a chat is on, so rows hold still when
 * the chat moves between them.
 */
export function accountsByRoom<T>(
  items: ReadonlyArray<T>,
  instanceIdOf: (item: T) => string,
  byInstance: ReadonlyMap<string, AccountStanding> | null | undefined,
): ReadonlyArray<T> {
  if (!byInstance || byInstance.size < 2) return items;
  const slots: number[] = [];
  items.forEach((item, index) => {
    if (byInstance.has(instanceIdOf(item))) slots.push(index);
  });
  if (slots.length < 2) return items;
  const ordered = slots
    .map((slot) => items[slot]!)
    .sort((left, right) =>
      byRoomForNewSessions(
        byInstance.get(instanceIdOf(left))!,
        byInstance.get(instanceIdOf(right))!,
      ),
    );
  const result = items.slice();
  slots.forEach((slot, index) => {
    result[slot] = ordered[index]!;
  });
  return result;
}

/** Sort each provider's accounts within their existing route slots. */
export function rankAccountRoutes<T extends ModelRouteSource>(
  routes: ReadonlyArray<ModelRoute<T>>,
  providers: ReadonlyArray<ServerProvider>,
  selection: AccountSelection | null,
  now: number,
  available: (route: ModelRoute<T>) => boolean,
) {
  const active =
    selection &&
    routes.find((route) =>
      modelRouteHasSlug(route, {
        instanceId: selection.instanceId,
        slug: selection.model,
      }),
    );
  const byRoute = new Map<string, AccountStanding>();
  let ordered = routes;
  let newChatNote: string | null = null;
  for (const route of active ? [active, ...routes] : routes) {
    if (byRoute.has(route.key)) continue;
    const asked =
      route === active && selection
        ? selection
        : {
            instanceId: route.source.instanceId,
            model: route.source.slug,
          };
    const matching = routes.filter(
      (candidate) =>
        candidate.sources.some((source) => source.slug === asked.model) && available(candidate),
    );
    const allowed = new Set(matching.map((candidate) => candidate.source.instanceId));
    const pool = accountStandings(
      providers,
      asked,
      now,
      (id) => matching.find((candidate) => candidate.source.instanceId === id)?.label ?? id,
      (provider) => allowed.has(provider.instanceId),
    );
    if (!pool.byInstance.size) continue;
    if (byRoute.size === 0) newChatNote = pool.newChatNote;
    const group = new Map<string, AccountStanding>();
    for (const candidate of matching) {
      const standing = pool.byInstance.get(candidate.source.instanceId);
      if (standing && !byRoute.has(candidate.key)) {
        group.set(candidate.key, standing);
        byRoute.set(candidate.key, standing);
      }
    }
    ordered = accountsByRoom(ordered, (candidate) => candidate.key, group);
  }
  return { routes: ordered, byRoute, newChatNote };
}

// Made on first use, so reset times follow the viewer's time zone at that moment.
let resetFormats:
  | {
      readonly time: Intl.DateTimeFormat;
      readonly weekday: Intl.DateTimeFormat;
      readonly day: Intl.DateTimeFormat;
    }
  | undefined;
const resetFormat = () =>
  (resetFormats ??= {
    time: new Intl.DateTimeFormat("en-US", { hour: "numeric", minute: "2-digit", hour12: true }),
    weekday: new Intl.DateTimeFormat("en-US", { weekday: "short" }),
    day: new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric" }),
  });
const HOUR = 3_600_000;

/** On the viewer's clock: "Fri", "7 AM" within the day, "Nov 23" past the week; null
    without a reset still to come. */
export function accountResetLabel(resetsAt: string | undefined, now: number): string | null {
  const at = resetsAt === undefined ? Number.NaN : Date.parse(resetsAt);
  if (!Number.isFinite(at) || at <= now) return null;
  const format = resetFormat();
  if (at - now < 18 * HOUR) return format.time.format(at).replace(":00", "");
  return at - now < 6.5 * 24 * HOUR ? format.weekday.format(at) : format.day.format(at);
}

/**
 * A route's own standing when it is not one of the user's pooled accounts, so its row can
 * still say what it has left. Undefined when the provider is not listed.
 */
export function routeStanding(
  providers: ReadonlyArray<ServerProvider>,
  instanceId: string,
  model: string,
  now: number,
): AccountStanding | undefined {
  const provider = providers.find((entry) => entry.instanceId === instanceId);
  return provider === undefined ? undefined : accountStandingForModel(provider, model, now);
}

/**
 * "93% left" for an account's row, with `now` "93% left · resets Fri": the reset is half of
 * why new chats start where they do. Null when the account reports no limits.
 */
export function accountRoomLabel(
  standing: AccountStanding | undefined,
  now?: number,
): string | null {
  if (standing === undefined) return null;
  // Trouble with the account is not a limit: no reading describes it and no reset ends it.
  if (standing.refusal === "sign-in") return "Signed out";
  if (standing.refusal === "billing") return "Billing problem";
  if (standing.refusal === "plan") return "Plan turned down";
  const limit = standing.blockedBy ?? standing.limit;
  const reset = now === undefined ? null : accountResetLabel(limit?.resetsAt, now);
  const withReset = (room: string) => (reset === null ? room : `${room} · resets ${reset}`);
  if (standing.state === "out") return withReset("At limit");
  if (limit === null) return null;
  const percent = limit.remainingPercent;
  return withReset(`${percent > 0 && percent < 1 ? "<1" : percent}% left`);
}
