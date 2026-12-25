/**
 * Merges per-environment usage summaries into the single view the page renders.
 *
 * Pure, so the de-duplication and derivation rules can be tested without a
 * connected environment.
 *
 * @module usageMerge
 */
import {
  USAGE_MERGE_COMPATIBLE_SINCE,
  type EnvironmentId,
  type UsageBucket,
  type UsageProviderKind,
  type UsageSource,
  type UsageSourceFingerprint,
  type UsageSummary,
  type UsageTokenTotals,
  type UsageResponseTiming,
} from "@t3tools/contracts";

export interface EnvironmentUsage {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly summary: UsageSummary;
}

export interface ProviderTotals {
  readonly provider: UsageProviderKind;
  readonly costUsd: number;
  readonly totalTokens: number;
  readonly records?: number;
  readonly sessions: number;
  readonly costShare: number;
  readonly tokenShare: number;
}

export interface UsageInstance {
  readonly provider: UsageProviderKind;
  readonly instanceId?: string;
  readonly displayName?: string;
  /** The environment that owns the physical source. */
  readonly environmentId?: EnvironmentId;
}

export interface InstanceTotals extends ProviderTotals, UsageInstance {}

export interface ModelTotals extends UsageInstance {
  readonly model: string;
  readonly costUsd: number;
  readonly totalTokens: number;
  readonly tokens: UsageTokenTotals;
  readonly timing?: UsageResponseTiming;
  readonly fastTiming?: UsageResponseTiming;
  readonly records: number;
  /**
   * Records whose tokens are counted here but which contributed nothing to
   * `costUsd`. When it equals `records` the cost is unknown, not zero.
   */
  readonly unpricedRecords: number;
  /**
   * Tokens with no known rates, which a custom price would cover. A cell that
   * mixes these with reported costs counts its tokens by record share.
   */
  readonly unpricedTokens: number;
  readonly costShare: number;
  readonly tokenShare: number;
}

/**
 * A model whose every record lacked rates has an unknown cost, not a zero one.
 * Clients must not present its `costUsd` as a real dollar figure.
 */
export function isModelCostUnknown(model: ModelTotals): boolean {
  return (model.records ?? 0) > 0 && (model.unpricedRecords ?? 0) >= (model.records ?? 0);
}

export interface DailyTotals {
  readonly day: string;
  readonly costUsd: number;
  readonly totalTokens: number;
  readonly records?: number;
  readonly unpricedRecords?: number;
  readonly byProvider: ReadonlyMap<
    UsageProviderKind,
    { costUsd: number; totalTokens: number; records?: number; unpricedRecords?: number }
  >;
}

export interface HourlyTotals {
  readonly day: string;
  readonly hourStart: string;
  readonly costUsd: number;
  readonly totalTokens: number;
  readonly records?: number;
  readonly unpricedRecords?: number;
  readonly byProvider: ReadonlyMap<
    UsageProviderKind,
    { costUsd: number; totalTokens: number; records?: number; unpricedRecords?: number }
  >;
}

export interface CostQuality {
  readonly providerReportedShare: number;
  readonly modelPricedShare: number;
  readonly unpricedShare: number;
  readonly cacheSavingsUsd: number;
}

/**
 * `costUsd` by token category. `unsplit` is cost no rates could split,
 * including all cost from servers that predate the split.
 */
export interface CategoryCost {
  readonly input: number;
  readonly cacheRead: number;
  readonly cacheWrite: number;
  readonly output: number;
  readonly unsplit: number;
}

/** `costUsd` by request speed. Servers that predate speeds count as standard. */
export interface SpeedCost {
  readonly standard: number;
  readonly fast: number;
  readonly ultrafast: number;
  /** What fast and ultrafast requests cost above the standard rate. */
  readonly premium: number;
}

export interface UsageContractMismatch {
  readonly environmentId: EnvironmentId;
  readonly direction: "serverBehind" | "clientBehind";
  readonly contractVersion: number;
}

