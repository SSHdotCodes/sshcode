/**
 * One store in a database of the browser, for records with a `key`. It has room for far more than
 * `localStorage`. Each use is a transaction of its own, and has reached the disk once it resolves.
 */
export function browserStore(database: string, store: string) {
  let opened: Promise<IDBDatabase> | undefined;
  const open = () => {
    if (opened) return opened;
    const opening = new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open(database, 1);
      request.addEventListener("upgradeneeded", () => {
        request.result.createObjectStore(store, { keyPath: "key" });
      });
      request.addEventListener("success", () => {
        const connection = request.result;
        const reset = () => {
          if (opened === opening) opened = undefined;
        };
        connection.addEventListener("close", reset);
        connection.addEventListener("versionchange", () => {
          reset();
          connection.close();
        });
        resolve(connection);
      });
      request.addEventListener("error", () => reject(request.error));
    }).catch((error: unknown) => {
      opened = undefined;
      throw error;
    });
    opened = opening;
    return opening;
  };
  return async <A>(
    mode: IDBTransactionMode,
    use: (records: IDBObjectStore) => IDBRequest<A>,
  ): Promise<A> => {
    const transaction = (await open()).transaction(store, mode, { durability: "strict" });
    const request = use(transaction.objectStore(store));
    await new Promise<void>((resolve, reject) => {
      transaction.addEventListener("complete", () => resolve());
      transaction.addEventListener("abort", () => reject(transaction.error));
    });
    return request.result;
  };
}
