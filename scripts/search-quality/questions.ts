/** What a person types when they look for a chat again, and the chat they mean. */
export interface SampleQuestion {
  readonly ask: string;
  readonly chat: string;
}
const group = (...pairs: ReadonlyArray<readonly [ask: string, chat: string]>) =>
  pairs.map(([ask, chat]): SampleQuestion => ({ ask, chat }));

export const sampleQuestions = {
  /** The title, whole or in part. */
  title: group(
    ["Invoice numbering for the studio", "invoice-numbers"],
    ["flaky checkout test", "cypress"],
    ["seating plan", "wedding"],
    ["garage door", "garage"],
    ["double charges", "stripe"],
    ["chess clock", "chess"],
    ["postgres 14 17", "pg-upgrade"],
    ["release notes commits", "changelog"],
  ),
  /** Words that were said in the chat but are not in its title. */
  said: group(
    ["smart plug weekdays", "coffee"],
    ["bookkeeper gaps", "invoice-numbers"],
    ["liveness probe", "k8s"],
    ["liveness database", "k8s"],
    ["certbot hook", "certificate"],
    ["uncle Piet", "wedding"],
    ["flow temperature", "heating"],
    ["mains hum", "podcast"],
    ["zebra printer", "shipping"],
    ["crypto links", "bot-moderation"],
    ["old container images", "disk-full"],
    ["yearly plan survey", "pricing"],
  ),
  /** One word from the title and one from a message, or a whole question. */
  mixed: group(
    ["postgres downtime", "pg-upgrade"],
    ["invoice bookkeeper", "invoice-numbers"],
    ["thumbnails 200 megapixel", "image-memory"],
    ["where did we fix the liveness probe", "k8s"],
    ["what was the borrow checker problem in the parser", "rust-port"],
    ["which chat had the zebra printer", "shipping"],
  ),
  /** Pieces of code, errors, numbers and paths. */
  code: group(
    ["SQLITE_BUSY", "sqlite-busy"],
    ["Access-Control-Allow-Origin", "cors"],
    ["process.env.API_BASE", "env"],
    ["feature/map-view", "git-lost"],
    ["pg_upgrade --link", "pg-upgrade"],
    ["NSCameraUsageDescription", "ios-crash"],
    ["5432", "port"],
    ["aria-describedby", "accessibility"],
  ),
  /** One or two short words. */
  short: group(
    ["vat", "vat"],
    ["ssh", "proxy"],
    ["3d", "3d-printer"],
    ["dns", "dns"],
    ["cv", "resume"],
    ["ci", "cypress"],
  ),
  /** Mistyped. */
  typo: group(
    ["recipie book", "recipe"],
    ["wedding seeting plan", "wedding"],
    ["postgress upgrade", "pg-upgrade"],
    ["certifcate expired", "certificate"],
    ["subtitels", "video-export"],
    ["thumbnials", "image-memory"],
    ["keybord navigation", "keyboard"],
    ["landord letter", "landlord"],
    ["minecaft", "minecraft"],
    ["transalte shop german", "translations"],
  ),
  /** A description, in other words than the chat used. */
  meaning: group(
    ["customers paid two times", "stripe"],
    ["wifi garage thing keeps disconnecting", "garage"],
    ["phone alerts come too late", "push"],
    ["recover a branch I removed", "git-lost"],
    ["model training blows up", "training-loss"],
    ["turn audio recordings into text", "whisper"],
    ["graphics card too hot", "gpu-hot"],
    ["website warning about the connection", "certificate"],
    ["holiday by bicycle", "bike-route"],
    ["what do we spend per month", "budget"],
    ["poem or speech for my father", "speech"],
    ["safari cookie login problem", "login-loop"],
    ["text shifts when images load", "scroll-jump"],
    ["prepare the site for a lot of visitors", "load-test"],
    ["leaked credentials on github", "git-secret"],
    ["edits without internet get lost", "offline-notes"],
  ),
  /** Written after the ranking was tuned on the questions above, and not used to tune it. */
  unseen: group(
    ["bookings one hour late london", "calendar"],
    ["reminder sent two times when the clock changed", "dst"],
    ["model too big for my laptop", "quantize"],
    ["is my new checkpoint better", "eval-harness"],
    ["cached price", "redis"],
    ["idempotency", "stripe"],
    ["grandma", "recipe"],
    ["stop spammers on discord", "bot-moderation"],
    ["why is my hard drive full", "disk-full"],
    ["DKIM", "password-mail"],
    ["photos of space", "telescope"],
    ["may I put this typeface on my site", "fonts"],
    ["pgbouncer", "load-test"],
    ["restic", "backup"],
    ["blind people using the form", "accessibility"],
    ["tailscale", "proxy"],
    ["app crashes when I scan", "ios-crash"],
    ["complaint to the owner of my flat, no warmth", "landlord"],
    ["learn vocabulary", "spanish"],
    ["orders overveiw slow", "slow-list"],
    ["the reciept is cut off", "invoice-pdf"],
    ["reflog", "git-lost"],
    ["wasm 48 KB", "rust-port"],
    ["same person registered several times", "dedupe"],
    ["noise in the audio", "podcast"],
    ["what did we decide about the pro plan", "pricing"],
    ["tides", "old-watch"],
    ["gdpr page", "legal"],
    ["ten percent rollout", "feature-flag"],
    ["screen stays frozen after closing the lid", "websocket"],
  ),
};
