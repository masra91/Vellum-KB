import type { DatabaseSync, SQLOutputValue, StatementSync } from 'node:sqlite';
import type {
  ClaimRecord, EntityRecord, SearchHitItem, SearchOptions, SearchResponse, SourceRecord, SourceTiming,
} from './contracts.js';
import { denseExcerpt, distinctFtsTerms, ftsTokens } from './ftsExcerpt.js';
import { pagePosition, pageSize } from './pagination.js';
import { isoTime, isStopWord, significantTerms, unchanged, words, sourceWebFields } from './recall.js';
import { isSuperseded } from './storeRecords.js';
import { fenceUntrustedSource } from './untrustedSource.js';

type Kind = SearchHitItem['kind'];
type Match = NonNullable<SearchHitItem['matchType']>;
type Metadata = Pick<SearchHitItem, 'entityKind' | 'reviewState' | 'sourceIds' | 'url' | 'capturedAt' | 'run' | 'generationId'> & SourceTiming;
type SearchEntity = Pick<EntityRecord, 'name' | 'aliases' | 'tags' | 'derivedFrom'>;

export function searchMetadata(r: SourceRecord | EntityRecord | ClaimRecord): Metadata {
  if ('derivedFrom' in r) return {
    ...(r.run && { run: r.run, generationId: r.generationId }),
    sourceIds: r.derivedFrom, reviewState: isSuperseded(r) ? 'superseded' : r.reviewState, effectiveAt: r.updatedAt,
    entityKind: 'aliases' in r ? r.kind : undefined,
  };
  function leadingDate(value: string) {
    const date = /^(\d{4}-\d{2}-\d{2})(?!\d)/.exec(value.trimStart())?.[1];
    if (!date) return;
    const parsed = new Date(date);
    if (Number.isFinite(parsed.getTime()) && parsed.toISOString().startsWith(date)) return date;
  }
  return {
    effectiveAt: r.effectiveAt ?? leadingDate(r.preview) ?? leadingDate(r.title) ?? r.createdAt,
    supersedesSourceId: r.supersedesSourceId, supersededBySourceId: r.supersededBySourceId,
    ...sourceWebFields(r),
  };
}

export interface FtsRequest {
  expression: string;
  kinds: Kind[];
  /** Restrict by document ID within the requested kinds. */
  sourceIds?: string[];
  checkTerms?: string[];
  /** Store reads can render excerpts after ranking, while the index is still open. */
  deferSnippets?: boolean;
  limit?: number;
}
export interface SearchCandidate {
  hit: SearchHitItem;
  prefix: string;
  missing: string[];
  replaces: boolean;
  rowId?: number;
  renderPage?: (page: SearchCandidate[]) => void;
}

const utf8 = new TextDecoder('utf-8', { ignoreBOM: true });

// Bound the number of SQL shapes per connection and never reuse a statement
// while its iterator is active. All query terms and IDs are bound parameters.
const readers = new WeakMap<DatabaseSync, Map<string, StatementSync>>();
function* queryRows(db: DatabaseSync, sql: string, args: (string | number)[]) {
  let cache = readers.get(db);
  if (!cache) {
    cache = new Map();
    readers.set(db, cache);
    db.function('dense_excerpt', { deterministic: true }, (title, body, expression) =>
      denseExcerpt(utf8.decode(title as Uint8Array), utf8.decode(body as Uint8Array), String(expression)));
  }
  let statement = cache.get(sql);
  if (statement) cache.delete(sql);
  else {
    statement = db.prepare(sql);
    statement.setReturnArrays(true);
  }
  try {
    // node:sqlite types only describe named rows, even in array mode.
    yield* statement.iterate(...args) as unknown as Iterable<SQLOutputValue[]>;
  } finally {
    if (cache.size < 32) cache.set(sql, statement);
  }
}

