import type {
  AutocorrectBackendStatus,
  AutocorrectEngine,
  AutocorrectHostEvent,
  AutocorrectHostRequest,
} from "@t3tools/shared/autocorrect";

export interface AutocorrectHostChannel {
  readonly post: (message: AutocorrectHostEvent) => void;
  readonly listen: (handler: (data: unknown) => void) => void;
}

export interface AutocorrectHostEngine extends AutocorrectEngine {
  readonly getStatus?: () => AutocorrectBackendStatus;
  readonly subscribeStatus?: (listener: (status: AutocorrectBackendStatus) => void) => () => void;
  readonly typing?: () => void;
}

function parseRequest(data: unknown): AutocorrectHostRequest | null {
  if (typeof data !== "string") return null;
  try {
    const parsed: unknown = JSON.parse(data);
    return typeof parsed === "object" && parsed !== null && "type" in parsed
      ? (parsed as AutocorrectHostRequest)
      : null;
  } catch {
    return null;
  }
}

/**
 * Answers the phone's autocorrect requests with the web engine, unchanged:
 * same dictionary, model, scores and thresholds as the Mac composer. Says
 * `ready` once the dictionary is in, before the model is warm.
 */
export function startAutocorrectHost(
  channel: AutocorrectHostChannel,
  loadEngine: () => Promise<AutocorrectHostEngine>,
): void {
  const engine = loadEngine();
  const running = new Map<number, AbortController>();

  const correct = async (id: number, request: AutocorrectHostRequest & { type: "correct" }) => {
    const controller = new AbortController();
    running.set(id, controller);
    let skipRecheck = false;
    let wordAlwaysSkipped = false;
    const fix = await engine
      .then((loaded) => {
        const req = request.request;
        const original = req.text.slice(req.wordStart, req.wordEnd);
        if (loaded.isWordAlwaysSkipped?.(original)) {
          wordAlwaysSkipped = true;
          skipRecheck = true;
          return null;
        }
        if (loaded.needsCheck && !loaded.needsCheck(req)) {
          skipRecheck = true;
          return null;
        }
        return loaded.correct(req, controller.signal);
      })
      .catch(() => null);
    running.delete(id);
    // A cancelled check was already answered on the phone.
    if (!controller.signal.aborted) {
      channel.post({
        type: "result",
        id,
        fix,
        ...(skipRecheck ? { skipRecheck: true } : {}),
        ...(wordAlwaysSkipped ? { wordAlwaysSkipped: true } : {}),
      });
    }
  };

  channel.listen((data) => {
    const message = parseRequest(data);
    if (!message) return;
    switch (message.type) {
      case "correct":
        void correct(message.id, message);
        return;
      case "cancel":
        running.get(message.id)?.abort();
        running.delete(message.id);
        return;
      case "typing":
        engine.then(
          (loaded) => loaded.typing?.(),
          () => {},
        );
        return;
      case "learn":
        void engine.then((loaded) => {
          for (const word of message.words) loaded.learnWord(word);
        });
        return;
      case "personal-words":
        void engine.then((loaded) => loaded.setPersonalWords(new Map(message.words)));
        return;
    }
  });

  engine.then(
    (loaded) => {
      channel.post({ type: "ready" });
      if (loaded.getStatus) {
        const initial = loaded.getStatus();
        if (initial.backend !== "dictionary-only" || initial.error) {
          channel.post({ type: "status", ...initial });
        }
      }
      loaded.subscribeStatus?.((status) => {
        channel.post({ type: "status", ...status });
      });
    },
    (error: unknown) =>
      channel.post({
        type: "failed",
        message: error instanceof Error ? error.message : String(error),
      }),
  );
}
