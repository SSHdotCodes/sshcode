/**
 * The one limits table for Link across computers (`sshcode-link/1`). Every value is enforced by the
 * server that receives a frame or owns a folder, and is never read from the peer. Constants only:
 * the socket, the folder server and the tools import from here so a limit has exactly one value.
 */
const KiB = 1024;
const MiB = 1024 * KiB;
const SECOND_MS = 1000;
const MINUTE_MS = 60 * SECOND_MS;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

export const LINK_LIMITS = {
  /** One JSON text frame, in UTF-8 bytes. Unknown frames count. */
  frameBytes: 200 * KiB,
  /** Frames per socket per second, unknown frames included. */
  framesPerSecond: 20,
  /** Malformed known frames per minute before the socket closes. */
  malformedFramesPerMinute: 10,
  socketsPerLink: 1,
  /** At most one `facts` frame per this interval; one only while the link is pending. */
  factsIntervalMs: 2 * SECOND_MS,
  factsWhilePending: 1,
  pingIntervalMs: 10 * SECOND_MS,

  /** Message text in UTF-8 bytes; NUL is refused. */
  messageBytes: 16 * KiB,
  messagesPerWindow: 30,
  messageWindowMs: 10 * MINUTE_MS,
  messagesPerDay: 300,
  /** Peer message ids remembered for dedupe, per link. */
  messageDedupeIds: 1000,
  heldMessages: 50,
  heldMessageBytes: 512 * KiB,
  outboxMessages: 50,
  outboxBytes: 1 * MiB,
  outboxMaxAgeMs: 7 * DAY_MS,

  fileOpsPerMinute: 60,
  fileOpsPerDay: 1200,
  fileOpsConcurrent: 4,
  fileOpTimeoutMs: 20 * SECOND_MS,

  /** One `read` answer: text bytes and lines. */
  readBytes: 128 * KiB,
  readLines: 2000,
  /** Largest file a peer may read or have searched. */
  readFileBytes: 8 * MiB,
  /** Leading bytes checked for NUL to call a file binary. */
  binarySniffBytes: 8 * KiB,

  listEntries: 1000,
  listDepth: 2,

  searchQueryChars: 256,
  searchMatches: 200,
  searchFiles: 5000,
  searchBytes: 32 * MiB,
  searchTimeMs: 2 * SECOND_MS,
  searchLineChars: 240,

  pathSegments: 16,
  /** A file path from a peer, in UTF-8 bytes; longer makes the frame malformed. */
  pathBytes: 4096,
  /** One segment of such a path, in UTF-8 bytes. */
  pathSegmentBytes: 255,

  /** `git ls-files`: one at a time per folder; anything over a bound denies the repository. */
  gitConcurrentPerFolder: 1,
  gitCacheMs: 30 * SECOND_MS,
  gitTimeoutMs: 10 * SECOND_MS,
  gitOutputBytes: 16 * MiB,
  gitRepositoriesPerFolder: 8,
  /** A folder's cached Git listings are dropped after this long without a request. */
  folderCacheIdleMs: 5 * MINUTE_MS,

  /** Stage 2 (writes); specified now, enforced when writes exist. */
  writeFileBytes: 128 * KiB,
  writesPerHour: 120,
  createsAndDeletesPerDay: 200,
  writtenBytesPerDay: 20 * MiB,
  journalEntryBytes: 128 * KiB,
  journalMaxAgeMs: 14 * DAY_MS,
  journalBytesPerLink: 64 * MiB,
  journalBytesTotal: 256 * MiB,

  /** A link credential stays valid within this long of the last authenticated contact. */
  credentialIdleMs: 30 * DAY_MS,
  linksPerChat: 4,
  chatOnlyWakesPerLink: 30,
  chatOnlyWakesPerChat: 30,
} as const;
