import { expect, it } from 'vitest';
import { hostileStrings, seeded } from '../test/hostileText.js';
import {
  addSourceReason, auditMatcher, auditWhy, AUTO_TITLE_CHARS, AUTO_WHY_CHARS, clipLine, compareGraphs, decisionReason,
  deriveSourceTitle, failWorkReason, sanitizeFtsQuery, sanitizeWorkError, SqliteFtsIndex, truncateText,
  type AuditEntry, type ClaimRecord, type EntityRecord, type GenerationComparison, type ReviewRecord, type SourceRecord, type SpaceRecord,
} from './index.js';
import { clipLabel, composeEntityPage, jsonBytes } from './entityPage.js';
import { words } from './recall.js';

const strings = hostileStrings();
const controls = /[\p{Cc}\p{Zl}\p{Zp}]/u;
/** Name the failing case by its index and escaped text. */
function each(check: (text: string, index: number) => void) {
  strings.forEach((text, i) => {
    try { check(text, i); } catch (error) {
      throw new Error(`Case ${i}: ${JSON.stringify(text).slice(0, 300)}`, { cause: error });
    }
  });
}

it('covers at least 500 distinct strings', () => expect(new Set(strings).size).toBeGreaterThan(500));

it('derives a readable, bounded, single-line title from any text', () => {
  each(text => {
    const title = deriveSourceTitle(text);
    expect(title.length).toBeLessThanOrEqual(AUTO_TITLE_CHARS);
    expect(title.isWellFormed()).toBe(true);
    expect(title).not.toMatch(controls);
    expect(title).toMatch(/[^\s\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}\u2800]/u);
  });
});

it.each(['\u3164', '\u115F\uFE0F', '\u2800\u2800', '\u034F', '\u{E0100}'])('passes over a line of only %j', line => {
  expect(deriveSourceTitle(line)).toBe('Untitled note');
  expect(deriveSourceTitle(line + '\nTide log')).toBe('Tide log');
});

it('records automatic reasons as one bounded line that is never empty', () => {
  const review = (question: string) => ({ kind: 'clarification', question, detail: '', options: [{ id: 'a', label: question }] }) as
    unknown as ReviewRecord;
  each(text => {
    expect(clipLine(text).length).toBeLessThanOrEqual(AUTO_WHY_CHARS);
    for (const why of [
      auditWhy(addSourceReason({}), { source: { title: text } }),
      auditWhy(failWorkReason({ error: text }), undefined),
      auditWhy(decisionReason({ optionId: 'a' }), { review: review(text) }),
      auditWhy(decisionReason({ optionId: 'a', answerText: text }), { review: review(text) }),
    ]) {
      expect(why.trim()).not.toBe('');
      expect(why.length).toBeLessThanOrEqual(AUTO_WHY_CHARS);
      expect(why.isWellFormed()).toBe(true);
      expect(why).not.toMatch(controls);
    }
  });
});

it('redacts a secret in a failure, whatever surrounds it', () => {
  each(text => {
    for (const secret of ['password=hunter2-sample', '"api_key": "hunter2-sample"', 'Bearer hunter2-sample']) {
      const error = `${text.slice(0, 400)} ${secret} ${text}`;
      expect(sanitizeWorkError(error)).not.toContain('hunter2');
      expect(auditWhy(failWorkReason({ error }), undefined)).not.toContain('hunter2');
    }
  });
});

it('never cuts a surrogate pair in half', () => {
  each(text => {
    const whole = text.toWellFormed();
    for (const max of [0, 1, 2, 79, 80, 200, 240, 500]) {
      const cut = truncateText(whole, max);
      expect(cut.isWellFormed()).toBe(true);
      expect(whole.startsWith(cut)).toBe(true);
      expect(cut.length).toBeGreaterThanOrEqual(Math.min(whole.length, max) - 1);
      expect(cut.length).toBeLessThanOrEqual(max);
    }
    expect(sanitizeWorkError(whole).isWellFormed()).toBe(true);
  });
});

it('finds any text in an audit entry and still applies the other filters', () => {
  const entry = (why: string, action: AuditEntry['action'] = 'kb.source.add'): AuditEntry => ({
    id: 'a', tenantId: 't', spaceId: 's', principalId: 'p', connectionId: 'c', action, why, outcome: 'ok',
    sequence: 1, ts: '2026-01-15T09:30:00.500Z', subjectIds: {}, serverSeen: {}, agentClaimed: {},
  });
  each(text => {
    const matches = auditMatcher({ spaceId: 's', text, hideReads: true });
    expect(matches(entry(`Before ${text} after`))).toBe(true);
    expect(matches(entry(text, 'kb.search'))).toBe(false);
    expect(auditMatcher({ spaceId: 's', text: text + 'absent-marker' })(entry(text))).toBe(false);
  });
  const leaked = entry('password=sample-pass', 'queue.fail');
  expect(auditMatcher({ spaceId: 's', text: 'sample-pass' })(leaked)).toBe(false);
  for (const [since, until] of [['2026-01-15T09:30:00Z', undefined], ['2026-01-15T11:30:00+02:00', '2026-01-15T04:30:01-05:00']])
    expect(auditMatcher({ spaceId: 's', since, until })(entry('x'))).toBe(true);
  expect(auditMatcher({ spaceId: 's', until: '2026-01-15T09:30:00Z' })(entry('x'))).toBe(false);
});

