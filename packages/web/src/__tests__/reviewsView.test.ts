import type { ReviewRecord } from '@vellum/core';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { createSyntheticStore } from '../data/syntheticFallback';
import { ReviewsView } from '../views/ReviewsView';

const noop = () => {};
const render = (openList: ReviewRecord[]) => renderToStaticMarkup(createElement(ReviewsView, {
  spaceId: 'personal-lab', openList, resolvedList: [], onSuccess: noop, onError: noop, onOpenSource: noop,
}));
const open = createSyntheticStore().listReviews('personal-lab', 'open');
const only = (kind: ReviewRecord['kind']) => render(open.filter(r => r.kind === kind));

describe('Review Queue controls', () => {
  it.each(['contradiction', 'entity_merge'] as const)('lets the owner answer a %s in words with no option preselected', kind => {
    const html = only(kind);
    expect(html).toContain('Your answer, in your own words');
    expect(html).toMatch(/<label for="answer-rev-0\d"/);
    expect(html).toContain('aria-pressed="false"');
    expect(html).not.toContain('aria-pressed="true"');
  });

  it.each(['source_approval', 'directive'] as const)('keeps a %s a choice between its options', kind => {
    const html = only(kind);
    expect(html).not.toContain('answer-rev');
    expect(html).not.toContain('>Dismiss</button>');
    expect(html.match(/aria-pressed="true"/g)).toHaveLength(1);
  });

  it('lets the owner answer or dismiss a question with an active companion claim', () => {
    const html = render([{
      ...open[0]!, kind: 'missing_info', options: [], claimedByConnectionId: 'companion',
      claimedByPrincipalId: 'member', claimExpiresAt: '2099-01-01T00:00:00.000Z',
    }]);
    expect(html).toContain('>Dismiss</button>');
    expect(html).toContain('Your answer, in your own words');
    expect(html).not.toContain('disabled=');
  });
});