export interface MergedUsage {
  readonly costUsd: number;
  readonly uncachedInputTokens: number;
  readonly cachedInputTokens: number;
  readonly cacheCreationTokens: number;
  readonly outputTokens: number;
  readonly reasoningTokens: number;
  readonly totalTokens: number;
  readonly records?: number;
  readonly sessions: number;
  readonly providers: readonly ProviderTotals[];
  /** Named instances, with legacy sources grouped by provider. */
  readonly instances: readonly InstanceTotals[];
  readonly models: readonly ModelTotals[];
  readonly daily: readonly DailyTotals[];
  readonly hourly: readonly HourlyTotals[];
  readonly costQuality: CostQuality;
  readonly categoryCost: CategoryCost;
  readonly speedCost: SpeedCost;
  /** Environments whose data was dropped as a duplicate of another's. */
  readonly duplicateSources: readonly string[];
  readonly contributingEnvironments: readonly EnvironmentId[];
  readonly contractMismatches: readonly UsageContractMismatch[];
}

/**
 * Two sources are the same physical transcript directory only when host,
 * provider, path and filesystem identity all agree.
 *
 * `volumeId` is what stops two machines that happen to share a hostname and a
 * home path, which is every Mac in a fleet, from collapsing into one source and
 * having one of them silently dropped.
 */
function fingerprintKey(fingerprint: UsageSourceFingerprint): string {
  return [
    fingerprint.hostId,
    fingerprint.provider,
    fingerprint.resolvedHomePath,
    fingerprint.volumeId,
  ].join(" ");
}

// An account keeps its provider instance ID across machines and label changes.
// Legacy sources without an ID still group by provider.
export function usageInstanceKey(instance: UsageInstance): string {
  return JSON.stringify([instance.provider, instance.instanceId ?? null]);
}

export function usageModelKey(model: UsageInstance & { readonly model: string }): string {
  return JSON.stringify([model.provider, model.instanceId ?? null, model.model]);
}

function sourceInstance(
  source: Pick<UsageSource, "fingerprint" | "instanceId" | "displayName">,
  environmentId: EnvironmentId,
): UsageInstance {
  return {
    provider: source.fingerprint.provider,
    ...(source.instanceId === undefined ? {} : { instanceId: source.instanceId, environmentId }),
    ...(source.displayName === undefined ? {} : { displayName: source.displayName }),
  };
}

function sourcePathKey(provider: UsageProviderKind, path: string): string {
  return JSON.stringify([provider, path]);
}

function bucketsForSource(summary: UsageSummary, source: UsageSource): readonly UsageBucket[] {
  const providerSources = summary.sources.filter(
    (entry) => entry.fingerprint.provider === source.fingerprint.provider,
  );
  return summary.buckets.filter(
    (bucket) =>
      bucket.provider === source.fingerprint.provider &&
      (bucket.sourcePath === source.fingerprint.resolvedHomePath ||
        (bucket.sourcePath === undefined && providerSources.length === 1)),
  );
}

function bucketKey(bucket: UsageBucket): string {
  // Account partitions still overlap an older cell with no attribution. Keep
  // the physical cell whole when supplementing a complete scan with a partial one.
  return JSON.stringify([bucket.day, bucket.hourStart ?? null, bucket.provider, bucket.model]);
}

/**
 * Decides which environment owns each physical transcript directory.
 *
 * Several environments on one machine (worktree servers, for instance) resolve
 * the same provider home and would otherwise double count every token. The
 * Complete scans claim a fingerprint ahead of partial scans, then the most
 * recently read scan wins within each status. A newer partial scan can still
 * contribute cells absent from an older complete scan. Environment ids break
 * ties so the result is stable when summaries have the same read time.
 */
