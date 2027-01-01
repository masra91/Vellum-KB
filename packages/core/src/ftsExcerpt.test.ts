import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it, onTestFinished } from 'vitest';
import { seeded } from '../test/hostileText.js';
import { denseExcerpt, distinctFtsTerms, ftsTokens } from './ftsExcerpt.js';
import { readFts, sanitizeFtsQuery } from './index.js';

const literal = (words: string[]) => words.map(word => `"${word}"`).join(' AND ');

function index() {
  const db = new DatabaseSync(':memory:');
  onTestFinished(() => db.close());
  db.exec("CREATE VIRTUAL TABLE docs USING fts5(kind UNINDEXED, id UNINDEXED, title, body, metadata UNINDEXED, tokenize='porter unicode61')");
  return {
    put(title: string, body: string) {
      db.exec('DELETE FROM docs');
      db.prepare('INSERT INTO docs VALUES (?,?,?,?,?)').run('entity', 'a', title, body, '{}');
    },
    native: (expression: string) =>
      db.prepare("SELECT substr(snippet(docs,3,'[',']',' … ',24),1,1600) AS s FROM docs WHERE docs MATCH ?").get(expression)?.s,
    read: (expression: string) => [...readFts(db, 'docs', { expression, kinds: ['entity'] })].map(c => c.hit),
  };
}

describe('distinctFtsTerms', () => {
  it.each([
    ['accents', ['tide', 'ťide', 'ţide', 'tíde', 't\u0301ide', 'TIDE'], ['tide']],
    ['English endings', ['tide', 'tides', 'tided', 'tiding'], ['tide']],
    ['the first spelling', ['Harbors', 'harbor'], ['Harbors']],
    ['distinct words', ['tide', 'harbor', 'tidal', 'tie'], ['tide', 'harbor', 'tidal', 'tie']],
    ['other scripts', ['潮汐', '潮', 'прилив', 'مد', '한국', '潮汐'], ['潮汐', '潮', 'прилив', 'مد', '한국']],
    ['letters SQLite does not fold', ['strasse', 'straße', 'full', 'ｆｕｌｌ'], ['strasse', 'straße', 'full', 'ｆｕｌｌ']],
    ['phrases by their tokens', ['low tide', 'low-tides', 'tide low'], ['low tide', 'tide low']],
    ['nothing', [], []],
  ])('merges only what the index cannot tell apart: %s', (_label, terms, kept) => {
    expect(distinctFtsTerms(terms)).toEqual(kept);
  });

  it('keeps no text between calls', () => {
    expect(ftsTokens(['Low tides', '', '!'])).toEqual([['low', 'tide'], [], []]);
    expect(ftsTokens(['harbor'])).toEqual([['harbor']]);
  });

  it('also applies to direct index queries', () => {
    expect(sanitizeFtsQuery('tide tides, tíde harbor')).toBe('"tide" "harbor"');
  });
});

it('chooses the same dense excerpt as SQLite', () => {
  const db = index(), random = seeded(42_017);
  const pick = <T>(list: readonly T[]) => list[Math.floor(random() * list.length)]!;
  const words = ['tide', 'tides', 'Tíde', 't\u0301ide', 'harbor', 'Harbors', 'low', 'the', '潮汐', 'مرحبا', 'x', '42', 'हिन्दी', 'running', 'İx', '🌊', '_'];
  const gaps = [' ', ' ', ' ', ' ', '. ', ': ', '.\n', ', ', '.', '  ', '\t', '-'];
  const queries = [
    '"tide"', '"tide" AND "harbor"', '"潮汐"', '"the" AND "42"', '"हिन्दी"', 'title : "tide" AND "harbor"',
    '"tide tide" OR "tide"', '("tide harbor" OR "harbor") AND "low"', '("tide" OR "tide harbor tide") AND "tide"',
  ];
  let compared = 0;
  for (let round = 0; round < 100; round++) {
    const few = Array.from({ length: 1 + Math.floor(random() * 5) }, () => pick(words)), sparse = random() < 0.5;
    const title = pick(['Log', 'tide harbor']);
    let body = pick(['', '. ']);
    for (let i = 0; i < 1_500; i++) body += (sparse && i % 200 > 100 ? 'pad' + i % 7 : pick(few)) + pick(gaps);
    db.put(title, body);
    for (const query of queries) {
      const expected = db.native(query);
      if (expected === undefined) continue;
      const excerpt = denseExcerpt(title, body, query);
      if (excerpt === null) continue;
      compared++;
      expect(excerpt.slice(0, 1600), query).toBe(expected);
    }
  }
  expect(compared).toBeGreaterThan(100);
});

it('leaves ordinary text to SQLite', () => {
  const body = 'Low tide at the pier. '.repeat(20) + 'The harbor opens at nine. ' + 'Nothing else was logged. '.repeat(4_000);
  expect(denseExcerpt('Log', body, '"harbor" AND "tide"')).toBeNull();
});

it('still finds the one window that holds every word of a dense document', () => {
  const db = index();
  db.put('Log', 'tide '.repeat(9_000) + 'the harbor closed ' + 'tide '.repeat(9_000));
  expect(db.read('"tide" AND "harbor"')[0]!.snippet).toContain('[tide] the [harbor] … ');
});

const distinct = Array.from({ length: 64 }, (_, i) => `w${String(i).padStart(2, '0')}q`);
it.each([
  ['one word 20,000 times', 'tide '.repeat(20_000), '"tide"'],
  ['one word per sentence', 'tide. '.repeat(20_000), '"tide"'],
  ['many sentences before the matches', 'a. '.repeat(100_000) + 'tide '.repeat(1_000), '"tide"'],
  ['64 distinct words', (distinct.join(' ') + ' ').repeat(300), literal(distinct)],
  ['overlapping phrases', 'tide '.repeat(5_000), Array.from({ length: 30 }, (_, i) => `"${'tide '.repeat(i + 1).trim()}"`).join(' OR ')],
  ['many spellings', Array.from({ length: 20_000 }, (_, i) => `t${i} tide`).join(' '), '"tide"'],
])('renders an excerpt without quadratic work: %s', (_label, body, expression) => {
  const db = index();
  db.put('Log', body);
  let fastest = Infinity;
  for (let i = 0; i < 5 && fastest >= 250; i++) {
    const started = performance.now();
    expect(db.read(expression)[0]!.snippet).toContain('[');
    fastest = Math.min(fastest, performance.now() - started);
  }
  expect(fastest).toBeLessThan(250);
});
