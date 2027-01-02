import { performance } from 'node:perf_hooks';
import { describe, expect, test } from 'vitest';
import type { EntityRecord, WorkItem } from './contracts.js';
import { activeEntities, entityCandidates, words } from './recall.js';
import { inspectEntityCreations } from './storeRecords.js';
import { workerContext } from './workerContext.js';

function makeEntity(id: string, name: string, aliases: string[] = []): EntityRecord {
  return {
    tenantId: 't',
    spaceId: 's',
    id,
    name,
    kind: 'concept',
    aliases,
    tags: [],
    summary: '',
    reviewState: 'unreviewed',
    version: 1,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    derivedFrom: ['src-1'],
  };
}

function makeWorkItem(inputRefs: string[]): WorkItem {
  return {
    tenantId: 't',
    spaceId: 's',
    id: 'wrk-1',
    type: 'extract_source',
    status: 'leased',
    priority: 1,
    inputRefs,
    dependsOn: [],
    payload: {},
    attempt: 1,
    maxAttempts: 3,
    baseSequence: 1,
    availableAt: '2026-01-01T00:00:00.000Z',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    errors: [],
    etag: 'etag-1',
  };
}

// Reference implementation matching the original mentions() semantics exactly.
const unspaced = /[\p{sc=Han}\p{sc=Hiragana}\p{sc=Katakana}\p{sc=Hangul}\p{sc=Thai}]/u;
const tokens = (text: string) => words(text.normalize('NFKC'));

function naiveMentions(texts: readonly string[], entities: readonly EntityRecord[]) {
  const found = new Map<string, number>();
  const count = (id: string) => found.set(id, (found.get(id) ?? 0) + 1);
  const byFirstWord = new Map<string, Array<{ term: string[]; id: string }>>();
  const substrings: Array<{ term: string; id: string }> = [];
  for (const { id, name, aliases = [] } of entities) {
    const seen = new Set<string>();
    for (const label of [name, ...aliases]) {
      const term = tokens(label);
      const key = term.join(' ');
      const word = unspaced.test(key) && !/\p{M}/u.test(label.normalize('NFKC'));
      if (!key || (key.length < 2 && !word) || seen.has(key)) continue;
      seen.add(key);
      if (unspaced.test(key)) substrings.push({ term: key, id });
      else {
        let list = byFirstWord.get(term[0]!);
        if (!list) byFirstWord.set(term[0]!, list = []);
        list.push({ term, id });
      }
    }
  }
  for (const text of texts) {
    const body = tokens(text);
    for (let i = 0; i < body.length; i++) {
      for (const { term, id } of byFirstWord.get(body[i]!) ?? [])
        if (term.every((word, n) => body[i + n] === word)) count(id);
    }
    if (!substrings.length) continue;
    const joined = body.join(' ');
    for (const { term, id } of substrings) if (joined.includes(term)) count(id);
  }
  return found;
}

