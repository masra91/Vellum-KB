import { describe, expect, it } from 'vitest';
import { extractTextDeterministic } from '@vellum/core';
import { classes, scales } from '../src/types.js';
import { generateCorpus, validateCorpus } from '../src/generator.js';
import { binary, readTag } from '../src/files.js';

describe('clean-room data', () => {
  it('keeps the same questions as distractor density increases', () => {
    const { questions } = generateCorpus();
    expect(questions.length).toBeGreaterThanOrEqual(100);
    for (const [key, size] of Object.entries(scales)) {
      const corpus = generateCorpus(key as keyof typeof scales);
      expect(corpus.questions).toEqual(questions);
      expect(corpus.documents).toHaveLength(size);
      expect(new Set(corpus.documents.map(d => d.text)).size).toBe(size);
      expect(new Set(questions.map(q => q.class))).toEqual(new Set(classes));
      for (const kind of classes) expect(questions.filter(q => q.class === kind).length).toBeGreaterThanOrEqual(10);
    }
  });
  it('varies content by seed, reproduces numeric custom scales and rejects invalid inputs', () => {
    expect(generateCorpus(123, 0)).toEqual(generateCorpus(123, 0));
    expect(generateCorpus(60, 1).questions).not.toEqual(generateCorpus(60, 0).questions);
    expect(generateCorpus(5050, 12).documents).toHaveLength(5050);
    expect(() => generateCorpus(12)).toThrow();
    expect(() => generateCorpus('small', -1)).toThrow();
    expect(() => generateCorpus(NaN)).toThrow();
  });
  it('tracks multi-document answers, temporal order and real absent aliases', () => {
    const c = generateCorpus();
    const byId = (id: string) => c.documents.find(d => d.id === id)!;
    for (const q of c.questions) {
      if (q.class === 'multi_hop') {
        expect([2,3,4]).toContain(q.expectedSourceIds.length);
        const docs = q.expectedSourceIds.map(byId);
        for (const d of docs) expect(q.expectedAnswerSubstrings.every(x => d.text.includes(x))).toBe(false);
        expect(docs.slice(0,-1).map(d => d.link?.to)).toEqual(q.expectedEntityIds.slice(1));
      }
      if (q.variant === 'alias') {
        const d = byId(q.expectedSourceIds[0]!);
        expect(d.text).not.toContain(q.anchor);
        expect(d.entity?.aliases).toContain(q.anchor);
      }
      if (q.expectedTemporalOrder)
        expect(q.expectedTemporalOrder.map(id => !!byId(id).recent)).toEqual([false, true]);
      if (q.probe) expect(byId(q.probe.sourceId).file).toBe('flate');
    }
  });
  it('fails loudly on duplicate records, unknown classes and broken citations', () => {
    const c = generateCorpus();
    c.questions[0]!.requiredQuotes[0]!.quote += ' invented';
    expect(() => validateCorpus(c)).toThrow(/truth/);
    const bad = generateCorpus();
    Object.assign(bad.questions[0]!, { class: 'typo' });
    expect(() => validateCorpus(bad)).toThrow();
    const duplicate = generateCorpus();
    duplicate.documents[0]!.id = duplicate.documents[1]!.id;
    expect(() => validateCorpus(duplicate)).toThrow();
  });
  it('produces extractable plain and compressed PDFs and actual raster tags', () => {
    const files = generateCorpus().documents.filter(d => d.file);
    expect(new Set(files.map(d => d.file)).size).toBe(4);
    for (const d of files) {
      const { bytes, mimeType } = binary(d);
      const parsed = extractTextDeterministic(mimeType, bytes);
      if (d.file!.startsWith('scan')) {
        expect(parsed.status).toBe('needs_ocr');
        expect(parsed.text).toBe('');
        expect(bytes.includes(Buffer.from(d.text))).toBe(false);
        expect(readTag(bytes, mimeType)).toBe(d.text);
      } else {
        expect(parsed.method).toBe('pdf_text_layer');
        expect(parsed.text).toBe(d.text);
        expect(bytes.includes(Buffer.from(d.text))).toBe(d.file === 'plain');
      }
    }
    expect(() => readTag(Buffer.from('not a PNG'), 'image/png')).toThrow();
  });
});
