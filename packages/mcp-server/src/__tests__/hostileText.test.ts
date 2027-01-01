import { expect, it } from 'vitest';
import { MissingCommitHistoryError } from '@vellum/core';
import { hostileStrings } from '../../../core/test/hostileText.js';
import { mapDomainErrorToStatus } from '../httpShared.js';
import { mcpErrorMessage, redactSensitiveText, sanitizeErrorMessage } from '../responses.js';

it('bounds and redacts any error text without splitting a character', () => {
  for (const text of hostileStrings().map(text => text.toWellFormed())) {
    for (const message of [
      redactSensitiveText(text), redactSensitiveText(text, 80), sanitizeErrorMessage(new Error(text)), mcpErrorMessage(new Error(text)),
    ]) {
      expect(message.length).toBeLessThanOrEqual(300);
      expect(message.isWellFormed(), JSON.stringify(text).slice(0, 200)).toBe(true);
    }
    expect(redactSensitiveText(text.replace(/[\r\n]/g, ' ').slice(0, 100) + ' password=hunter2-sample')).not.toContain('hunter2');
  }
});

it('reports missing commit history as a conflict the caller can read', () => {
  const error = new MissingCommitHistoryError();
  expect(mapDomainErrorToStatus(error)).toBe(409);
  expect(sanitizeErrorMessage(error)).toBe(error.message);
  expect(mcpErrorMessage(new MissingCommitHistoryError('work-9'))).toBe('Cannot undo commit: commit history was not recorded for later job work-9.');
});