// Both FTS schemas index the same four leading columns. All expressions are
// generated from literal tokens. The optional rowid tests measure coverage on
// the entire document with the index's own tokenizer, not just the excerpt.
export function* readFts(
  db: DatabaseSync, table: 'docs' | 'fts_bodies', request: FtsRequest,
  metadata?: (kind: Kind, id: string) => Metadata,
  rowIds?: number[],
): Generator<SearchCandidate> {
  const { expression, kinds, sourceIds, checkTerms = [], limit = -1 } = request;
  if (!kinds.length || (!expression && !sourceIds?.length)) return;
  const indexedKinds = kinds.includes('source') ? [...kinds, 'description'] : kinds;
  const checks = `, rowid IN (SELECT rowid FROM ${table} WHERE ${table} MATCH ?)`.repeat(checkTerms.length);
  const data = metadata ? 'NULL' : table === 'docs' ? 'metadata' : `CASE kind
    WHEN 'entity' THEN (SELECT data FROM entities WHERE entities.id = fts_bodies.id)
    WHEN 'claim' THEN (SELECT data FROM claims WHERE claims.id = fts_bodies.id)
    WHEN 'description' THEN (SELECT data FROM sources WHERE sources.id = fts_bodies.id)
    WHEN 'source' THEN (SELECT data FROM sources WHERE sources.id = fts_bodies.id) END`;
  // Superseded claims are dropped after reading. Drop them here too when a limit applies, or
  // copies left by repeated readings could crowd current claims out of the shortlist.
  const current = request.limit === undefined || !kinds.includes('claim') || metadata && table === 'docs' ? ''
    : table === 'docs' ? "AND NOT (kind = 'claim' AND json_extract(metadata, '$.reviewState') = 'superseded')"
      : `AND NOT (kind = 'claim' AND EXISTS (SELECT 1 FROM claims WHERE claims.id = fts_bodies.id AND
          (json_extract(data, '$.reviewState') = 'superseded'
            OR COALESCE(json_extract(data, '$.supersededAt'), '') <> ''
            OR COALESCE(json_extract(data, '$.supersededByWorkItemId'), '') <> ''
            OR COALESCE(json_extract(data, '$.supersededByDirectiveId'), '') <> '')))`;
  // snippet() takes quadratic time when one document has many matches. Node cuts a text argument at its first
  // NUL, which would hide later matches, so pass bytes.
  const excerpt = expression ? `coalesce(dense_excerpt(CAST(title AS BLOB),CAST(body AS BLOB),?),
    snippet(${table},3,'[',']',' … ',24))` : 'body';
  const defer = request.deferSnippets && expression && !sourceIds && !checkTerms.length;
  const snippet = `substr(${excerpt},1,1600) AS snippet`;
  const sql = `SELECT kind,id,title,${data} AS data,substr(body,1,512) AS prefix,
    ${defer ? 'rowid' : snippet},${expression ? `bm25(${table},0,0,5,1)` : '0'} AS score
    ${checks} FROM ${table} WHERE kind IN (${indexedKinds.map(() => '?').join(',')})
    ${expression ? 'AND ' + table + ' MATCH ?' : ''}
    ${sourceIds ? 'AND id IN (SELECT value FROM json_each(?))' : ''}
    ${rowIds ? 'AND rowid IN (SELECT value FROM json_each(?))' : ''}
    ${current}
    ${request.limit === undefined ? '' : 'ORDER BY score, id, kind'} LIMIT ?`;
  const rows = queryRows(db, sql, [...(expression && !defer ? [expression] : []), ...checkTerms.map(ftsLiteral), ...indexedKinds, ...(expression ? [expression] : []),
    ...(sourceIds ? [JSON.stringify(sourceIds)] : []), ...(rowIds ? [JSON.stringify(rowIds)] : []), limit]);
  // A single FTS cursor can render a whole page. The unary + keeps SQLite
  // from re-running MATCH once per rowid. Still verify every document's key.
  function renderPage(page: SearchCandidate[]) {
    const pending = new Map(page.map(({ rowId, hit }) => [rowId!, hit]));
    const sql = `SELECT rowid,kind,id,${snippet} FROM ${table}
      WHERE ${table} MATCH ? AND +rowid IN (SELECT value FROM json_each(?))`;
    for (const [rowId, kind, id, raw] of queryRows(db, sql, [expression, expression, JSON.stringify([...pending.keys()])])) {
      const hit = pending.get(Number(rowId));
      if (!hit || (hit.matchKind ?? hit.kind) !== kind || hit.id !== id) throw new Error('Invalid excerpt identity');
      hit.snippet = formatSnippet(hit, String(raw));
      pending.delete(Number(rowId));
    }
    if (pending.size) throw new Error('Missing search excerpt');
  }
  for (const row of rows) {
    const [rawKind, rawId, title, data, prefix, excerpt, score] = row;
    const description = rawKind === 'description';
    const id = String(rawId), kind = description ? 'source' : rawKind as Kind;
    const meta: Metadata = metadata ? metadata(kind, id) :
      table === 'docs' ? JSON.parse(String(data)) : searchMetadata(JSON.parse(String(data)));
    const { entityKind, reviewState, effectiveAt } = meta;
    const sourceIds = kind === 'source' ? [id] : meta.sourceIds;
    const hit: SearchHitItem = {
      kind, id, ...(description && { matchKind: 'description' as const }), title: String(title), rank: Number(score), snippet: '', entityKind,
      reviewState, sourceIds, effectiveAt, superseded: !!meta.supersededBySourceId || reviewState === 'superseded',
      ...(meta.run && { run: meta.run, generationId: meta.generationId }),
      ...sourceWebFields(meta),
    };
    if (!defer) hit.snippet = formatSnippet(hit, String(excerpt));
    yield {
      hit, prefix: String(prefix), rowId: defer ? Number(excerpt) : undefined, renderPage: defer ? renderPage : undefined,
      replaces: !!meta.supersedesSourceId,
      // Coverage flags follow the seven fixed columns above.
      missing: checkTerms.length ? checkTerms.filter((_, i) => !row[7 + i]) : [],
    };
  }
}