function lcg(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(1664525, state) + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

describe('workerContext Aho-Corasick mentions equivalence & linear performance', () => {
  test('matches naive mention ranking across randomized overlapping spaced and unspaced entities', () => {
    const rand = lcg(0x5eed1234);
    const spacedVocab = ['alpha', 'beta', 'gamma', 'delta', 'bay', 'ferry', 'harbor', 'c', 'x', 'north', 'south'];
    const cjkVocab = ['東', '京', '都', '港', '湾', '船', '北', '南', '서울', 'ไทย'];

    for (let round = 0; round < 120; round++) {
      const entityCount = 3 + Math.floor(rand() * 14);
      const entities: EntityRecord[] = [];
      for (let e = 0; e < entityCount; e++) {
        const useCjk = rand() < 0.35;
        const makeLabel = () => {
          if (useCjk) {
            const len = 1 + Math.floor(rand() * 3);
            let out = '';
            for (let k = 0; k < len; k++) out += cjkVocab[Math.floor(rand() * cjkVocab.length)]!;
            return out;
          }
          const len = 1 + Math.floor(rand() * 3);
          const parts: string[] = [];
          for (let k = 0; k < len; k++) parts.push(spacedVocab[Math.floor(rand() * spacedVocab.length)]!);
          return parts.join(' ');
        };
        const aliasCount = Math.floor(rand() * 4);
        const aliases = Array.from({ length: aliasCount }, makeLabel);
        entities.push(makeEntity(`ent-${String(e).padStart(2, '0')}`, makeLabel(), aliases));
      }

      const textCount = 1 + Math.floor(rand() * 3);
      const texts: string[] = [];
      for (let t = 0; t < textCount; t++) {
        const tokCount = 5 + Math.floor(rand() * 25);
        const pieces: string[] = [];
        for (let k = 0; k < tokCount; k++) {
          if (rand() < 0.35) {
            const len = 1 + Math.floor(rand() * 3);
            let s = '';
            for (let j = 0; j < len; j++) s += cjkVocab[Math.floor(rand() * cjkVocab.length)]!;
            pieces.push(s);
          } else {
            pieces.push(spacedVocab[Math.floor(rand() * spacedVocab.length)]!);
          }
        }
        texts.push(pieces.join(' '));
      }

      const byText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
      const expectedCounts = naiveMentions(texts, entities);
      const expectedIds = entities
        .filter((e) => expectedCounts.has(e.id))
        .sort((a, b) =>
          (expectedCounts.get(b.id) ?? 0) - (expectedCounts.get(a.id) ?? 0)
          || byText(a.name, b.name)
          || byText(a.id, b.id))
        .map((e) => e.id);

      const ctx = workerContext(makeWorkItem(['src-1']), texts, {
        entities,
        claims: [],
        links: [],
        reviews: [],
        directives: [],
      });
      expect(ctx.matchedEntities.map((e) => e.id)).toEqual(expectedIds);
    }
  });

  test('does not match phrases across separate source text boundaries', () => {
    const entities = [
      makeEntity('ent-bridge', 'alpha beta'),
      makeEntity('ent-cjk', '東京都'),
    ];
    const ctx = workerContext(makeWorkItem(['src-1', 'src-2']), ['alpha', 'beta', '東京', '都'], {
      entities,
      claims: [],
      links: [],
      reviews: [],
      directives: [],
    });
    expect(ctx.matchedEntities).toEqual([]);
  });

  test('stays linear on adversarial shared-prefix multi-word aliases and dense CJK labels', () => {
    const prefixAliases = Array.from({ length: 200 }, (_, i) =>
      `${'alpha '.repeat(19)}tail${i}`,
    );
    const spacedEntities = [
      makeEntity('ent-hit', 'harbor', ['alpha beta']),
      ...prefixAliases.map((alias, i) => makeEntity(`ent-p-${i}`, `Group ${i}`, [alias])),
    ];
    const longSpacedText = `${'alpha '.repeat(120_000)}alpha beta`;

    const t0 = performance.now();
    const spacedCtx = workerContext(makeWorkItem(['src-1']), [longSpacedText], {
      entities: spacedEntities,
      claims: [],
      links: [],
      reviews: [],
      directives: [],
    });
    const spacedMs = performance.now() - t0;
    expect(spacedCtx.matchedEntities.map((e) => e.id)).toEqual(['ent-hit']);
    expect(spacedMs).toBeLessThan(1_000);

    const cjkEntities = Array.from({ length: 200 }, (_, i) =>
      makeEntity(`ent-cjk-${i}`, `${'東京'.repeat(6)}${String.fromCharCode(0x4e00 + i)}`),
    );
    cjkEntities.push(makeEntity('ent-cjk-hit', '港湾施設'));
    const longCjkText = `${'東京'.repeat(40_000)}港湾施設`;

    const t1 = performance.now();
    const cjkCtx = workerContext(makeWorkItem(['src-1']), [longCjkText], {
      entities: cjkEntities,
      claims: [],
      links: [],
      reviews: [],
      directives: [],
    });
    const cjkMs = performance.now() - t1;
    expect(cjkCtx.matchedEntities.map((e) => e.id)).toEqual(['ent-cjk-hit']);
    expect(cjkMs).toBeLessThan(1_000);
  });
});

describe('inspectEntityCreations indexed equivalence & performance', () => {
  test('matches entityCandidates exact-name/alias scoring, ordering, and intra-batch collisions', () => {
    const existing: EntityRecord[] = [
      makeEntity('ent-a', 'Café Pier', ['Old Dock', 'Pier 1']),
      makeEntity('ent-b', 'Pier 1', ['Cafe   Pier']),
      makeEntity('ent-c', 'Harbor Gate', ['harbor gate', 'North Entry']),
      { ...makeEntity('ent-merged', 'Café Pier', ['Legacy']), mergedIntoEntityId: 'ent-a' },
    ];
    const writes = [
      {
        id: 'new-1',
        proposedIndex: 0,
        entity: { name: 'Cafe Pier', kind: 'place', aliases: ['Pier 1'], derivedFrom: ['src-1'] },
      },
      {
        id: 'new-2',
        proposedIndex: 1,
        entity: { name: 'Fresh Tower', kind: 'place', aliases: ['North Entry'], derivedFrom: ['src-1'] },
      },
      {
        id: 'new-3',
        proposedIndex: 2,
        entity: { name: 'Fresh Tower', kind: 'place', aliases: [], derivedFrom: ['src-1'] },
      },
      {
        id: 'new-4',
        proposedIndex: 3,
        entity: { name: 'Unique Beacon', kind: 'place', aliases: ['   '], derivedFrom: ['src-1'] },
      },
    ];

    const result = inspectEntityCreations(writes, () => existing, []);

    // Compute exact reference via entityCandidates
    const visible = new Map(
      activeEntities(existing).map(({ id, name, kind, aliases, summary }) => [
        id,
        { id, name, kind, aliases, summary } as Pick<EntityRecord, 'id' | 'name' | 'kind' | 'aliases' | 'summary'> & { proposedIndex?: number },
      ]),
    );
    writes.forEach(({ entity, id, proposedIndex }) => {
      visible.set(id, {
        id,
        name: entity.name,
        kind: entity.kind,
        aliases: entity.aliases ?? [],
        summary: '',
        proposedIndex,
      });
    });
    const expectedMatches = writes.flatMap(({ entity: { name, kind, aliases = [] }, id }) => {
      const candidates = entityCandidates(visible.values(), [name, ...aliases])
        .filter((m) => m.entity.id !== id)
        .map((m) => m.entity);
      return candidates.length ? [{ proposedName: name, proposedKind: kind, candidates }] : [];
    });

    expect(result.matches).toEqual(expectedMatches);
    expect(result.matchedIndexes).toEqual([0, 1, 2]);
  });

  test('scales linearly for 50 new entities against 5,000 existing entities', () => {
    const existing = Array.from({ length: 5_000 }, (_, i) =>
      makeEntity(`ent-${i}`, `Entity Name ${i}`, [`Alias A ${i}`, `Alias B ${i}`, `Code-${i}`]),
    );
    const writes = Array.from({ length: 50 }, (_, i) => ({
      id: `new-${i}`,
      proposedIndex: i,
      entity: {
        name: i === 25 ? 'Entity Name 4999' : `Brand New Entity ${i}`,
        kind: 'concept',
        aliases: i === 10 ? ['Alias B 2500'] : [`New Alias ${i}`],
        derivedFrom: ['src-1'],
      },
    }));

    const t0 = performance.now();
    const res = inspectEntityCreations(writes, () => existing, []);
    const elapsedMs = performance.now() - t0;

    expect(res.matchedIndexes).toEqual([10, 25]);
    expect(res.matches[0]!.candidates.map((c) => c.id)).toEqual(['ent-2500']);
    expect(res.matches[1]!.candidates.map((c) => c.id)).toEqual(['ent-4999']);
    expect(elapsedMs).toBeLessThan(1_000);
  });
});
