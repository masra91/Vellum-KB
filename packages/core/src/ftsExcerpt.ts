import { DatabaseSync, type StatementSync } from 'node:sqlite';

/** Both FTS schemas use this tokenizer. Stored snapshots depend on it. */
const TOKENIZER = 'porter unicode61';
const EXCERPT_TOKENS = 24;

let tokenizer: { db: DatabaseSync; add: StatementSync; read: StatementSync } | undefined;
function openTokenizer() {
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE VIRTUAL TABLE words USING fts5(word, content='', tokenize='${TOKENIZER}');
    CREATE VIRTUAL TABLE tokens USING fts5vocab(words, instance)`);
  const read = db.prepare('SELECT doc, term FROM tokens ORDER BY doc, offset');
  read.setReturnArrays(true);
  return { db, add: db.prepare('INSERT INTO words(rowid, word) VALUES (?, ?)'), read };
}

/**
 * The index tokens SQLite makes of each text, after case folding, accent removal and stemming. Asking SQLite
 * avoids a second implementation that could disagree. One empty database serves the whole process and every
 * call rolls back, so no query text is kept.
 */
export function ftsTokens(texts: Iterable<string>): string[][] {
  const { db, add, read } = tokenizer ??= openTokenizer();
  const result: string[][] = [];
  db.exec('BEGIN');
  try {
    for (const text of texts) add.run(result.push([]), text);
    for (const [doc, term] of read.iterate() as unknown as Iterable<[number, string]>) result[doc - 1]!.push(term);
  } finally {
    db.exec('ROLLBACK');
  }
  return result;
}

/** Keep the first of any terms that the index cannot tell apart, such as "tide", "tides" and "tíde". */
export function distinctFtsTerms(terms: Iterable<string>): string[] {
  const exact = [...new Set(terms)];
  if (exact.length < 2) return exact;
  const keys = ftsTokens(exact).map(tokens => tokens.join(' '));
  return exact.filter((_, i) => keys.indexOf(keys[i]!) === i);
}

// unicode61 token characters: letters, numbers and private use, then also combining accents.
const token = /[\p{L}\p{N}\p{Co}][\p{L}\p{N}\p{Co}\u0300-\u0331]*/gu;
const initial = (text: string) => String.fromCodePoint(text.codePointAt(0)!).normalize('NFD').toLowerCase().codePointAt(0)!;

interface Phrase { tokens: number[]; titleOnly: boolean }
function parsePhrases(expression: string) {
  const literals = [...expression.matchAll(/(title : )?"((?:[^"]|"")*)"/g)];
  const ids = new Map<string, number>();
  const phrases: Phrase[] = [];
  ftsTokens(literals.map(m => m[2]!.replaceAll('""', '"'))).forEach((terms, i) => {
    if (!terms.length) return;
    const tokens = terms.map(term => {
      if (!ids.has(term)) ids.set(term, ids.size + 1);
      return ids.get(term)!;
    });
    phrases.push({ tokens, titleOnly: !!literals[i]![1] });
  });
  // Folding and stemming keep the first letter, so other words need not be looked up.
  return { expression, ids, phrases, initials: new Set([...ids.keys()].map(initial)) };
}
type Query = ReturnType<typeof parsePhrases>;
let lastQuery: Query | undefined;

// Hostile text can hold any number of spellings or overlapping phrases. Look no further than this many.
const MAX_SPELLINGS = 20_000;
const MAX_MATCHES = 1_000_000;

/** Every token's offsets, and where each phrase starts. Takes one pass over the text. */
function findMatches(text: string, { ids, phrases, initials }: Query, title: boolean) {
  const starts: number[] = [], ends: number[] = [], spelled: number[] = [];
  const spellings = new Map<string, number>();
  const relevant = new Map<number, boolean>();
  for (const { 0: word, index } of text.matchAll(token)) {
    starts.push(index);
    ends.push(index + word.length);
    const code = word.codePointAt(0)!;
    let known = relevant.get(code);
    if (known === undefined) relevant.set(code, known = initials.has(initial(word)));
    let spelling = known ? spellings.get(word) : -1;
    if (spelling === undefined) {
      spelling = spellings.size < MAX_SPELLINGS ? spellings.size : -1;
      if (spelling >= 0) spellings.set(word, spelling);
    }
    spelled.push(spelling);
  }
  const stems = ftsTokens(spellings.keys()).map(terms => terms.length === 1 ? ids.get(terms[0]!) ?? 0 : 0);
  const at: number[] = [], phrase: number[] = [];
  const tokens = spelled.map(i => i < 0 ? 0 : stems[i]!);
  for (let i = 0; i < tokens.length && at.length < MAX_MATCHES; i++) {
    if (!tokens[i]) continue;
    for (let p = 0; p < phrases.length; p++) {
      const { tokens: wanted, titleOnly } = phrases[p]!;
      if (titleOnly && !title) continue;
      let n = 0;
      while (n < wanted.length && tokens[i + n] === wanted[n]) n++;
      if (n < wanted.length) continue;
      at.push(i);
      phrase.push(p);
    }
  }
  return { starts, ends, at, phrase };
}
type Matches = ReturnType<typeof findMatches>;

/** Token numbers that begin a sentence, by snippet()'s rule: whitespace after a full stop or colon. */
function sentenceStarts(text: string, starts: number[]) {
  const sentences: number[] = [];
  starts.forEach((start, i) => {
    let end = start;
    while (end > 0 && ' \t\n\r'.includes(text[end - 1]!)) end--;
    if (!i || (end < start && (text[end - 1] === '.' || text[end - 1] === ':'))) sentences.push(i);
  });
  return sentences;
}

/** Score windows whose start never moves back. A phrase earns 1000 once and 1 for each repeat. */
function windowScorer({ at, phrase }: Matches, count: number) {
  const seen = new Array<number>(count).fill(0);
  let low = 0, high = 0, distinct = 0;
  return (start: number) => {
    while (high < at.length && at[high]! < start + EXCERPT_TOKENS) {
      if (!seen[phrase[high]!]) distinct++;
      seen[phrase[high++]!]!++;
    }
    while (low < high && at[low]! < start) if (!--seen[phrase[low++]!]!) distinct--;
    return { score: distinct * 999 + high - low, low, high };
  };
}

// snippet() compares every match with every other match and with every sentence. Above this many
// comparisons (about a millisecond) pick the same window in one pass instead.
const MAX_COMPARISONS = 500_000;

/**
 * The text snippet(…, '[', ']', ' … ', 24) gives for a body with so many matches that SQLite would take
 * quadratic time, or null when SQLite can render it cheaply.
 */
export function denseExcerpt(title: string, body: string, expression: string): string | null {
  const query = lastQuery?.expression === expression ? lastQuery : lastQuery = parsePhrases(expression);
  const { phrases } = query;
  // Two tokens need a separator between them.
  const most = phrases.length * (title.length + body.length + 2) / 2;
  if (most * most * 3 <= MAX_COMPARISONS) return null;
  const found = findMatches(body, query, false);
  const { starts, ends, at, phrase } = found;
  const total = at.length + findMatches(title, query, true).at.length;
  const sentences = sentenceStarts(body, starts);
  if (total * (2 * total + sentences.length) <= MAX_COMPARISONS) return null;

  const fromMatch = windowScorer(found, phrases.length), fromSentence = windowScorer(found, phrases.length);
  let best = 0, first = 0, sentence = 0;
  for (const position of at) {
    const { score, low, high } = fromMatch(position);
    if (score > best) {
      best = score;
      const span = at[high - 1]! + phrases[phrase[high - 1]!]!.tokens.length - at[low]!;
      // Center the matches, rounding toward zero as SQLite does.
      first = Math.max(0, Math.min(at[low]! - Math.trunc((EXCERPT_TOKENS - span) / 2), starts.length - EXCERPT_TOKENS));
    }
    if (starts.length <= EXCERPT_TOKENS) continue;
    while (sentence + 1 < sentences.length && sentences[sentence + 1]! <= position) sentence++;
    const start = sentences[sentence]!;
    if (start >= position) continue;
    const early = fromSentence(start).score + (start ? 100 : 120);
    if (early > best) {
      best = early;
      first = start;
    }
  }

  const last = Math.min(first + EXCERPT_TOKENS, starts.length) - 1;
  let offset = first ? starts[first]! : 0;
  let excerpt = first ? ' … ' : '';
  // Overlapping phrases share one pair of brackets. Like SQLite, leave a run that began earlier unmarked.
  for (let i = 0, open = -1, close = -1; i <= at.length; i++) {
    const start = at[i] ?? Infinity;
    const end = i < at.length ? start + phrases[phrase[i]!]!.tokens.length - 1 : 0;
    if (start <= close) {
      close = Math.max(close, end);
      continue;
    }
    if (open >= first && open <= last) {
      const from = starts[open]!, to = ends[Math.min(close, last)]!;
      excerpt += body.slice(offset, from) + '[' + body.slice(from, to) + ']';
      offset = to;
    }
    if (start > last) break;
    open = start;
    close = end;
  }
  return excerpt + (last >= starts.length - 1 ? body.slice(offset) : body.slice(offset, ends[last]) + ' … ');
}
