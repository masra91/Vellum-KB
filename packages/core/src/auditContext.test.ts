import { describe, expect, it } from 'vitest';
import {
  addSourceReason, auditWhy, checkReason, clipLine, decisionReason, failWorkReason, suppliedWhy, uploadFileReason, whyOr,
} from './auditContext.js';
import type { ReviewRecord } from './contracts.js';

describe('audit context', () => {
  it('stores a supplied reason as given and treats a blank one as omitted', () => {
    expect(suppliedWhy('  two\nlines ')).toBe('two\nlines');
    for (const blank of [undefined, '', ' \t\n\u00a0']) expect(suppliedWhy(blank)).toBeUndefined();
    expect(suppliedWhy('x'.repeat(2048))).toHaveLength(2048);
    expect(() => suppliedWhy('x'.repeat(2049))).toThrow('Invalid why: use at most 2048 characters');
    expect(auditWhy(whyOr(' Mine ', 'Automatic'), undefined)).toBe('Mine');
    expect(auditWhy(whyOr(' ', 'Automatic'), undefined)).toBe('Automatic');
  });

  it('requires a reason only where the operation passes one as plain text', () => {
    for (const blank of ['', '  ']) expect(() => checkReason(blank)).toThrow('A reason (why) is required');
    expect(() => checkReason(undefined as unknown as string)).toThrow('A reason (why) is required');
    expect(() => checkReason(whyOr('', 'Automatic'))).not.toThrow();
  });

  it('clips to one line without splitting a character', () => {
    expect(clipLine(' a\r\n\u0000\u2028b\tc ')).toBe('a b c');
    expect(clipLine('x'.repeat(200))).toHaveLength(200);
    const clipped = clipLine('🌊'.repeat(150));
    expect(clipped.length).toBeLessThanOrEqual(200);
    expect(clipped).toMatch(/^(🌊)+…$/u);
    expect(auditWhy(addSourceReason({}), { source: { title: 'x'.repeat(5000) } })).toHaveLength(200);
  });

  it('names an upload by its title, else its file name', () => {
    expect(uploadFileReason({ title: ' ', filename: 'a.pdf' }).auto()).toBe('Uploaded file: a.pdf');
    expect(uploadFileReason({ title: 'Survey', filename: 'a.pdf' }).auto()).toBe('Uploaded file: Survey');
  });

  it('describes each kind of decision, keeping the answer visible after a long question', () => {
    const review = {
      kind: 'clarification', question: 'Which span?', detail: 'Bridge log', options: [{ id: 'east', label: 'The eastern span' }],
    } as unknown as ReviewRecord;
    const text = (input: Parameters<typeof decisionReason>[0], change: Partial<ReviewRecord> = {}) =>
      auditWhy(decisionReason(input), { review: { ...review, ...change } });
    expect(text({ optionId: 'east' })).toBe('Chose "The eastern span": Which span?');
    expect(text({ optionId: 'dismiss' })).toBe('Dismissed: Which span?');
    expect(text({ answerText: 'East,\nI think' })).toBe('Answered "Which span?": East, I think');
    expect(text({ optionId: 'east', answerText: 'East' })).toBe('Answered "Which span?": East (chose The eastern span)');
    expect(text({ optionId: 'undo' }, { kind: 'entity_merge' })).toBe('Undid merge: Which span?');
    expect(text({ optionId: 'approve' }, { kind: 'source_approval' })).toBe('Approved source: Bridge log');
    expect(text({ optionId: 'reject' }, { kind: 'source_approval' })).toBe('Declined source: Bridge log');
    const long = text({ optionId: 'east', answerText: 'word '.repeat(2000) }, { question: 'why '.repeat(500) });
    expect(long.length).toBeLessThanOrEqual(200);
    expect(long).toMatch(/": word word .*… \(chose The eastern span\)$/);
  });

  it('redacts a failure, including one whose message is missing', () => {
    expect(auditWhy(failWorkReason({ error: 'Offline password=sample-pass' }), undefined)).not.toContain('sample-pass');
    expect(auditWhy(failWorkReason({ error: '' }), undefined).trim()).not.toBe('');
  });
});
