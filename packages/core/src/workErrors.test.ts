import { describe, expect, it } from 'vitest';
import { sanitizeWorkError } from './workErrors.js';

describe('stack-frame redaction', () => {
  it('keeps ordinary prose and resets pending parentheses at each line', () => {
    expect(sanitizeWorkError('closed ) at noon (pending\r\nsecond ) at noon')).toBe(
      'closed ) at noon (pending\nsecond ) at noon',
    );
    expect(sanitizeWorkError('failed\tat\u00a0fn.$_<> (native) after')).toBe('failed');
    expect(sanitizeWorkError('failed at at (native)')).toBe('failed');
    expect(sanitizeWorkError('failed at (pending at fn (native)')).toBe('failed');
    expect(sanitizeWorkError('failed at (pending at /workspace/task.js:2')).toBe('failed');
    expect(sanitizeWorkError('failed at fn (/workspace/private')).toBe('failed');
    expect(sanitizeWorkError('failed at fn (C:\\work\\private')).toBe('failed');
    expect(sanitizeWorkError('failed at fn (file:///private')).toBe('failed');
    expect(sanitizeWorkError('failed\n\u00a0at worker (unfinished\nnext')).toBe('failed\nnext');
  });

  it('redacts plain and JSON-escaped drive paths and embedded quoted assignments', () => {
    const path = 'C:\\private\\worker.ts:42:1';
    const diagnostics = JSON.stringify({ path, password: 'value"hidden' });
    expect(sanitizeWorkError('open:' + path)).toBe('open:[path]');
    expect(sanitizeWorkError(diagnostics)).not.toMatch(/private|worker|hidden/);
  });

  it.each([' at (', ' at fn ('])('scales linearly for malformed %j candidates', (fragment) => {
    // Measure the entire sanitizer with a real clock. Warm up JIT and use the median
    // to limit scheduler/GC noise, and verify the scanner really traverses the suffix.
    const warmup = 'error' + fragment.repeat(2_000) + 'end';
    for (let i = 0; i < 5; i++) sanitizeWorkError(warmup, warmup.length);
    const sizes = [2_000, 4_000, 8_000, 16_000];
    const times = sizes.map((size) => {
      const text = 'error' + fragment.repeat(size) + 'end';
      expect(sanitizeWorkError(text, text.length)).toBe(text);
      expect(sanitizeWorkError(text + ')')).toBe('error');
      const samples = Array.from({ length: 11 }, () => {
        const start = process.hrtime.bigint();
        sanitizeWorkError(text, text.length);
        return Number(process.hrtime.bigint() - start) / 1e6;
      });
      return samples.sort((a, b) => a - b)[5]!;
    });
    console.info('Median ms at', sizes, JSON.stringify(fragment), times.map((ms) => ms.toFixed(3)));
    expect(times[3]).toBeLessThan(5);
    // 8x input. Floor the tiny 2k baseline at 0.25ms against sub-millisecond CI jitter,
    // while still failing loudly on quadratic behavior (64x).
    expect(times[3]!).toBeLessThan(Math.max(times[0]!, 0.25) * 16);
  });
});
