/** Small seeded generator (mulberry32), so a failing case can be reproduced from its index alone. */
export function seeded(seed: number) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  };
}

const fragments = [
  '👩‍👩‍👧‍👦', '🏴󠁧󠁢󠁳󠁣󠁴󠁿', '🇳🇴', '🇳', '👍🏽', '🌊', '𝒳', '𠮷', 'e\u0301', 'a' + '\u0300\u0316'.repeat(6), '한국', 'ｆｕｌｌ', 'İ', 'ß', 'ﬁ',
  '\u202Eevil\u202C', 'שלום', 'مرحبا', '\u2066x\u2069', '\u200B', '\u200D', '\uFEFF', '\u3164', '\u2800', '\uFE0F', '\u00AD',
  '\0', '\r', '\n', '\r\n', '\t', '\v', '\f', '\u001B[31m', '\u0085', '\u2028', '\u2029', '\u00A0', '\u007F',
  '"', "'", '`', '\\', '\\\\', '\\"', '\\n', '\\u0000', '</script>', '<!--', '{{x}}', '${x}', '%00', '%', '&amp;',
  '.*', '(a+)+$', '[', ']', '(', ')', '{2,}', '^', '$', '|', '?', '+', '*', '**', '#', '---', '- ', '~',
  'AND', 'OR', 'NOT', 'NEAR', 'NEAR(a b, 2)', '""', '"a', 'title:', 'body : x', 'rowid', '-', '^a', 'a*', "'; DROP TABLE docs; --",
  '\uD83D', '\uDE00', 'word', 'Harbor', 'tide', '42', '-5', ' ', '  ', ',', ';', ':', '=', '/',
] as const;

/** The awkward fragments one by one, some long runs, then random mixtures. Always the same list. */
export function hostileStrings(count = 600, seed = 42017): string[] {
  const random = seeded(seed);
  const pick = () => fragments[Math.floor(random() * fragments.length)]!;
  const strings: string[] = [
    ...fragments,
    ...['x', '🌊', '👩‍👩‍👧‍👦', '"', '\\', '\n', '\0', '*', 'e\u0301', '\uD83D', '🇳🇴', 'NOT '].map(part =>
      part.repeat(Math.ceil(10_000 / part.length)).slice(0, 10_000)),
  ];
  // Put a pair across each limit that text is cut at.
  for (const limit of [80, 200, 240, 300, 400, 500, 2048]) for (const shift of [0, 1, 2, 3, 4])
    strings.push('x'.repeat(limit - shift) + '🌊🌊 tail');
  while (strings.length < count) {
    const parts = Array.from({ length: 1 + Math.floor(random() * 24) }, pick);
    strings.push(parts.join(random() < 0.3 ? ' ' : ''));
  }
  return strings;
}