function formatSnippet(hit: SearchHitItem, raw: string) {
  if (hit.matchKind === 'description') return fenceUntrustedSource('Model description (discovery only)\n' + raw, hit.id);
  return hit.kind === 'entity' ? raw : fenceUntrustedSource(raw, hit.sourceIds?.[0] ?? hit.id);
}

export const ftsLiteral = (value: string) => '"' + value.replaceAll('"', '""') + '"';
// Requiring a word twice matches the same documents but multiplies the work of ranking and excerpts. Spellings
// that the index folds or stems to the same tokens count as repeats too.
const and = (terms: string[]) => distinctFtsTerms(terms).map(ftsLiteral).join(' AND ');
const phrase = (terms: string[]) => ' ' + terms.join(' ') + ' ';
const genericAttribute = /^(?:number|no|id|code|date|time|name|value|status|type)$/;
const nonAscii = /[^\x00-\x7f]/;
const MAX_EXPANSION_NAMES = 64;
const MAX_EXPANSION_NAME_CHARS = 200;
const MAX_EXPANSION_CANONICAL_WORDS = 24;
const MAX_EXPANSION_ALIAS_WORDS = 12;
const MAX_EXPANSION_TOTAL_TOKENS = 128;
const MAX_EXPANSION_FTS_CANDIDATES = 512;
const combiningMarks = /[\u0300-\u036f]/;

/** Fold Latin combining diacritics to align label/query matching with SQLite FTS5 unicode61 while keeping non-Latin scripts intact. */
export function foldDiacritics(text: string): string {
  return nonAscii.test(text)
    ? text.normalize('NFD').replace(/(\p{Script=Latin})[\u0300-\u036f]+/gu, '$1').normalize('NFC')
    : text;
}
// Normalize precomposed forms and strip uncomposed Latin combining marks before tokenizing
// so NFD input (e.g. "Cafe\u0301s" or "İx") stays one word while preserving non-Latin scripts.
const normalizeSearchText = (text: string) =>
  nonAscii.test(text) ? text.normalize('NFC').toLowerCase().replace(/(\p{Script=Latin})[\u0300-\u036f]+/gu, '$1') : text;
const searchWords = (text: string) => words(normalizeSearchText(text));
const foldedWords = (text: string) => searchWords(text).map(foldDiacritics);

export interface SearchContext {
  scope: unknown[];
  visibleEntities: SearchEntity[];
  superseded: Set<string>;
  visible: (hit: SearchHitItem) => boolean;
  read: (request: FtsRequest) => Iterable<SearchCandidate>;
}