function claimSources(environments: readonly EnvironmentUsage[]): {
  readonly ownerByFingerprint: ReadonlyMap<string, EnvironmentId>;
  readonly supplementalBucketsByEnvironment: ReadonlyMap<EnvironmentId, ReadonlySet<UsageBucket>>;
  readonly sessionsByFingerprint: ReadonlyMap<string, number>;
  readonly sourceByFingerprint: ReadonlyMap<string, UsageSource>;
  readonly duplicates: readonly string[];
} {
  const ownerByFingerprint = new Map<string, EnvironmentId>();
  const ownerScanByFingerprint = new Map<
    string,
    { environment: EnvironmentUsage; source: UsageSource }
  >();
  const seenBucketKeysByFingerprint = new Map<string, Set<string>>();
  const supplementalBucketsByEnvironment = new Map<EnvironmentId, Set<UsageBucket>>();
  const sessionsByFingerprint = new Map<string, number>();
  const duplicates: string[] = [];

  const ordered = [...environments].sort(
    (a, b) =>
      (Date.parse(b.summary.readAt) || 0) - (Date.parse(a.summary.readAt) || 0) ||
      a.environmentId.localeCompare(b.environmentId),
  );

  // A complete scan takes precedence over a newer partial scan of the same
  // directory. Partial history still contributes when no complete copy exists.
  for (const status of ["ok", "partial", "failed"] as const) {
    for (const environment of ordered) {
      for (const source of environment.summary.sources) {
        if (source.status !== status) continue;
        const key = fingerprintKey(source.fingerprint);
        if (ownerByFingerprint.has(key)) {
          duplicates.push(`${environment.label}: ${source.fingerprint.resolvedHomePath}`);
          continue;
        }
        ownerByFingerprint.set(key, environment.environmentId);
        ownerScanByFingerprint.set(key, { environment, source });
        sessionsByFingerprint.set(key, source.distinctSessions);
      }
    }
  }

  // A newer partial scan may contain usage recorded after an older complete
  // scan. Keep cells absent from the complete scan. Aggregated cells do not
  // reveal enough to reconcile overlapping records without double counting.
  for (const environment of ordered) {
    for (const source of environment.summary.sources) {
      if (source.status !== "partial") continue;
      const key = fingerprintKey(source.fingerprint);
      const owner = ownerScanByFingerprint.get(key);
      if (
        owner?.source.status !== "ok" ||
        Date.parse(environment.summary.readAt) <= Date.parse(owner.environment.summary.readAt)
      ) {
        continue;
      }
      let seen = seenBucketKeysByFingerprint.get(key);
      if (seen === undefined) {
        seen = new Set(bucketsForSource(owner.environment.summary, owner.source).map(bucketKey));
        seenBucketKeysByFingerprint.set(key, seen);
      }
      const supplemental =
        supplementalBucketsByEnvironment.get(environment.environmentId) ?? new Set<UsageBucket>();
      // Accounts of one home split a cell into several buckets; a scan that adds the cell adds them all.
      const added = bucketsForSource(environment.summary, source).filter(
        (bucket) => !seen.has(bucketKey(bucket)),
      );
      if (added.length === 0) continue;
      for (const bucket of added) {
        seen.add(bucketKey(bucket));
        supplemental.add(bucket);
      }
      supplementalBucketsByEnvironment.set(environment.environmentId, supplemental);
      sessionsByFingerprint.set(
        key,
        Math.max(sessionsByFingerprint.get(key) ?? 0, source.distinctSessions),
      );
    }
  }

  return {
    ownerByFingerprint,
    supplementalBucketsByEnvironment,
    sessionsByFingerprint,
    sourceByFingerprint: new Map(
      [...ownerScanByFingerprint].map(([key, { source }]) => [key, source]),
    ),
    duplicates,
  };
}

