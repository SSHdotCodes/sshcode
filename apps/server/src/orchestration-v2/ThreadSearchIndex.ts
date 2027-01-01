import {
  isOneEditApart,
  makeThreadSearchContextMatcher,
  makeThreadSearchTitleStrength,
  SEARCH_FILLER_WORDS,
} from "@t3tools/shared/threadSearch";
import { TEAM_BOARD_NOTE_PREFIX } from "@t3tools/shared/teamBoardNote";
import * as NodeWorkerThreads from "node:worker_threads";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import {
  OrchestrationSearchThreadsResult,
  type OrchestrationSearchThreadsInput,
  type ProjectId,
  type ThreadId,
} from "@t3tools/contracts";

export class SearchIndexError extends Schema.TaggedError<SearchIndexError>()("SearchIndexError", {
  cause: Schema.Defect(),
}) {
  override get message() {
    return "The chat search index is unavailable.";
  }
}

export interface SearchDocument {
  readonly messageId: string;
  readonly threadId: string;
  readonly text: string;
  readonly source: "user" | "assistant";
  readonly createdAt: string;
  readonly updatedAt: string;
}
export interface SearchThread {
  readonly threadId: string;
  readonly projectId: string;
  readonly title: string;
  readonly archived: boolean;
  readonly activityAt?: string;
  readonly context?: ReadonlyArray<string>;
  readonly pullRequestTerms?: ReadonlyArray<string>;
  readonly firstUserMessageId?: string | null;
  readonly model?: string | null;
  readonly harness?: string | null;
}

