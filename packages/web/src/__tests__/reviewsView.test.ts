import type { ReviewRecord } from '@vellum/core';
import { createElement, isValidElement, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { vellumClient } from '../api/client';
import { createSyntheticStore } from '../data/syntheticFallback';
import { ReviewsView } from '../views/ReviewsView';
import { SourceApprovals } from '../views/SourceApprovals';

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

function elementText(node: ReactNode): string {
  if (Array.isArray(node)) return node.map(elementText).join('');
  if (isValidElement<Props>(node)) return elementText(node.props.children);
  return typeof node === 'string' || typeof node === 'number' ? String(node) : '';
}

function mount(review: ReviewRecord, onSuccess: (message: string) => void = noop) {
  Object.assign(hooks, { active: true, cells: [] });
  const View = (ReviewsView as unknown as { type: (props: Props) => ReactNode }).type;
  const all = () => {
    hooks.next = 0;
    return elements(View({ spaceId: 'personal-lab', openList: review.status === 'open' ? [review] : [], resolvedList: review.status === 'open' ? [] : [review],
      onSuccess, onError: noop, onOpenSource: noop }));
  };
  return {
    type: (id: string, value: string) => all().find(el => el.props.id === id)!.props.onChange({ target: { value } }),
    resolvedTab: () => all().find(el => el.props.label === 'Review queue filter')!.props.onChange('resolved'),
    buttons: () => all().filter(el => el.type === 'button').map(el => elementText(el)),
    click: async (name: string) => {
      all().find(el => el.type === 'button' && elementText(el).startsWith(name))!.props.onClick();
      await new Promise(done => setTimeout(done));
    },
    errors: () => all().filter(el => typeof el.type === 'function' && el.type.name === 'ErrorBanner')
      .map(el => el.props.children),
  };
}
const render = (openList: ReviewRecord[]) => renderToStaticMarkup(createElement(ReviewsView, {
  spaceId: 'personal-lab', openList, resolvedList: [], onSuccess: noop, onError: noop, onOpenSource: noop,
}));
const open = createSyntheticStore().listReviews('personal-lab', 'open');
const only = (kind: ReviewRecord['kind']) => render(open.filter(r => r.kind === kind));

const resolved = { optionId: undefined, answerText: undefined, note: undefined, why: undefined };

describe('Review Queue controls', () => {
  it.each(['contradiction', 'entity_merge', 'directive'] as const)('offers each choice on a %s as its own button, with none preselected', kind => {
    const html = only(kind);
    const reviews = open.filter(r => r.kind === kind);
    expect(html.match(/class="review-option /g)).toHaveLength(reviews.flatMap(r => r.options).length);
    expect(html).not.toMatch(/aria-pressed|checked|Record decision/);
    // The only text box is an optional note, tucked away until asked for.
    expect(html.match(/<textarea/g)).toHaveLength(reviews.length);
    expect(html.match(/<details class="disclosure"><summary>Add a note<\/summary>/g)).toHaveLength(reviews.length);
    expect(html.includes('>Dismiss</button>')).toBe(kind !== 'directive');
  });

  it('asks a question with one answer box, and stays available during a companion claim', () => {
    const html = render([{
      ...open[0]!, kind: 'missing_info', options: [], claimedByConnectionId: 'companion',
      claimedByPrincipalId: 'member', claimExpiresAt: '2099-01-01T00:00:00.000Z',
    }]);
    expect(html).toMatch(/<label for="answer-rev-0\d"[^>]*>Your answer<\/label>/);
    expect(html).toContain('>Send answer</button>');
    expect(html).toContain('>Dismiss</button>');
    expect(html.split('<details')[0]!.match(/<textarea/g)).toHaveLength(1);
    expect(html).not.toMatch(/<details[^>]* open/);
    expect(html).not.toContain('disabled=');
  });
});

describe('Deciding a review', () => {
  const question: ReviewRecord = { ...open[0]!, id: 'question', kind: 'missing_info', options: [] };
  const choice: ReviewRecord = { ...open.find(r => r.kind === 'contradiction')!, id: 'choice' };
  const merged: ReviewRecord = {
    ...open.find(r => r.kind === 'entity_merge')!, id: 'merge', status: 'resolved',
    resolution: { optionId: 'merge', resolvedBy: 'owner', resolvedAt: '2027-01-01T00:00:00Z' },
  };
  const send = () => vi.spyOn(vellumClient, 'resolveReview').mockResolvedValue({ review: question, auditEntryId: 'audit' });
  afterEach(() => {
    hooks.active = false;
    vi.restoreAllMocks();
  });

  it.each(['', '  \n\t '])('dismisses without a reason while the note is %j', async note => {
    const resolve = send();
    const view = mount(question);
    view.type('note-question', note);
    await view.click('Dismiss');
    expect(resolve).toHaveBeenCalledExactlyOnceWith('personal-lab', 'question', { ...resolved, optionId: 'dismiss' });
    expect(view.errors()).toEqual([]);
  });

  it('saves the note as the reason in the history and as guidance for agents', async () => {
    const resolve = send();
    const view = mount(question);
    view.type('note-question', ' The signature is immaterial. ');
    await view.click('Dismiss');
    const note = 'The signature is immaterial.';
    expect(resolve).toHaveBeenCalledExactlyOnceWith('personal-lab', 'question', { ...resolved, optionId: 'dismiss', note, why: note });
  });

  it('sends an answer exactly as typed, and asks for one when it is blank', async () => {
    const resolve = send();
    const view = mount(question);
    await view.click('Send answer');
    expect(resolve).not.toHaveBeenCalled();
    expect(view.errors()).toEqual(['Write an answer first.']);
    view.type('answer-question', ' The east office,\n I think. ');
    await view.click('Send answer');
    expect(resolve).toHaveBeenCalledExactlyOnceWith('personal-lab', 'question', { ...resolved, answerText: ' The east office,\n I think. ' });
  });

  it('sends a choice with one click, and keeps the note when saving fails', async () => {
    const resolve = send().mockRejectedValueOnce(new Error('Offline'));
    const view = mount(choice);
    view.type('note-choice', 'Checked twice.');
    const [option] = choice.options;
    await view.click(option!.label);
    expect(view.errors()).toEqual(['Offline']);
    await view.click(option!.label);
    expect(resolve).toHaveBeenCalledTimes(2);
    expect(resolve).toHaveBeenLastCalledWith('personal-lab', 'choice',
      { ...resolved, optionId: option!.id, note: 'Checked twice.', why: 'Checked twice.' });
  });

  it('lets the owner answer a contradiction in words when no choice fits', async () => {
    const resolve = send();
    const view = mount(choice);
    await view.click('None of these fit');
    expect(view.errors()).toEqual(['Write a note first.']);
    view.type('note-choice', 'Both readings predate the refit.');
    await view.click('None of these fit');
    expect(resolve).toHaveBeenCalledExactlyOnceWith('personal-lab', 'choice', { answerText: 'Both readings predate the refit.' });
  });

  it('undoes an approved merge, and reports a refusal on the card', async () => {
    const resolve = send().mockRejectedValueOnce(new Error('Undo the later merge first'));
    const messages: string[] = [];
    const view = mount(merged, message => messages.push(message));
    view.resolvedTab();
    await view.click('Undo merge');
    expect(view.errors()).toEqual(['Undo the later merge first']);
    await view.click('Undo merge');
    expect(resolve).toHaveBeenLastCalledWith('personal-lab', 'merge', { optionId: 'undo' });
    expect(messages).toEqual(['Merge undone. Audit entry audit.']);
  });

  it.each([
    ['a declined merge', { resolution: { ...merged.resolution!, optionId: 'keep-separate' } }],
    ['a dismissed merge', { status: 'dismissed' as const }],
    ['a merge already undone', { mergeUndoneAt: '2027-01-02T00:00:00Z' }],
    ['another kind of review', { kind: 'directive' as const, resolution: { ...merged.resolution!, optionId: 'accept' } }],
  ])('offers no undo on %s', (_label, change) => {
    const view = mount({ ...merged, ...change });
    view.resolvedTab();
    expect(view.buttons()).not.toContain('Undo merge');
  });

  it('undoes a merge in the demo once and records it', () => {
    const store = createSyntheticStore();
    const undo = () => store.resolveReview('personal-lab', 'rev-02', { optionId: 'undo' });
    expect(undo).toThrow(/only an approved entity merge/);
    store.resolveReview('personal-lab', 'rev-02', { optionId: 'merge' });
    const { review, idempotentReplay } = undo();
    expect(review.mergeUndoneAt).toBeTruthy();
    expect(idempotentReplay).toBeUndefined();
    expect(undo()).toMatchObject({ idempotentReplay: true, review: { mergeUndoneAt: review.mergeUndoneAt } });
    expect(store.queryAudit({ spaceId: 'personal-lab' }).entries[0]!.why).toMatch(/^Undid merge: /);
  });
});

describe('Source approval batches', () => {
  it('groups by connection and import window, with individual, group and global controls', () => {
    const source = open.find(r => r.kind === 'source_approval')!;
    const html = render([source, { ...source, id: 'two' }, { ...source, id: 'three', raisedByConnection: 'another' },
      { ...source, id: 'four', createdAt: '2001-01-01T00:00:00Z' }, open[0]!]);
    expect(html.match(/Select this import/g)).toHaveLength(3);
    expect(html.match(/Select source /g)).toHaveLength(4);
    expect(html).toContain('Select all pending sources');
    expect(html).toContain('Shared note');
    expect(html.match(/aria-label="(Approve|Decline) /g)).toHaveLength(8);
    expect(html).toContain('Approve selected (0)');
    expect(html).toContain('Decline selected (0)');
  });

  it.each([['Approve', 'approve'], ['Decline', 'reject']] as const)('%ss one row directly and leaves the selection alone', async (verb, optionId) => {
    const source = open.find(r => r.kind === 'source_approval')!;
    const reviews = [{ ...source, detail: 'First' }, { ...source, id: 'two', detail: 'Second' }];
    const resolve = vi.spyOn(vellumClient, 'resolveSourceApprovalBatch').mockImplementation(async (_space, input) => ({
      succeeded: input.reviewIds.map(reviewId => ({ reviewId, auditEntryId: 'audit' })), failed: [],
    }) as never);
    Object.assign(hooks, { active: true, cells: [] });
    const messages: string[] = [];
    const all = () => {
      hooks.next = 0;
      return elements(SourceApprovals({ spaceId: 'personal-lab', reviews, disabled: false, onBusy: noop,
        onSuccess: message => messages.push(message), onOpenSource: noop }));
    };
    try {
      const press = async (name: string) => {
        all().find(el => el.type === 'button' && (el.props['aria-label'] ?? elementText(el)) === name)!.props.onClick();
        await new Promise(done => setTimeout(done));
      };
      all().find(el => el.props['aria-label'] === 'Select source two')!.props.onChange({ target: { checked: true } });
      await press(verb + ' First');
      expect(resolve).toHaveBeenCalledExactlyOnceWith('personal-lab', { reviewIds: [source.id], optionId, why: undefined });
      expect(messages).toEqual([`${verb}d “First”.`]);
      await press(verb + ' selected (1)');
      expect(resolve).toHaveBeenLastCalledWith('personal-lab', { reviewIds: ['two'], optionId, why: undefined });
    } finally {
      hooks.active = false;
      vi.restoreAllMocks();
    }
  });

  it.each(['approve', 'reject'] as const)('applies %s only to source reviews in the demo', async optionId => {
    const store = createSyntheticStore();
    const input = { reviewIds: ['rev-01', 'rev-03', 'missing'], optionId, why: 'Checked the import' };
    const result = await store.resolveSourceApprovalBatch('personal-lab', input);
    expect(result.succeeded).toMatchObject([{ reviewId: 'rev-03' }]);
    expect(result.failed).toMatchObject([{ reviewId: 'rev-01' }, { reviewId: 'missing' }]);
    expect(store.getSource('personal-lab', 'src-12')?.source.status).toBe(optionId === 'approve' ? 'accepted' : 'blocked');
    expect((await store.resolveSourceApprovalBatch('personal-lab', input)).succeeded)
      .toMatchObject([{ idempotentReplay: true }]);
  });
});