// Reuse only the spelling of an entity's labels. Membership, provenance
// and two-letter abbreviations are evaluated for each query.
function labelTokens({ name, aliases, tags }: SearchEntity) {
  const rawCanonical = searchWords(name);
  const canonical = rawCanonical.map(foldDiacritics);
  const initials = canonical.map(t => t[0]).join('');
  const rawVariants = [rawCanonical, ...aliases.map(searchWords)];
  if (canonical.length >= 3) rawVariants.push(searchWords(initials));
  const variants = rawVariants.map(tokens => tokens.map(foldDiacritics));
  return { canonical, initials, variants, rawVariants, tagTokens: tags.map(foldedWords) };
}

// Snapshot routing is only a prefilter. Keep a token from every label,
// two-letter codes and every canonical word (the partial-match fallback).
export function routingTerms(entity: SearchEntity) {
  const { canonical, initials, variants, tagTokens } = labelTokens(entity);
  const terms = canonical.slice();
  if (canonical.length === 2) terms.push(initials);
  for (let i = 1; i < variants.length; i++) {
    const first = variants[i]![0];
    if (first) terms.push(first);
  }
  for (const tokens of tagTokens) if (tokens.length) terms.push(tokens[0]!);
  return phrase(terms);
}

function prepareLabels(entity: SearchEntity) {
  const { name, aliases, tags } = entity;
  const { canonical, initials, variants, rawVariants, tagTokens } = labelTokens(entity);
  const shortCode = canonical.length === 2 ? initials : undefined;
  const labels = [
    ...variants.map(tokens => ({ width: tokens.length, text: phrase(tokens), code: false, tag: false })),
    ...(shortCode ? [{ width: 1, text: ' ' + shortCode + ' ', code: true, tag: false }] : []),
    ...tagTokens.map(tokens => ({ width: tokens.length, text: phrase(tokens), code: false, tag: true })),
  ];
  return {
    name, aliases: aliases.slice(), tags: tags.slice(), canonical, labels, shortCode,
    names: rawVariants.map((tokens, index) => ({ text: tokens.join(' '), words: tokens.length, canonical: index === 0 })),
  };
}
const labelCache = new WeakMap<SearchEntity, ReturnType<typeof prepareLabels>>();
function entityLabels(entity: SearchEntity) {
  const prior = labelCache.get(entity);
  // Store rows are immutable, but direct SearchContext callers can edit arrays in place.
  if (prior && prior.name === entity.name && unchanged(prior.aliases, entity.aliases) && unchanged(prior.tags, entity.tags))
    return prior;
  const parsed = prepareLabels(entity);
  labelCache.set(entity, parsed);
  return parsed;
}

