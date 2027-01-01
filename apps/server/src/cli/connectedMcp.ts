import * as Effect from "effect/Effect";
import { runAcpMcpStdioBridge } from "../mcp/AcpMcpStdioBridge.ts";
import { validEndpoint } from "../secrets/ApiKeyLedger.ts";
import { createSecretRedactor } from "../secrets/SecretRedactor.ts";

type Delivery = { readonly variable: string; readonly value: string; readonly delivery: string };

const FORBIDDEN_HEADER =
  /^(?:host|cookie|connection|content-length|transfer-encoding|proxy-authorization|forwarded|x-forwarded-.*|origin|referer|upgrade|te)$/i;

/** Keep headers inside this credential-owning process. Command lines and
 * generated provider configurations hold only the public endpoint. */
export function credentialFetch(
  url: string,
  values: readonly Delivery[],
  extra: readonly { name: string; value: string }[],
  send: typeof globalThis.fetch,
) {
  if (!validEndpoint(url)) throw new Error();
  const credentials = new Headers();
  const put = (name: string, value: string | undefined) => {
    if (
      !value ||
      /[\r\n\0]/.test(value) ||
      !/^[-_a-z0-9]+$/i.test(name) ||
      FORBIDDEN_HEADER.test(name)
    )
      throw new Error();
    credentials.set(name, value);
  };
  extra.forEach((header) => put(header.name, header.value));
  for (const binding of values) {
    if (binding.delivery !== "env") throw new Error();
    const header = binding.variable.replaceAll("_", "-");
    put(header, header === "AUTHORIZATION" ? "Bearer " + binding.value : binding.value);
  }
  return (target: string, init: RequestInit = {}) => {
    if (target !== url) throw new Error();
    const headers = new Headers(init.headers);
    headers.delete("authorization");
    credentials.forEach((value, name) => headers.set(name, value));
    return send(target, {
      ...init,
      headers,
      redirect: "error",
      credentials: "omit",
      referrerPolicy: "no-referrer",
    }).then((response) => {
      if (response.redirected || (response.status >= 300 && response.status < 400)) {
        void response.body?.cancel().catch(() => {});
        throw new Error();
      }
      return response;
    });
  };
}

export async function bridge(
  endpoint: string,
  values: readonly Delivery[],
  extra: readonly { name: string; value: string }[],
  stream: import("node:stream").Duplex,
  send: typeof globalThis.fetch = globalThis.fetch,
) {
  const abort = new AbortController();
  const onClose = () => abort.abort();
  if (stream.destroyed) abort.abort();
  else stream.once("close", onClose);
  const revocableSend: typeof globalThis.fetch = (input, init) => {
    if (abort.signal.aborted || stream.destroyed) return Promise.reject(new Error());
    const signal = init?.signal ? AbortSignal.any([abort.signal, init.signal]) : abort.signal;
    return send(input, { ...init, signal });
  };
  const fetchImplementation = credentialFetch(endpoint, values, extra, revocableSend);
  const redact = createSecretRedactor(
    values.map((entry) => entry.value),
    (bytes) => {
      if (!stream.destroyed) stream.write(bytes);
    },
  );
  try {
    await Effect.runPromise(
      runAcpMcpStdioBridge({
        endpoint,
        authorization: "",
        input: stream,
        shutdownOnEof: true,
        output: {
          write(line) {
            if (stream.destroyed) return false;
            redact.push(Buffer.from(line, "utf8"));
            return true;
          },
        },
        fetchImplementation,
      }),
    );
  } finally {
    stream.off("close", onClose);
    if (!stream.destroyed) redact.end();
  }
}
