import type { EntityLookup, EntityRecord, PassageOptions, SourceRecord, SourceTiming, WebSourceMetadata } from './contracts.js';
import { fenceUntrustedSource } from './untrustedSource.js';
import { verifyQuoteInSource as matchQuoteInSource } from './validators.js';
import { isoTime } from './webSource.js';
export { isoTime };

/** Provenance to return beside a quote or passage, omitted when the source has none. */
export function sourceWebFields({ url, capturedAt }: WebSourceMetadata): WebSourceMetadata {
  return { ...(url && { url }), ...(capturedAt && { capturedAt }) };
}

export function sourceTiming(
  input: SourceTiming, reference: (id: string) => SourceRecord | undefined,
): SourceTiming {
  const { effectiveAt, effectiveUntil, supersedesSourceId, supersededBySourceId } = input;
  const from = effectiveAt === undefined ? undefined : isoTime(effectiveAt);
  if (effectiveUntil !== undefined && isoTime(effectiveUntil) < (from ?? -Infinity))
    throw new Error('Invalid effective range: effectiveUntil is before effectiveAt');
  for (const id of [supersedesSourceId, supersededBySourceId]) {
    if (id === undefined) continue;
    if (reference(id)?.status !== 'accepted') throw new Error('Invalid source reference');
  }
  return { effectiveAt, effectiveUntil, supersedesSourceId, supersededBySourceId };
}

export function normalizeEntityName(name: string) {
  if (/^[a-zA-Z0-9_.-]+$/.test(name)) return name.toLowerCase();
  const folded = name.normalize('NFKD').replace(/\p{Diacritic}/gu, '');
  if (/^[a-zA-Z0-9_.-]+(?: [a-zA-Z0-9_.-]+)*$/.test(folded)) return folded.toLowerCase();
  return folded.normalize('NFKC').toLowerCase().trim().replace(/\s+/gu, ' ');
}

type EntityMatchFields = Pick<EntityRecord, 'id' | 'name' | 'aliases' | 'mergedIntoEntityId'>;

export function activeEntity<T extends Pick<EntityRecord, 'mergedIntoEntityId'>>(
  lookup: (id: string) => T | undefined, id: string,
): T | undefined {
  let entity = lookup(id);
  if (!entity?.mergedIntoEntityId) return entity;
  const visited = new Set<string>();
  while (entity?.mergedIntoEntityId) {
    if (visited.has(id)) return undefined;
    visited.add(id);
    id = entity.mergedIntoEntityId;
    entity = lookup(id);
  }
  return entity;
}

export function activeEntities<T extends Pick<EntityRecord, 'mergedIntoEntityId'>>(entities: Iterable<T>) {
  const active: T[] = [];
  for (const entity of entities) if (!entity.mergedIntoEntityId) active.push(entity);
  return active;
}

// Only terminal IDs are compared with visible, active rows. An absent
// target cannot match. Compress shared chains, including broken cycles.
export function resolveMergedId(merged: Map<string, string>, id: string) {
  let next = merged.get(id);
  if (!next || !merged.has(next)) return next ?? id;
  const path = new Set([id]);
  while (merged.has(next) && !path.has(next)) {
    path.add(next);
    next = merged.get(next)!;
  }
  for (const retired of path) merged.set(retired, next);
  return next;
}

export function unchanged(a: string[], b: string[]) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

const normalized = new WeakMap<EntityMatchFields, {
  name: string; aliases: string[]; canonical: string; variants: string[];
}>();

function normalizedLabels(entity: EntityMatchFields) {
  const prior = normalized.get(entity);
  const { name, aliases } = entity;
  if (prior && prior.name === name && unchanged(prior.aliases, aliases)) return prior;
  const labels = { name, aliases: aliases.slice(), canonical: normalizeEntityName(name),
    variants: aliases.map(normalizeEntityName) };
  normalized.set(entity, labels);
  return labels;
}

