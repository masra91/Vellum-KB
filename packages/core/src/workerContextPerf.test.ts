import { performance } from 'node:perf_hooks';
import { describe, expect, test } from 'vitest';
import { browsePage } from './browse.js';
import { previewCommit } from './commitPreview.js';
import type { ClaimRecord, EntityRecord, LinkRecord, PrincipalContext, SourceRecord, SpaceRecord, WorkItem } from './contracts.js';
import { clipLabel, composeEntityPage, jsonBytes } from './entityPage.js';
import { readEntityPage } from './readEntityPage.js';
import { activeEntities, entityCandidates, sourcePassage, words } from './recall.js';
import { inspectEntityCreations, restatedClaim, restatedClaimMatcher, restatedLink, restatedLinkMatcher } from './storeRecords.js';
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

describe('readEntityPage memoization & restated fact matcher equivalence', () => {
  test('memoizes activeEntity lookups across hundreds of claims and links on merged chains', () => {
    const survivor = makeEntity('ent-survivor', 'Kestrel Ferry');
    const mid = { ...makeEntity('ent-mid', 'Kestrel Old'), mergedIntoEntityId: 'ent-survivor' };
    const leaf = { ...makeEntity('ent-leaf', 'Kestrel Legacy'), mergedIntoEntityId: 'ent-mid' };
    const peer = makeEntity('ent-peer', 'Marrow Dock');
    const entityMap = new Map([survivor, mid, leaf, peer].map((e) => [e.id, e]));
    const source: SourceRecord = {
      tenantId: 't', spaceId: 's', id: 'src-1', title: 'Logbook', kind: 'note', origin: 'direct',
      status: 'accepted', authoredByAgent: false, addedBy: 'owner', connectionId: 'c1',
      contentHash: 'h1', byteLength: 100, blobRef: 'b1', preview: 'p', createdAt: '2026-01-01T00:00:00.000Z',
    };
    const claims: ClaimRecord[] = Array.from({ length: 200 }, (_, i) => ({
      tenantId: 't', spaceId: 's', id: `clm-${i}`,
      subjectEntityId: i % 3 === 0 ? 'ent-leaf' : i % 3 === 1 ? 'ent-mid' : 'ent-survivor',
      statement: `Fact ${i}`, status: 'confirmed', reviewState: 'reviewed',
      quotes: [{ sourceId: 'src-1', quote: `quote ${i}` }],
      relatedEntityIds: [], derivedFrom: ['src-1'], workItemId: 'w1', createdByConnection: 'c1',
      createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
    }));
    const links: LinkRecord[] = Array.from({ length: 200 }, (_, i) => ({
      tenantId: 't', spaceId: 's', id: `lnk-${i}`,
      fromEntityId: i % 2 === 0 ? 'ent-leaf' : 'ent-peer',
      toEntityId: i % 2 === 0 ? 'ent-peer' : 'ent-mid',
      relation: 'serves', reason: `r-${i}`, sourceIds: ['src-1'], reviewState: 'reviewed',
      createdAt: '2026-01-01T00:00:00.000Z',
    }));

    const calls = new Map<string, number>();
    const principal: PrincipalContext = {
      tenantId: 't', principalId: 'owner', connectionId: 'c1', displayName: 'Owner',
      authMethod: 'session', scopes: ['admin'], allowedSpaces: ['*'],
    };
    const page = readEntityPage(principal, { entityId: 'ent-leaf' }, {
      ownerId: 'owner',
      entities: entityMap.values(),
      claims,
      links,
      directives: [],
      reviews: [],
      entity: (id) => {
        calls.set(id, (calls.get(id) ?? 0) + 1);
        return entityMap.get(id);
      },
      claim: () => undefined,
      isSource: () => false,
      source: (id) => (id === 'src-1' ? source : undefined),
    });

    expect(page.status).toBe('found');
    if (page.status === 'found') {
      expect(page.entity.id).toBe('ent-survivor');
      expect(page.resolvedFromEntityId).toBe('ent-leaf');
    }
    // Each entity ID in the chain should only be resolved once (plus 1 hop when traversing parent), never 400+ times.
    const totalLookups = [...calls.values()].reduce((a, b) => a + b, 0);
    expect(totalLookups).toBeLessThanOrEqual(10);
  });

  test('restatedClaimMatcher and restatedLinkMatcher match linear helpers identically and scale linearly', () => {
    const keptClaims: ClaimRecord[] = Array.from({ length: 1_500 }, (_, i) => ({
      tenantId: 't', spaceId: 's', id: `clm-${i}`,
      subjectEntityId: `ent-${i % 100}`,
      statement: `  Statement   number   ${i}  `,
      status: i % 2 === 0 ? 'confirmed' : 'tentative',
      reviewState: 'reviewed',
      quotes: [{ sourceId: 'src-a', quote: 'q' }, { sourceId: 'src-b', quote: 'q2' }],
      relatedEntityIds: [],
      contradictsClaimIds: i % 5 === 0 ? ['clm-old-1', 'clm-old-2'] : undefined,
      derivedFrom: ['src-a', 'src-b'],
      workItemId: 'w1', createdByConnection: 'c1',
      createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
    }));
    const keptLinks: LinkRecord[] = Array.from({ length: 1_500 }, (_, i) => ({
      tenantId: 't', spaceId: 's', id: `lnk-${i}`,
      fromEntityId: `ent-${i % 100}`, toEntityId: `ent-${(i + 1) % 100}`,
      relation: `  connects   to ${i} `, reason: 'r',
      sourceIds: ['src-a', 'src-b'], reviewState: 'reviewed',
      createdAt: '2026-01-01T00:00:00.000Z',
    }));

    const probeClaims = [
      { subjectEntityId: 'ent-0', statement: 'Statement number 0', status: 'confirmed' as const, quotes: [{ sourceId: 'src-a', quote: 'q' }], contradictsClaimIds: ['clm-old-1'] },
      { subjectEntityId: 'ent-0', statement: 'Statement number 0', status: 'confirmed' as const, quotes: [{ sourceId: 'src-c', quote: 'q' }] },
      { subjectEntityId: 'ent-0', statement: 'Statement number 0', status: 'confirmed' as const, quotes: [{ sourceId: 'src-a', quote: 'q' }], contradictsClaimIds: ['clm-missing'] },
      { subjectEntityId: 'ent-99', statement: 'Statement number 1499', status: 'tentative' as const, quotes: [{ sourceId: 'src-b', quote: 'q' }] },
    ];
    const probeLinks = [
      { fromEntityId: 'ent-0', toEntityId: 'ent-1', relation: 'connects to 0', reason: 'new', sourceIds: ['src-a'] },
      { fromEntityId: 'ent-0', toEntityId: 'ent-1', relation: 'connects to 0', reason: 'new', sourceIds: ['src-z'] },
      { fromEntityId: 'ent-99', toEntityId: 'ent-0', relation: 'connects to 1499', reason: 'new', sourceIds: ['src-b'] },
    ];

    const matchClaim = restatedClaimMatcher(keptClaims);
    const matchLink = restatedLinkMatcher(keptLinks);
    for (const input of probeClaims) {
      expect(matchClaim(input)?.id).toBe(restatedClaim(input, keptClaims)?.id);
    }
    for (const input of probeLinks) {
      expect(matchLink(input)?.id).toBe(restatedLink(input, keptLinks)?.id);
    }
    expect(restatedClaimMatcher([])(probeClaims[0]!)).toBeUndefined();
    expect(restatedLinkMatcher([])(probeLinks[0]!)).toBeUndefined();

    const t0 = performance.now();
    for (let i = 0; i < 200; i++) {
      matchClaim(probeClaims[i % probeClaims.length]!);
      matchLink(probeLinks[i % probeLinks.length]!);
    }
    expect(performance.now() - t0).toBeLessThan(250);
  });
});