// The index has its own worker: FTS reads, bulk writes and (later) vector scans
// must never hold the orchestration connection or occupy the server event loop.
const source = String.raw`
const makeThreadSearchContextMatcher = ${makeThreadSearchContextMatcher.toString()};
const makeThreadSearchTitleStrength = ${makeThreadSearchTitleStrength.toString()};
const oneEdit = ${isOneEditApart.toString()};
const boardNotePrefix = ${JSON.stringify(TEAM_BOARD_NOTE_PREFIX)};
const { parentPort, workerData } = require('node:worker_threads');
const { DatabaseSync } = require('node:sqlite');
const fs = require('node:fs');
let db = null;
let generation = 0;
let lastKeywordPage;
let pendingNames;
// The meaning of every piece, one signed byte per number and side by side: a million pieces of
// 512 numbers take half a gigabyte this way, against four as float arrays in maps.
const blockSlots = 16384;
let vectors = null;
let loading = null;
const vectorIdleTtlMs = workerData.vectorIdleTtlMs ?? 5 * 60_000;
const notifyRelease = workerData.notifyRelease === true;
let vectorIdleTimer = null;
function releaseVectors(notify) {
  if (vectorIdleTimer !== null) {
    clearTimeout(vectorIdleTimer);
    vectorIdleTimer = null;
  }
  const hadVectors = vectors !== null;
  vectors = null;
  loading = null;
  if (notify && hadVectors && notifyRelease) {
    parentPort.postMessage({ event: 'vectors-released' });
  }
}
function scheduleVectorRelease() {
  if (vectorIdleTimer !== null) clearTimeout(vectorIdleTimer);
  if (!(vectorIdleTtlMs > 0)) return;
  vectorIdleTimer = setTimeout(() => {
    vectorIdleTimer = null;
    releaseVectors(true);
  }, vectorIdleTtlMs);
  vectorIdleTimer.unref?.();
}
// Activity and search context are projections. Keep them in memory so old
// disposable indexes can be reused without a schema change.
const threadMetadata = new Map();
// The thread index gives a cheap upper bound. Only check row headers in a matching
// chat large enough for its title or withdrawn messages to affect the ranking.
let messageCounts = null;
function hasMessages(threadId, minimum) {
  if (messageCounts === null) {
    messageCounts = new Map();
    for (const {threadId, count} of db.prepare('SELECT threadId, count(*) AS count FROM documents GROUP BY threadId').iterate()) {
      messageCounts.set(threadId, {count, exact: false});
    }
  }
  const entry = messageCounts.get(threadId);
  if (!entry || entry.count < minimum) return false;
  if (!entry.exact) {
    entry.count = db.prepare('SELECT count(*) AS count FROM documents WHERE threadId=? AND createdAt IS NOT NULL AND octet_length(text)>0').get(threadId).count;
    entry.exact = true;
  }
  return entry.count >= minimum;
}
function counted(threadId, change) {
  if (!messageCounts || !change) return;
  const entry = messageCounts.get(threadId);
  if (entry) entry.count += change;
  else messageCounts.set(threadId, {count: change, exact: true});
}
function close() {
  pendingNames = undefined;
  lastKeywordPage = undefined;
  try { db?.close(); } catch {}
  db = null;
  releaseVectors(false);
}
// A power cut or a full disk can leave the file unreadable. All of it can be read again from the
// chats, so it is made anew. (SQLite's codes: 11 malformed, 26 not a database.)
function discardDamaged(error) {
  if (workerData.filename === ':memory:' || ![11, 26].includes((error?.errcode ?? 0) & 255)) return false;
  close();
  for (const end of ['', '-wal', '-shm']) fs.rmSync(workerData.filename + end, { force: true });
  return true;
}
function open() {
  try { create(); } catch (error) {
    if (discardDamaged(error)) return create();
    close();
    throw error;
  }
}
function create() {
  generation++;
  threadMetadata.clear();
  messageCounts = null;
  db = new DatabaseSync(workerData.filename);
  if (workerData.filename !== ':memory:') fs.chmodSync(workerData.filename, 0o600);
  db.exec("PRAGMA recursive_triggers=ON; PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA busy_timeout=1000;");
  // A write-ahead log never shrinks by itself: one large removal left a 500 MB log beside an
  // 800 MB index. Cap it at 64 MB from now on and hand back what an earlier run left behind.
  db.exec("PRAGMA journal_size_limit=67108864;");
  try { db.exec("PRAGMA wal_checkpoint(TRUNCATE);"); } catch {}
  db.exec("CREATE TABLE IF NOT EXISTS metadata(key TEXT PRIMARY KEY,value TEXT NOT NULL);");
  db.exec("CREATE TABLE IF NOT EXISTS threads(threadId TEXT PRIMARY KEY, projectId TEXT NOT NULL, title TEXT NOT NULL, archived INTEGER NOT NULL);");
  db.exec("CREATE TABLE IF NOT EXISTS documents(messageId TEXT PRIMARY KEY, threadId TEXT NOT NULL, title TEXT NOT NULL, text TEXT NOT NULL, source TEXT NOT NULL, createdAt TEXT, updatedAt TEXT NOT NULL);");
  db.exec("CREATE TABLE IF NOT EXISTS chunks(id TEXT PRIMARY KEY,messageId TEXT NOT NULL,offset INTEGER NOT NULL,text TEXT NOT NULL,vector BLOB);");
  db.exec("CREATE INDEX IF NOT EXISTS chunks_message ON chunks(messageId);");
  // Every entry is NULL, so the rows lie in the order they came: the newest are found at the end
  // without sorting all of them. (The first version was ordered by random ids.)
  db.exec("CREATE INDEX IF NOT EXISTS chunks_unread ON chunks(vector) WHERE vector IS NULL; DROP INDEX IF EXISTS chunks_pending;");
  db.exec("CREATE INDEX IF NOT EXISTS documents_thread ON documents(threadId);");
  db.exec("CREATE VIRTUAL TABLE IF NOT EXISTS words USING fts5(title, text, content='documents', content_rowid='rowid', tokenize='unicode61', prefix='2 3');");
  db.exec("CREATE VIRTUAL TABLE IF NOT EXISTS fragments USING fts5(title, text, content='documents', content_rowid='rowid', tokenize='trigram');");
  db.exec("CREATE VIRTUAL TABLE temp.vocabulary USING fts5vocab('main', 'words', 'row');");
  for (const name of ['words', 'fragments']) {
    db.exec('CREATE TRIGGER IF NOT EXISTS ' + name + '_ai AFTER INSERT ON documents BEGIN INSERT INTO ' + name + '(rowid,title,text) VALUES(new.rowid,new.title,new.text); END;');
    db.exec('CREATE TRIGGER IF NOT EXISTS ' + name + '_ad AFTER DELETE ON documents BEGIN INSERT INTO ' + name + '(' + name + ',rowid,title,text) VALUES(\'delete\',old.rowid,old.title,old.text); END;');
    db.exec('CREATE TRIGGER IF NOT EXISTS ' + name + '_au AFTER UPDATE ON documents BEGIN INSERT INTO ' + name + '(' + name + ',rowid,title,text) VALUES(\'delete\',old.rowid,old.title,old.text); INSERT INTO ' + name + '(rowid,title,text) VALUES(new.rowid,new.title,new.text); END;');
  }
}
// Without room or rights for the file, the next operation tries again.
try { open(); } catch {}
function forget(messageId) {
  if (vectors === null) return;
  for (const {rowid} of db.prepare('SELECT rowid FROM chunks WHERE messageId=?').all(messageId)) {
    const slot = vectors.slotOf.get(rowid);
    if (slot === undefined) continue;
    vectors.slotOf.delete(rowid);
    const last = --vectors.count;
    if (slot === last) continue;
    // The last one moves into the gap.
    const {dimensions, blocks, scales, rowids, slotOf} = vectors;
    const from = (last % blockSlots) * dimensions;
    blocks[Math.floor(slot / blockSlots)].set(
      blocks[Math.floor(last / blockSlots)].subarray(from, from + dimensions), (slot % blockSlots) * dimensions);
    scales[slot] = scales[last];
    rowids[slot] = rowids[last];
    slotOf.set(rowids[slot], slot);
  }
}
function grown(values, length) {
  if (values.length > length) return values;
  const next = new values.constructor(Math.max(1024, values.length * 2));
  next.set(values);
  return next;
}
function shrink(vector, out, at) {
  let most = 0;
  for (let i = 0; i < vector.length; i++) most = Math.max(most, Math.abs(vector[i]));
  const scale = most / 127 || 1;
  for (let i = 0; i < vector.length; i++) out[at + i] = Math.round(vector[i] / scale);
  return scale;
}
function remember(rowid, stored) {
  if (stored.byteLength !== vectors.dimensions * 4) return;
  const bytes = stored.byteOffset % 4 === 0 ? stored : stored.slice();
  const {dimensions, blocks, slotOf} = vectors;
  const slot = slotOf.get(rowid) ?? vectors.count++;
  slotOf.set(rowid, slot);
  const block = Math.floor(slot / blockSlots);
  blocks[block] ??= new Int8Array(blockSlots * dimensions);
  vectors.scales = grown(vectors.scales, slot);
  vectors.rowids = grown(vectors.rowids, slot);
  vectors.scales[slot] = shrink(
    new Float32Array(bytes.buffer, bytes.byteOffset, dimensions), blocks[block], (slot % blockSlots) * dimensions);
  vectors.rowids[slot] = rowid;
}
// In small steps, so that searches by words and new messages are answered in between.
async function loadVectors(dimensions) {
  const mine = vectors = {
    dimensions, count: 0, blocks: [], scales: new Float32Array(1024), rowids: new Float64Array(1024), slotOf: new Map(),
  };
  const read = db.prepare('SELECT rowid,vector FROM chunks WHERE rowid>? AND vector IS NOT NULL AND messageId NOT GLOB ? ORDER BY rowid LIMIT 1000');
  let after = -1;
  try {
    while (vectors === mine) {
      const rows = read.all(after, boardNotePrefix + '*');
      for (const row of rows) remember(row.rowid, row.vector);
      if (rows.length < 1000) return;
      after = rows[rows.length - 1].rowid;
      await new Promise(setImmediate);
    }
  } catch {
    // The file was replaced under it, or could not be read: the next search loads again.
    if (vectors === mine) vectors = null;
  }
}
function transaction(f) { db.exec('BEGIN'); try { const result = f(); db.exec('COMMIT'); return result; } catch(e) { messageCounts = null; try { db.exec('ROLLBACK'); } catch {} throw e; } }
function fold(text) {
  return text.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
}
function tokens(text) {
  return text.match(/[\p{L}\p{N}][\p{L}\p{N}\p{M}]*/gu) ?? [];
}
// Without accents, as the index matches, but with every character at its place.
function foldInPlace(text) {
  const folded = fold(text);
  if (folded.length === text.length) return folded;
  let result = '';
  for (const character of text) {
    const plain = fold(character);
    result += plain.length === character.length ? plain : character;
  }
  return result;
}
// Chips and quotes read as their names, and are named before the cut so no half link is left.
const chipLink = /!?\[([^\]\n]*)\]\(t3-(?:context|citation):[^)\s]*\)/g;
function snippet(text, query) {
  text = text.replace(chipLink, '$1').replace(/\s+/g, ' ').trim();
  if (text.length <= 240) return text;
  const lower = foldInPlace(text);
  const phrase = fold(query).replace(/\s+/g, ' ');
  let offset = phrase.length ? lower.indexOf(phrase) : 0;
  if (offset < 0) {
    for (const word of phrase.split(' ').sort((a, b) => b.length - a.length)) {
      offset = lower.indexOf(word);
      if (offset !== -1) break;
    }
  }
  let start = Math.min(Math.max(0, offset - 18), text.length - 238);
  if (start && /[\uDC00-\uDFFF]/.test(text[start])) start++;
  let end = start + 238;
  if (end < text.length && /[\uDC00-\uDFFF]/.test(text[end])) end--;
  return (start ? '…' : '') + text.slice(start, end) + (end < text.length ? '…' : '');
}
function nameMatch(query, terms, title, metadata) {
  const name = fold(title).trim().replace(/\s+/g, ' ');
  if (name === query) return { wholeTitle: true };
  if (!terms.length) return null;
  const titleWords = tokens(title).map(word => ({ word, folded: fold(word) }));
  const words = titleWords.map(({ folded }) => folded);
  const unmatched = terms.filter(term => !words.some(word => word.startsWith(term)));
  if (unmatched.length === 0) {
    return { wholeTitle: words.length === terms.length && terms.every(term => words.includes(term)) };
  }
  const modelWords = metadata?.model ? tokens(fold(metadata.model)) : [];
  const harnessWords = metadata?.harness ? tokens(fold(metadata.harness)) : [];
  const hasTerm = (words, term) => words.some(word => word === term ||
    (term.length >= 3 && word.startsWith(term)));
  const harnessTerms = unmatched.filter(term => hasTerm(harnessWords, term));
  const modelTerms = unmatched.filter(term => !hasTerm(harnessWords, term));
  if (modelTerms.every(term => hasTerm(modelWords, term))) {
    return {
      // A version number alone is a weak clue: "invoice 5" may refer to the fifth invoice.
      namedModel: unmatched.some(term => /\p{L}/u.test(term)),
      ...(modelTerms.length ? { matchedModel: metadata.model } : {}),
      ...(harnessTerms.length ? { matchedHarness: metadata.harness } : {}),
    };
  }
  if (name.includes(query)) return {};
  if (unmatched.length === 1 && /^\p{L}{5,32}$/u.test(unmatched[0])) {
    const correction = titleWords.find(({ folded }) => oneEdit(unmatched[0], folded));
    if (correction) return { titleCorrection: correction.word };
  }
  return null;
}
function compareCandidates(a, b) {
  return Number(b.literal === true) - Number(a.literal === true) ||
    Number(b.matchStrength !== 0) - Number(a.matchStrength !== 0) ||
    b.score - a.score || (b.matchStrength ?? 0) - (a.matchStrength ?? 0) ||
    (b.closeness ?? 0) - (a.closeness ?? 0) ||
    b.updatedAt.localeCompare(a.updatedAt) ||
    a.threadId.localeCompare(b.threadId);
}
// A full reference names the linked chat. Do not turn a bare number into a PR search
// or treat a link to #830 as the link to #83.
function pullRequestReference(phrase) {
  const number = /^(?:(?:pr|pull request)\s*#?|#)([1-9]\d*)$/.exec(phrase);
  if (number) return {key: '#' + number[1], label: '#' + number[1]};
  const qualified = /(?:#|\/pull\/)([1-9]\d*)\/?$/.exec(phrase);
  return qualified && {key: phrase.replace(/\/$/, ''), label: '#' + qualified[1]};
}
function namedCandidates(query, cancel, titleStrengths) {
  if (workerData.notifyNameScan) parentPort.postMessage({ event: 'name-scan' });
  const phrase = fold(query).trim().replace(/\s+/g, ' ');
  const terms = [...new Set(tokens(phrase))].slice(0, 20);
  const matchesContext = makeThreadSearchContextMatcher(query);
  const pr = pullRequestReference(phrase);
  // Questions use the same telling words for titles as for messages.
  const topic = /^(?:what|which|where|when|who|how|why)\s/.test(phrase)
    ? makeThreadSearchContextMatcher(neededWords(phrase.replace(/\?$/, '').split(' ')).join(' '))
    : null;
  const titleStrength = makeThreadSearchTitleStrength(query);
  const candidates = new Map();
  const viaContext = [];
  let total = 0;
  for (const thread of db.prepare('SELECT threadId, projectId, title, archived FROM threads').iterate()) {
    if (cancel && Atomics.load(cancel, 0)) return new Map();
    total++;
    const metadata = threadMetadata.get(thread.threadId);
    const name = nameMatch(phrase, terms, thread.title, metadata);
    const titleAbout = matchesContext(thread.title) || topic?.(thread.title) === true;
    const linked = pr && metadata?.pullRequestTerms?.some(term => fold(term) === pr.key);
    const strength = linked ? terms.length + 2 : titleStrength(thread.title) + Number(name?.wholeTitle === true);
    const modelTitle = strength > 0 && name?.namedModel === true;
    const literal = titleAbout || !!linked || modelTitle;
    const about = literal || metadata?.context?.some(matchesContext) === true ||
      metadata?.pullRequestTerms?.some(matchesContext) === true;
    // Partial title matches can rank a message hit but cannot qualify a chat.
    if (strength > 0) titleStrengths?.set(thread.threadId, strength);
    const nameHit = name !== null;
    if (!nameHit && !about) continue;
    if (about && !literal) viaContext.push(thread.threadId);
    const {matchedModel, matchedHarness, titleCorrection} = name ?? {};
    candidates.set(thread.threadId, {
      threadId: thread.threadId,
      updatedAt: metadata?.activityAt ?? '',
      score: Number(about),
      matchStrength: 1 + strength,
      literal,
      name: {
        ...thread, archived: !!thread.archived, source: 'user',
        snippet: thread.title.slice(0, 240), messageId: null, messageCreatedAt: null,
        literal: titleAbout || modelTitle,
        ...(linked ? {matchedPullRequest: pr.label} : {}),
        ...(matchedModel ? { matchedModel } : {}),
        ...(matchedHarness ? { matchedHarness } : {}),
        ...(titleCorrection ? { titleCorrection } : {}),
      },
      contextOnly: !nameHit,
    });
  }
  // A workspace field most chats share ("No project", a scratch folder, one
  // repo) says nothing about a chat. Those matches drop to passing mentions.
  if (viaContext.length > Math.max(20, total / 2)) {
    for (const threadId of viaContext) {
      const candidate = candidates.get(threadId);
      if (candidate.contextOnly) candidates.delete(threadId);
      else candidate.score = 0;
    }
  }
  return candidates;
}
// Words that hold a question together. They need not be in the chat, unless there is nothing else.
const filler = new Set(${JSON.stringify(SEARCH_FILLER_WORDS)});
function neededWords(words) {
  const needed = words.filter(word => !filler.has(tokens(fold(word)).join('')));
  return needed.length ? needed : words;
}
// A large chat touches on everything once: in at most one of fifty of its messages, a word says
// nothing about it.
function isPassing(threadId, hits) {
  return hasMessages(threadId, Math.max(100, hits * 50 + 1));
}
function quote(text) { return '"' + text.replaceAll('"', '""') + '"'; }
function markMessageHit(row, candidates, priority, titleStrengths) {
  if (row.messageId.startsWith(boardNotePrefix)) return;
  const metadata = threadMetadata.get(row.threadId);
  let candidate = candidates.get(row.threadId);
  if (!candidate) {
    candidate = {
      threadId: row.threadId, updatedAt: metadata?.activityAt ?? '', score: 0,
      matchStrength: 1 + (titleStrengths.get(row.threadId) ?? 0),
    };
    candidates.set(row.threadId, candidate);
  }
  candidate.literal = true;
  // The two forms of the index find the same messages, so each counts for itself.
  const counter = priority === 2 ? 'fragmentHits' : 'wordHits';
  if (priority < 3) candidate[counter] = (candidate[counter] ?? 0) + 1;
  if (priority < 3 && metadata?.firstUserMessageId === row.messageId) candidate.score = 1;
  const hit = candidate.hit;
  // Preserve the best excerpt within the first matching query form.
  if (!hit || (hit.priority === priority &&
      (row.rank < hit.rank || (row.rank === hit.rank && row.rowid > hit.rowid)))) {
    candidate.hit = {...row, priority};
  }
}
function appendMessageHits(table, expression, candidates, priority, titleStrengths, cancel) {
  // Once a chat is in the top tier and has an excerpt, a lower-priority spelling
  // can change neither. Keep scoring every hit within the winning spelling.
  const settled = [];
  for (const candidate of candidates.values()) {
    if (candidate.score && candidate.hit) settled.push(candidate.threadId);
  }
  const exclude = settled.length ? ' AND d.threadId NOT IN (SELECT value FROM json_each(?))' : '';
  // Scan FTS postings before applying the chat limit. A chat can have recent
  // activity even if its only matching message is old or was indexed early.
  const rows = db.prepare('SELECT d.threadId, d.messageId, d.rowid, bm25(' + table + ') AS rank FROM ' + table +
    ' JOIN documents d ON d.rowid = ' + table + '.rowid WHERE ' + table + ' MATCH ? AND d.createdAt IS NOT NULL' + exclude);
  const hits = settled.length ? rows.iterate(expression, JSON.stringify(settled)) : rows.iterate(expression);
  for (const row of hits) {
    if (cancel && Atomics.load(cancel, 0)) return;
    markMessageHit(row, candidates, priority, titleStrengths);
  }
}
function chatsWithWord(word) {
  // A title counts too, so that one word may be in it and the other in a message.
  return db.prepare(
    'SELECT d.threadId, max(CASE WHEN d.createdAt IS NULL THEN 0 ELSE d.rowid END) AS rowid FROM words JOIN documents d ON d.rowid=words.rowid' +
    ' WHERE words MATCH ? AND d.messageId NOT GLOB ? GROUP BY d.threadId').iterate('text : ' + quote(word) + '*', boardNotePrefix + '*');
}
function appendDistributedMessageHits(words, candidates, titleStrengths, cancel) {
  // Intersect the sets of chats for each term using the existing FTS postings.
  // Keep one message for the excerpt without loading any message bodies here.
  let matching;
  for (const word of words) {
    const next = new Map();
    for (const row of chatsWithWord(word)) {
      if (cancel && Atomics.load(cancel, 0)) return;
      if (!matching) {
        // A direct hit already owns the excerpt. Stop if no other chat needs the next word.
        if (!candidates.get(row.threadId)?.literal) next.set(row.threadId, row.rowid);
      } else if (matching.has(row.threadId)) {
        next.set(row.threadId, matching.get(row.threadId) || row.rowid);
      }
    }
    if (!next.size) return;
    matching = next;
  }
  const document = db.prepare('SELECT messageId FROM documents WHERE rowid=?');
  for (const [threadId, rowid] of matching ?? []) {
    // Without a message, every word is in the title, which is a match of its own.
    if (!rowid) continue;
    markMessageHit({threadId, rowid, ...document.get(rowid), rank: 0}, candidates, 3, titleStrengths);
  }
}
function resultPage(candidates, query, limit, cursor, messageFirst, day) {
  // A full word in the title ties an opening prompt and beats a title fragment.
  // Apply bonuses to copies: the next page ranks the same candidates again.
  const word = /^[\p{L}\p{N}]+$/u.test(query) ? fold(query) : null;
  function rank(candidate) {
    if (!candidate.matchStrength) return candidate;
    const whole = word && candidate.score && (!candidate.name?.literal ||
      tokens(fold(candidate.name.title)).includes(candidate.corrected?.text ?? word));
    const dated = day && candidate.updatedAt >= day.start && candidate.updatedAt < day.end;
    const bonus = (whole ? 1 : 0) + (dated ? 1 : 0);
    return bonus ? {...candidate, matchStrength: candidate.matchStrength + bonus} : candidate;
  }
  const ranked = day || word ? Array.from(candidates.values(), rank) : [...candidates.values()];
  // Older clients send no strength. Recover the same rank that chose the page boundary.
  const previous = cursor && candidates.get(cursor.threadId);
  const after = cursor && {
    ...cursor,
    literal: cursor.literal ?? previous?.literal ?? false,
    matchStrength: cursor.matchStrength ?? (previous ? rank(previous).matchStrength : 1),
    closeness: cursor.closeness ?? previous?.closeness,
  };
  const ordered = ranked
    .filter(candidate => !after || compareCandidates(candidate, after) > 0)
    .sort(compareCandidates);
  const document = db.prepare('SELECT d.messageId, d.text, d.source, d.createdAt, t.title, t.projectId, t.archived' +
    ' FROM documents d JOIN threads t ON t.threadId=d.threadId WHERE d.rowid=?');
  const page = limit > 0 ? ordered.slice(0, limit) : [];
  const matches = page.flatMap(candidate => {
    const {threadId, updatedAt, score, literal, matchStrength, closeness, name, hit, corrected} = candidate;
    const order = {
      about: score === 1, literal, matchStrength,
      ...(closeness === undefined ? {} : {closeness}),
      ...(updatedAt ? {activityAt: updatedAt} : {}),
      ...(corrected ? {titleCorrection: corrected.correction} : {}),
    };
    if (name && (!hit || (name.literal && !messageFirst))) return [{...name, ...order}];
    const row = hit ? document.get(hit.rowid) : undefined;
    if (!row) return [];
    return [{
      ...order, threadId, projectId: row.projectId, title: row.title, archived: !!row.archived,
      ...(hit.model ? {matchedModel: hit.model} : {}),
      source: row.source, snippet: snippet(row.text, hit.topic ?? corrected?.text ?? query), messageId: row.messageId,
      messageCreatedAt: row.createdAt,
    }];
  });
  if (page.length === 0 || ordered.length <= page.length) return {matches};
  const {score, literal, matchStrength, closeness, updatedAt, threadId} = page[page.length - 1];
  return {matches, nextCursor: {
    names: {score, literal, matchStrength, ...(closeness === undefined ? {} : {closeness}), archived: 0, updatedAt, threadId},
    ...(day ? {activityWindow: day} : {}),
  }};
}
// On a broad search the title and opening question alone can fill the page. Only
// those chats can be in the top tier unless a workspace matched. Read just rowids
// from FTS, without scoring or visiting every message that mentions the word.
function openingPage(query, candidates, titleStrengths, limit, cancel) {
  // If names alone don't fill even a third of the page, start with the full search.
  if (!limit || candidates.size < limit / 3 || !/^[\p{L}\p{N}]{3,}$/u.test(query)) return false;
  let titles = 0;
  for (const candidate of candidates.values()) {
    if (candidate.score && !candidate.literal) return false;
    if (candidate.literal) titles++;
  }
  const openings = new Map();
  const find = db.prepare('SELECT rowid FROM documents WHERE messageId=? AND threadId=? AND createdAt IS NOT NULL');
  for (const [threadId, {firstUserMessageId: messageId}] of threadMetadata) {
    if (cancel && Atomics.load(cancel, 0)) return false;
    if (!messageId || messageId.startsWith(boardNotePrefix) || candidates.get(threadId)?.literal) continue;
    const row = find.get(messageId, threadId);
    if (row) openings.set(row.rowid, {threadId, messageId, rowid: row.rowid});
  }
  if (titles + openings.size <= limit) return false;
  if (!openings.size) return true;
  const matches = new Set();
  const rows = db.prepare('SELECT rowid FROM words WHERE words MATCH ? UNION ALL SELECT rowid FROM fragments WHERE fragments MATCH ?');
  rows.setReturnArrays(true);
  const term = 'text : ' + quote(query);
  for (const [rowid] of rows.iterate(term + '*', term)) {
    if (cancel && Atomics.load(cancel, 0)) return false;
    const opening = openings.get(rowid);
    if (opening) matches.add(opening);
  }
  // Keep one more to prove there is a next page. A cursor always uses the full search.
  if (titles + matches.size <= limit) return false;
  for (const row of matches) markMessageHit(row, candidates, 1, titleStrengths);
  return true;
}
function messageTerms(query) {
  const typed = query.trim().split(/\s+/);
  const parts = neededWords([...new Set(typed)].slice(0, 20));
  const words = parts.filter(part => /[\p{L}\p{N}]/u.test(part));
  const canMatchFragments = parts.every(part => [...part].length >= 3);
  // The word tokenizer reads "axis.ts" as "axis ts". Prefer excerpts with the actual
  // punctuation, keeping the other spelling as a fallback.
  const punctuated = canMatchFragments && parts.some(part => /[._/:#-]/.test(part));
  // Short runs of keywords can be prefixes in any order. A longer stretch of text
  // in the same order is a better clue than the keywords left after dropping filler.
  const phrase = !punctuated && typed.length >= 4;
  return {parts, words, canMatchFragments, punctuated, phrase};
}
function preferLiteral(candidate, {punctuated, phrase, words}) {
  if (punctuated && !candidate.fragmentHits && !candidate.name?.literal && !candidate.name?.matchedPullRequest) candidate.literal = false;
  if (phrase && candidate.hit?.priority === 0) candidate.matchStrength += words.length;
}
// A model can supply part of a query whose other words occur only in a message.
// Check the distinct model names once, then read the postings for each remaining topic.
// A number alone (e.g. 5) is not enough to identify a model.
function appendModelHits(words, candidates, cancel, wanted, end = Infinity) {
  if (words.length < 2) return true;
  const selections = new Set();
  for (const [id, {model}] of threadMetadata) {
    if (model && (!wanted || wanted.has(id))) selections.add(model);
  }
  const topics = new Map();
  for (const model of selections) {
    const name = ' ' + tokens(fold(model)).join(' ') + ' ';
    const topic = words.filter(word =>
      !/\p{L}/u.test(word) || !name.includes(' ' + tokens(fold(word)).join(' ') + ' '));
    if (topic.length === words.length || !topic.length) continue;
    const key = topic.join(' ');
    if (!topics.has(key)) topics.set(key, new Set());
    topics.get(key).add(model);
  }
  if (!topics.size) return true;
  const rows = db.prepare('SELECT d.threadId, d.rowid FROM words JOIN documents d ON d.rowid=words.rowid' +
    ' WHERE words MATCH ? AND d.createdAt IS NOT NULL AND d.messageId NOT GLOB ? ORDER BY words.rowid DESC');
  for (const [topic, models] of topics) {
    const expression = topic.split(' ').map(part => quote(part) + '*').join(' AND ');
    for (const {threadId, rowid} of rows.iterate('text : (' + expression + ')', boardNotePrefix + '*')) {
      if ((cancel && Atomics.load(cancel, 0)) || (end !== Infinity && performance.now() > end)) return false;
      if (candidates.has(threadId) || (wanted && !wanted.has(threadId))) continue;
      const metadata = threadMetadata.get(threadId);
      if (!models.has(metadata?.model)) continue;
      candidates.set(threadId, {
        threadId, updatedAt: metadata.activityAt ?? '', score: 0, matchStrength: 1,
        literal: true, hit: {rowid, model: metadata.model, topic},
      });
    }
  }
  return true;
}
function findByWords(query, cancel, firstPage, names) {
  const candidates = scanByWords(query, cancel, firstPage, names);
  if (workerData.notifyScan) {
    let hits = 0;
    for (const candidate of candidates.values()) hits += (candidate.wordHits ?? 0) + (candidate.fragmentHits ?? 0);
    parentPort.postMessage({ event: 'keyword-scan', hits });
  }
  return candidates;
}
function scanByWords(query, cancel, firstPage, names) {
  const cancelled = () => cancel && Atomics.load(cancel, 0);
  const titleStrengths = names?.titleStrengths ?? new Map();
  const candidates = names?.candidates ?? namedCandidates(query, cancel, titleStrengths);
  if (cancelled()) return candidates;
  if (openingPage(query, candidates, titleStrengths, firstPage, cancel)) {
    // Enough for this page, and never the whole ranking a later page continues.
    candidates.firstPageOnly = true;
    return candidates;
  }
  const terms = messageTerms(query);
  const {parts, words, canMatchFragments, punctuated} = terms;
  const fragments = () => appendMessageHits(
    'fragments', 'text : (' + parts.map(quote).join(' AND ') + ')', candidates, 2, titleStrengths, cancel,
  );
  if (punctuated) {
    fragments();
    if (cancelled()) return candidates;
  }
  if (words.length) {
    const exact = quote(query.trim());
    appendMessageHits('words', 'text : ' + exact, candidates, 0, titleStrengths, cancel);
    if (cancelled()) return candidates;
    const prefix = words.map(part => quote(part) + '*').join(' AND ');
    appendMessageHits('words', 'text : ((' + prefix + ') NOT ' + exact + ')', candidates, 1, titleStrengths, cancel);
    if (cancelled()) return candidates;
  }
  if (canMatchFragments && !punctuated) {
    fragments();
    if (cancelled()) return candidates;
  }
  if (words.length > 1) appendDistributedMessageHits(words, candidates, titleStrengths, cancel);
  if (cancelled()) return candidates;
  // Among chats not about the words themselves, together in one message is worth more than spread
  // over a small chat, and that more than a passing mention in a large one.
  for (const candidate of candidates.values()) {
    preferLiteral(candidate, terms);
    if (!candidate.hit || candidate.score > 0) continue;
    const hits = Math.max(candidate.wordHits ?? 0, candidate.fragmentHits ?? 0);
    if (!isPassing(candidate.threadId, hits)) candidate.matchStrength += (hits > 0 ? 2 : 1) * words.length;
    else if (hits === 0 && candidate.matchStrength === 1) {
      // Every word came up at some time in a chat this large. It says less than a close meaning.
      candidate.literal = false;
      candidate.matchStrength = 0;
      candidate.closeness = 0;
    }
  }
  appendModelHits(words, candidates, cancel);
  return candidates;
}
// Chats that have most of the words, for a search no chat has all words of.
function appendMostWords(query, candidates, cancel) {
  const words = neededWords([...new Set(query.trim().split(/\s+/))].slice(0, 20)).filter(part => /[\p{L}\p{N}]/u.test(part));
  if (words.length < 3) return;
  const found = new Map();
  for (const word of words) {
    for (const {threadId, rowid} of chatsWithWord(word)) {
      if (cancel && Atomics.load(cancel, 0)) return;
      const chat = found.get(threadId);
      if (!chat) found.set(threadId, {count: 1, rowid});
      else { chat.count++; chat.rowid ||= rowid; }
    }
  }
  const thread = db.prepare('SELECT projectId, title, archived FROM threads WHERE threadId=?');
  const document = db.prepare('SELECT messageId FROM documents WHERE rowid=?');
  for (const [threadId, {count, rowid}] of found) {
    if (count * 3 < words.length * 2 || candidates.has(threadId) || hasMessages(threadId, 100)) continue;
    const row = thread.get(threadId);
    if (!row) continue;
    candidates.set(threadId, {
      threadId, updatedAt: threadMetadata.get(threadId)?.activityAt ?? '', score: 0,
      literal: false, matchStrength: 0, closeness: count - words.length,
      ...(rowid ? {hit: {rowid, ...document.get(rowid)}} : {name: {
        threadId, ...row, archived: !!row.archived, source: 'user', snippet: row.title.slice(0, 240),
        messageId: null, messageCreatedAt: null,
      }}),
    });
  }
}
// Puts a word that is in no message or title right, from the words that are: the most used one
// that a single letter makes of it. Null when there is nothing to put right.
function corrected(query, cancel, projectId, allowedSet) {
  if (allowedSet !== null) {
    const ids = [...allowedSet];
    if (ids.length === 0) return null;
    const placeholders = ids.map(() => '?').join(',');
    const docs = db.prepare(
      'SELECT d.title, d.text FROM documents d JOIN threads t ON t.threadId=d.threadId WHERE d.threadId IN (' +
        placeholders + ')' + (projectId === undefined ? '' : ' AND t.projectId=?'),
    );
    const rows = projectId === undefined ? docs.all(...ids) : docs.all(...ids, projectId);
    const freq = new Map();
    for (const row of rows) {
      const seen = new Set();
      for (const raw of tokens(fold(row.title + ' ' + row.text))) {
        if (/^\p{L}{5,}$/u.test(raw) && !seen.has(raw)) {
          seen.add(raw);
          freq.set(raw, (freq.get(raw) ?? 0) + 1);
        }
      }
    }
    let correction = null;
    const text = query.replace(/[\p{L}\p{N}\p{M}]+/gu, (typed) => {
      const word = fold(typed);
      if (!/^\p{L}{5,32}$/u.test(word)) return typed;
      for (const term of freq.keys()) if (term.startsWith(word)) return typed;
      let best = null;
      for (const [term, doc] of freq) {
        if (cancel && Atomics.load(cancel, 0)) return typed;
        if (term.length > 32 || Math.abs(term.length - word.length) > 1 || (best && best.doc >= doc)) continue;
        if (oneEdit(word, term)) best = {term, doc};
      }
      if (best) correction ??= best.term;
      return best?.term ?? typed;
    });
    return correction && {text, correction};
  }
  const known = projectId === undefined
    ? db.prepare('SELECT 1 FROM words WHERE words MATCH ? LIMIT 1')
    : db.prepare(
        'SELECT 1 FROM words JOIN documents d ON d.rowid=words.rowid JOIN threads t ON t.threadId=d.threadId' +
        ' WHERE words MATCH ? AND t.projectId=? LIMIT 1',
      );
  const isKnown = (expr) => projectId === undefined ? known.get(expr) : known.get(expr, projectId);
  const near = db.prepare('SELECT term, doc FROM temp.vocabulary WHERE term>=? AND term<?');
  let correction = null;
  const text = query.replace(/[\p{L}\p{N}\p{M}]+/gu, (typed) => {
    const word = fold(typed);
    if (!/^\p{L}{5,32}$/u.test(word) || isKnown(quote(word) + '*')) return typed;
    let best = null;
    for (const {term, doc} of near.iterate(word[0], word[0] + '\u{10FFFF}')) {
      if (cancel && Atomics.load(cancel, 0)) return typed;
      if (Math.abs(term.length - word.length) > 1 || (best && best.doc >= doc)) continue;
      if (oneEdit(word, term) && (projectId === undefined || isKnown(quote(term)))) best = {term, doc};
    }
    if (best) correction ??= best.term;
    return best?.term ?? typed;
  });
  return correction && {text, correction};
}
// Leaves only the chats in the requested project and allowed thread set, before the best are taken.
function keepScope(candidates, projectId, allowedSet) {
  if (allowedSet !== null) {
    for (const threadId of candidates.keys()) {
      if (!allowedSet.has(threadId)) candidates.delete(threadId);
    }
  }
  if (projectId === undefined) return;
  const project = db.prepare('SELECT projectId FROM threads WHERE threadId=?');
  for (const threadId of candidates.keys()) {
    if (project.get(threadId)?.projectId !== projectId) candidates.delete(threadId);
  }
}
function keyword({query, limit, cursor, projectId, allowedThreadIds, day}, cancel) {
  const allowedSet = allowedThreadIds === undefined ? null : new Set(allowedThreadIds);
  if (allowedSet !== null && allowedSet.size === 0) return {matches: []};
  const cancelled = () => cancel && Atomics.load(cancel, 0);
  // Keep the ranking of one unrestricted search, never the message bodies. A cursor can
  // reuse it until a local edit (below) or another connection's commit (data_version).
  const unrestricted = projectId === undefined && allowedSet === null;
  const version = unrestricted && db.prepare('PRAGMA data_version').get().data_version;
  const reuse = unrestricted && cursor?.names && lastKeywordPage?.query === query &&
    lastKeywordPage.version === version;
  const firstPage = unrestricted && !cursor ? limit : undefined;
  // A stream asks for names, then messages. The message scan mutates its candidates,
  // so hand over the title scan only once, and only for the same unrestricted search.
  const names = firstPage && pendingNames?.query === query && pendingNames.version === version
    ? pendingNames : undefined;
  pendingNames = undefined;
  const candidates = reuse ? lastKeywordPage.candidates : findByWords(query, cancel, firstPage, names);
  keepScope(candidates, projectId, allowedSet);
  if (!reuse && !cancelled() && ![...candidates.values()].some(({literal}) => literal)) {
    const fixed = corrected(query, cancel, projectId, allowedSet);
    if (fixed && !cancelled()) {
      for (const [threadId, candidate] of findByWords(fixed.text, cancel)) {
        // A title keeps its own spelling of the word.
        const correction = candidates.get(threadId)?.name?.titleCorrection ?? fixed.correction;
        candidates.set(threadId, {...candidate, literal: false, corrected: {text: fixed.text, correction}});
      }
      keepScope(candidates, projectId, allowedSet);
    }
    if (![...candidates.values()].some(({matchStrength}) => matchStrength > 0)) {
      appendMostWords(fixed?.text ?? query, candidates, cancel);
    }
    keepScope(candidates, projectId, allowedSet);
  }
  if (cancelled()) return {matches: []};
  const page = resultPage(candidates, query, limit, cursor?.names, false, day);
  if (unrestricted)
    lastKeywordPage = page.nextCursor && !candidates.firstPageOnly ? {query, version, candidates} : undefined;
  return page;
}
// What was said, for an agent: each chat's newest message with the phrase or words, in chats it
// may read. Ranking every message with a word found nearly everywhere takes seconds, so this goes
// from the newest message back and says so (complete: false) when its time is up.
function said({query, limit, projectId, threadIds, budgetMs, day}, cancel) {
  const end = performance.now() + budgetMs;
  const batch = 256;
  const allowed = threadIds && new Set(threadIds);
  const wanted = projectId === undefined
    ? allowed
    : new Set(db.prepare('SELECT threadId FROM threads WHERE projectId=?').all(projectId)
        .map(row => row.threadId).filter(threadId => !allowed || allowed.has(threadId)));
  if (wanted?.size === 0) return {matches: []};
  const titleStrengths = new Map();
  const candidates = namedCandidates(query, cancel, titleStrengths);
  if (wanted) for (const threadId of candidates.keys()) if (!wanted.has(threadId)) candidates.delete(threadId);
  const own = db.prepare('SELECT rowid FROM documents WHERE threadId=?');
  own.setReturnArrays(true);
  const document = db.prepare('SELECT threadId, messageId, rowid FROM documents WHERE rowid=? AND createdAt IS NOT NULL');
  // A rare word needs only its hits. For broad searches, preselect the rowids once so the
  // rest of the scan can skip unrelated chats without reading each matching document.
  const documentsIn = ids => {
    let rows;
    return (rowid, read) => {
      if (!rows && read === batch) {
        rows = new Set();
        for (const id of ids.keys()) for (const [key] of own.iterate(id)) rows.add(key);
      }
      if (rows && !rows.has(rowid)) return;
      const row = document.get(rowid);
      if (row && ids.has(row.threadId)) return row;
    };
  };
  const asked = wanted && documentsIn(wanted);
  let complete = true;
  // Until visit says it has enough.
  const newestFirst = (table, expression, lookup, until, visit) => {
    const hits = db.prepare(lookup
      ? 'SELECT rowid FROM ' + table + ' WHERE ' + table + ' MATCH ? ORDER BY rowid DESC'
      : 'SELECT d.threadId, d.messageId, d.rowid FROM ' + table + ' JOIN documents d ON d.rowid = ' + table +
        '.rowid WHERE ' + table + ' MATCH ? AND d.createdAt IS NOT NULL ORDER BY ' + table + '.rowid DESC');
    let read = 0;
    for (const hit of hits.iterate('text : (' + expression + ')')) {
      if (++read % batch === 0 && (performance.now() > until || (cancel && Atomics.load(cancel, 0)))) {
        complete = false;
        return;
      }
      const row = lookup ? lookup(hit.rowid, read) : hit;
      if (row && !row.messageId.startsWith(boardNotePrefix) && visit(row)) return;
    }
  };
  const mark = priority => row => markMessageHit({...row, rank: 0}, candidates, priority, titleStrengths);
  const lacking = () => complete && [...candidates.values()].filter(({hit}) => hit).length < limit;
  const terms = messageTerms(query);
  const {parts, canMatchFragments, punctuated, phrase} = terms;
  const words = terms.words.map(part => quote(part) + '*');
  const fragments = () => newestFirst('fragments', parts.map(quote).join(' AND '), asked, end, mark(2));
  if (punctuated) fragments();
  if (phrase && words.length) newestFirst('words', quote(query.trim()), asked, end, mark(0));
  if (complete && words.length) newestFirst('words', words.join(' AND '), asked, end, mark(1));
  // Only when the chats with all the words in one message are few: the words spread over a chat,
  // then parts of words.
  if (lacking() && words.length > 1) {
    const some = db.prepare('SELECT count(*) AS count FROM (SELECT rowid FROM words WHERE words MATCH ? LIMIT 2000)');
    const rarestFirst = words.map(word => ({word, count: some.get('text : ' + word).count}))
      .sort((a, b) => a.count - b.count);
    let matching;
    for (const {word} of rarestFirst) {
      const next = new Map();
      const near = matching?.size <= 200 ? documentsIn(matching) : asked;
      newestFirst('words', word, near, end, row => {
        if (!next.has(row.threadId) && (!matching || matching.has(row.threadId)))
          next.set(row.threadId, matching?.get(row.threadId) ?? row);
        return next.size === matching?.size;
      });
      matching = next;
      if (!matching.size) break;
    }
    for (const row of matching.values()) if (!candidates.get(row.threadId)?.hit) mark(3)(row);
  }
  if (lacking() && canMatchFragments && !punctuated) fragments();
  for (const candidate of candidates.values()) preferLiteral(candidate, terms);
  if (lacking()) complete = appendModelHits(terms.words, candidates, cancel, wanted, end);
  return {...resultPage(candidates, query, limit, undefined, true, day), ...(complete ? {} : {complete})};
}
async function semantic({vector, limit, projectId, allowedThreadIds}, cancel) {
  const allowedSet = allowedThreadIds === undefined ? null : new Set(allowedThreadIds);
  if (allowedSet !== null && allowedSet.size === 0) return [];
  if (vectors !== null && vectors.dimensions !== vector.length) releaseVectors(false);
  if (vectors === null) loading = loadVectors(vector.length);
  // Loading goes on when this search is typed past: the next letter needs it too.
  await loading;
  if (vectors === null) return [];
  scheduleVectorRelease();
  const allowedRowids = allowedSet === null
    ? null
    : new Set(
        db.prepare(
          'SELECT c.rowid FROM chunks c JOIN documents d ON d.messageId=c.messageId WHERE d.threadId IN (' +
            [...allowedSet].map(() => '?').join(',') + ')',
        ).all(...allowedSet).map((row) => row.rowid),
      );
  const scored = [];
  const {dimensions, count, blocks, scales, rowids} = vectors;
  const wanted = new Int8Array(dimensions);
  const wantedScale = shrink(vector, wanted, 0);
  let evaluated = 0, sum = 0, squares = 0, first, varied = false;
  for (let slot = 0; slot < count; slot++) {
    if (slot % 1024 === 0 && cancel && Atomics.load(cancel, 0)) return [];
    if (allowedRowids !== null && !allowedRowids.has(rowids[slot])) continue;
    const block = blocks[Math.floor(slot / blockSlots)];
    const at = (slot % blockSlots) * dimensions;
    let total = 0;
    for (let i = 0; i < dimensions; i++) total += wanted[i] * block[at + i];
    const score = total * scales[slot] * wantedScale;
    if (!evaluated) first = score;
    else if (score !== first) varied = true;
    evaluated++; sum += score; squares += score*score;
    if (score >= 0.69) scored.push({rowid: rowids[slot], score});
  }
  // On the Mac index unrelated searches topped out at 0.720 while relevant ones had hits above 0.725.
  // Some searches score lower throughout: there a hit counts from 0.69 when it stands out more than
  // the best of as many random pieces would. A small index has no baseline to stand out from.
  const mean = evaluated ? sum/evaluated : 0;
  const spread = Math.sqrt(Math.max(0, evaluated ? squares/evaluated - mean*mean : 0));
  // Identical scores have no baseline either. Rounding the variance can otherwise
  // make every weak hit stand out, or reject even an exact match.
  const baseline = evaluated >= 200 && varied;
  const standsOut = baseline ? mean + 3.5*spread : 0;
  const clearly = baseline ? mean + Math.max(3.5, Math.sqrt(2*Math.log(evaluated)))*spread : Infinity;
  const enough = ({score}) => score >= standsOut && (score >= 0.725 || score >= clearly);
  const candidates = new Map();
  const lookup = db.prepare('SELECT d.threadId FROM chunks c JOIN documents d ON d.messageId=c.messageId WHERE c.rowid=?');
  for (const {rowid, score} of scored.filter(enough).sort((a,b) => b.score-a.score)) {
    if (cancel && Atomics.load(cancel, 0)) return [];
    const row = lookup.get(rowid);
    if (!row || candidates.has(row.threadId)) continue;
    candidates.set(row.threadId, {
      rowid, threadId: row.threadId, score: 0, matchStrength: 0, closeness: Math.round(score * 50), updatedAt: threadMetadata.get(row.threadId)?.activityAt ?? '',
    });
  }
  keepScope(candidates, projectId, allowedSet);
  const get = db.prepare('SELECT d.messageId,d.threadId,d.title,d.source,d.createdAt,c.text AS chunkText,t.projectId,t.archived' +
    ' FROM chunks c JOIN documents d ON d.messageId=c.messageId JOIN threads t ON t.threadId=d.threadId WHERE c.rowid=?');
  return [...candidates.values()].sort(compareCandidates).slice(0, limit).flatMap(({rowid,updatedAt,closeness}) => {
    const row = get.get(rowid);
    if (!row) return [];
    return [{
      matchStrength: 0, closeness,
      ...(updatedAt ? {activityAt: updatedAt} : {}),
      threadId:row.threadId,projectId:row.projectId,title:row.title,archived:!!row.archived,
      source:row.source,snippet:snippet(row.chunkText,''),messageId:row.messageId,messageCreatedAt:row.createdAt,
    }];
  });
}
function removeThread(threadId) {
  threadMetadata.delete(threadId);
  for (const {messageId} of db.prepare('SELECT messageId FROM documents WHERE threadId=?').all(threadId)) {
    forget(messageId);
    db.prepare('DELETE FROM chunks WHERE messageId=?').run(messageId);
  }
  messageCounts?.delete(threadId);
  db.prepare('DELETE FROM documents WHERE threadId=?').run(threadId);
  db.prepare('DELETE FROM threads WHERE threadId=?').run(threadId);
}
function upsertThread(t) {
  threadMetadata.set(t.threadId, {
    activityAt: t.activityAt,
    context: t.context?.slice(0, 24).map(term => term.slice(0, 200)),
    pullRequestTerms: t.pullRequestTerms?.slice(0, 24).map(term => term.slice(0, 200)),
    firstUserMessageId: t.firstUserMessageId,
    model: t.model?.slice(0, 128),
    harness: t.harness?.slice(0, 128),
  });
  const old = db.prepare('SELECT title,projectId,archived FROM threads WHERE threadId=?').get(t.threadId);
  if (old && old.title === t.title && old.projectId === t.projectId && !!old.archived === t.archived) return;
  db.prepare('INSERT INTO threads VALUES(?,?,?,?) ON CONFLICT(threadId) DO UPDATE SET projectId=excluded.projectId,title=excluded.title,archived=excluded.archived').run(t.threadId,t.projectId,t.title,Number(t.archived));
  if (!old || old.title !== t.title) {
    for (const {messageId} of db.prepare('SELECT messageId FROM documents WHERE threadId=?').all(t.threadId)) forget(messageId);
    db.prepare('UPDATE chunks SET vector=NULL WHERE messageId IN (SELECT messageId FROM documents WHERE threadId=?)').run(t.threadId);
    db.prepare('UPDATE documents SET title=? WHERE threadId=?').run(t.title,t.threadId);
    db.prepare('INSERT OR REPLACE INTO documents VALUES(?,?,?,?,?,?,?)').run('title:'+t.threadId,t.threadId,t.title,t.title,'user',null,'');
  }
}
function run(op, input, cancel) {
  // An unlinked cache is reopened on the next operation; deleting it is always safe.
  if (workerData.filename !== ':memory:' && !fs.existsSync(workerData.filename)) close();
  if (db === null) open();
  if (['threads','patchThreads','activity','documents','removeMessages','rebuild'].includes(op)) {
    pendingNames = undefined;
    lastKeywordPage = undefined;
  }
  switch(op) {
    case 'generation': return generation;
    case 'configure': return transaction(() => {
      const old = db.prepare("SELECT value FROM metadata WHERE key='embedding'").get();
      if(old?.value !== input) {db.exec('UPDATE chunks SET vector=NULL');releaseVectors(false);}
      db.prepare("INSERT INTO metadata VALUES('embedding',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(input);
    });
    case 'threads': return transaction(() => {
      const alive = new Set(input.map(t => t.threadId));
      threadMetadata.clear();
      for (const {threadId} of db.prepare('SELECT threadId FROM threads').all()) {
        if (!alive.has(threadId)) removeThread(threadId);
      }
      for (const t of input) upsertThread(t);
    });
    case 'patchThreads': return transaction(() => {
      for (const threadId of input.remove) removeThread(threadId);
      for (const t of input.upsert) upsertThread(t);
    });
    case 'activity': {
      const metadata = threadMetadata.get(input.threadId);
      if (metadata) Object.assign(metadata, {activityAt: input.activityAt, firstUserMessageId: input.firstUserMessageId});
      return;
    }
    case 'documents': return transaction(() => {
      for (const d of input) {
        const thread = db.prepare('SELECT title FROM threads WHERE threadId=?').get(d.threadId);
        if(!thread) continue;
        const old = db.prepare('SELECT text,updatedAt FROM documents WHERE messageId=?').get(d.messageId);
        if(old && (old.updatedAt > d.updatedAt || (old.text === d.text && old.updatedAt === d.updatedAt))) continue;
        forget(d.messageId);
        // Keep the empty document's timestamp so a late replay cannot restore its words.
        counted(d.threadId, Number(!!d.text) - Number(!!old?.text));
        db.prepare('DELETE FROM chunks WHERE messageId=?').run(d.messageId);
        const offsets = d.text.length ? [0] : [];
        while (offsets.length && offsets[offsets.length - 1] + 1500 < d.text.length) offsets.push(offsets.length * 1320);
        // The last piece first: the model gets the newest row first, so it starts at the beginning.
        for (const offset of offsets.reverse()) {
          db.prepare('INSERT INTO chunks VALUES(?,?,?,?,NULL)').run(d.messageId+':'+offset,d.messageId,offset,d.text.slice(offset,offset+1500));
        }
        db.prepare('INSERT INTO documents VALUES(?,?,?,?,?,?,?) ON CONFLICT(messageId) DO UPDATE SET title=excluded.title,text=excluded.text,source=excluded.source,updatedAt=excluded.updatedAt').run(d.messageId,d.threadId,thread.title,d.text,d.source,d.createdAt,d.updatedAt);
      }
    });
    case 'removeMessages': return transaction(() => {
      for (const messageId of input) {
        const old = db.prepare('SELECT threadId, octet_length(text) AS size FROM documents WHERE messageId=?').get(messageId);
        if (!old) continue;
        if (old.size) counted(old.threadId, -1);
        forget(messageId);
        db.prepare('DELETE FROM chunks WHERE messageId=?').run(messageId);
        db.prepare('DELETE FROM documents WHERE messageId=?').run(messageId);
      }
    });
    case 'pending': return db.prepare('SELECT c.id,c.text,d.title,d.updatedAt FROM chunks c INDEXED BY chunks_unread JOIN documents d ON d.messageId=c.messageId WHERE c.vector IS NULL ORDER BY c.rowid DESC LIMIT ?').all(input);
    case 'vectors': return transaction(() => { for(const v of input) {
      // A batch finishing after an edit/deletion cannot put stale vectors back.
      const row = db.prepare('SELECT c.rowid FROM chunks c JOIN documents d ON d.messageId=c.messageId WHERE c.id=? AND d.updatedAt=? AND c.text=? AND d.title=?').get(v.id,v.updatedAt,v.text,v.title);
      if(!row) continue;
      // A refusal belongs to that same version, and must not erase a successful retry.
      if (v.vector === null) {
        db.prepare("UPDATE chunks SET vector=x'' WHERE rowid=? AND vector IS NULL").run(row.rowid);
        continue;
      }
      const data = new Float32Array(v.vector);
      const bytes = new Uint8Array(data.buffer);
      db.prepare('UPDATE chunks SET vector=? WHERE id=?').run(bytes,v.id);
      if(vectors !== null) remember(row.rowid,bytes);
    } });
    case 'semantic': return semantic(input,cancel).then(matches => ({matches}));
    case 'progress': return db.prepare("SELECT value FROM metadata WHERE key='progress'").get()?.value ?? '';
    case 'saveProgress': db.prepare("INSERT INTO metadata VALUES('progress',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(input); return;
    case 'emptyThreads': return db.prepare("SELECT threadId FROM threads t WHERE NOT EXISTS (SELECT 1 FROM documents d WHERE d.threadId=t.threadId AND d.messageId<>'title:'||t.threadId)").all().map(row => row.threadId);
    case 'stats': {
      const {total} = db.prepare('SELECT count(*) AS total FROM chunks').get();
      const {unread} = db.prepare('SELECT count(*) AS unread FROM chunks INDEXED BY chunks_unread WHERE vector IS NULL').get();
      return {totalChunks: total, embeddedChunks: total - unread};
    }
    case 'names': {
      const version = db.prepare('PRAGMA data_version').get().data_version;
      const titleStrengths = new Map();
      const candidates = namedCandidates(input.query, cancel, titleStrengths);
      if (cancel && Atomics.load(cancel, 0)) return {matches: []};
      pendingNames = {query: input.query, version, titleStrengths, candidates};
      const names = [...candidates.values()].filter(candidate => !candidate.name.titleCorrection);
      return {matches: resultPage(names, input.query, input.limit, undefined, false, input.day).matches};
    }
    case 'keyword': return keyword(input, cancel);
    case 'said': return said(input, cancel);
    case 'cachedVectorCount': return vectors === null ? 0 : vectors.count;
    case 'count': return db.prepare("SELECT count(*) AS count FROM documents WHERE messageId NOT LIKE 'title:%'").get().count;
    case 'rebuild': db.exec("DELETE FROM chunks; DELETE FROM documents; DELETE FROM threads; DELETE FROM metadata WHERE key='progress';"); releaseVectors(false); threadMetadata.clear(); messageCounts = null; return;
    default: throw new Error('Unknown search operation');
  }
}
parentPort.on('message', ({id,op,input,cancel}) => {
  if (cancel && Atomics.load(cancel, 0)) return;
  const fail = (error) => {
    try { discardDamaged(error); } catch {}
    parentPort.postMessage({id,error});
  };
  try {
    const value = run(op,input,cancel);
    if (value instanceof Promise) value.then(value => parentPort.postMessage({id,value}), fail);
    else parentPort.postMessage({id,value});
  } catch (error) { fail(error); }
});
`;

