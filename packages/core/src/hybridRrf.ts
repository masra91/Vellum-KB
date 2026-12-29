import type { EntityRecord, LinkRecord } from './contracts.js';
import { words } from './recall.js';
import type { SearchCandidate } from './search.js';

/** IDs are in best-first order. A document gets at most one vote per list. */
export function reciprocalRankFuse(
  lists: readonly { ids: readonly string[]; weight?: number }[], k = 60,
): { id: string; score: number }[] {
  if (!Number.isFinite(k) || k < 0) throw new RangeError('Invalid RRF constant');
  const scores = new Map<string, { id: string; score: number }>();
  for (const { ids, weight = 1 } of lists) {
    if (!Number.isFinite(weight) || weight < 0) throw new RangeError('Invalid RRF weight');
    if (!weight || !ids.length) continue;
    let rank = 0;
    for (const id of new Set(ids)) {
      const vote = weight / (k + ++rank);
      const entry = scores.get(id);
      if (entry) entry.score += vote;
      else scores.set(id, { id, score: vote });
    }
  }
  return [...scores.values()]
    .sort((a, b) => b.score - a.score || compare(a.id, b.id));
}

const compare = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;

export interface SearchGraph {
  /** Store-enforced partition and link clearance, independent of endpoint labels. */
  visibleLinks: () => Iterable<Pick<LinkRecord, 'fromEntityId' | 'toEntityId' | 'sourceIds' | 'confidence'>>;
  /** Only accepted, readable sources from this same partition. */
  visibleSource: (id: string) => boolean;
}

type Node = Pick<EntityRecord, 'derivedFrom'> & { id?: string };

// Undirected, at most two edges from a resolved query mention. Do not infer
// additional anchors from a neighbor's text. Only the best path votes.
export function neighborhood(graph: SearchGraph, entities: Node[], anchors: Set<string>) {
  const nodes = new Map<string, Node>();
  for (const entity of entities) if (entity.id) nodes.set(entity.id, entity);
  const readable = new Map<string, boolean>();
  function allowed(id: string) {
    if (!readable.has(id)) readable.set(id, graph.visibleSource(id));
    return readable.get(id)!;
  }
  const edges = new Map<string, { to: string; confidence: number; sources: string[] }[]>();
  function add(from: string, to: string, confidence: number, sources: string[]) {
    const list = edges.get(from) ?? [];
    list.push({ to, confidence, sources });
    edges.set(from, list);
  }
  for (const { fromEntityId: a, toEntityId: b, confidence, sourceIds } of graph.visibleLinks()) {
    if (a === b || !nodes.get(a)?.derivedFrom.every(allowed) || !nodes.get(b)?.derivedFrom.every(allowed) ||
        !sourceIds.every(allowed) || !(confidence > 0 && confidence <= 1)) continue;
    add(a, b, confidence, sourceIds);
    add(b, a, confidence, sourceIds);
  }
  const scores = new Map<string, number>();
  function vote(key: string, weight: number) {
    scores.set(key, Math.max(scores.get(key) ?? 0, weight));
  }
  let frontier = new Map([...anchors].map(id => [id, 1]));
  for (let hop = 1; hop <= 2; hop++) {
    const next = new Map<string, number>();
    for (const [id, strength] of frontier) {
      for (const { to, confidence, sources } of edges.get(id) ?? []) {
        if (anchors.has(to)) continue;
        const weight = strength * confidence / hop;
        next.set(to, Math.max(next.get(to) ?? 0, weight));
        for (const source of sources) vote('source:' + source, weight);
      }
    }
    for (const [id, weight] of next) {
      vote('entity:' + id, weight);
      for (const source of nodes.get(id)!.derivedFrom) vote('source:' + source, weight);
    }
    frontier = next;
  }
  return [...scores.keys()].sort((a, b) => scores.get(b)! - scores.get(a)! || compare(a, b));
}

// Dice similarity over boundary-padded character bigrams. Never fuzz codes,
// numbers or short words. Keep the cost per comparison bounded.
function bigrams(word: string) {
  const grams = new Set<string>();
  let prev = ' ';
  for (const letter of word + ' ') {
    grams.add(prev + letter);
    prev = letter;
  }
  return grams;
}
export const fuzzyWord = (word: string) => /^\p{L}{5,48}$/u.test(word);

/** Local IDF over the visible candidate pool. Coverage remains literal FTS
 * coverage. Character similarity can order a lead but cannot verify it. */
export function similar(candidates: SearchCandidate[], terms: string[]) {
  const weights = terms.map(term => {
    let df = 0;
    for (const c of candidates) if (!c.missing.includes(term)) df++;
    return { term, idf: 1 + Math.log((1 + candidates.length) / (1 + df)), grams: fuzzyWord(term) && bigrams(term) };
  });
  const ranked: { item: SearchCandidate; similarity: number }[] = [];
  for (const item of candidates) {
    const { hit, missing, prefix } = item;
    const tokens = new Set(words(hit.title.slice(0, 512) + ' ' + prefix).filter(fuzzyWord));
    const sets = Array.from(tokens, bigrams);
    let similarity = 0, unsupported = 0;
    for (const { term, idf, grams } of weights) {
      if (!missing.includes(term)) {
        similarity += idf;
        continue;
      }
      let best = 0;
      if (grams) for (const other of sets) {
        let overlap = 0;
        for (const gram of grams) if (other.has(gram)) overlap++;
        best = Math.max(best, 2 * overlap / (grams.size + other.size));
      }
      if (best < 0.65) unsupported++;
      similarity += idf * best * 0.8;
    }
    // One typo or a reworded interior modifier. Keep the requested
    // attribute and subject when the missing word is not a near-match.
    if (unsupported && (unsupported > 1 || terms.length - missing.length < 2 ||
        missing.includes(terms[0]!) || missing.includes(terms.at(-1)!))) continue;
    ranked.push({ item, similarity });
  }
  return ranked.sort((a, b) => b.similarity - a.similarity || a.item.hit.rank - b.item.hit.rank ||
    compare(a.item.hit.id, b.item.hit.id) || compare(a.item.hit.kind, b.item.hit.kind)).map(r => r.item);
}
