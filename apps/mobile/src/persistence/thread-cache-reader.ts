import type { EnvironmentId } from "@t3tools/contracts";

// Read one modest offline record without the extra native callbacks for
// prepare, execute, step and finalize. Larger histories stay asynchronous.
const MAX_DIRECT_READ_BYTES = 512 * 1024;
const source = `FROM client_cache
  WHERE environment_id = ? AND kind = 'thread' AND cache_key = ?`;

export function makeThreadCacheReader(
  database: {
    getFirstSync(sql: string, ...params: (string | number)[]): { payload: string | null } | null;
    getFirstAsync(sql: string, ...params: string[]): Promise<{ payload: string } | null>;
    runAsync(sql: string, ...params: (string | number)[]): Promise<unknown>;
  },
  directReads: boolean,
  nextAccessTime: () => number,
) {
  let visits = Promise.resolve();

  async function read(environmentId: EnvironmentId, key: string) {
    const accessedAt = nextAccessTime();
    // octet_length reads the column size without loading a large value.
    // Missing row = cache miss. NULL payload = defer the large read.
    const small = directReads
      ? database.getFirstSync(
          `SELECT CASE WHEN octet_length(payload) <= ? THEN payload END AS payload ${source}`,
          MAX_DIRECT_READ_BYTES,
          environmentId,
          key,
        )
      : undefined;
    if (small === null) return undefined;
    const payload =
      small?.payload ??
      (await database.getFirstAsync(`SELECT payload ${source}`, environmentId, key))?.payload;
    if (payload === undefined) return undefined;

    // Opening a chat must not wait for eviction bookkeeping. A delayed
    // visit cannot resurrect a removed row or outrank a more recent save.
    visits = visits.then(async () => {
      try {
        await database.runAsync(
          `INSERT INTO client_thread_access (accessed_at, environment_id, cache_key)
           SELECT ?, environment_id, cache_key ${source} AND updated_at <= ?
           ON CONFLICT (environment_id, cache_key) DO UPDATE SET accessed_at = excluded.accessed_at
           WHERE excluded.accessed_at > client_thread_access.accessed_at`,
          accessedAt,
          environmentId,
          key,
          accessedAt,
        );
      } catch {
        // A busy database may lose one recency hint. The transcript is intact.
      }
    });
    return payload;
  }

  return { read, flushVisits: () => visits };
}