// Prefer the longest complete entity phrase. Keep all homonyms and require
// every non-name term even when following an explicit provenance link.
function expansion(terms: string[], entities: SearchEntity[], query: string) {
  const folded = terms.map(foldDiacritics);
  const text = phrase(folded);
  const shortCodes = new Set((foldDiacritics(query).match(/\b[A-Z]{2}\b/g) ?? []).map(code => code.toLowerCase()));
  let width = 0, start = -1, nameMatches = 0;
  const entries: Array<{ parsed: ReturnType<typeof prepareLabels>; code?: string; entity: SearchEntity }> = [];
  for (const entity of entities) {
    const parsed = entityLabels(entity);
    const code = parsed.shortCode && shortCodes.has(parsed.shortCode) ? parsed.shortCode : undefined;
    let matched = false;
    // A tag can identify this entity, but generic tags are not synonyms
    // for the canonical name in unrelated documents and do not imply homonyms.
    for (const label of parsed.labels) {
      if (label.code && !code) continue;
      if (!label.width || label.width < width || label.width > folded.length) continue;
      const index = text.indexOf(label.text);
      if (index < 0) continue;
      if (label.width > width || (label.width === width && index < start)) {
        width = label.width;
        start = index;
        nameMatches = 0;
        matched = false;
        entries.length = 0;
      }
      if (index !== start || matched) continue;
      if (!label.tag) nameMatches++;
      matched = true;
      entries.push({ parsed, code, entity });
    }
  }
  if (!width) return;
  const links = new Set<string>();
  const priorityCandidates: Array<{ text: string; raw?: string; maxWords: number }> = [];
  const extraAliases: Array<{ text: string; raw?: string; words: number; entityIndex: number; aliasIndex: number }> = [];
  entries.forEach(({ parsed, code, entity }, entityIndex) => {
    for (const id of entity.derivedFrom) links.add(id);
    const canonical = parsed.names[0];
    if (canonical && canonical.text && canonical.words > 0 && canonical.words <= MAX_EXPANSION_CANONICAL_WORDS &&
        canonical.text.length <= MAX_EXPANSION_NAME_CHARS) {
      priorityCandidates.push({ text: canonical.text, raw: parsed.name, maxWords: MAX_EXPANSION_CANONICAL_WORDS });
    }
    if (code && code.length <= MAX_EXPANSION_NAME_CHARS) {
      priorityCandidates.push({ text: code, maxWords: MAX_EXPANSION_CANONICAL_WORDS });
    }
    for (let aliasIndex = 1; aliasIndex < parsed.names.length; aliasIndex++) {
      const alias = parsed.names[aliasIndex]!;
      if (alias.text && alias.words > 0 && alias.words <= MAX_EXPANSION_ALIAS_WORDS && alias.text.length <= MAX_EXPANSION_NAME_CHARS) {
        const raw = aliasIndex <= parsed.aliases.length ? parsed.aliases[aliasIndex - 1] : undefined;
        extraAliases.push({ text: alias.text, raw, words: alias.words, entityIndex, aliasIndex });
      }
    }
  });
  // Sort by JS word count then length before bounding the FTS batch so long splitter-heavy aliases
  // cannot crowd out short valid aliases when an entity has many aliases.
  extraAliases.sort((a, b) => a.words - b.words || a.text.length - b.text.length || a.entityIndex - b.entityIndex || a.aliasIndex - b.aliasIndex);

  // Deduplicate candidate strings before one bounded batched SQLite tokenization call.
  // Also tokenize raw strings containing combining marks that normalizeSearchText strips from Latin letters
  // (e.g. U+0305), while deduplicating on the emitted text's exact FTS5 token sequence.
  const ftsBatch: string[] = [];
  const ftsIndex = new Map<string, number>();
  const seenCandidates = new Set<string>();
  // The 21 [\p{L}\p{N}\p{Co}] code points that SQLite unicode61 treats as gaps never produce FTS tokens.
  // Skip strings composed solely of them so hostile zero-token aliases cannot crowd out valid aliases.
  const zeroTokenSplitters = /^[\u19B0-\u19C0\u19C8\u19C9\u1CF2\u1CF3\s]+$/;
  const queueCandidate = (text: string, raw?: string) => {
    if (zeroTokenSplitters.test(text)) return;
    const checkRaw = raw !== undefined && raw !== text && raw.length <= MAX_EXPANSION_NAME_CHARS && combiningMarks.test(raw);
    const key = checkRaw ? text + '\0' + raw : text;
    if (seenCandidates.has(key)) return;
    const need = (ftsIndex.has(text) ? 0 : 1) + (checkRaw && !ftsIndex.has(raw) ? 1 : 0);
    if (ftsBatch.length + need > MAX_EXPANSION_FTS_CANDIDATES) return;
    seenCandidates.add(key);
    let textIdx = ftsIndex.get(text);
    if (textIdx === undefined) {
      textIdx = ftsBatch.length;
      ftsIndex.set(text, textIdx);
      ftsBatch.push(text);
    }
    let rawIdx: number | undefined;
    if (checkRaw) {
      rawIdx = ftsIndex.get(raw);
      if (rawIdx === undefined) {
        rawIdx = ftsBatch.length;
        ftsIndex.set(raw, rawIdx);
        ftsBatch.push(raw);
      }
    }
    return { textIdx, rawIdx };
  };
  const queuedPriority: Array<{ text: string; maxWords: number; textIdx: number; rawIdx?: number }> = [];
  for (const item of priorityCandidates) {
    if (ftsBatch.length >= MAX_EXPANSION_FTS_CANDIDATES) break;
    const indices = queueCandidate(item.text, item.raw);
    if (indices) queuedPriority.push({ text: item.text, maxWords: item.maxWords, ...indices });
  }
  const queuedAliases: Array<{ text: string; entityIndex: number; aliasIndex: number; textIdx: number; rawIdx?: number }> = [];
  for (const alias of extraAliases) {
    if (ftsBatch.length >= MAX_EXPANSION_FTS_CANDIDATES) break;
    const indices = queueCandidate(alias.text, alias.raw);
    if (indices) queuedAliases.push({ text: alias.text, entityIndex: alias.entityIndex, aliasIndex: alias.aliasIndex, ...indices });
  }

  const tokenized = ftsBatch.length ? ftsTokens(ftsBatch) : [];
  const names = new Set<string>(), seenFtsKeys = new Set<string>();
  let totalTokens = 0;
  const resolveTokenInfo = (textIdx: number, rawIdx?: number) => {
    const textTokens = tokenized[textIdx]!;
    if (!textTokens.length) return;
    const rawCount = rawIdx === undefined ? 0 : tokenized[rawIdx]!.length;
    return { count: Math.max(textTokens.length, rawCount), key: textTokens.join(' ') };
  };
  const addName = (value: string, count: number, ftsKey: string) => {
    if (!value || !count || value.length > MAX_EXPANSION_NAME_CHARS || seenFtsKeys.has(ftsKey)) return;
    if (names.size >= MAX_EXPANSION_NAMES || totalTokens + count > MAX_EXPANSION_TOTAL_TOKENS) return;
    names.add(value);
    seenFtsKeys.add(ftsKey);
    totalTokens += count;
  };
  // Keep every matched entity's canonical name (and active short code) before filling remaining budget with aliases.
  for (const item of queuedPriority) {
    const info = resolveTokenInfo(item.textIdx, item.rawIdx);
    if (info && info.count <= item.maxWords) addName(item.text, info.count, info.key);
  }
  const acceptedAliases: Array<{ text: string; count: number; key: string; entityIndex: number; aliasIndex: number }> = [];
  for (const alias of queuedAliases) {
    const info = resolveTokenInfo(alias.textIdx, alias.rawIdx);
    if (info && info.count <= MAX_EXPANSION_ALIAS_WORDS) {
      acceptedAliases.push({ text: alias.text, count: info.count, key: info.key, entityIndex: alias.entityIndex, aliasIndex: alias.aliasIndex });
    }
  }
  acceptedAliases.sort((a, b) => a.count - b.count || a.entityIndex - b.entityIndex || a.aliasIndex - b.aliasIndex);
  for (const alias of acceptedAliases) addName(alias.text, alias.count, alias.key);
  let first = 0;
  for (let offset = 0; offset < start; first++) offset += folded[first]!.length + 1;
  const remaining = terms.slice();
  remaining.splice(first, width);
  return { names, links, ambiguous: nameMatches > 1, remaining };
}