describe('browsePage top-K heap & sourcePassage single-pass clustering', () => {
  const principal: PrincipalContext = {
    tenantId: 't', principalId: 'owner', connectionId: 'c1', displayName: 'Owner',
    authMethod: 'session', scopes: ['admin'], allowedSpaces: ['*'],
  };

  test('walks every page identically to full sort across tie-breaks, limits, filters, and 10k rows', () => {
    const rand = lcg(0x1234abcd);
    const sources: SourceRecord[] = Array.from({ length: 300 }, (_, i) => ({
      tenantId: 't', spaceId: 's',
      id: `src-${String(i).padStart(4, '0')}`,
      title: `Source ${i}`,
      kind: i % 3 === 0 ? 'article' : 'note',
      origin: 'direct',
      status: i % 5 === 0 ? 'pending_review' : 'accepted',
      authoredByAgent: false, addedBy: 'owner', connectionId: 'c1',
      contentHash: `h-${i}`, byteLength: 10, blobRef: `b-${i}`, preview: 'p',
      // Intentionally include repeated timestamps to exercise (createdAt, id) tie-breaking.
      createdAt: `2026-01-${String(1 + (i % 15)).padStart(2, '0')}T00:00:00.000Z`,
    }));
    // Deterministic Fisher-Yates shuffle
    for (let i = sources.length - 1; i > 0; i--) {
      const j = Math.floor(rand() * (i + 1));
      const tmp = sources[i]!;
      sources[i] = sources[j]!;
      sources[j] = tmp;
    }

    const expectedOrder = sources
      .filter((s) => s.kind === 'note' && s.status === 'accepted')
      .sort((a, b) => (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
      .map((s) => s.id);

    for (const limit of [1, 7, 25, 50]) {
      const walked: string[] = [];
      let cursor: string | undefined;
      while (true) {
        const page = browsePage(principal, 's', {
          target: 'sources', kind: 'note', status: 'accepted', limit, cursor,
        }, { sources, entities: [], claims: [] });
        expect(page.totalCount).toBe(expectedOrder.length);
        walked.push(...page.items.map((item) => item.id));
        if (!page.hasMore) {
          expect(page.nextCursor).toBeUndefined();
          break;
        }
        expect(page.nextCursor).toBeTruthy();
        cursor = page.nextCursor;
      }
      expect(walked).toEqual(expectedOrder);
    }

    // 10,000 shuffled sources, page 1 (limit 25)
    const tenK: SourceRecord[] = Array.from({ length: 10_000 }, (_, i) => ({
      tenantId: 't', spaceId: 's',
      id: `s-${String(9_999 - i).padStart(5, '0')}`,
      title: `Doc ${i}`, kind: 'note', origin: 'direct', status: 'accepted',
      authoredByAgent: false, addedBy: 'owner', connectionId: 'c1',
      contentHash: 'h', byteLength: 10, blobRef: 'b', preview: 'p',
      createdAt: new Date(Date.UTC(2026, 0, 1) + (9_999 - i) * 1000).toISOString(),
    }));
    const t0 = performance.now();
    const page1 = browsePage(principal, 's', { target: 'sources', limit: 25 }, { sources: tenK, entities: [], claims: [] });
    expect(performance.now() - t0).toBeLessThan(250);
    expect(page1.items).toHaveLength(25);
    expect(page1.totalCount).toBe(10_000);
    expect(page1.hasMore).toBe(true);
    expect(page1.items[0]!.id).toBe('s-00000');
    expect(page1.items[24]!.id).toBe('s-00024');
  });

  test('sourcePassage finds tightest cluster in both buffered single-pass and >65536-hit fallback modes', () => {
    // 1. Normal buffered single-pass mode: rare term + tight multi-term cluster far from start
    const filler = 'harbor vessel logbook entry '.repeat(2_000);
    const body = `${filler}kestrel\n${filler}kestrel battery thruster\n${filler}`;
    const res = sourcePassage(body, 'src-1', { query: 'kestrel battery thruster', maxChars: 200 });
    expect(res.matched).toBe(true);
    expect(res.passage).toContain('kestrel battery thruster');

    // 2. Stopwords-only / missing-term edge cases
    const missing = sourcePassage(body, 'src-1', { query: 'nonexistentterm', maxChars: 200 });
    expect(missing.matched).toBe(false);
    const stopRes = sourcePassage('the alpha and the beta', 'src-1', { query: 'and', maxChars: 100 });
    expect(stopRes.matched).toBe(true);

    // 3. Overflow fallback mode (>65,536 hits): still locates the multi-term cluster near the tail
    const dense = `${'alpha '.repeat(66_000)}alpha beta gamma${' alpha'.repeat(200)}`;
    const overflowRes = sourcePassage(dense, 'src-2', { query: 'alpha beta gamma', maxChars: 200 });
    expect(overflowRes.matched).toBe(true);
    expect(overflowRes.passage).toContain('alpha beta gamma');

    // 4. Exact 65,536 (buffered) vs 65,537 (overflow) boundary equivalence
    const atCap = `${'alpha '.repeat(65_534)}alpha beta`;
    const overCap = `${'alpha '.repeat(65_535)}alpha beta`;
    const resAtCap = sourcePassage(atCap, 'src-3', { query: 'alpha beta', maxChars: 120 });
    const resOverCap = sourcePassage(overCap, 'src-3', { query: 'alpha beta', maxChars: 120 });
    expect(resAtCap.matched).toBe(true);
    expect(resOverCap.matched).toBe(true);
    expect(resAtCap.passage).toContain('alpha beta');
    expect(resOverCap.passage).toContain('alpha beta');
  });

  test('browsePage handles byte-budget truncation and entity merge skipping identically', () => {
    const entities: EntityRecord[] = [
      { ...makeEntity('ent-merged', 'Merged Away', []), mergedIntoEntityId: 'ent-00' },
      ...Array.from({ length: 45 }, (_, i) => ({
        ...makeEntity(
          `ent-${String(i).padStart(2, '0')}`,
          `Entity ${'A'.repeat(180)} ${i}`,
          Array.from({ length: 10 }, (_, j) => `Alias-${i}-${j}-${'x'.repeat(65)}`),
        ),
        createdAt: new Date(Date.UTC(2026, 0, 1) + i * 1000).toISOString(),
      })),
    ];
    const page1 = browsePage(principal, 's', { target: 'entities', limit: 50 }, {
      sources: [], entities, claims: [],
    });
    expect(page1.totalCount).toBe(45);
    expect(page1.items.length).toBeGreaterThan(0);
    expect(page1.items.length).toBeLessThan(45);
    expect(page1.hasMore).toBe(true);
    expect(page1.nextCursor).toBeTruthy();
    expect(page1.items.some((item) => item.id === 'ent-merged')).toBe(false);

    const walked = [...page1.items.map((item) => item.id)];
    let cursor = page1.nextCursor;
    while (cursor) {
      const next = browsePage(principal, 's', { target: 'entities', limit: 50, cursor }, {
        sources: [], entities, claims: [],
      });
      walked.push(...next.items.map((item) => item.id));
      cursor = next.nextCursor;
      if (!next.hasMore) expect(cursor).toBeUndefined();
    }
    expect(walked).toEqual(Array.from({ length: 45 }, (_, i) => `ent-${String(i).padStart(2, '0')}`));
  });
});

describe('entityPage clipLabel/composition, readEntityPage cycle/missing cache, restated collisions, and previewCommit link lookup', () => {
  test('clipLabel matches exact JSON UTF-8 byte counting across all 65,536 BMP code units and astral characters', () => {
    const refClip = (value: string, bytes: number) => {
      if (jsonBytes(value) <= bytes) return value;
      let left = bytes - jsonBytes('…');
      let end = 0;
      for (const point of value) {
        left -= jsonBytes(point) - 2;
        if (left < 0) break;
        end += point.length;
      }
      return value.slice(0, end) + '…';
    };

    // Exhaustively verify every BMP code unit (controls, escapes, quotes, backslashes, ASCII, UTF-8 2/3-byte, lone surrogates)
    for (let cp = 0; cp <= 0xffff; cp++) {
      const s = String.fromCharCode(cp) + 'Z';
      for (const budget of [0, 2, 5, 6, 7, 8, 9, 10]) {
        expect(clipLabel(s, budget)).toBe(refClip(s, budget));
      }
    }

    // Mixed strings with astral emoji, CJK, controls, quotes, backslashes, lone surrogates, and empty string
    const samples = [
      '',
      'abcdef',
      'a"b\\c\nd\te\u0000f\u000bg\u001fh',
      '🚀🌊⚓️東京 café \ud800 lone \udfff end',
      'x'.repeat(200),
    ];
    for (const sample of samples) {
      for (const budget of [0, 1, 2, 5, 6, 7, 8, 12, 16, 25, 40, 100]) {
        expect(clipLabel(sample, budget)).toBe(refClip(sample, budget));
      }
    }
  });

  test('composeEntityPage memoizes source attribution and orders dense facts cleanly', () => {
    const entity = makeEntity('ent-1', 'Kestrel Ferry');
    const peer = makeEntity('ent-2', 'Marrow Dock');
    const sources = new Map<string, SourceRecord>([
      ['src-1', {
        tenantId: 't', spaceId: 's', id: 'src-1', title: 'Logbook', kind: 'note', origin: 'direct',
        status: 'accepted', authoredByAgent: false, addedBy: 'owner', connectionId: 'c1',
        contentHash: 'h1', byteLength: 100, blobRef: 'b1', preview: 'p', createdAt: '2026-01-01T00:00:00.000Z',
      }],
      ['src-2', {
        tenantId: 't', spaceId: 's', id: 'src-2', title: 'Report', kind: 'document', origin: 'upload',
        status: 'accepted', authoredByAgent: false, addedBy: 'owner', connectionId: 'c1',
        contentHash: 'h2', byteLength: 200, blobRef: 'b2', preview: 'p', createdAt: '2026-02-01T00:00:00.000Z',
      }],
    ]);
    let sourceCalls = 0;
    const claims: ClaimRecord[] = Array.from({ length: 500 }, (_, i) => ({
      tenantId: 't', spaceId: 's', id: `clm-${String(i).padStart(4, '0')}`,
      subjectEntityId: 'ent-1',
      statement: `Fact ${i}`, status: 'confirmed', reviewState: i % 2 === 0 ? 'reviewed' : 'unreviewed',
      quotes: [
        { sourceId: 'src-1', quote: `q1-${i}` },
        { sourceId: 'src-2', quote: `q2-${i}` },
      ],
      relatedEntityIds: [], derivedFrom: ['src-1', 'src-2'], workItemId: 'w1', createdByConnection: 'c1',
      createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
    }));
    const links: LinkRecord[] = Array.from({ length: 50 }, (_, i) => ({
      tenantId: 't', spaceId: 's', id: `lnk-${i}`,
      fromEntityId: 'ent-1', toEntityId: 'ent-2',
      relation: 'docks_at', reason: 'r', sourceIds: ['src-1'], reviewState: 'reviewed',
      createdAt: '2026-01-01T00:00:00.000Z',
    }));

    const page = composeEntityPage(entity, {
      ownerId: 'owner',
      claims,
      links,
      directives: [],
      reviews: [],
      entity: (id) => (id === 'ent-1' ? entity : id === 'ent-2' ? peer : undefined),
      source: (id) => {
        sourceCalls++;
        return sources.get(id);
      },
    });

    expect(page.facts.length).toBeGreaterThan(0);
    expect(page.facts[0]!.date).toBe('2026-02-01T00:00:00.000Z');
    expect(page.facts[0]!.reviewState).toBe('reviewed');
    // Only 2 distinct (sourceId, version) keys across 1,050 quote/link lookups
    expect(sourceCalls).toBe(2);
  });

  test('readEntityPage caches missing and cyclic merged entity lookups without repeated scans', () => {
    const survivor = makeEntity('ent-ok', 'Harbor');
    const cycA = { ...makeEntity('ent-cyc-a', 'Cycle A'), mergedIntoEntityId: 'ent-cyc-b' };
    const cycB = { ...makeEntity('ent-cyc-b', 'Cycle B'), mergedIntoEntityId: 'ent-cyc-a' };
    const map = new Map([survivor, cycA, cycB].map((e) => [e.id, e]));
    const calls = new Map<string, number>();
    const principal: PrincipalContext = {
      tenantId: 't', principalId: 'owner', connectionId: 'c1', displayName: 'Owner',
      authMethod: 'session', scopes: ['admin'], allowedSpaces: ['*'],
    };
    const claims: ClaimRecord[] = Array.from({ length: 40 }, (_, i) => ({
      tenantId: 't', spaceId: 's', id: `clm-${i}`,
      subjectEntityId: i % 2 === 0 ? 'ent-missing' : 'ent-cyc-a',
      statement: `S${i}`, status: 'confirmed', reviewState: 'reviewed',
      quotes: [{ sourceId: 'src-1', quote: 'q' }],
      relatedEntityIds: [], derivedFrom: ['src-1'], workItemId: 'w1', createdByConnection: 'c1',
      createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
    }));
    const res = readEntityPage(principal, { entityId: 'ent-ok' }, {
      ownerId: 'owner',
      entities: map.values(),
      claims,
      links: [],
      directives: [],
      reviews: [],
      entity: (id) => {
        calls.set(id, (calls.get(id) ?? 0) + 1);
        return map.get(id);
      },
      claim: () => undefined,
      isSource: () => false,
      source: () => undefined,
    });
    expect(res.status).toBe('found');
    // Both missing and cyclic entity IDs are cached on first miss instead of re-queried 20 times each
    expect(calls.get('ent-missing')).toBe(1);
    expect(calls.get('ent-cyc-a')).toBeLessThanOrEqual(2);
    expect(calls.get('ent-cyc-b')).toBe(1);
  });

  test('restatedClaimMatcher and restatedLinkMatcher preserve first-match order on bucket collisions', () => {
    const claimA: ClaimRecord = {
      tenantId: 't', spaceId: 's', id: 'clm-first',
      subjectEntityId: 'ent-1', statement: 'Dock length is 40m', status: 'confirmed', reviewState: 'reviewed',
      quotes: [{ sourceId: 'src-1', quote: 'q' }],
      relatedEntityIds: [], derivedFrom: ['src-1'], workItemId: 'w1', createdByConnection: 'c1',
      createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
    };
    const claimB: ClaimRecord = { ...claimA, id: 'clm-second', derivedFrom: ['src-1', 'src-2'] };
    const matchClaim = restatedClaimMatcher([claimA, claimB]);
    const probe = { subjectEntityId: 'ent-1', statement: '  Dock   length is 40m ', status: 'confirmed' as const, quotes: [{ sourceId: 'src-1', quote: 'q' }] };
    expect(matchClaim(probe)?.id).toBe('clm-first');
    expect(matchClaim(probe)?.id).toBe(restatedClaim(probe, [claimA, claimB])?.id);

    const linkA: LinkRecord = {
      tenantId: 't', spaceId: 's', id: 'lnk-first',
      fromEntityId: 'ent-1', toEntityId: 'ent-2', relation: 'serves', reason: 'r1',
      sourceIds: ['src-1'], reviewState: 'reviewed', createdAt: '2026-01-01T00:00:00.000Z',
    };
    const linkB: LinkRecord = { ...linkA, id: 'lnk-second', sourceIds: ['src-1', 'src-2'] };
    const matchLink = restatedLinkMatcher([linkA, linkB]);
    const linkProbe = { fromEntityId: 'ent-1', toEntityId: 'ent-2', relation: ' serves ', reason: 'r', sourceIds: ['src-1'] };
    expect(matchLink(linkProbe)?.id).toBe('lnk-first');
    expect(matchLink(linkProbe)?.id).toBe(restatedLink(linkProbe, [linkA, linkB])?.id);
  });

  test('previewCommit validates azure review subject links via O(1) lookup', () => {
    const space: SpaceRecord = {
      tenantId: 't', spaceId: 's', name: 'Study', ownerId: 'owner', createdAt: '2026-01-01T00:00:00.000Z',
      headSequence: 1, members: { owner: 'owner' }, activeGenerationId: 'gen_0',
    };
    const work: WorkItem = {
      ...makeWorkItem(['src-1']),
      leasedByConnection: 'c1',
      instructionHash: 'h',
      leasedInputs: [{ id: 'src-1' }],
    };
    const src: SourceRecord = {
      tenantId: 't', spaceId: 's', id: 'src-1', title: 'Log', kind: 'note', origin: 'direct',
      status: 'accepted', authoredByAgent: false, addedBy: 'owner', connectionId: 'c1',
      contentHash: 'h', byteLength: 10, blobRef: 'b', preview: 'p', createdAt: '2026-01-01T00:00:00.000Z',
    };
    const links: LinkRecord[] = Array.from({ length: 2_000 }, (_, i) => ({
      tenantId: 't', spaceId: 's', id: `lnk-${i}`,
      fromEntityId: 'ent-a', toEntityId: 'ent-b', relation: 'rel', reason: 'r',
      sourceIds: ['src-1'], reviewState: 'reviewed', createdAt: '2026-01-01T00:00:00.000Z',
    }));
    const preview = previewCommit({
      spaceId: 's', workItemId: work.id, leaseToken: 'tok', dryRun: true,
      result: {
        reviews: [
          {
            kind: 'disambiguation', question: 'Known link?', detail: 'd',
            subjectIds: ['lnk-1999'], sourceIds: ['src-1'],
            options: [{ id: 'a', label: 'A', effect: 'e' }],
          },
          {
            kind: 'disambiguation', question: 'Missing link?', detail: 'd',
            subjectIds: ['lnk-missing'], sourceIds: ['src-1'],
            options: [{ id: 'a', label: 'A', effect: 'e' }],
          },
        ],
      },
    }, {
      space,
      work: new Map([[work.id, work]]),
      entities: new Map(),
      claims: new Map(),
      directives: [],
      source: (id) => (id === 'src-1' ? src : undefined),
      text: () => 'hello',
      sequence: () => 1,
      hasRecord: () => false,
      lease: () => {},
      extraction: () => {},
      pendingFiles: [],
      usedKey: false,
      azure: { links, reviews: [], segment: (id) => id },
    });
    expect(preview.valid).toBe(false);
    expect(preview.problems.map((p) => [p.field, p.code])).toEqual([
      ['result.reviews[1].subjectIds[0]', 'UNKNOWN_SUBJECT'],
    ]);
  });
});
