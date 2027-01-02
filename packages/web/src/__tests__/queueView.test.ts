import { createElement, isValidElement, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { vellumClient } from '../api/client';
import { createSyntheticStore } from '../data/syntheticFallback';
import { QueueView } from '../views/QueueView';

// There is no DOM here. While `hooks.active` is set, state lives in this array so a test
// can call the view as a function, fire its handlers and call it again to see the result.
const hooks = vi.hoisted(() => ({ active: false, cells: [] as unknown[], next: 0 }));
vi.mock('react', async importOriginal => {
  const actual = await importOriginal<typeof import('react')>();
  const useState = (initial: unknown) => {
    if (!hooks.active) return actual.useState(initial);
    const i = hooks.next++;
    if (i >= hooks.cells.length) hooks.cells.push(typeof initial === 'function' ? initial() : initial);
    return [hooks.cells[i], (value: unknown) => {
      hooks.cells[i] = typeof value === 'function' ? value(hooks.cells[i]) : value;
    }];
  };
  const useMemo = (make: () => unknown, deps: unknown[]) => hooks.active ? make() : actual.useMemo(make, deps);
  const useEffect = (run: () => void, deps?: unknown[]) => { if (!hooks.active) actual.useEffect(run, deps); };
  return { ...actual, useState, useMemo, useEffect };
});

type Props = Record<string, any>;
function elements(node: ReactNode): ReactElement<Props>[] {
  if (Array.isArray(node)) return node.flatMap(elements);
  return isValidElement<Props>(node) ? [node, ...elements(node.props.children)] : [];
}

const { stats, items } = createSyntheticStore().getQueue('personal-lab');
const noop = () => {};

function mount(jobId: string) {
  Object.assign(hooks, { active: true, cells: [] });
  const onSuccess = vi.fn();
  const View = (QueueView as unknown as { type: (props: Props) => ReactNode }).type;
  const all = () => {
    hooks.next = 0;
    return elements(View({ spaceId: 'personal-lab', stats, items: items.filter(w => w.id === jobId), onSuccess, onError: noop }));
  };
  const named = (name: string) => all().filter(el => typeof el.type === 'function' && el.type.name === name);
  return {
    onSuccess,
    all,
    named,
    type: (value: string) => all().find(el => el.props.id === `undo-why-${jobId}`)!.props.onChange({ target: { value } }),
    submit: async () => {
      all().find(el => el.type === 'form')!.props.onSubmit({ preventDefault: noop });
      await new Promise(done => setTimeout(done));
    },
  };
}

describe('Undoing a commit from the work queue', () => {
  afterEach(() => { hooks.active = false; vi.restoreAllMocks(); });

  it('offers the action on completed jobs only', () => {
    const html = renderToStaticMarkup(createElement(QueueView, {
      spaceId: 'personal-lab', stats, items, onSuccess: noop, onError: noop,
    }));
    expect(html.match(/<summary>Undo commit<\/summary>/g)).toHaveLength(items.filter(w => w.status === 'done').length);
    expect(html).toContain('Reason (required)');
  });

  it('requires a reason, then confirms the undo', async () => {
    const undo = vi.spyOn(vellumClient, 'undoWorkCommit').mockResolvedValue({
      workItemId: 'wrk-102', undone: true, idempotentReplay: false, auditEntryId: 'aud-9',
    });
    const view = mount('wrk-102');
    view.type('   ');
    await view.submit();
    expect(undo).not.toHaveBeenCalled();
    expect(view.named('ErrorBanner').map(el => el.props.children)).toEqual(['Enter a reason first.']);
    view.type(' Superseded draft. ');
    await view.submit();
    expect(undo).toHaveBeenCalledExactlyOnceWith('personal-lab', 'wrk-102', 'Superseded draft.');
    expect(view.onSuccess).toHaveBeenCalledWith(expect.stringContaining('aud-9'));
    expect(view.all().find(el => el.props.role === 'status' && el.props.className === 'notice-banner')).toBeTruthy();
  });

  it('names what blocks the undo', async () => {
    vi.spyOn(vellumClient, 'undoWorkCommit').mockResolvedValue({
      workItemId: 'wrk-101', undone: false, code: 'DEPENDENT_WORK',
      dependentWorkItemIds: ['wrk-103'], dependentReviewIds: ['rev-01'], dependentClaimIds: [],
      dependentLinkIds: [], dependentEntityIds: [], dependentDirectiveIds: [],
    });
    const view = mount('wrk-101');
    view.type('Wrong charter.');
    await view.submit();
    const [blocked] = view.named('UndoBlocked');
    const html = renderToStaticMarkup(blocked!);
    for (const text of ['cannot be undone yet', 'Later jobs', 'wrk-103', 'Reviews and merges', 'rev-01']) expect(html).toContain(text);
    expect(html).not.toContain('Claims');
    expect(view.onSuccess).not.toHaveBeenCalled();
  });

  it('includes a Canceled status card that filters to canceled jobs', () => {
    const canceledItem = { ...items[0]!, id: 'wrk-canceled', status: 'cancelled' as const };
    const allItems = [...items, canceledItem];
    const allStats = { ...stats, cancelled: 1 };

    const html = renderToStaticMarkup(createElement(QueueView, {
      spaceId: 'personal-lab', stats: allStats, items: allItems, onSuccess: noop, onError: noop,
    }));
    expect(html).toContain('Canceled');

    Object.assign(hooks, { active: true, cells: [] });
    const View = (QueueView as unknown as { type: (props: Props) => ReactNode }).type;
    const render = () => {
      hooks.next = 0;
      return elements(View({ spaceId: 'personal-lab', stats: allStats, items: allItems, onSuccess: noop, onError: noop }));
    };

    const canceledCard = render().find(el => el.type === 'button' && el.props.label === 'Canceled') ??
      render().find(el => typeof el.type === 'function' && el.type.name === 'MetricCard' && el.props.label === 'Canceled');
    expect(canceledCard).toBeTruthy();
    expect(canceledCard!.props.value).toBe(1);
    canceledCard!.props.onClick();

    const filtered = render();
    const rowIds = filtered.filter(el => el.type === 'article').map(el => el.key);
    expect(rowIds).toEqual(['wrk-canceled']);
    const pressedCard = filtered.find(el => typeof el.type === 'function' && el.type.name === 'MetricCard' && el.props.label === 'Canceled');
    expect(pressedCard!.props.pressed).toBe(true);

    // Clicking the active Canceled card again resets the filter back to all items.
    pressedCard!.props.onClick();
    expect(render().filter(el => el.type === 'article')).toHaveLength(allItems.length);
  });
});
