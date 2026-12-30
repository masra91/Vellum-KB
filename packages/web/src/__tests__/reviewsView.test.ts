import type { ReviewRecord } from '@vellum/core';
import { createElement, isValidElement, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { vellumClient } from '../api/client';
import { createSyntheticStore } from '../data/syntheticFallback';
import { ReviewsView } from '../views/ReviewsView';

// There is no DOM here. While `hooks.active` is set, state lives in this array so a test
// can call the view as a function, fire its handlers and call it again to see the result.
const hooks = vi.hoisted(() => ({ active: false, cells: [] as unknown[], next: 0 }));
vi.mock('react', async importOriginal => {
  const actual = await importOriginal<typeof import('react')>();
  const useState = (initial: unknown) => {
    if (!hooks.active) return actual.useState(initial);
    const i = hooks.next++;
    if (i >= hooks.cells.length) hooks.cells.push(initial);
    return [hooks.cells[i], (value: unknown) => {
      hooks.cells[i] = typeof value === 'function' ? value(hooks.cells[i]) : value;
    }];
  };
  return { ...actual, useState };
});

const noop = () => {};

type Props = Record<string, any>;
function elements(node: ReactNode): ReactElement<Props>[] {
  if (Array.isArray(node)) return node.flatMap(elements);
  return isValidElement<Props>(node) ? [node, ...elements(node.props.children)] : [];
}

function mount(review: ReviewRecord) {
  Object.assign(hooks, { active: true, cells: [] });
  const View = (ReviewsView as unknown as { type: (props: Props) => ReactNode }).type;
  const all = () => {
    hooks.next = 0;
    return elements(View({ spaceId: 'personal-lab', openList: [review], resolvedList: [],
      onSuccess: noop, onError: noop, onOpenSource: noop }));
  };
  return {
    type: (id: string, value: string) => all().find(el => el.props.id === id)!.props.onChange({ target: { value } }),
    dismiss: () => all().find(el => el.type === 'button' && el.props.children === 'Dismiss')!.props.onClick(),
    errors: () => all().filter(el => typeof el.type === 'function' && el.type.name === 'ErrorBanner')
      .map(el => el.props.children),
  };
}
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

describe('Dismissing a question', () => {
  const review: ReviewRecord = { ...open[0]!, id: 'question', kind: 'missing_info', options: [] };
  const send = () => vi.spyOn(vellumClient, 'resolveReview').mockResolvedValue({ review, auditEntryId: 'audit' });
  afterEach(() => {
    hooks.active = false;
    vi.restoreAllMocks();
  });

  it.each(['', '  \n\t '])('sends nothing while the rationale is %j', async rationale => {
    const resolve = send();
    const view = mount(review);
    view.type('why-question', rationale);
    await view.dismiss();
    expect(resolve).not.toHaveBeenCalled();
    expect(view.errors()).toEqual([expect.stringContaining('rationale')]);
  });

  it('sends the rationale the owner wrote', async () => {
    const resolve = send();
    const view = mount(review);
    view.type('why-question', 'The signature is immaterial.');
    await view.dismiss();
    expect(resolve).toHaveBeenCalledExactlyOnceWith('personal-lab', 'question', {
      optionId: 'dismiss', answerText: undefined, note: undefined, why: 'The signature is immaterial.',
    });
  });
});