/** A lookup accepts IDs and partial matches. A list of proposed names and aliases requires equality. */
export function entityCandidates<T extends EntityMatchFields>(visible: Iterable<T>, input: string | readonly string[], { matchIds = true } = {}) {
  const needle = typeof input === 'string' ? normalizeEntityName(input) : undefined;
  const names = new Set(typeof input === 'string' ? [needle!] : input.map(normalizeEntityName));
  names.delete('');
  const candidates: (Omit<NonNullable<EntityLookup['candidates']>[number], 'entity'> & { entity: T })[] = [];
  if (!names.size) return candidates;
  // Store iterators yield long-lived records. Azure supplies freshly decoded
  // arrays, where retaining a second copy of every label costs more than it saves.
  const transient = Array.isArray(visible);
  const entities: T[] = transient ? visible : [...visible];
  let exact: string | undefined;
  if (matchIds && typeof input === 'string') {
    const merged = new Map<string, string>();
    for (const entity of entities)
      if (entity.mergedIntoEntityId) merged.set(entity.id, entity.mergedIntoEntityId);
    exact = resolveMergedId(merged, input);
  }
  for (const entity of entities) {
    if (entity.mergedIntoEntityId) continue;
    if (entity.id === exact) {
      candidates.push({ entity, matchType: 'id', score: 1 });
      continue;
    }
    const cached = transient ? undefined : normalizedLabels(entity);
    const name = cached?.canonical ?? normalizeEntityName(entity.name);
    if (names.has(name)) {
      candidates.push({ entity, matchType: 'exact_name', score: 0.95 });
      continue;
    }
    let partial = needle && name.includes(needle);
    let aliasMatch = false;
    for (const value of cached?.variants ?? entity.aliases) {
      const alias = cached ? value : normalizeEntityName(value);
      if (names.has(alias)) {
        aliasMatch = true;
        break;
      }
      if (needle && !partial) partial = alias.includes(needle);
    }
    if (aliasMatch) candidates.push({ entity, matchType: 'alias', score: 0.85 });
    else if (partial) candidates.push({ entity, matchType: 'partial', score: 0.5 });
  }
  return candidates.sort((a, b) => b.score - a.score || a.entity.id.localeCompare(b.entity.id));
}

const word = /[\p{L}\p{N}\p{Co}]+/gu;
const stop = new Set('a an the and or of for in on to at by with from is are was were what which who where when how'.split(' '));
export function words(text: string): string[] {
  return text.toLowerCase().match(word) ?? [];
}
export function isStopWord(token: string): boolean {
  return stop.has(token);
}
export function significantTerms(tokens: string[]) {
  const all = [...new Set(tokens)];
  const terms = all.filter(t => !stop.has(t));
  return terms.length ? terms : all;
}

// Cap buffered occurrences so normal documents run in one regex pass while dense
// multi-megabyte documents fall back to a second scan with bounded memory.
const MAX_CLUSTER_HITS = 65_536;

