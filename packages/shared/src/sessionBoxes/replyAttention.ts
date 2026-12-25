import { sessionBoxAttentionModels } from "./attention.ts";
import { replyWeights } from "./weights/reply.ts";

/**
 * Reading a reply is the server's work; clients get the verdict with the chat. Its weights are
 * 130 KB, so this stays out of `./index.ts`: the phone's bundler keeps what is never called.
 */
sessionBoxAttentionModels.reply = replyWeights;

export { sessionBoxAttention } from "./attention.ts";
