import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it, onTestFinished } from 'vitest';
import { seeded } from '../test/hostileText.js';
import { denseExcerpt, distinctFtsTerms, ftsTokens, phraseMatcher, tokenSpans } from './ftsExcerpt.js';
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
  ['a letter JavaScript folds differently', 'µm '.repeat(20_000), '"µm"'],
  ['a long s', 'ſide '.repeat(20_000), '"side"'],
  ['20,001 other spellings first', Array.from({ length: 20_001 }, (_, i) => `t${i}q `).join('') + 'tide '.repeat(20_000), '"tide"'],
  ['an accent that splits words', 'x\u0305tide '.repeat(20_000), '"tide"'],
  ['a New Tai Lue vowel that splits words', 'x\u19B0tide '.repeat(20_000), '"tide"'],
  ['a Vedic sign that splits words', 'x\u1CF2tide '.repeat(20_000), '"tide"'],
  ['a NUL before the matches', 'Log\0 ' + 'tide '.repeat(20_000), '"tide"'],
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

const anyOf = (phrases: string[]) => phrases.map(phrase => `"${phrase}"`).join(' OR ');
const nested = (count: number, word = 'a') => Array.from({ length: count }, (_, i) => `${word} `.repeat(i + 1).trim());
/** The best of a few runs, because other work on the machine can slow any one of them. */
function fastest(run: () => void, enough: number) {
  let best = Infinity;
  for (let i = 0; i < 8 && best >= enough; i++) {
    const started = performance.now();
    run();
    best = Math.min(best, performance.now() - started);
  }
  return best;
}

describe('phraseMatcher', () => {
  const phrase = (...tokens: number[]) => ({ tokens, titleOnly: false });
  /** Try every phrase at every token. */
  function naive(phrases: ReturnType<typeof phrase>[], text: number[]) {
    const at: number[] = [], found: number[] = [];
    text.forEach((_, i) => phrases.forEach(({ tokens }, p) => {
      if (!tokens.length || tokens.some((token, n) => text[i + n] !== token)) return;
      at.push(i);
      found.push(p);
    }));
    return { at, phrase: found };
  }

  it.each([
    ['a long phrase that ends after a later short one', [phrase(2), phrase(1, 2, 3)], [1, 2, 3, 1, 2, 3]],
    ['nested phrases, longest first', [phrase(1, 1, 1), phrase(1, 1), phrase(1)], [1, 1, 1, 1]],
    ['the same phrase twice', [phrase(1, 2), phrase(1, 2)], [1, 2, 1, 2]],
    ['a phrase that ends inside a longer one', [phrase(1, 2, 3, 4), phrase(2, 3), phrase(3)], [1, 2, 3, 1, 2, 3, 4]],
    ['a gap inside a phrase', [phrase(1, 2)], [1, 0, 2, 1, 2]],
    ['a word that only another field needs', [phrase(1, 1, 2)], [3, 1, 4, 1, 4, 2, 1, 1, 2]],
    ['no phrases', [], [1, 2]],
    ['no text', [phrase(1)], []],
  ])('finds what trying every phrase everywhere finds, in the same order: %s', (_label, phrases, text) => {
    expect(phraseMatcher(phrases)(Uint32Array.from(text))).toEqual(naive(phrases, text));
  });

  it('agrees with trying every phrase everywhere on random overlapping phrases', () => {
    const random = seeded(42_017), below = (n: number) => Math.floor(random() * n);
    let matches = 0;
    for (let round = 0; round < 5_000; round++) {
      const letters = 1 + below(4);
      const phrases = Array.from({ length: 1 + below(12) }, () =>
        phrase(...Array.from({ length: below(8) }, () => 1 + below(letters))));
      // Gaps, and numbers above any phrase's.
      const text = Array.from({ length: below(60) }, () => below(letters + 2));
      const expected = naive(phrases, text);
      expect(phraseMatcher(phrases)(Uint32Array.from(text))).toEqual(expected);
      matches += expected.at.length;
    }
    expect(matches).toBeGreaterThan(30_000);
  });

  it('stops at a million matches of nested phrases, still in order', () => {
    const phrases = nested(64).map(words => phrase(...words.split(' ').map(() => 1)));
    const { at, phrase: found } = phraseMatcher(phrases)(new Uint32Array(500_000).fill(1));
    expect(at).toHaveLength(1_000_000);
    expect(found).toHaveLength(1_000_000);
    expect(at.findIndex((start, i) => i > 0 && (start < at[i - 1]! || (start === at[i - 1] && found[i]! <= found[i - 1]!)))).toBe(-1);
  });
});

it('marks overlapping phrases of different lengths as SQLite does', () => {
  const db = index(), random = seeded(7), below = (n: number) => Math.floor(random() * n);
  const words = (count: number) => Array.from({ length: count }, () => 'abc'[below(3)]).join(' ');
  let compared = 0;
  for (let round = 0; round < 150; round++) {
    const body = words(2_000), expression = anyOf(Array.from({ length: 2 + below(6) }, () => words(1 + below(6))));
    db.put('Log', body);
    const expected = db.native(expression);
    const excerpt = expected === undefined ? null : denseExcerpt('Log', body, expression);
    if (excerpt === null) continue;
    compared++;
    expect(excerpt, expression).toBe(expected);
  }
  expect(compared).toBeGreaterThan(50);
});