// A sliding window of the last occurrence of each query term is sufficient
// to find the tightest span covering the most distinct terms. Break ties in
// favor of rarer terms so a repeated header cannot swamp a specific attribute.
function cluster(raw: string, query: string, length: number) {
  const uniqueTerms = significantTerms(words(query)).slice(0, 32);
  if (!uniqueTerms.length) return;
  const termToId = new Map<string, number>();
  for (let i = 0; i < uniqueTerms.length; i++) termToId.set(uniqueTerms[i]!, i);
  const frequency = new Int32Array(uniqueTerms.length);
  let matchedTerms = 0;
  const hitStarts: number[] = [];
  const hitEnds: number[] = [];
  const hitTerms: number[] = [];
  let overflowed = false;
  for (const m of raw.matchAll(word)) {
    const tid = termToId.get(m[0].toLowerCase());
    if (tid === undefined) continue;
    if (frequency[tid]! === 0) matchedTerms++;
    frequency[tid]!++;
    if (!overflowed) {
      if (hitStarts.length < MAX_CLUSTER_HITS) {
        hitStarts.push(m.index);
        hitEnds.push(m.index + m[0].length);
        hitTerms.push(tid);
      } else {
        overflowed = true;
        hitStarts.length = 0;
        hitEnds.length = 0;
        hitTerms.length = 0;
      }
    }
  }
  if (!matchedTerms) return;
  // Keep at most one window of occurrence offsets. A single matched
  // term can still have a dense local cluster far beyond the first mention.
  const events: number[] = [];
  let head = 0;
  const last = new Map<number, number>();
  let best = -1, bestSpan = Infinity, bestCount = 0, start = 0;
  const visit = (tid: number, idx: number, end: number) => {
    while (head < events.length && end - events[head]! > length) head++;
    if (head > 1024 && head > events.length / 2) {
      events.splice(0, head);
      head = 0;
    }
    events.push(idx);
    last.set(tid, idx);
    let left = idx, weight = 0;
    for (const [key, index] of last) {
      if (end - index > length && key !== tid) last.delete(key);
      else {
        weight += 1 + 1 / (matchedTerms * frequency[key]!);
        left = Math.min(left, index);
      }
    }
    const count = events.length - head;
    if (last.size === 1) left = events[head]!;
    const span = end - left;
    const denser = last.size === 1 && count !== bestCount ? count > bestCount : span < bestSpan;
    if (weight > best || (weight === best && denser)) {
      best = weight;
      bestSpan = span;
      bestCount = count;
      start = Math.max(0, Math.min(raw.length - length, left - Math.floor((length - span) / 2)));
    }
  };
  if (!overflowed) {
    for (let i = 0; i < hitStarts.length; i++) visit(hitTerms[i]!, hitStarts[i]!, hitEnds[i]!);
  } else {
    for (const m of raw.matchAll(word)) {
      const tid = termToId.get(m[0].toLowerCase());
      if (tid !== undefined) visit(tid, m.index, m.index + m[0].length);
    }
  }
  return start;
}

export function sourcePassage(raw: string, sourceId: string, opts: PassageOptions) {
  const requested = Math.max(0, Math.min(opts.maxChars ?? 1200, 20_000));
  const match = opts.quote === undefined ? undefined : matchQuoteInSource(raw, opts.quote);
  const centered = !match && opts.query ? cluster(raw, opts.query, requested) : undefined;
  let start = Math.max(0, Math.min(raw.length, centered ?? opts.startOffset ?? 0));
  if (match?.matched) {
    const quoteLength = match.endOffset - match.startOffset;
    const padding = Math.floor((requested - quoteLength) / 2);
    start = quoteLength >= requested
      ? match.startOffset
      : Math.max(0, Math.min(Math.max(0, raw.length - requested), match.startOffset - padding));
  }
  const matched = match?.matched ?? (opts.query ? centered !== undefined : start < raw.length);
  const end = Math.min(raw.length, start + requested);
  const slice = raw.slice(start, end);
  return { start, length: slice.length, matched, passage: fenceUntrustedSource(slice, sourceId) };
}

function verifyQuoteInSource(raw: string, quote: string, startOffset?: number, endOffset?: number) {
  if (startOffset !== undefined && endOffset !== undefined &&
      Number.isInteger(startOffset) && Number.isInteger(endOffset) &&
      startOffset >= 0 && endOffset <= raw.length && startOffset < endOffset) {
    const range = matchQuoteInSource(raw.slice(startOffset, endOffset), quote);
    if (range.matched && range.startOffset === 0 && range.endOffset === endOffset - startOffset)
      return { matched: true, startOffset, endOffset };
  }
  return matchQuoteInSource(raw, quote);
}

export function evidenceContext(raw: string, sourceId: string, quote: string, startOffset?: number, endOffset?: number) {
  const match = verifyQuoteInSource(raw, quote, startOffset, endOffset);
  if (!match.matched) return fenceUntrustedSource(quote, sourceId);
  const from = Math.max(0, match.startOffset - 160);
  const to = Math.min(raw.length, match.endOffset + 160);
  return fenceUntrustedSource(raw.slice(from, to), sourceId);
}
