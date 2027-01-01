import { DatabaseSync, type StatementSync } from 'node:sqlite';

/** Both FTS schemas use this tokenizer. Stored snapshots depend on it. */
const TOKENIZER = 'porter unicode61';
const EXCERPT_TOKENS = 24;

let tokenizer: ReturnType<typeof openTokenizer> | undefined;
function openTokenizer() {
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE VIRTUAL TABLE words USING fts5(word, content='', tokenize='${TOKENIZER}');
    CREATE VIRTUAL TABLE tokens USING fts5vocab(words, instance)`);
  // node:sqlite types only describe named rows, even in array mode.
  const read = (sql: string) => {
    const statement = db.prepare(sql);
    statement.setReturnArrays(true);
    return statement;
  };
  return {
    db,
    add: db.prepare('INSERT INTO words(rowid, word) VALUES (?, ?)'),
    terms: read('SELECT doc, term FROM tokens ORDER BY doc, offset'),
    counts: read('SELECT doc, count(*) FROM tokens GROUP BY doc'),
    places: read('SELECT doc, offset FROM tokens WHERE term = ?'),
  };
}

/**
 * Let SQLite tokenize each text, numbered from 1, and read the result. Asking SQLite avoids a second
 * implementation that could disagree. One empty database serves the whole process and every call rolls back,
 * so no text is kept.
 */
function tokenize<T>(texts: Iterable<string>, read: (index: ReturnType<typeof openTokenizer>) => T): T {
  const index = tokenizer ??= openTokenizer();
  index.db.exec('BEGIN');
  try {
    let doc = 0;
    for (const text of texts) index.add.run(++doc, text);
    return read(index);
  } finally {
    index.db.exec('ROLLBACK');
  }
}

/** The index tokens SQLite makes of each text, after case folding, accent removal and stemming. */
export function ftsTokens(texts: readonly string[]): string[][] {
  return tokenize(texts, ({ terms }) => {
    const result = texts.map((): string[] => []);
    for (const [doc, term] of terms.iterate() as unknown as Iterable<[number, string]>) result[doc - 1]!.push(term);
    return result;
  });
}

/** Keep the first of any terms that the index cannot tell apart, such as "tide", "tides" and "tíde". */
export function distinctFtsTerms(terms: Iterable<string>): string[] {
  const exact = [...new Set(terms)];
  if (exact.length < 2) return exact;
  const keys = ftsTokens(exact).map(tokens => tokens.join(' '));
  return exact.filter((_, i) => keys.indexOf(keys[i]!) === i);
}

// What unicode61 does with a character: a letter starts or continues a token, a mark only continues one and
// a gap ends it. Nothing else about a character or its neighbors affects where tokens begin and end.
// JavaScript's Unicode tables differ from SQLite's for over 800,000 code points, so ask SQLite. The answers
// never change, so each is asked for once per process.
const LETTER = 1, MARK = 2, GAP = 3;
const characters = new Uint8Array(0x110000);
function classify(text: string) {
  const blocks = new Set<number>();
  for (let i = 0; i < text.length; i++) {
    const code = text.codePointAt(i)!;
    if (code > 0xFFFF) i++;
    if (!characters[code]) blocks.add(code >> 8);
  }
  if (!blocks.size) return;
  const count = (texts: string[]) => tokenize(texts, ({ counts }) =>
    new Map(counts.iterate() as unknown as Iterable<[number, number]>));
  const members = [...blocks].map(block => Array.from({ length: 256 }, (_, i) => block * 256 + i));
  // Most blocks hold only letters, which show as one token each.
  const totals = count(members.map(codes => codes.map(code => String.fromCodePoint(code)).join(' ')));
  const mixed = members.filter((codes, i) => {
    if (totals.get(i + 1) !== codes.length) return true;
    characters.fill(LETTER, codes[0]!, codes[0]! + codes.length);
  }).flat();
  // A letter gives two tokens here, a mark one and a gap three.
  const kinds = count(mixed.map(code => String.fromCodePoint(code)).map(c => `${c} x${c}x${c}x`));
  mixed.forEach((code, i) => characters[code] = [0, MARK, LETTER, GAP][kinds.get(i + 1)!]!);
}

/** Where each of SQLite's tokens starts and ends. */
export function tokenSpans(text: string) {
  classify(text);
  const starts: number[] = [], ends: number[] = [];
  let inside = false;
  for (let i = 0; i < text.length; i++) {
    const at = i, code = text.codePointAt(i)!;
    if (code > 0xFFFF) i++;
    const kind = characters[code];
    if (inside ? kind !== GAP : kind !== LETTER) continue;
    (inside ? ends : starts).push(at);
    inside = !inside;
  }
  if (inside) ends.push(text.length);
  return { starts, ends };
}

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
  return { expression, ids, phrases };
}
type Query = ReturnType<typeof parsePhrases>;
let lastQuery: Query | undefined;

// Hostile text can hold any number of overlapping phrases. Look no further than this many.
const MAX_MATCHES = 1_000_000;

/** Where each phrase starts in the title and in the body, as token numbers. SQLite finds the words itself. */
function findMatches(title: string, body: string, { ids, phrases }: Query) {
  return tokenize([title, body], ({ places }) => {
    // Two tokens need a separator between them.
    const fields = [title, body].map(text => new Uint32Array((text.length + 1) / 2));
    for (const [term, id] of ids)
      for (const [doc, offset] of places.iterate(term) as unknown as Iterable<[number, number]>) fields[doc - 1]![offset] = id;
    return fields.map((tokens, field) => {
      const at: number[] = [], phrase: number[] = [];
      for (let i = 0; i < tokens.length && at.length < MAX_MATCHES; i++) {
        if (!tokens[i]) continue;
        for (let p = 0; p < phrases.length; p++) {
          const { tokens: wanted, titleOnly } = phrases[p]!;
          if (titleOnly && field) continue;
          let n = 0;
          while (n < wanted.length && tokens[i + n] === wanted[n]) n++;
          if (n < wanted.length) continue;
          at.push(i);
          phrase.push(p);
        }
      }
      return { at, phrase };
    });
  });
}
interface Matches { at: number[]; phrase: number[] }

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
 * quadratic time, or null when SQLite can render it cheaply. Only two things prove that: text too short to hold
 * enough matches, or SQLite's own count of them. Finding none in a longer document that did match proves nothing.
 */
export function denseExcerpt(title: string, body: string, expression: string): string | null {
  const query = lastQuery?.expression === expression ? lastQuery : lastQuery = parsePhrases(expression);
  const { phrases } = query;
  // Two tokens need a separator between them.
  const most = phrases.length * (title.length + body.length + 2) / 2;
  if (most * most * 3 <= MAX_COMPARISONS) return null;
  const [inTitle, found] = findMatches(title, body, query) as [Matches, Matches];
  const { at, phrase } = found;
  const total = inTitle.at.length + at.length;
  // There are never more sentences than tokens, so most documents need no closer look.
  const cheap = (sentences: number) => total > 0 && total * (2 * total + sentences) <= MAX_COMPARISONS;
  if (cheap((body.length + 1) / 2)) return null;
  const { starts, ends } = tokenSpans(body);
  const sentences = sentenceStarts(body, starts);
  if (cheap(sentences.length)) return null;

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
  excerpt += last >= starts.length - 1 ? body.slice(offset) : body.slice(offset, ends[last]) + ' … ';
  // SQL text functions stop at a NUL.
  return excerpt.replaceAll('\0', ' ');
}