const PendingChunk = Schema.Struct({
  id: Schema.String,
  text: Schema.String,
  title: Schema.String,
  updatedAt: Schema.String,
});
const VectorStats = Schema.Struct({ totalChunks: Schema.Number, embeddedChunks: Schema.Number });

/** Words said in these chats: in every one when neither the project nor the ids are given. */
export interface SaidSearch {
  readonly query: string;
  readonly limit: number;
  readonly projectId?: ProjectId | undefined;
  readonly threadIds?: ReadonlyArray<ThreadId> | undefined;
}

export interface OpenSearchIndexOptions {
  readonly vectorIdleTtlMs?: number;
  readonly onVectorsReleased?: () => void;
  readonly onNameScan?: () => void;
  readonly onKeywordScan?: (hits: number) => void;
}

const months = [
  "january",
  "february",
  "march",
  "april",
  "may",
  "june",
  "july",
  "august",
  "september",
  "october",
  "november",
  "december",
];

// Require a separate topic so a pasted dated filename still searches for the entire name.
const calendarDay = String.raw`\d{4}-\d{2}-\d{2}|[a-z]{3,9}\s+\d{1,2}(?:,?\s+\d{4})?`;
const dayFirst = new RegExp(String.raw`^(${calendarDay})(?:\s+(.+))?$`, "i");
const dayLast = new RegExp(
  String.raw`^(.+?)\s+(?:on|from)\s+(${calendarDay}|today|yesterday)$`,
  "i",
);