/** Sources this environment owns after fingerprint claims, plus their buckets. */
function ownedContribution(
  environment: EnvironmentUsage,
  ownerByFingerprint: ReadonlyMap<string, EnvironmentId>,
  supplementalBuckets: ReadonlySet<UsageBucket>,
  sessionsByFingerprint: ReadonlyMap<string, number>,
  sourceByFingerprint: ReadonlyMap<string, UsageSource>,
): {
  readonly buckets: readonly { readonly bucket: UsageBucket; readonly instance: UsageInstance }[];
  readonly instances: readonly { readonly instance: UsageInstance; readonly sessions: number }[];
  readonly sourceSessions: readonly {
    readonly provider: UsageProviderKind;
    readonly sessions: number;
  }[];
} {
  const ownedProviders = new Set<UsageProviderKind>();
  const ownedSources = new Set<string>();
  const seenFingerprints = new Set<string>();
  const instances: { instance: UsageInstance; sessions: number }[] = [];
  const sourceSessions: { provider: UsageProviderKind; sessions: number }[] = [];
  const instanceByPath = new Map<string, UsageInstance>();
  const accountsByPath = new Map<string, ReadonlyMap<string, UsageInstance>>();
  const sourcesByProvider = new Map<UsageProviderKind, UsageSource[]>();
  for (const source of environment.summary.sources) {
    const provider = source.fingerprint.provider;
    const providerSources = sourcesByProvider.get(provider) ?? [];
    providerSources.push(source);
    sourcesByProvider.set(provider, providerSources);
    const key = fingerprintKey(source.fingerprint);
    const instance = sourceInstance(
      sourceByFingerprint.get(key) ?? source,
      ownerByFingerprint.get(key) ?? environment.environmentId,
    );
    const pathKey = sourcePathKey(provider, source.fingerprint.resolvedHomePath);
    instanceByPath.set(pathKey, instance);
    const ownerSource = sourceByFingerprint.get(key) ?? source;
    const accounts = ownerSource.instances?.map((account) => ({
      ...account,
      instance: sourceInstance(
        { fingerprint: ownerSource.fingerprint, ...account },
        ownerByFingerprint.get(key) ?? environment.environmentId,
      ),
    }));
    if (accounts)
      accountsByPath.set(
        pathKey,
        new Map(accounts.map((account) => [account.instanceId, account.instance])),
      );
    if (source.status === "missing") continue;
    if (ownerByFingerprint.get(key) === environment.environmentId && !seenFingerprints.has(key)) {
      seenFingerprints.add(key);
      ownedProviders.add(provider);
      ownedSources.add(sourcePathKey(provider, source.fingerprint.resolvedHomePath));
      // Distinct within a directory. Summing per-bucket session counts instead
      // would count a session once per day and model it spans.
      sourceSessions.push({
        provider,
        sessions: sessionsByFingerprint.get(key) ?? source.distinctSessions,
      });
      if (accounts) {
        for (const account of accounts)
          instances.push({ instance: account.instance, sessions: account.distinctSessions });
      } else {
        instances.push({
          instance,
          sessions: sessionsByFingerprint.get(key) ?? source.distinctSessions,
        });
      }
    }
  }
  return {
    buckets: environment.summary.buckets
      .filter(
        (bucket) =>
          supplementalBuckets.has(bucket) ||
          (bucket.sourcePath === undefined
            ? ownedProviders.has(bucket.provider)
            : ownedSources.has(sourcePathKey(bucket.provider, bucket.sourcePath))),
      )
      .map((bucket) => {
        const providerSources = sourcesByProvider.get(bucket.provider) ?? [];
        // Older buckets without paths can identify an instance only when there
        // is one source for this provider. Otherwise keep their legacy grouping.
        const path =
          bucket.sourcePath ??
          (providerSources.length === 1
            ? providerSources[0]?.fingerprint.resolvedHomePath
            : undefined);
        const instance =
          path === undefined ? undefined : instanceByPath.get(sourcePathKey(bucket.provider, path));
        const account =
          path === undefined || bucket.instanceId === undefined
            ? undefined
            : accountsByPath.get(sourcePathKey(bucket.provider, path))?.get(bucket.instanceId);
        return { bucket, instance: account ?? instance ?? { provider: bucket.provider } };
      }),
    instances,
    sourceSessions,
  };
}

