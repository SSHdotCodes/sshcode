/** `transfer` is not in the ES2023 types, nor in every phone's browser: there the collector frees them. */
type Releasable = ArrayBuffer & { readonly transfer?: (length: number) => ArrayBuffer };

/** Smaller reads (tokenizer, config) are left to the garbage collector. */
const LARGE_BYTES = 16 * 1024 * 1024;

/**
 * Runs a model load and then frees the large files it read, about 230 MB each. The session has its
 * own copy of the weights by then, and an idle worker can go most of an hour before it collects them.
 */
export async function releasingLargeReads<A>(
  load: () => Promise<A>,
  largeBytes = LARGE_BYTES,
): Promise<A> {
  const original = Response.prototype.arrayBuffer;
  const large: Releasable[] = [];
  Response.prototype.arrayBuffer = async function (this: Response) {
    const buffer = await original.call(this);
    if (buffer.byteLength >= largeBytes) large.push(buffer);
    return buffer;
  };
  try {
    return await load();
  } finally {
    Response.prototype.arrayBuffer = original;
    for (const buffer of large) if (buffer.byteLength > 0) buffer.transfer?.(0);
  }
}