function datedTopic(query: string) {
  const weekFirst =
    /^(?:(?:the\s+)?(?:one|chat|thread|conversation)\s+(?:from\s+)?)?last\s+week\s+(?:(?:about|on)\s+)?(.+)$/i.exec(
      query,
    );
  const weekTopic = weekFirst?.[1] ?? /^(.+?)\s+(?:from\s+)?last\s+week$/i.exec(query)?.[1];
  if (weekTopic) return { day: "last week", topic: weekTopic };
  const leading =
    /^(?:the\s+)?(?:one|chat|thread|conversation)\s+(?:from\s+)?(\S+(?:\s+\d{1,2}(?:,?\s+\d{4})?)?)\s+(?:about|on)\s+(.+)$/i.exec(
      query,
    ) ?? dayFirst.exec(query);
  if (leading?.[2]) return { day: leading[1]!, topic: leading[2] };
  const trailing = dayLast.exec(query);
  return trailing && { day: trailing[2]!, topic: trailing[1]! };
}

const isFound = Schema.is(
  Schema.Struct({
    matches: Schema.Array(Schema.Struct({ literal: Schema.optionalKey(Schema.Boolean) })),
    nextCursor: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
  }),
);

/** "shuttle yesterday". Both words are common in chats too, so those that say them come first. */
function looselyDatedTopic(query: string) {
  const first = /^(today|yesterday)\s+(.+)$/i.exec(query);
  if (first) return { day: first[1]!, topic: first[2]! };
  const last = /^(.+?)\s+(today|yesterday)$/i.exec(query);
  return last && { day: last[2]!, topic: last[1]! };
}

