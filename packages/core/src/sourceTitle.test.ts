import { expect, it } from 'vitest';
import { AUTO_TITLE_CHARS, deriveSourceTitle, textSourceTitle } from './sourceTitle.js';

it.each([
  ['Plain first line\nsecond', 'Plain first line'],
  ['\uFEFF\r\n\t\r\n### Heading\r\nbody', 'Heading'],
  ['* starred item', 'starred item'],
  ['*Emphasis* first', 'Emphasis first'],
  ['#hashtag', 'hashtag'],
  ['#42 needs paint', '#42 needs paint'],
  ['- -5 °C overnight', '-5 °C overnight'],
  ['a*b*c', 'a*b*c'],
  ['One\u0000two\u2028three', 'One two'],
  ['', 'Untitled note'],
  [' \n\t\n', 'Untitled note'],
  ['---\n***\n# \n\u200b\u200d', 'Untitled note'],
  ['x'.repeat(AUTO_TITLE_CHARS), 'x'.repeat(AUTO_TITLE_CHARS)],
])('titles %j as %j', (content, title) => expect(deriveSourceTitle(content)).toBe(title));

it.each(['🌊', '👩‍👩‍👧‍👦', '🇳🇴', 'e\u0301', '👍🏽'])('clips a long run of %s between whole characters', mark => {
  for (let pad = 0; pad < 12; pad++) {
    const title = deriveSourceTitle('x'.repeat(pad) + mark.repeat(90));
    expect(title.length).toBeLessThanOrEqual(AUTO_TITLE_CHARS);
    expect(title.slice(pad, -1).replaceAll(mark, '')).toBe('');
    expect(title.endsWith('…')).toBe(true);
  }
});

it('stays quick and bounded on one enormous line', () => {
  expect(deriveSourceTitle('*'.repeat(50_000) + 'a '.repeat(2_000_000)).length).toBeLessThanOrEqual(AUTO_TITLE_CHARS);
  // One endless combining sequence has no whole-character boundary, so only surrogates are protected.
  expect(deriveSourceTitle('e' + '\u0301'.repeat(500))).toHaveLength(AUTO_TITLE_CHARS);
});

it('prefers any nonblank title', () => {
  expect(textSourceTitle({ title: 'Mine', content: 'First' })).toBe('Mine');
  expect(textSourceTitle({ title: ' \n', content: 'First' })).toBe('First');
});
