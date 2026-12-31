import { describe, expect, it } from 'vitest';
import { entityHref } from '../lib/entityHref';
import { parseHashRoute } from '../routes';

describe('viewer hash routes', () => {
  it('round-trips reserved characters and Unicode in entity deep links', () => {
    const entity = 'A/B?x=1 & #2+3';
    const space = '研究 + lab';
    expect(parseHashRoute(entityHref(entity, space))).toMatchObject({ view: 'entity', entity, space });
  });

  it('accepts slash-prefixed views but only honors space on entity pages', () => {
    expect(parseHashRoute('#/claims?tab=contradictions&space=other')).toMatchObject({
      view: 'claims', tab: 'contradictions', space: undefined,
    });
  });

  it('falls back for unknown views and tabs', () => {
    expect(parseHashRoute('#missing?tab=invalid')).toMatchObject({ view: 'overview', tab: undefined });
  });
});
