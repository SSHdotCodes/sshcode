import { isServerUnreachableError } from "./serverRetry";

const delays = [150, 450, 1_000];

// Vite marks even failed stylesheets as seen. Restore them in place before
// retrying the import so the next attempt cannot start an unstyled window.
function retryStyle(link: HTMLLinkElement) {
  return new Promise<void>((resolve, reject) => {
    const retry = link.cloneNode() as HTMLLinkElement;
    retry.addEventListener("load", () => resolve(), { once: true });
    retry.addEventListener(
      "error",
      () => reject(new Error(`Unable to preload CSS for ${link.href}`)),
      { once: true },
    );
    link.replaceWith(retry);
  });
}

/** Use the original import URL so already evaluated modules remain singletons.
 * Only retry the import. The app's startup promise can already have side effects. */
export async function loadStartup<T>(load: () => Promise<T>): Promise<T> {
  const failed: HTMLLinkElement[] = [];
  const onError = ({ target }: Event) => {
    if (target instanceof HTMLLinkElement && target.rel === "stylesheet") failed.push(target);
  };
  document.addEventListener("error", onError, true);
  try {
    for (let attempt = 0; ; attempt++) {
      try {
        if (failed.length > 0) {
          const results = await Promise.allSettled(failed.splice(0).map(retryStyle));
          const error = results.find((result) => result.status === "rejected");
          if (error) throw error.reason;
        }
        return await load();
      } catch (error) {
        const delay = delays[attempt];
        if (delay === undefined || (failed.length === 0 && !isServerUnreachableError(error)))
          throw error;
        await new Promise((resolve) => setTimeout(resolve, delay));
      }
    }
  } finally {
    document.removeEventListener("error", onError, true);
  }
}