function bucketTokens(bucket: UsageBucket): number {
  // reasoningTokens is a subset of outputTokens and must not be added again.
  return (
    bucket.totals.uncachedInputTokens +
    bucket.totals.cachedInputTokens +
    bucket.totals.cacheCreationTokens +
    bucket.totals.outputTokens
  );
}

export function isCompatibleUsageContractVersion(version: number, expected: number): boolean {
  return version >= USAGE_MERGE_COMPATIBLE_SINCE && version <= expected;
}

const EMPTY_MERGED: MergedUsage = {
  costUsd: 0,
  uncachedInputTokens: 0,
  cachedInputTokens: 0,
  cacheCreationTokens: 0,
  outputTokens: 0,
  reasoningTokens: 0,
  totalTokens: 0,
  records: 0,
  sessions: 0,
  providers: [],
  instances: [],
  models: [],
  daily: [],
  hourly: [],
  costQuality: {
    providerReportedShare: 0,
    modelPricedShare: 0,
    unpricedShare: 0,
    cacheSavingsUsd: 0,
  },
  categoryCost: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, unsplit: 0 },
  speedCost: { standard: 0, fast: 0, ultrafast: 0, premium: 0 },
  duplicateSources: [],
  contributingEnvironments: [],
  contractMismatches: [],
};

/**
 * Merges every connected environment's summary.
 *
 * `expectedContractVersion` guards against incompatible server code: rather
 * than blocking the page, its data is excluded and the mismatch direction is
 * reported so the UI can identify which side needs updating. Versions in
 * [{@link USAGE_MERGE_COMPATIBLE_SINCE}, expected] still merge, so an additive
 * provider expansion does not drop Claude/Codex totals from older servers.
 * `keepBucket` narrows usage after source ownership and instance attribution;
 * session counts remain per source, as a session can span models and days.
 */