it('packs an entity page within its byte budget and counts everything left out', () => {
  const at = '2026-01-01T00:00:00Z';
  const source = { id: 's', title: 'Log', status: 'accepted', kind: 'note', origin: 'x', createdAt: at } as SourceRecord;
  each((text, i) => {
    const label = clipLabel(text, 64);
    expect(jsonBytes(label)).toBeLessThanOrEqual(64);
    if (text.isWellFormed()) expect(label.isWellFormed()).toBe(true);
    const entity = { id: 'e', name: text, kind: text, summary: text, aliases: [text, text, text], tags: [text] } as EntityRecord;
    const claims = Array.from({ length: 6 }, (_, n) => ({
      id: 'c' + n, statement: text.slice(n), status: 'fact', reviewState: 'unreviewed', quotes: [{ sourceId: 's', quote: text.slice(0, 50 * n) }],
    })) as ClaimRecord[];
    const question = { id: 'q', kind: 'clarification', question: text, detail: text, createdAt: at } as ReviewRecord;
    const directive = { id: 'd', kind: 'guidance' as const, summary: text, targetId: 'e', resolvedAt: at };
    for (const maxBytes of [2048, 2049 + i, 8192]) {
      const page = composeEntityPage(entity, {
        ownerId: 'o', claims, links: [], directives: [directive], reviews: [question],
        entity: () => entity, source: () => source,
      }, maxBytes);
      expect(jsonBytes(page)).toBeLessThanOrEqual(maxBytes);
      expect(page.facts.length + page.omitted.facts).toBe(6);
      expect(page.directives.length + page.omitted.directives).toBe(1);
      expect(page.openQuestions.length + page.omitted.openQuestions).toBe(1);
      // Evidence is kept whole or left out.
      for (const fact of page.facts) expect(fact.statement).toBe(claims.find(c => c.id === fact.id)!.statement);
      if (page.facts.length < 6) expect(page.truncated).toBe(true);
    }
  });
});

it('turns any text into a full-text query that SQLite accepts', () => {
  const index = new SqliteFtsIndex();
  try {
    each((text, i) => index.upsertEntity({ id: 'e' + i, name: text, kind: 'note', summary: text, aliases: [], tags: [], derivedFrom: [] } as unknown as EntityRecord));
    each((text, i) => {
      const query = text.slice(0, 2_000);
      const hits = index.searchBodies(query);
      // Literal terms only: an operator never widens the search to everything.
      if (!sanitizeFtsQuery(query)) expect(hits).toEqual([]);
      if (query === text && /^[a-z]+$/i.test(query)) expect(hits.map(hit => hit.id)).toContain('e' + i);
      expect(words(query).every(word => /^[\p{L}\p{N}\p{Co}]+$/u.test(word))).toBe(true);
    });
  } finally { index.close(); }
});

it('pairs generations exactly as an exhaustive comparison would', () => {
  const at = '2026-01-01T00:00:00Z';
  const space = { ownerId: 'o', createdAt: at, activeGenerationId: 'gen_0', generations: ['gen_0', 'gen_1'].map(id =>
    ({ id, status: id === 'gen_0' ? 'active' : 'building', createdAt: at, createdBy: 'o' })) } as unknown as SpaceRecord;
  const normal = (s: string) => s.normalize('NFKC').trim().replace(/\s+/g, ' ').toLowerCase();
  for (let seed = 0; seed < 30; seed++) {
    const random = seeded(seed), some = <T>(list: readonly T[]) => list[Math.floor(random() * list.length)]!;
    const entities = ['a', 'b'].map(id => ({ id, name: 'Place ' + id, kind: 'place', aliases: [], tags: [], summary: '' })) as unknown as EntityRecord[];
    // Few statements and a missing subject, so repeats and namesakes are common.
    const graph = () => ({ entities, links: [], claims: Array.from({ length: 30 }, (_, i) => ({
      id: 'c' + String(i).padStart(2, '0'), subjectEntityId: some(['a', 'b', 'missing']), status: some(['fact', 'hypothesis']),
      statement: some(['Tide  high', 'tide high', 'Ｔide high', ...strings.slice(0, 4)]), derivedFrom: [some(['s', 't'])], quotes: [],
    })) as unknown as ClaimRecord[] });
    const graphs: Record<string, ReturnType<typeof graph>> = { gen_0: graph(), gen_1: graph() };
    const result: GenerationComparison = compareGraphs(space, { spaceId: 's', candidateId: 'gen_1' }, id => graphs[id]!);
    const same = (x: ClaimRecord, y: ClaimRecord) => x.subjectEntityId === y.subjectEntityId && x.status === y.status &&
      normal(x.statement) === normal(y.statement);
    const left = [...graphs.gen_1!.claims];
    const unmatched = graphs.gen_0!.claims.filter(before => {
      const at = left.findIndex(after => same(before, after));
      if (at >= 0) left.splice(at, 1);
      return at < 0;
    });
    const ids = (rows: ClaimRecord[]) => rows.map(row => row.id).sort();
    expect(ids([...result.missingClaims, ...result.changedClaims.map(c => c.before)])).toEqual(ids(unmatched));
    expect(ids([...result.addedClaims, ...result.changedClaims.map(c => c.after)])).toEqual(ids(left));
  }
});
