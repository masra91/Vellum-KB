import type { DatabaseSync, StatementSync } from 'node:sqlite';
import type {
  ClaimRecord, EntityRecord, SearchHitItem, SearchOptions, SearchResponse, SourceRecord, SourceTiming,
} from './contracts.js';
import { pagePosition, pageSize } from './pagination.js';
import { fuzzyWord, neighborhood, reciprocalRankFuse, similar, type SearchGraph } from './hybridRrf.js';
import { isoTime, significantTerms, words, sourceWebFields } from './recall.js';
import { isSuperseded } from './storeRecords.js';
import { fenceUntrustedSource } from './untrustedSource.js';

type Kind = SearchHitItem['kind'];
type Match = NonNullable<SearchHitItem['matchType']>;
type Metadata = Pick<SearchHitItem, 'entityKind' | 'reviewState' | 'sourceIds' | 'url' | 'capturedAt'> & SourceTiming;
type SearchEntity = Pick<EntityRecord, 'name' | 'aliases' | 'tags' | 'derivedFrom'> & { id?: string };

export function searchMetadata(r: SourceRecord | EntityRecord | ClaimRecord): Metadata {
  if ('derivedFrom' in r) return {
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

// Bound the number of SQL shapes per connection and never reuse a statement
// while its iterator is active. All query terms and IDs are bound parameters.
const readers = new WeakMap<DatabaseSync, Map<string, StatementSync>>();
function* queryRows(db: DatabaseSync, sql: string, args: (string | number)[]) {
  let cache = readers.get(db);
  if (!cache) {
    cache = new Map();
    readers.set(db, cache);
  }
  const statement = cache.get(sql) ?? db.prepare(sql);
  cache.delete(sql);
  try {
    yield* statement.iterate(...args);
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
  const checks = checkTerms.map((_, i) =>
    `, rowid IN (SELECT rowid FROM ${table} WHERE ${table} MATCH ?) AS term${i}`).join('');
  const data = metadata ? 'NULL' : table === 'docs' ? 'metadata' : `CASE kind
    WHEN 'entity' THEN (SELECT data FROM entities WHERE entities.id = fts_bodies.id)
    WHEN 'claim' THEN (SELECT data FROM claims WHERE claims.id = fts_bodies.id)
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
  const excerpt = expression ? `snippet(${table},3,'[',']',' … ',24)` : 'body';
  const defer = request.deferSnippets && expression && kinds.includes('source') && !sourceIds && !checkTerms.length;
  const snippet = `substr(${excerpt},1,1600) AS snippet`;
  const sql = `SELECT kind,id,title,${data} AS data,substr(body,1,512) AS prefix,
    ${defer ? 'rowid' : snippet},${expression ? `bm25(${table},0,0,5,1)` : '0'} AS score
    ${checks} FROM ${table} WHERE kind IN (${kinds.map(() => '?').join(',')})
    ${expression ? 'AND ' + table + ' MATCH ?' : ''}
    ${sourceIds ? 'AND id IN (SELECT value FROM json_each(?))' : ''}
    ${rowIds ? 'AND rowid IN (SELECT value FROM json_each(?))' : ''}
    ${current}
    ${request.limit === undefined ? '' : 'ORDER BY score, id, kind'} LIMIT ?`;
  const rows = queryRows(db, sql, [...checkTerms.map(literal), ...kinds, ...(expression ? [expression] : []),
    ...(sourceIds ? [JSON.stringify(sourceIds)] : []), ...(rowIds ? [JSON.stringify(rowIds)] : []), limit]);
  // A single FTS cursor can render a whole page. The unary + keeps SQLite
  // from re-running MATCH once per rowid. Still verify every document's key.
  function renderPage(page: SearchCandidate[]) {
    const pending = new Map(page.map(({ rowId, hit }) => [rowId!, hit]));
    const sql = `SELECT rowid,kind,id,${snippet} FROM ${table}
      WHERE ${table} MATCH ? AND +rowid IN (SELECT value FROM json_each(?))`;
    for (const row of queryRows(db, sql, [expression, JSON.stringify([...pending.keys()])])) {
      const hit = pending.get(Number(row.rowid));
      if (!hit || hit.kind !== row.kind || hit.id !== row.id) throw new Error('Invalid excerpt identity');
      hit.snippet = formatSnippet(hit, String(row.snippet));
      pending.delete(Number(row.rowid));
    }
    if (pending.size) throw new Error('Missing search excerpt');
  }
  for (const row of rows) {
    const id = String(row.id), kind = row.kind as Kind;
    const meta: Metadata = metadata ? metadata(kind, id) :
      table === 'docs' ? JSON.parse(String(row.data)) : searchMetadata(JSON.parse(String(row.data)));
    const { entityKind, reviewState, effectiveAt, url, capturedAt } = meta;
    const sourceIds = kind === 'source' ? [id] : meta.sourceIds;
    const hit: SearchHitItem = {
      kind, id, title: String(row.title), rank: Number(row.score), snippet: '', entityKind,
      reviewState, sourceIds, effectiveAt, superseded: !!meta.supersededBySourceId || reviewState === 'superseded',
      ...sourceWebFields({ url, capturedAt }),
    };
    if (!defer) hit.snippet = formatSnippet(hit, String(row.snippet));
    yield {
      hit, prefix: String(row.prefix), rowId: defer ? Number(row.rowid) : undefined, renderPage: defer ? renderPage : undefined,
      replaces: !!meta.supersedesSourceId,
      missing: checkTerms.filter((_, i) => !row['term' + i]),
    };
  }
}

function formatSnippet(hit: SearchHitItem, raw: string) {
  return hit.kind === 'entity' ? raw : fenceUntrustedSource(raw, hit.sourceIds?.[0] ?? hit.id);
}

const literal = (value: string) => '"' + value.replaceAll('"', '""') + '"';
const and = (terms: string[]) => terms.map(literal).join(' AND ');
const phrase = (terms: string[]) => ' ' + terms.join(' ') + ' ';
const genericAttribute = /^(?:number|no|id|code|date|time|name|value|status|type)$/;

// Bound the shortlist by two anchors, one literal and the other at
// least a prefix. Never relax a code or a generic attribute's qualifier.
function similarityQuery(terms: string[]) {
  const first = terms[0]!, last = terms.at(-1)!;
  if (genericAttribute.test(last)) return and([first, ...terms.slice(-2)]);
  const prefix = (t: string) => fuzzyWord(t) ? literal([...t].slice(0, 3).join('')) + '*' : literal(t);
  return '(' + literal(first) + ' AND ' + prefix(last) + ') OR (' + prefix(first) + ' AND ' + literal(last) + ')';
}

export interface SearchContext {
  scope: unknown[];
  visibleEntities: SearchEntity[];
  graph?: SearchGraph;
  superseded: Set<string>;
  visible: (hit: SearchHitItem) => boolean;
  read: (request: FtsRequest) => Iterable<SearchCandidate>;
}

// Reuse only the spelling of an entity's labels. Membership, provenance,
// graph visibility and two-letter abbreviations are evaluated for each query.
function tokenizeLabels({ name, aliases, tags }: SearchEntity) {
  const canonical = words(name);
  const initials = canonical.map(t => t[0]).join('');
  const variants = [canonical, ...aliases.map(words)];
  if (canonical.length >= 3) variants.push(words(initials));
  return {
    name, aliases: aliases.slice(), tags: tags.slice(), canonical,
    names: variants.map(tokens => tokens.join(' ')),
    shortCode: canonical.length === 2 ? initials : undefined,
    labels: [...variants, ...tags.map(words)].map(tokens => ({ width: tokens.length, text: phrase(tokens) })),
  };
}
const labelCache = new WeakMap<SearchEntity, ReturnType<typeof tokenizeLabels>>();
const unchanged = (a: string[], b: string[]) => a.length === b.length && a.every((s, i) => s === b[i]);
function entityLabels(entity: SearchEntity) {
  const prior = labelCache.get(entity);
  // Store rows are immutable, but direct SearchContext callers can edit arrays in place.
  if (prior && prior.name === entity.name && unchanged(prior.aliases, entity.aliases) && unchanged(prior.tags, entity.tags))
    return prior;
  const parsed = tokenizeLabels(entity);
  labelCache.set(entity, parsed);
  return parsed;
}

// Prefer the longest complete entity phrase. Keep all homonyms and require
// every non-name term even when following an explicit provenance link.
function expansion(terms: string[], entities: SearchEntity[], query: string, graph?: SearchGraph) {
  const names = new Set<string>(), links = new Set<string>(), anchors = new Set<string>();
  const text = phrase(terms);
  const shortCodes = new Set((query.match(/\b[A-Z]{2}\b/g) ?? []).map(code => code.toLowerCase()));
  let width = 0, start = -1, matches = 0;
  for (const entity of entities) {
    const parsed = entityLabels(entity);
    const code = parsed.shortCode && shortCodes.has(parsed.shortCode) ? parsed.shortCode : undefined;
    let matched = false;
    // A tag can identify this entity, but generic tags are not synonyms
    // for the canonical name in unrelated documents.
    let candidates = parsed.labels;
    if (code) {
      candidates = candidates.slice();
      candidates.splice(parsed.names.length, 0, { width: 1, text: ' ' + code + ' ' });
    }
    for (const label of candidates) {
      if (!label.width || label.width < width) continue;
      const index = text.indexOf(label.text);
      if (index < 0 || (graph && !entity.derivedFrom.every(graph.visibleSource))) continue;
      if (label.width > width || (label.width === width && index < start)) {
        width = label.width;
        start = index;
        matches = 0;
        matched = false;
        names.clear();
        links.clear();
        anchors.clear();
      }
      if (index !== start || matched) continue;
      matches++;
      matched = true;
      if (entity.id) anchors.add(entity.id);
      for (const name of parsed.names)
        if (name && name.length <= 200 && names.size < 64) names.add(name);
      if (code && names.size < 64) names.add(code);
      for (const id of entity.derivedFrom) links.add(id);
    }
  }
  if (!width) return;
  const first = words(text.slice(0, start)).length;
  return { names, links, anchors, ambiguous: matches > 1, remaining: [...terms.slice(0, first), ...terms.slice(first + width)] };
}

type Result = SearchCandidate & { type: Match; linked: boolean; date: number };
const keyOf = ({ hit }: SearchCandidate) => hit.kind + ':' + hit.id;
const day = 86_400_000;
const timestamp = (hit: SearchHitItem) => Date.parse(hit.effectiveAt ?? '') || 0;
const revision = /\b(?:supersedes?|replaces?|revised|updated?|now (?:is|set)|is now)\b/i;

function scoreResults(results: Result[], terms: string[], sort: SearchOptions['sortBy']) {
  const subject = phrase(terms);
  let newest = -Infinity, revisionTime = -Infinity;
  let exactSources = 0, sourceTitle = false;
  const signals = results.map(({ hit, prefix, replaces, type, date }) => {
    const title = words(hit.title), body = words(prefix);
    const inTitle = phrase(title).includes(subject);
    const inBody = phrase(body).includes(subject);
    const update = hit.kind === 'source' && (replaces || (inTitle && revision.test(hit.title)) ||
      (inBody && revision.test(prefix)));
    if (hit.kind === 'source') {
      if (type === 'exact') exactSources++;
      if (inTitle) sourceTitle = true;
      newest = Math.max(date, newest);
      if (update && !hit.superseded && inBody) revisionTime = Math.max(date, revisionTime);
    }
    return { inTitle, inBody, update, bodyMatch: !inBody && terms.some(t => body.includes(t)),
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

function fuseCandidates(
  context: SearchContext, results: Map<string, Result>, ranked: Result[], bridge: ReturnType<typeof expansion>,
  terms: string[], kinds: Kind[], eligible: (request: FtsRequest) => Iterable<SearchCandidate>,
  sortBy: SearchOptions['sortBy'],
) {
  // Freeze calibrated lexical evidence before adding weak leads. Never
  // turn a reciprocal rank (or a path confidence) into answer confidence.
  // Only a resolved entity or its explicit provenance gets an independent
  // alias vote. Counting an incidental text match twice buries homonyms.
  const expanded = bridge ? ranked.filter(({ hit, linked }) => linked ||
    (hit.kind === 'entity' && bridge.anchors.has(hit.id)) ||
    (hit.kind === 'claim' && hit.sourceIds?.some(id => bridge.links.has(id)))).map(keyOf) : [];
  let graph: string[] = [], similarity: string[] = [];
  function lead(item: SearchCandidate) {
    const key = keyOf(item);
    if (!results.has(key)) {
      const { hit, missing } = item;
      hit.termCoverage = (terms.length - missing.length) / terms.length;
      hit.matchType = 'partial';
      hit.score = (hit.superseded ? 0.15 : 0.5) * hit.termCoverage;
      results.set(key, { ...item, type: 'partial', linked: false, date: timestamp(hit) });
    }
    return key;
  }
  if (bridge && context.graph && bridge.anchors.size && kinds.some(k => k !== 'claim')) {
    const neighbors = neighborhood(context.graph, context.visibleEntities, bridge.anchors);
    for (const kind of ['source', 'entity'] as const) {
      if (!kinds.includes(kind)) continue;
      const ids = neighbors.filter(key => key.startsWith(kind + ':')).map(key => key.slice(kind.length + 1));
      if (ids.length) for (const item of eligible({
        expression: and(bridge.remaining), kinds: [kind], sourceIds: ids, checkTerms: terms,
      })) lead(item);
    }
    graph = neighbors.filter(key => results.has(key));
  }
  if (!bridge && terms.length >= 2 && terms.length <= 8 && !ranked.some(r => r.type !== 'partial')) {
    const pool = [...eligible({ expression: similarityQuery(terms), kinds, checkTerms: terms, limit: 64 })];
    similarity = similar(pool, terms).map(lead);
  }
  // A first graph-only lead sits between lexical ranks one and two.
  // Multiple signals can independently corroborate the same document.
  const ordered = !expanded.length && !graph.length && !similarity.length ? ranked : reciprocalRankFuse([
    { ids: ranked.map(keyOf) }, { ids: expanded },
    { ids: graph, weight: 0.99 }, { ids: similarity, weight: 0.75 },
  ]).map(({ id }) => results.get(id)!);
  // Stable sort preserves the fused order inside each tier.
  return ordered.sort(({ hit: a, date: ad }, { hit: b, date: bd }) =>
    (sortBy === 'recency' ? bd - ad : 0) || Number(a.superseded) - Number(b.superseded));
}

function confidence(top: Result | undefined, terms: string[], ambiguous: boolean) {
  const hit = top?.hit;
  const reason = !hit ? 'No matching visible evidence' : hit.superseded ? 'Evidence has been superseded' :
    top.type === 'partial' ? 'Only some query terms matched' : ambiguous ? 'Multiple entities share this name' :
      hit.score! < 0.65 ? 'Weak lexical support' : undefined;
  const confidence = !hit ? 'none' : reason ? 'low' : hit.score! >= 0.8 ? 'high' : 'medium';
  return { confidence, hasStrongEvidence: !reason, abstentionRecommended: !!reason, abstentionReason: reason,
    missingQueryTerms: top?.missing ?? terms } as const;
}

/** Search a store-provided, caller-scoped context with local rank fusion. */
export function hybridSearchRrf(context: SearchContext, query: string, opts: SearchOptions = {}) {
  return searchKnowledge(context, query, { ...opts, mode: 'hybrid_rrf' });
}

export function searchKnowledge(context: SearchContext, query: string, opts: SearchOptions = {}):
  Omit<SearchResponse, 'spaceId' | 'query' | 'indexSequence' | 'headSequence' | 'elapsedMs'> {
  const { kinds = ['entity', 'claim', 'source'], sortBy = 'relevance', since, until, currentOnly = false } = opts;
  const hybrid = opts.mode === 'hybrid_rrf';
  const position = pagePosition([
    hybrid ? 'hybrid_rrf' : 'search', context.scope, query, [...kinds].sort(), sortBy, since, until, currentOnly,
  ], opts.cursor);
  const limit = pageSize(opts.limit, 25);
  const from = since === undefined ? -Infinity : isoTime(since);
  const to = until === undefined ? Infinity : isoTime(until) + (until.length === 10 ? day - 1 : 0);
  if (!(from <= to)) throw new Error('Invalid search date range');
  if (query.length > 4096) throw new Error('Invalid search query length');
  const tokens = words(query);
  if (tokens.length > 64) throw new Error('Invalid search query length');
  const terms = significantTerms(tokens);
  const results = new Map<string, Result>();
  let matchedSource = false;
  const graph = hybrid ? context.graph : undefined;
  const bridge = expansion(tokens, context.visibleEntities, query, graph);
  function* eligible(request: FtsRequest) {
    for (const item of context.read(request)) {
      const { hit } = item;
      // Replaced claims stay readable by ID, but are no longer findable knowledge.
      if (!context.visible(hit) || (hit.kind === 'claim' && hit.superseded) ||
          (graph && hit.kind !== 'source' && hit.sourceIds?.some(id => !graph.visibleSource(id)))) continue;
      if (since !== undefined || until !== undefined) {
        const date = timestamp(hit);
        if (date < from || date > to) continue;
      }
      if (hit.kind === 'source' && context.superseded.has(hit.id)) hit.superseded = true;
      if (currentOnly && hit.superseded) continue;
      yield item;
    }
  }
  function collect(request: FtsRequest, type: Match) {
    for (const item of eligible(request)) {
      const { hit } = item, key = keyOf(item);
      if (results.has(key)) continue;
      const linked = hit.kind === 'source' && !!bridge?.links.has(hit.id);
      if (type === 'partial' && !words(hit.title).includes(terms[0]!)) continue;
      if (hit.kind === 'source') matchedSource = true;
      results.set(key, Object.assign(item, { type, linked, date: timestamp(hit) }));
    }
  }
  if (tokens.length) collect({ expression: and(tokens), kinds }, 'exact');
  if (bridge && (hybrid || kinds.some(k => k !== 'entity'))) {
    const rest = and(bridge.remaining);
    const names = [...bridge.names].map(literal).join(' OR ');
    if (names) collect({ expression: ['(' + names + ')', rest].filter(Boolean).join(' AND '),
      kinds: kinds.filter(k => k !== 'entity') }, 'alias');
    if (kinds.includes('source') && bridge.links.size) collect({ expression: rest, kinds: ['source'], sourceIds: [...bridge.links] }, 'alias');
    if (hybrid && kinds.includes('entity') && bridge.anchors.size)
      collect({ expression: rest, kinds: ['entity'], sourceIds: [...bridge.anchors] }, 'alias');
  }
  // A narrow last resort: a named title anchor AND the final attribute.
  // Never relax a resolved name's constraints or issue an unbounded OR query.
  if (!bridge && kinds.includes('source') && terms.length >= 3 && terms.length <= 8 &&
      !matchedSource &&
      (/^\s*\p{Lu}/u.test(query) || context.visibleEntities.some(e => entityLabels(e).canonical.includes(terms[0]!)))) {
    // A generic attribute head (e.g. “number”) is meaningless alone.
    // Retain the qualifier as well (e.g. “invoice number”).
    const tail = genericAttribute.test(terms.at(-1)!) ? 2 : 1;
    if (terms.length > tail + 1) collect({
      expression: 'title : ' + literal(terms[0]!) + ' AND ' + and(terms.slice(-tail)), kinds: ['source'],
      checkTerms: terms.slice(1, -tail), limit: 64,
    }, 'partial');
  }
  let ranked = [...results.values()];
  scoreResults(ranked, terms, sortBy);
  if (hybrid && terms.length) {
    ranked = fuseCandidates(context, results, ranked, bridge, terms, kinds, eligible, sortBy);
  }
  // A correct lexical match cannot resolve which homonym a caller meant.
  if (bridge?.ambiguous) for (const { hit } of ranked) hit.score = hit.score! * 0.65;
  const end = position.offset + limit;
  const page = ranked.slice(position.offset, end);
  for (const render of new Set(page.map(r => r.renderPage)))
    if (render) render(page.filter(r => r.renderPage === render));
  const hits = page.map(r => r.hit);
  if (hybrid) for (const hit of hits) {
    if (hit.kind === 'entity') hit.snippet = fenceUntrustedSource(hit.snippet, hit.sourceIds?.[0] ?? hit.id);
  }
  return {
    hits, totalMatched: ranked.length, ...position.next(end, ranked.length),
    ...confidence(ranked[0], terms, !!bridge?.ambiguous),
  };
}