export function mergeUsage(
  environments: readonly EnvironmentUsage[],
  expectedContractVersion: number,
  keepBucket?: (bucket: UsageBucket, instance: UsageInstance) => boolean,
): MergedUsage {
  if (environments.length === 0) return EMPTY_MERGED;

  const current: EnvironmentUsage[] = [];
  const contractMismatches: UsageContractMismatch[] = [];
  for (const environment of environments) {
    if (
      isCompatibleUsageContractVersion(environment.summary.contractVersion, expectedContractVersion)
    ) {
      current.push(environment);
    } else {
      contractMismatches.push({
        environmentId: environment.environmentId,
        direction:
          environment.summary.contractVersion < expectedContractVersion
            ? "serverBehind"
            : "clientBehind",
        contractVersion: environment.summary.contractVersion,
      });
    }
  }

  const {
    ownerByFingerprint,
    supplementalBucketsByEnvironment,
    sessionsByFingerprint,
    sourceByFingerprint,
    duplicates,
  } = claimSources(current);

  let costUsd = 0;
  let uncachedInputTokens = 0;
  let cachedInputTokens = 0;
  let cacheCreationTokens = 0;
  let outputTokens = 0;
  let reasoningTokens = 0;
  let records = 0;
  let sessions = 0;
  let cacheSavingsUsd = 0;
  let providerReportedRecords = 0;
  let unpricedRecords = 0;
  const categoryCost = { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 };
  const speedCost = { fast: 0, ultrafast: 0, premium: 0 };

  const providerAccumulator = new Map<
    UsageProviderKind,
    { costUsd: number; totalTokens: number; records: number; sessions: number }
  >();
  const modelAccumulator = new Map<
    string,
    UsageInstance & {
      model: string;
      costUsd: number;
      totalTokens: number;
      tokens: UsageTokenTotals;
      timing?: UsageResponseTiming;
      fastTiming?: UsageResponseTiming;
      records: number;
      unpricedRecords: number;
      unpricedTokens: number;
    }
  >();
  const instanceAccumulator = new Map<
    string,
    UsageInstance & { costUsd: number; totalTokens: number; records: number; sessions: number }
  >();
  const dailyAccumulator = new Map<
    string,
    {
      costUsd: number;
      totalTokens: number;
      records: number;
      unpricedRecords: number;
      byProvider: Map<
        UsageProviderKind,
        { costUsd: number; totalTokens: number; records?: number; unpricedRecords?: number }
      >;
    }
  >();
  const hourlyAccumulator = new Map<
    string,
    {
      day: string;
      hourStart: string;
      costUsd: number;
      totalTokens: number;
      records: number;
      unpricedRecords: number;
      byProvider: Map<
        UsageProviderKind,
        { costUsd: number; totalTokens: number; records?: number; unpricedRecords?: number }
      >;
    }
  >();
  const contributingEnvironments: EnvironmentId[] = [];

  for (const environment of current) {
    const contribution = ownedContribution(
      environment,
      ownerByFingerprint,
      supplementalBucketsByEnvironment.get(environment.environmentId) ?? new Set(),
      sessionsByFingerprint,
      sourceByFingerprint,
    );
    const buckets =
      keepBucket === undefined
        ? contribution.buckets
        : contribution.buckets.filter(({ bucket, instance }) => keepBucket(bucket, instance));
    if (buckets.length > 0) contributingEnvironments.push(environment.environmentId);

    for (const {
      provider: providerKind,
      sessions: providerSessions,
    } of contribution.sourceSessions) {
      sessions += providerSessions;
      if (providerSessions === 0) continue;
      const provider = providerAccumulator.get(providerKind) ?? {
        costUsd: 0,
        totalTokens: 0,
        records: 0,
        sessions: 0,
      };
      provider.sessions += providerSessions;
      providerAccumulator.set(providerKind, provider);
    }
    for (const { instance, sessions: accountSessions } of contribution.instances) {
      if (accountSessions === 0) continue;
      const key = usageInstanceKey(instance);
      const totals = instanceAccumulator.get(key) ?? {
        ...instance,
        costUsd: 0,
        totalTokens: 0,
        records: 0,
        sessions: 0,
      };
      totals.sessions += accountSessions;
      instanceAccumulator.set(key, totals);
    }

    for (const { bucket, instance } of buckets) {
      const tokens = bucketTokens(bucket);

      costUsd += bucket.costUsd;
      cacheSavingsUsd += bucket.cacheSavingsUsd;
      uncachedInputTokens += bucket.totals.uncachedInputTokens;
      cachedInputTokens += bucket.totals.cachedInputTokens;
      cacheCreationTokens += bucket.totals.cacheCreationTokens;
      outputTokens += bucket.totals.outputTokens;
      reasoningTokens += bucket.totals.reasoningTokens;
      records += bucket.records;
      unpricedRecords += bucket.unpricedRecords;
      if (bucket.costSource === "providerReported") providerReportedRecords += bucket.records;
      if (bucket.categoryCostUsd !== undefined) {
        categoryCost.input += bucket.categoryCostUsd.input;
        categoryCost.cacheRead += bucket.categoryCostUsd.cacheRead;
        categoryCost.cacheWrite += bucket.categoryCostUsd.cacheWrite;
        categoryCost.output += bucket.categoryCostUsd.output;
      }
      speedCost.fast += bucket.fastCostUsd ?? 0;
      speedCost.ultrafast += bucket.ultrafastCostUsd ?? 0;
      speedCost.premium += bucket.speedPremiumUsd ?? 0;

      const provider = providerAccumulator.get(bucket.provider) ?? {
        costUsd: 0,
        totalTokens: 0,
        records: 0,
        sessions: 0,
      };
      provider.costUsd += bucket.costUsd;
      provider.totalTokens += tokens;
      provider.records += bucket.records;
      providerAccumulator.set(bucket.provider, provider);

      const instanceKey = usageInstanceKey(instance);
      const instanceTotals = instanceAccumulator.get(instanceKey) ?? {
        ...instance,
        costUsd: 0,
        totalTokens: 0,
        records: 0,
        sessions: 0,
      };
      instanceTotals.costUsd += bucket.costUsd;
      instanceTotals.totalTokens += tokens;
      instanceTotals.records += bucket.records;
      instanceAccumulator.set(instanceKey, instanceTotals);

      const modelKey = usageModelKey({ ...instance, model: bucket.model });
      const model = modelAccumulator.get(modelKey) ?? {
        ...instance,
        model: bucket.model,
        costUsd: 0,
        totalTokens: 0,
        tokens: {
          uncachedInputTokens: 0,
          cachedInputTokens: 0,
          cacheCreationTokens: 0,
          outputTokens: 0,
          reasoningTokens: 0,
        },
        records: 0,
        unpricedRecords: 0,
        unpricedTokens: 0,
      };
      model.costUsd += bucket.costUsd;
      model.totalTokens += tokens;
      model.tokens = {
        uncachedInputTokens: model.tokens.uncachedInputTokens + bucket.totals.uncachedInputTokens,
        cachedInputTokens: model.tokens.cachedInputTokens + bucket.totals.cachedInputTokens,
        cacheCreationTokens: model.tokens.cacheCreationTokens + bucket.totals.cacheCreationTokens,
        outputTokens: model.tokens.outputTokens + bucket.totals.outputTokens,
        reasoningTokens: model.tokens.reasoningTokens + bucket.totals.reasoningTokens,
      };
      for (const key of ["timing", "fastTiming"] as const) {
        const timing = bucket[key];
        if (timing === undefined) continue;
        const previous = model[key];
        model[key] =
          previous === undefined
            ? { ...timing }
            : {
                outputTokens: previous.outputTokens + timing.outputTokens,
                seconds: previous.seconds + timing.seconds,
                responses: previous.responses + timing.responses,
              };
      }
      model.records += bucket.records;
      model.unpricedRecords += bucket.unpricedRecords;
      if (bucket.records > 0) {
        model.unpricedTokens += (tokens * bucket.unpricedRecords) / bucket.records;
      }
      modelAccumulator.set(modelKey, model);

      const day = dailyAccumulator.get(bucket.day) ?? {
        costUsd: 0,
        totalTokens: 0,
        records: 0,
        unpricedRecords: 0,
        byProvider: new Map<
          UsageProviderKind,
          { costUsd: number; totalTokens: number; records?: number; unpricedRecords?: number }
        >(),
      };
      day.costUsd += bucket.costUsd;
      day.totalTokens += tokens;
      day.records += bucket.records;
      day.unpricedRecords += bucket.unpricedRecords;
      const dayProvider = day.byProvider.get(bucket.provider) ?? {
        costUsd: 0,
        totalTokens: 0,
        records: 0,
        unpricedRecords: 0,
      };
      dayProvider.costUsd += bucket.costUsd;
      dayProvider.totalTokens += tokens;
      dayProvider.records = (dayProvider.records ?? 0) + bucket.records;
      dayProvider.unpricedRecords = (dayProvider.unpricedRecords ?? 0) + bucket.unpricedRecords;
      day.byProvider.set(bucket.provider, dayProvider);
      dailyAccumulator.set(bucket.day, day);

      if (bucket.hourStart !== undefined) {
        const hour = hourlyAccumulator.get(bucket.hourStart) ?? {
          day: bucket.day,
          hourStart: bucket.hourStart,
          costUsd: 0,
          totalTokens: 0,
          records: 0,
          unpricedRecords: 0,
          byProvider: new Map<
            UsageProviderKind,
            { costUsd: number; totalTokens: number; records?: number; unpricedRecords?: number }
          >(),
        };
        hour.costUsd += bucket.costUsd;
        hour.totalTokens += tokens;
        hour.records += bucket.records;
        hour.unpricedRecords += bucket.unpricedRecords;
        const hourProvider = hour.byProvider.get(bucket.provider) ?? {
          costUsd: 0,
          totalTokens: 0,
          records: 0,
          unpricedRecords: 0,
        };
        hourProvider.costUsd += bucket.costUsd;
        hourProvider.totalTokens += tokens;
        hourProvider.records = (hourProvider.records ?? 0) + bucket.records;
        hourProvider.unpricedRecords = (hourProvider.unpricedRecords ?? 0) + bucket.unpricedRecords;
        hour.byProvider.set(bucket.provider, hourProvider);
        hourlyAccumulator.set(bucket.hourStart, hour);
      }
    }
  }

  const totalTokens = uncachedInputTokens + cachedInputTokens + cacheCreationTokens + outputTokens;

  const providers: ProviderTotals[] = [...providerAccumulator.entries()]
    .map(([provider, totals]) => ({
      provider,
      costUsd: totals.costUsd,
      totalTokens: totals.totalTokens,
      records: totals.records,
      sessions: totals.sessions,
      costShare: costUsd === 0 ? 0 : totals.costUsd / costUsd,
      tokenShare: totalTokens === 0 ? 0 : totals.totalTokens / totalTokens,
    }))
    .sort((a, b) => b.costUsd - a.costUsd);

  const instances: InstanceTotals[] = [...instanceAccumulator.values()]
    .map((totals) => ({
      ...totals,
      costShare: costUsd === 0 ? 0 : totals.costUsd / costUsd,
      tokenShare: totalTokens === 0 ? 0 : totals.totalTokens / totalTokens,
    }))
    .sort((a, b) => b.costUsd - a.costUsd || b.totalTokens - a.totalTokens);

  const models: ModelTotals[] = [...modelAccumulator.values()]
    .map((totals) => ({
      ...totals,
      costShare: costUsd === 0 ? 0 : totals.costUsd / costUsd,
      tokenShare: totalTokens === 0 ? 0 : totals.totalTokens / totalTokens,
    }))
    .sort((a, b) => b.costUsd - a.costUsd || b.totalTokens - a.totalTokens);

  const daily: DailyTotals[] = [...dailyAccumulator.entries()]
    .map(([day, totals]) => ({
      day,
      costUsd: totals.costUsd,
      totalTokens: totals.totalTokens,
      records: totals.records,
      unpricedRecords: totals.unpricedRecords,
      byProvider: totals.byProvider,
    }))
    .sort((a, b) => a.day.localeCompare(b.day));

  const hourly: HourlyTotals[] = [...hourlyAccumulator.values()].sort((a, b) =>
    a.hourStart.localeCompare(b.hourStart),
  );

  return {
    costUsd,
    uncachedInputTokens,
    cachedInputTokens,
    cacheCreationTokens,
    outputTokens,
    reasoningTokens,
    totalTokens,
    records,
    sessions,
    providers,
    instances,
    models,
    daily,
    hourly,
    costQuality: {
      providerReportedShare: records === 0 ? 0 : providerReportedRecords / records,
      unpricedShare: records === 0 ? 0 : unpricedRecords / records,
      modelPricedShare:
        records === 0 ? 0 : (records - providerReportedRecords - unpricedRecords) / records,
      cacheSavingsUsd,
    },
    // Clamped so float error never shows as a negative remainder.
    categoryCost: {
      ...categoryCost,
      unsplit: Math.max(
        0,
        costUsd -
          categoryCost.input -
          categoryCost.cacheRead -
          categoryCost.cacheWrite -
          categoryCost.output,
      ),
    },
    speedCost: {
      ...speedCost,
      standard: Math.max(0, costUsd - speedCost.fast - speedCost.ultrafast),
    },
    duplicateSources: duplicates,
    contributingEnvironments,
    contractMismatches,
  };
}