it('looks for a title phrase in the title only', () => {
  const db = index(), body = 'tide low harbor '.repeat(2_000);
  for (const title of ['Log', 'low harbor']) {
    db.put(title, body);
    // The body has every title phrase too, and must not mark it.
    for (const expression of ['title : "low harbor" OR "tide"', '"tide" OR title : "low"']) {
      const excerpt = denseExcerpt(title, body, expression);
      expect(excerpt, expression).toBe(db.native(expression));
      expect(excerpt, expression).toContain('[tide] low harbor [tide]');
    }
  }
});

describe('phrases that almost match', () => {
  // An entity can give a search 64 names of 200 characters.
  const near = Array.from({ length: 62 }, (_, i) => 'a '.repeat(95) + 'q' + i);
  const expression = anyOf(['foo', ...near]);

  it.each([
    ['their last words appear nowhere', 'foo ' + 'a '.repeat(500_000)],
    ['their last words appear elsewhere', 'foo ' + 'a '.repeat(500_000) + near.map((_, i) => 'q' + i).join(' b ')],
  ])('cost one pass over 500,000 tokens: %s', (_label, body) => {
    // SQLite finds the one match cheaply; 1s leaves headroom on shared CI runners while catching quadratic regression (>2.5s locally).
    expect(fastest(() => expect(denseExcerpt('Log', body, expression)).toBeNull(), 1_000)).toBeLessThan(1_000);
  });

  it('cost one pass over each of 25 notes', () => {
    const body = 'foo ' + 'a '.repeat(100_000);
    const run = () => { for (let i = 0; i < 25; i++) expect(denseExcerpt('Log', body, expression)).toBeNull(); };
    expect(fastest(run, 1_000)).toBeLessThan(1_000);
  });

  it('cost no more when 64 nested phrases match everywhere', () => {
    const body = 'a '.repeat(500_000);
    const run = () => expect(denseExcerpt('Log', body, anyOf(nested(64)))).toBe(`[${'a '.repeat(24).trim()}] … `);
    expect(fastest(run, 1_000)).toBeLessThan(1_000);
  });
});

const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => String.fromCodePoint(from + i));
it.each([
  ['letters JavaScript folds differently', [...'µſςϐϑϕϖϰϱϵẛ']],
  ['accents, joining or splitting', range(0x300, 0x331)],
  ['New Tai Lue vowels', [...range(0x19B0, 0x19C0), '\u19C8', '\u19C9']],
  ['Vedic signs', ['\u1CF2', '\u1CF3']],
  ['unassigned and format characters', ['\u0378', '\u0605', '\u061C', '\u{1FFFE}', '\u{E0001}', '\uE000', '\uFFFD']],
])('agrees with SQLite on unusual characters: %s', (_label, characters) => {
  const db = index();
  for (const c of characters) {
    const body = `${c}ide x${c}tide tide${c} ${c} tide. `.repeat(600);
    db.put('Log', body);
    for (const expression of ['"tide"', `"${c}ide"`, `"x${c}tide"`, `"tide${c}" AND "tide"`]) {
      const excerpt = denseExcerpt('Log', body, expression);
      const label = c.codePointAt(0)!.toString(16) + ' ' + expression;
      expect(excerpt, label).not.toBeNull();
      expect(excerpt, label).toBe(db.native(expression));
    }
  }
}, 30_000);

it('splits every character as SQLite does', () => {
  // Each character alone, inside a word and beside its neighbors, in long runs of text.
  for (let from = 0; from < 0x110000; from += 0x8000) {
    const text = range(from, from + 0x7FFF).map(c => `${c} a${c}b `).join('').toWellFormed();
    const run = range(from, from + 0x7FFF).join('').toWellFormed();
    for (const part of [text, run]) {
      const { starts, ends } = tokenSpans(part);
      const [whole] = ftsTokens([part]);
      expect(starts.length, from.toString(16)).toBe(whole!.length);
      expect(ends.length).toBe(starts.length);
      const pieces = ftsTokens(starts.map((start, i) => part.slice(start, ends[i])));
      expect(pieces.findIndex((terms, i) => terms.length !== 1 || terms[0] !== whole![i]), from.toString(16)).toBe(-1);
    }
  }
}, 60_000);

it('never leaves a long document to SQLite when it finds no match in it', () => {
  const body = 'pad '.repeat(20_000);
  expect(denseExcerpt('Log', body, '"tide"')).toBe('pad '.repeat(24).trim() + ' … ');
});

it('reads text after a NUL, which a plain SQL text argument would lose', () => {
  const db = index();
  db.put('Log', '🌊\0\0 ' + 'tide '.repeat(5_000));
  const { snippet } = db.read('"tide"')[0]!;
  expect(snippet).toContain('🌊   [tide] [tide]');
  expect(snippet.isWellFormed()).toBe(true);
  // The best window can also start after the NUL.
  db.put('harbor', 'a\0b. ' + 'pad '.repeat(50) + 'tide '.repeat(5_000));
  expect(db.read('"tide"')[0]!.snippet).toContain('[tide] [tide]');
});
