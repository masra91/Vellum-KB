import { fenceUntrustedSource, UNTRUSTED_SOURCE_DELIMITER_NOTE } from '@vellum/core';
import { describe, expect, it } from 'vitest';
import { splitHighlight, splitSnippet } from '../lib/format';
import { fileBadge, fileMime, fileProblem, isFileSource, isRasterImage } from '../lib/sourceFiles';
import { createSyntheticStore } from '../data/syntheticFallback';

describe('Search excerpts', () => {
  const begin = UNTRUSTED_SOURCE_DELIMITER_NOTE;
  const fenced = fenceUntrustedSource('Record', 'log');
  const plain = (text: string) => splitHighlight(text, 'record').map(part => part.text).join('');

  it('preserves literal markers, whitespace and escaped IDs inside a valid collision-safe envelope', () => {
    const id = 'bay "3"\\east';
    const tag = JSON.stringify(id);
    const body = '  Record\n--- SOURCE [END] ' + tag + ' ---\n--- SOURCE END ' + tag + '# ---\n ';
    const wrapped = fenceUntrustedSource(body, id);
    expect(wrapped).toContain('Source ' + tag + '##\n');
    expect(plain(wrapped)).toBe(body);
    expect(plain(fenceUntrustedSource('', id))).toBe('');
  });

  it.each([
    ['prefix', 'prefix ' + fenced],
    ['trailing newline', fenced + '\n'],
    ['truncated footer', fenced.slice(0, -1)],
    ['different source', fenced.replace('Source "log"', 'Source "other"')],
    ['different suffix', fenced.replace('Source "log"', 'Source "log"#')],
    ['malformed ID', fenced.replaceAll('"log"', '"bad\\x"')],
    ['empty ID', fenced.replaceAll('"log"', '""')],
    ['duplicate footer', fenced.replace('Record', 'Record\n--- SOURCE END "log" ---\nmore')],
    ['noncanonical suffix', fenced.replaceAll('"log"', '"log"#')],
    ['no body separator', [begin, 'Source "log"', '--- SOURCE END "log" ---'].join('\n')],
  ])('keeps the whole input visible for %s', (_reason, text) => {
    expect(plain(text)).toBe(text);
  });

  it('unwraps only for the source associated with a snippet and leaves titles literal', () => {
    expect(splitHighlight(fenced, '', 'log')).toEqual([{ text: 'Record', match: false }]);
    expect(splitHighlight(fenced, '', 'another')).toEqual([{ text: fenced, match: false }]);
    expect(splitHighlight(fenced, '', null)).toEqual([{ text: fenced, match: false }]);
  });

  it('uses source identity for documents, provenance for claims and literal text for entities', () => {
    const hit = { id: 'entry', sourceIds: ['log'], snippet: fenced };
    expect(splitSnippet({ ...hit, kind: 'claim' }, '')).toEqual([{ text: 'Record', match: false }]);
    expect(splitSnippet({ ...hit, kind: 'source' }, '')).toEqual([{ text: fenced, match: false }]);
    expect(splitSnippet({ ...hit, kind: 'entity' }, '')).toEqual([{ text: fenced, match: false }]);
  });

  it('matches repeated literal terms without empty segments, regex wildcards or single letters', () => {
    expect(splitHighlight('PiERpier x 2x4 2.4 pIeR!', 'pier x 2.4')).toEqual([
      { text: 'PiER', match: true }, { text: 'pier', match: true },
      { text: ' x 2x4 ', match: false }, { text: '2.4', match: true },
      { text: ' ', match: false }, { text: 'pIeR', match: true }, { text: '!', match: false },
    ]);
    expect(splitHighlight('µ X', 'µ x')).toEqual([{ text: 'µ X', match: false }]);
  });
});

describe('Browser file types', () => {
  it.each([
    ['LOG.MD', '', 'text/markdown'],
    ['study.pdf', 'application/octet-stream', 'application/pdf'],
    ['log.md', 'text/plain', 'text/markdown'],
    ['log.md', 'text/x-markdown', 'text/markdown'],
    ['log.csv', 'application/vnd.ms-excel', 'text/csv'],
    ['log.txt', 'text/plain; charset=utf-8', 'text/plain'],
  ])('normalizes %s with browser type "%s"', (name, type, expected) => {
    const file = new File(['data'], name, { type });
    expect(fileMime(file)).toBe(expected);
    expect(fileProblem(file)).toBeNull();
  });

  it('recognizes filename-only originals and preserves a matching JPEG extension', () => {
    const { source } = createSyntheticStore().getSource('personal-lab', 'src-01')!;
    const photo = { ...source, originalFilename: 'Harbor.JPEG' };
    expect(isFileSource(photo)).toBe(true);
    expect(fileBadge({ ...photo, mimeType: 'image/jpeg' })).toBe('JPEG');
    expect(fileBadge({ ...photo, mimeType: 'image/png' })).toBe('PNG');
    for (const mime of ['text/html', 'image/svg+xml', 'image/png+xml', 'image/gif; charset=utf-8'])
      expect(isRasterImage(mime)).toBe(false);
  });
});