/** Without a year, look back up to a year on the computer doing the search. */
function rememberedDay(text: string, today: DateTime.Zoned) {
  if (text === "today") return today;
  if (text === "yesterday") return DateTime.subtract(today, { days: 1 });
  const iso = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text);
  const named = /^([a-z]{3,9})\s+(\d{1,2})(?:,?\s+(\d{4}))?$/.exec(text);
  if (!iso && !named) return null;
  const month = iso
    ? Number(iso[2])
    : months.findIndex((name) => name === named?.[1] || name.slice(0, 3) === named?.[1]) + 1;
  const day = Number(iso?.[3] ?? named?.[2]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  const now = DateTime.toParts(today);
  const pastYear = month > now.month || (month === now.month && day > now.day);
  const year = Number(iso?.[1] ?? named?.[3] ?? (pastYear ? now.year - 1 : now.year));
  const start = DateTime.startOf(DateTime.setParts(today, { year, month, day }), "day");
  // A date like February 30 must not turn into a preference for a day in March.
  return DateTime.toParts(start).day === day ? start : null;
}

export const openSearchIndex = Effect.fnUntraced(function* (
  filename: string,
  options?: OpenSearchIndexOptions,
) {
  const worker = yield* Effect.acquireRelease(
    Effect.try({
      try: () =>
        new NodeWorkerThreads.Worker(source, {
          eval: true,
          workerData: {
            filename,
            ...(options?.vectorIdleTtlMs !== undefined
              ? { vectorIdleTtlMs: options.vectorIdleTtlMs }
              : {}),
            notifyRelease: options?.onVectorsReleased !== undefined,
            notifyNameScan: options?.onNameScan !== undefined,
            notifyScan: options?.onKeywordScan !== undefined,
          },
        }),
      catch: (cause) => new SearchIndexError({ cause }),
    }),
    (worker) => Effect.promise(() => worker.terminate()),
  );
  let nextId = 0;
  let failed = false;
  const pending = new Map<
    number,
    (result: { readonly value?: unknown; readonly error?: unknown }) => void
  >();
  const fail = () => {
    failed = true;
    for (const resume of pending.values()) resume({ error: true });
    pending.clear();
  };
  worker.on("error", fail);
  worker.on("exit", fail);
  worker.on(
    "message",
    (reply: {
      readonly id?: number;
      readonly event?: string;
      readonly hits?: number;
      readonly value?: unknown;
      readonly error?: unknown;
    }) => {
      if (reply.event === "vectors-released") {
        options?.onVectorsReleased?.();
        return;
      }
      if (reply.event === "name-scan") {
        options?.onNameScan?.();
        return;
      }
      if (reply.event === "keyword-scan") {
        options?.onKeywordScan?.(reply.hits ?? 0);
        return;
      }
      if (reply.id === undefined) return;
      pending.get(reply.id)?.(reply);
      pending.delete(reply.id);
    },
  );
  const request = (op: string, input?: unknown) =>
    Effect.callback<unknown, SearchIndexError>((resume) => {
      if (failed) {
        resume(Effect.fail(new SearchIndexError({ cause: "worker exited" })));
        return;
      }
      const id = ++nextId;
      const cancel =
        op === "keyword" || op === "said" || op === "names" || op === "semantic"
          ? new Int32Array(new SharedArrayBuffer(4))
          : undefined;
      pending.set(id, (result) =>
        resume(
          result.error
            ? Effect.fail(new SearchIndexError({ cause: result.error }))
            : Effect.succeed(result.value),
        ),
      );
      // oxlint-disable-next-line unicorn/require-post-message-target-origin -- Node workers have no target origin.
      worker.postMessage({ id, op, input, cancel });
      return Effect.sync(() => {
        if (cancel) Atomics.store(cancel, 0, 1);
        pending.delete(id);
      });
    });
  // A remembered day breaks ties without hiding older chats.
  const search = <
    T extends {
      readonly query: string;
      readonly cursor?: OrchestrationSearchThreadsInput["cursor"];
    },
  >(
    op: "names" | "keyword" | "said",
    input: T,
  ) => {
    const dated = (match: { readonly day: string; readonly topic: string }) =>
      Effect.flatMap(DateTime.now, (now) => {
        if (input.cursor?.activityWindow)
          return request(op, { ...input, query: match.topic, day: input.cursor.activityWindow });
        const today = DateTime.startOf(DateTime.setZone(now, DateTime.zoneMakeLocal()), "day");
        const week = match.day === "last week";
        const start = week
          ? DateTime.subtract(DateTime.startOf(today, "week", { weekStartsOn: 1 }), { days: 7 })
          : rememberedDay(match.day.toLowerCase(), today);
        if (!start) return request(op, input);
        return request(op, {
          ...input,
          query: match.topic,
          day: {
            start: DateTime.formatIso(start),
            end: DateTime.formatIso(
              DateTime.startOf(DateTime.add(start, { days: week ? 7 : 1 }), "day"),
            ),
          },
        });
      });
    const match = datedTopic(input.query);
    if (match) return dated(match);
    const loose = looselyDatedTopic(input.query);
    if (!loose) return request(op, input);
    // Every page reads the words the way the first one did.
    const remember = (dated: boolean) => (found: unknown) =>
      isFound(found) && found.nextCursor
        ? { ...found, nextCursor: { ...found.nextCursor, dated } }
        : found;
    const byDay = Effect.map(dated(loose), remember(true));
    if (input.cursor?.dated) return byDay;
    const literal = Effect.map(request(op, input), remember(false));
    if (input.cursor?.dated === false) return literal;
    return Effect.flatMap(literal, (found) => {
      if (!isFound(found)) return Effect.succeed(found);
      // Chats with only some of the words are no sign that the day was meant as a word.
      const said = input.cursor
        ? found.matches.length > 0
        : found.matches.some((match) => match.literal);
      if (said) return Effect.succeed(found);
      return Effect.map(byDay, (day) => (isFound(day) && day.matches.length === 0 ? found : day));
    });
  };
  return {
    configure: (identity: string) => request("configure", identity).pipe(Effect.asVoid),
    pending: (limit = 16) =>
      request("pending", limit).pipe(
        Effect.flatMap(Schema.decodeUnknownEffect(Schema.Array(PendingChunk))),
        Effect.mapError((cause) => new SearchIndexError({ cause })),
      ),
    storeVectors: (
      rows: ReadonlyArray<typeof PendingChunk.Type & { readonly vector: ReadonlyArray<number> }>,
    ) => request("vectors", rows).pipe(Effect.asVoid),
    skipVector: (chunk: typeof PendingChunk.Type) =>
      request("vectors", [{ ...chunk, vector: null }]).pipe(Effect.asVoid),
    /** Text only the caller reads; it lives and dies with the index file. */
    progress: request("progress").pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(Schema.String)),
      Effect.mapError((cause) => new SearchIndexError({ cause })),
    ),
    saveProgress: (progress: string) => request("saveProgress", progress).pipe(Effect.asVoid),
    /** Chats the index knows without a single message of theirs. */
    emptyThreads: request("emptyThreads").pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(Schema.Array(Schema.String))),
      Effect.mapError((cause) => new SearchIndexError({ cause })),
    ),
    semantic: (
      vector: ReadonlyArray<number>,
      limit = 50,
      projectId?: ProjectId,
      allowedThreadIds?: ReadonlyArray<ThreadId>,
    ) =>
      request("semantic", { vector, limit, projectId, allowedThreadIds }).pipe(
        Effect.flatMap(Schema.decodeUnknownEffect(OrchestrationSearchThreadsResult)),
        Effect.mapError((cause) => new SearchIndexError({ cause })),
      ),
    stats: request("stats").pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(VectorStats)),
      Effect.mapError((cause) => new SearchIndexError({ cause })),
    ),
    syncThreads: (threads: ReadonlyArray<SearchThread>) =>
      request("threads", threads).pipe(Effect.asVoid),
    patchThreads: (patch: {
      readonly upsert: ReadonlyArray<SearchThread>;
      readonly remove: ReadonlyArray<string>;
    }) => request("patchThreads", patch).pipe(Effect.asVoid),
    upsert: (documents: ReadonlyArray<SearchDocument>) =>
      request("documents", documents).pipe(Effect.asVoid),
    removeMessage: (messageId: string) =>
      request("removeMessages", [messageId]).pipe(Effect.asVoid),
    removeMessages: (messageIds: ReadonlyArray<string>) =>
      request("removeMessages", messageIds).pipe(Effect.asVoid),
    names: (query: string, limit = 50) =>
      search("names", { query, limit }).pipe(
        Effect.flatMap(Schema.decodeUnknownEffect(OrchestrationSearchThreadsResult)),
        Effect.mapError((cause) => new SearchIndexError({ cause })),
      ),
    updateActivity: (input: Pick<SearchThread, "threadId" | "activityAt" | "firstUserMessageId">) =>
      request("activity", input).pipe(Effect.asVoid),
    keyword: (
      query: string,
      limit = 50,
      cursor?: OrchestrationSearchThreadsInput["cursor"],
      projectId?: ProjectId,
      allowedThreadIds?: ReadonlyArray<ThreadId>,
    ) =>
      search("keyword", { query, limit, cursor, projectId, allowedThreadIds }).pipe(
        Effect.flatMap(Schema.decodeUnknownEffect(OrchestrationSearchThreadsResult)),
        Effect.mapError((cause) => new SearchIndexError({ cause })),
      ),
    said: (input: SaidSearch & { readonly budgetMs: number }) =>
      search("said", input).pipe(
        Effect.flatMap(Schema.decodeUnknownEffect(OrchestrationSearchThreadsResult)),
        Effect.mapError((cause) => new SearchIndexError({ cause })),
      ),
    count: request("count").pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(Schema.Number)),
      Effect.mapError((cause) => new SearchIndexError({ cause })),
    ),
    generation: request("generation").pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(Schema.Number)),
      Effect.mapError((cause) => new SearchIndexError({ cause })),
    ),
    cachedVectorCount: request("cachedVectorCount").pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(Schema.Number)),
      Effect.mapError((cause) => new SearchIndexError({ cause })),
    ),
    rebuild: request("rebuild").pipe(Effect.asVoid),
  };
});
