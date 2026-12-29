import type { EntityLookup, EntityRecord, PassageOptions, SourceRecord, SourceTiming } from './contracts.js';
import { isAtMostAsRestrictiveAs } from './sensitivity.js';
import { fenceUntrustedSource } from './untrustedSource.js';
import { verifyQuoteInSource } from './validators.js';

// Date.parse alone accepts non-ISO values and rolls impossible days
// into the next month. Keep store calls as strict as the wire schemas.
export function isoTime(value: string) {
  const date = value.slice(0, 10);
  const ms = Date.parse(value);
  if (!/^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/i.test(value) ||
      !Number.isFinite(ms) || !new Date(date).toISOString().startsWith(date))
    throw new Error('Invalid ISO timestamp');
  return ms;
}

export function sourceTiming(
  input: SourceTiming, sensitivity: string, reference: (id: string) => SourceRecord | undefined,
): SourceTiming {
  const { effectiveAt, supersedesSourceId, supersededBySourceId } = input;
  if (effectiveAt !== undefined) isoTime(effectiveAt);
  for (const id of [supersedesSourceId, supersededBySourceId]) {
    if (id === undefined) continue;
    const other = reference(id);
    if (!other || other.status !== 'accepted' || !isAtMostAsRestrictiveAs(other.sensitivity, sensitivity))
      throw new Error('Invalid or restricted source reference');
  }
  return { effectiveAt, supersedesSourceId, supersededBySourceId };
}

export function entityCandidates(visible: Iterable<EntityRecord>, input: string) {
  const needle = input.trim().toLowerCase();
  const candidates: NonNullable<EntityLookup['candidates']> = [];
  if (!needle) return candidates;
  for (const entity of visible) {
    const name = entity.name.toLowerCase();
    const aliases = entity.aliases.map(a => a.toLowerCase());
    if (entity.id === input) candidates.push({ entity, matchType: 'id', score: 1 });
    else if (name === needle) candidates.push({ entity, matchType: 'exact_name', score: 0.95 });
    else if (aliases.includes(needle)) candidates.push({ entity, matchType: 'alias', score: 0.85 });
    else if ([name, ...aliases].some(n => n.includes(needle))) candidates.push({ entity, matchType: 'partial', score: 0.5 });
  }
  return candidates.sort((a, b) => b.score - a.score || a.entity.id.localeCompare(b.entity.id));
}

const word = /[\p{L}\p{N}\p{Co}]+/gu;
const stop = new Set('a an the and or of for in on to at by with from is are was were what which who where when how'.split(' '));
export function words(text: string): string[] {
  return text.toLowerCase().match(word) ?? [];
}
export function significantTerms(text: string) {
  const all = [...new Set(words(text))];
  const terms = all.filter(t => !stop.has(t));
  return terms.length ? terms : all;
}

// A sliding window of the last occurrence of each query term is sufficient
// to find the tightest span covering the most distinct terms. Break ties in
// favor of rarer terms so a repeated header cannot swamp a specific attribute.
function cluster(raw: string, query: string, length: number) {
  const queryTerms = new Set(significantTerms(query).slice(0, 32));
  const frequency = new Map<string, number>();
  for (const m of raw.matchAll(word)) {
    const term = m[0].toLowerCase();
    if (queryTerms.has(term)) frequency.set(term, (frequency.get(term) ?? 0) + 1);
  }
  if (!frequency.size) return;
  // Keep at most one window of occurrence offsets. A single matched
  // term can still have a dense local cluster far beyond the first mention.
  const events: number[] = [];
  let head = 0;
  const last = new Map<string, number>();
  let best = -1, bestSpan = Infinity, bestCount = 0, start = 0;
  for (const m of raw.matchAll(word)) {
    const term = m[0].toLowerCase();
    if (!frequency.has(term)) continue;
    const end = m.index + m[0].length;
    while (head < events.length && end - events[head]! > length) head++;
    if (head > 1024 && head > events.length / 2) {
      events.splice(0, head);
      head = 0;
    }
    events.push(m.index);
    last.set(term, m.index);
    let left = m.index, weight = 0;
    for (const [key, index] of last) {
      if (end - index > length && key !== term) last.delete(key);
      else {
        weight += 1 + 1 / (frequency.size * frequency.get(key)!);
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
  }
  return start;
}

export function sourcePassage(raw: string, sourceId: string, opts: PassageOptions) {
  const length = Math.max(0, Math.min(opts.maxChars ?? 1200, 20_000));
  const match = opts.quote === undefined ? undefined : verifyQuoteInSource(raw, opts.quote);
  const centered = !match && opts.query ? cluster(raw, opts.query, length) : undefined;
  let start = Math.max(0, centered ?? opts.startOffset ?? 0);
  if (match?.matched) {
    const quoteLength = match.endOffset - match.startOffset;
    const padding = Math.max(0, Math.floor((length - quoteLength) / 2));
    start = Math.max(0, Math.min(raw.length - length, match.startOffset - padding));
  }
  const matched = match?.matched ?? (opts.query ? centered !== undefined : start < raw.length);
  return { start, length, matched, passage: fenceUntrustedSource(raw.slice(start, start + length), sourceId) };
}

export function evidenceContext(raw: string, sourceId: string, quote: string) {
  const match = verifyQuoteInSource(raw, quote);
  const context = match.matched ? raw.slice(Math.max(0, match.startOffset - 160), match.endOffset + 160) : quote;
  return fenceUntrustedSource(context, sourceId);
}