type Result = SearchCandidate & { type: Match; linked: boolean; date: number };
const keyOf = ({ hit }: SearchCandidate) => hit.kind + ':' + hit.id;
const day = 86_400_000;
const timestamp = (hit: SearchHitItem) => Date.parse(hit.effectiveAt ?? '') || 0;
const revision = /\b(?:supersedes?|replaces?|revised|updated?|now (?:is|set)|is now)\b/i;

function scoreResults(results: Result[], terms: string[], sort: SearchOptions['sortBy']) {
  const foldedTerms = terms.map(foldDiacritics);
  const subject = phrase(foldedTerms);
  let newest = -Infinity, revisionTime = -Infinity;
  let exactSources = 0, sourceTitle = false;
  const signals = results.map(({ hit, prefix, replaces, type, date }) => {
    const title = foldedWords(hit.title), body = foldedWords(prefix);
    const inTitle = foldedTerms.length === 1 ? title.includes(foldedTerms[0]!) : phrase(title).includes(subject);
    const inBody = foldedTerms.length === 1 ? body.includes(foldedTerms[0]!) : phrase(body).includes(subject);
    const update = hit.kind === 'source' && (replaces || (inTitle && revision.test(hit.title)) ||
      (inBody && revision.test(prefix)));
    if (hit.kind === 'source') {
      if (type === 'exact') exactSources++;
      if (inTitle) sourceTitle = true;
      newest = Math.max(date, newest);
      if (update && !hit.superseded && inBody) revisionTime = Math.max(date, revisionTime);
    }
    return { inTitle, inBody, update, bodyMatch: !inBody && foldedTerms.length > 1 && foldedTerms.some(t => body.includes(t)),
      repeats: title.length - new Set(title).size };
  });
  const competingTopics = exactSources > 1 && sourceTitle;
  results.forEach(({ hit, missing, type, linked, date }, i) => {
    const { inTitle, inBody, update, repeats, bodyMatch } = signals[i]!;
    const source = hit.kind === 'source';
    // Revision language only demotes an older statement of the same phrase.
    // Only explicit metadata can hide a row in currentOnly mode.
    const older = source && terms.length > 1 && inBody && date < revisionTime;
    const coverage = (terms.length - missing.length) / terms.length;
    const strength = -hit.rank / (terms.length - hit.rank);
    const freshness = source ? 1 / (1 + Math.floor((newest - date) / day) / 365) : 0;
    // Saturate BM25, count title phrases once and prefer corroboration in
    // the body. Repeated, title-only topic labels are weak attribute evidence.
    const lexical = 0.46 + 0.16 * strength + (inTitle ? 0.09 : 0) + (inBody ? 0.12 : bodyMatch ? 0.06 : 0)
      - Math.min(0.15, repeats * 0.04);
    const context = (linked ? 0.14 : 0) + (source ? 0.12 * freshness : 0.08)
      + (update ? 0.24 : 0) - (type === 'alias' ? 0.04 : 0);
    const topicOnly = source && competingTopics && !inBody && !linked && !update;
    const penalty = hit.superseded ? 0.25 : older ? 0.55 : type === 'partial' || topicOnly ? 0.7 : 1;
    hit.score = Math.max(0, Math.min(1, (lexical + context) * coverage * penalty));
    hit.matchType = type;
    hit.termCoverage = coverage;
  });
  results.sort(({ hit: a, date: ad }, { hit: b, date: bd }) =>
    (sort === 'recency' ? bd - ad : 0) ||
    b.score! - a.score! || a.rank - b.rank || bd - ad || a.id.localeCompare(b.id) || a.kind.localeCompare(b.kind));
}

function confidence(top: Result | undefined, terms: string[], ambiguous: boolean) {
  const hit = top?.hit;
  const reason = !hit ? 'No matching visible evidence' :
    hit.matchKind === 'description' ? 'Model descriptions cannot be cited as claim evidence' : hit.superseded ? 'Evidence has been superseded' :
    top.type === 'partial' ? 'Only some query terms matched' : ambiguous ? 'Multiple entities share this name' :
      hit.score! < 0.65 ? 'Weak lexical support' : undefined;
  const confidence = !hit ? 'none' : reason ? 'low' : hit.score! >= 0.8 ? 'high' : 'medium';
  return { confidence, hasStrongEvidence: !reason, abstentionRecommended: !!reason, abstentionReason: reason,
    missingQueryTerms: top?.missing ?? terms } as const;
}

type RoutedSearchContext = Omit<SearchContext, 'visibleEntities'> & {
  visibleEntities: (tokens: string[]) => SearchEntity[];
};

export function searchKnowledge(context: SearchContext | RoutedSearchContext, query: string, opts: SearchOptions = {}):
  Omit<SearchResponse, 'spaceId' | 'query' | 'indexSequence' | 'headSequence' | 'elapsedMs'> {
  const { kinds = ['entity', 'claim', 'source'], sortBy = 'relevance', since, until, currentOnly = false } = opts;
  const position = pagePosition([
    'search', context.scope, query, [...kinds].sort(), sortBy, since, until, currentOnly,
  ], opts.cursor);
  const limit = pageSize(opts.limit, 25);
  const from = since === undefined ? -Infinity : isoTime(since);
  const to = until === undefined ? Infinity : isoTime(until) + (until.length === 10 ? day - 1 : 0);
  if (!(from <= to)) throw new Error('Invalid search date range');
  if (query.length > 4096) throw new Error('Invalid search query length: maximum 4096 characters');
  const tokens = searchWords(query);
  if (tokens.length > 64 || (query.length > 0 && ftsTokens([query])[0]!.length > 64))
    throw new Error('Invalid search query length: maximum 64 words');
  const terms = significantTerms(tokens);
  const foldedTerms = terms.map(foldDiacritics);
  const results = new Map<string, Result>();
  let matchedSource = false;
  const entities = typeof context.visibleEntities === 'function' ? context.visibleEntities(tokens.map(foldDiacritics)) : context.visibleEntities;
  const bridge = expansion(tokens, entities, query);
  function collect(request: FtsRequest, type: Match) {
    for (const item of context.read(request)) {
      const { hit } = item;
      // Replaced claims stay readable by ID, but are no longer findable knowledge.
      if (!context.visible(hit) || (hit.kind === 'claim' && hit.superseded)) continue;
      if (hit.kind === 'source' && context.superseded.has(hit.id)) hit.superseded = true;
      if (currentOnly && hit.superseded) continue;
      const key = keyOf(item);
      const prior = results.get(key);
      // Prefer the real passage when both rows matched at the same search tier.
      if (prior && !(prior.type === type && prior.hit.matchKind === 'description' && !hit.matchKind)) continue;
      const date = timestamp(hit);
      if (date < from || date > to) continue;
      const linked = hit.kind === 'source' && !!bridge?.links.has(hit.id);
      if (type === 'partial' && !foldedWords(hit.title).includes(foldedTerms[0]!)) continue;
      if (hit.kind === 'source') matchedSource = true;
      results.set(key, Object.assign(item, { type, linked, date }));
    }
  }
  if (terms.length) collect({ expression: and(terms), kinds }, 'exact');
  if (bridge && kinds.some(k => k !== 'entity')) {
    const rest = and(bridge.remaining.filter(t => !isStopWord(t)));
    const names = distinctFtsTerms(bridge.names).map(ftsLiteral).join(' OR ');
    if (names) collect({ expression: ['(' + names + ')', rest].filter(Boolean).join(' AND '),
      kinds: kinds.filter(k => k !== 'entity') }, 'alias');
    if (kinds.includes('source') && bridge.links.size) {
      const sourceIds = [...bridge.links].filter(id => !results.has('source:' + id));
      if (sourceIds.length) collect({ expression: rest, kinds: ['source'], sourceIds }, 'alias');
    }
  }
  // A narrow last resort: a named title anchor AND the final attribute.
  // Never relax a resolved name's constraints or issue an unbounded OR query.
  if (!bridge && kinds.includes('source') && terms.length >= 3 && terms.length <= 8 &&
      !matchedSource &&
      (/^\s*\p{Lu}/u.test(query) || entities.some(e => entityLabels(e).canonical.includes(foldedTerms[0]!)))) {
    // A generic attribute head (e.g. “number”) is meaningless alone.
    // Retain the qualifier as well (e.g. “invoice number”).
    const tail = genericAttribute.test(terms.at(-1)!) ? 2 : 1;
    if (terms.length > tail + 1) collect({
      expression: 'title : ' + ftsLiteral(terms[0]!) + ' AND ' + and(terms.slice(-tail)), kinds: ['source'],
      checkTerms: terms.slice(1, -tail), limit: 64,
    }, 'partial');
  }
  const ranked = [...results.values()];
  scoreResults(ranked, terms, sortBy);
  // A correct lexical match cannot resolve which homonym a caller meant.
  if (bridge?.ambiguous) for (const { hit } of ranked) hit.score = hit.score! * 0.65;
  const end = position.offset + limit;
  const page = ranked.slice(position.offset, end);
  for (const render of new Set(page.map(r => r.renderPage)))
    if (render) render(page.filter(r => r.renderPage === render));
  const hits = page.map(r => r.hit);
  return {
    hits, totalMatched: ranked.length, ...position.next(end, ranked.length),
    ...confidence(ranked[0], terms, !!bridge?.ambiguous),
  };
}
