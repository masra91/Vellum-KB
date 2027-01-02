import { createElement, isValidElement, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { vellumClient } from '../api/client';
import { CreateSpaceModal } from '../components/CreateSpaceModal';
import { SourceReaderDrawer } from '../components/SourceReaderDrawer';
import { createSyntheticStore } from '../data/syntheticFallback';
import { useEscape } from '../lib/useFocusTrap';
import { EntitiesClaimsView } from '../views/EntitiesClaimsView';
import { EntityPageView } from '../views/EntityPageView';
import { GraphView } from '../views/GraphView';
import { OverviewView } from '../views/OverviewView';
import { QueueView } from '../views/QueueView';

// Lightweight hook harness (same pattern as queueView.test.ts / reviewsView.test.ts)
// so stateful views can be exercised without a DOM environment.
const hooks = vi.hoisted(() => ({
  active: false,
  cells: [] as unknown[],
  refs: [] as Array<{ current: unknown }>,
  effects: [] as Array<{ run: () => void | (() => void); deps?: unknown[]; cleanup?: () => void }>,
  pendingEffects: [] as Array<() => void>,
  next: 0,
  refNext: 0,
  effectNext: 0,
}));

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>();
  const depsChanged = (prev?: unknown[], next?: unknown[]) =>
    !prev || !next || prev.length !== next.length || next.some((v, i) => !Object.is(v, prev[i]));
  return {
    ...actual,
    useState: (initial: unknown) => {
      if (!hooks.active) return actual.useState(initial);
      const i = hooks.next++;
      if (i >= hooks.cells.length) hooks.cells.push(typeof initial === 'function' ? (initial as () => unknown)() : initial);
      return [hooks.cells[i], (value: unknown) => {
        hooks.cells[i] = typeof value === 'function' ? (value as (prev: unknown) => unknown)(hooks.cells[i]) : value;
      }];
    },
    useMemo: (make: () => unknown, deps: unknown[]) => hooks.active ? make() : actual.useMemo(make, deps),
    useCallback: (fn: unknown, deps: unknown[]) => hooks.active ? fn : actual.useCallback(fn as (...args: unknown[]) => unknown, deps),
    useSyncExternalStore: (
      subscribe: (onStoreChange: () => void) => () => void,
      getSnapshot: () => unknown,
      getServerSnapshot?: () => unknown,
    ) => hooks.active
      ? (getServerSnapshot ? getServerSnapshot() : getSnapshot())
      : actual.useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot),
    useRef: (initial: unknown) => {
      if (!hooks.active) return actual.useRef(initial);
      const i = hooks.refNext++;
      if (i >= hooks.refs.length) hooks.refs.push({ current: initial });
      return hooks.refs[i]!;
    },
    useEffect: (run: () => void | (() => void), deps?: unknown[]) => {
      if (!hooks.active) return actual.useEffect(run, deps);
      const i = hooks.effectNext++;
      const prev = hooks.effects[i];
      if (!prev || depsChanged(prev.deps, deps)) {
        const entry: { run: () => void | (() => void); deps?: unknown[]; cleanup?: () => void } = { run, deps };
        hooks.effects[i] = entry;
        hooks.pendingEffects.push(() => {
          prev?.cleanup?.();
          const cleanup = run();
          if (typeof cleanup === 'function') entry.cleanup = cleanup;
        });
      }
    },
  };
});

type Props = Record<string, any>;
function elements(node: ReactNode): ReactElement<Props>[] {
  if (Array.isArray(node)) return node.flatMap(elements);
  if (!isValidElement<Props>(node)) return [];
  return [node, ...elements(node.props.children), ...elements(node.props.actions)];
}

function elementText(node: ReactNode): string {
  if (Array.isArray(node)) return node.map(elementText).join('');
  if (isValidElement<Props>(node)) return elementText(node.props.children);
  return typeof node === 'string' || typeof node === 'number' ? String(node) : '';
}

function resetHooks() {
  for (const eff of hooks.effects) eff.cleanup?.();
  hooks.active = false;
  hooks.cells = [];
  hooks.refs = [];
  hooks.effects = [];
  hooks.pendingEffects = [];
  hooks.next = 0;
  hooks.refNext = 0;
  hooks.effectNext = 0;
}

function startHooks() {
  resetHooks();
  hooks.active = true;
}

function flushEffects() {
  const queue = hooks.pendingEffects.splice(0);
  for (const run of queue) run();
}

const flushPromises = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
const noop = () => {};

const store = createSyntheticStore();
const entities = store.listEntities('personal-lab').entities;
const claims = store.listClaims('personal-lab').claims;
const sources = store.listSources('personal-lab').sources;
const overview = store.getOverview('personal-lab');
const graph = store.getGraph('personal-lab');
const openReviews = store.listReviews('personal-lab', 'open');

describe('Entities & Claims empty states and capitalized kind chips', () => {
  afterEach(() => {
    resetHooks();
    vi.restoreAllMocks();
  });

  it('capitalizes entity kind filter chips to match GraphView', () => {
    const html = renderToStaticMarkup(createElement(EntitiesClaimsView, {
      entities,
      claims,
      sources,
      initialTab: 'entities',
      onInspectInGraph: noop,
      onOpenSource: noop,
      onJumpToReviews: noop,
    }));
    for (const label of ['All kinds', 'Person', 'Project', 'Place', 'System', 'Concept', 'Decision']) {
      expect(html).toContain(`>${label}</button>`);
    }
    expect(html).not.toContain('>person</button>');
    expect(html).not.toContain('>project</button>');
  });

  it('renders zero-filter empty state with Clear filters on Entities and restores results', () => {
    startHooks();
    const View = (EntitiesClaimsView as unknown as { type: (props: Props) => ReactNode }).type;
    const render = () => {
      hooks.next = 0;
      hooks.refNext = 0;
      hooks.effectNext = 0;
      return elements(View({
        entities,
        claims,
        sources,
        initialTab: 'entities',
        onInspectInGraph: noop,
        onOpenSource: noop,
        onJumpToReviews: noop,
      }));
    };

    const searchField = render().find((el) => typeof el.type === 'function' && el.type.name === 'SearchField')!;
    searchField.props.onChange('zzznomatchzzz');

    const emptyEls = render();
    const emptyState = emptyEls.find((el) => typeof el.type === 'function' && el.type.name === 'EmptyState');
    expect(emptyState?.props.title).toBe('No matching entities');
    const clearBtn = emptyEls.find((el) => el.type === 'button' && elementText(el) === 'Clear filters');
    expect(clearBtn).toBeTruthy();

    clearBtn!.props.onClick();
    const restored = render();
    expect(restored.filter((el) => el.type === 'article')).toHaveLength(entities.length);
  });

  it('renders zero-filter empty state with Clear filters on Claims and restores results', () => {
    startHooks();
    const View = (EntitiesClaimsView as unknown as { type: (props: Props) => ReactNode }).type;
    const render = () => {
      hooks.next = 0;
      hooks.refNext = 0;
      hooks.effectNext = 0;
      return elements(View({
        entities,
        claims,
        sources,
        initialTab: 'claims',
        onInspectInGraph: noop,
        onOpenSource: noop,
        onJumpToReviews: noop,
      }));
    };

    const searchField = render().find((el) => typeof el.type === 'function' && el.type.name === 'SearchField')!;
    searchField.props.onChange('zzznomatchzzz');

    const emptyEls = render();
    const emptyState = emptyEls.find((el) => typeof el.type === 'function' && el.type.name === 'EmptyState');
    expect(emptyState?.props.title).toBe('No matching claims');
    const clearBtn = emptyEls.find((el) => el.type === 'button' && elementText(el) === 'Clear filters');
    expect(clearBtn).toBeTruthy();

    clearBtn!.props.onClick();
    const restored = render();
    expect(restored.filter((el) => el.type === 'article')).toHaveLength(claims.length);
  });
});

describe('OverviewView greeting fallback and CTA classes', () => {
  it('omits hardcoded Mason fallback when displayName is empty or whitespace', () => {
    for (const displayName of ['', '   ']) {
      const html = renderToStaticMarkup(createElement(OverviewView, {
        overview,
        graph,
        openReviews,
        theme: 'light',
        displayName,
        onNavigate: noop,
        onOpenEntity: noop,
        onOpenAddSource: noop,
      }));
      expect(html).toContain('Welcome back.');
      expect(html).not.toContain('Welcome back, Mason.');
      expect(html).not.toContain('Mason');
    }

    const named = renderToStaticMarkup(createElement(OverviewView, {
      overview,
      graph,
      openReviews,
      theme: 'light',
      displayName: 'Ada Lovelace',
      onNavigate: noop,
      onOpenEntity: noop,
      onOpenAddSource: noop,
    }));
    expect(named).toContain('Welcome back, Ada.');
    expect(named).toContain('Open full graph →');
    expect(named).toContain('Open Reviews →');
    expect(named).toContain('section-head__cta');
    expect(named).toContain('section-head__badge');
  });
});

describe('GraphView inspector error state and retry', () => {
  afterEach(() => {
    resetHooks();
    vi.restoreAllMocks();
  });

  it('shows accessible ErrorBanner with Retry when getEntity fails, retries, and clears on entity switch', async () => {
    const firstId = graph.nodes[0]!.id;
    const secondId = graph.nodes[1]!.id;
    const firstDetail = store.getEntity('personal-lab', firstId)!;
    const secondDetail = store.getEntity('personal-lab', secondId)!;
    const getEntity = vi.spyOn(vellumClient, 'getEntity')
      .mockRejectedValueOnce(new Error('HTTP 500: Backend unavailable'))
      .mockResolvedValueOnce(firstDetail)
      .mockRejectedValueOnce(new Error('HTTP 503: Temporary outage'))
      .mockResolvedValueOnce(secondDetail);

    startHooks();
    const View = (GraphView as unknown as { type: (props: Props) => ReactNode }).type;
    const render = (selectedEntityId: string | null) => {
      hooks.next = 0;
      hooks.refNext = 0;
      hooks.effectNext = 0;
      const tree = View({
        spaceId: 'personal-lab',
        graph,
        sources,
        theme: 'light',
        selectedEntityId,
        onSelectEntity: noop,
        onOpenSource: noop,
      });
      // Populate svgRef (second ref in GraphView) so its wheel listener effect attaches cleanly without a DOM.
      if (hooks.refs[1] && !hooks.refs[1].current) {
        hooks.refs[1].current = { addEventListener: noop, removeEventListener: noop, querySelector: () => null };
      }
      flushEffects();
      return elements(tree);
    };

    // Initial selection fails -> renders accessible error banner with Retry button
    render(firstId);
    await flushPromises();
    const errorTree = render(firstId);
    const banner = errorTree.find((el) => typeof el.type === 'function' && el.type.name === 'ErrorBanner');
    expect(banner).toBeTruthy();
    const retryBtn = errorTree.find((el) => el.type === 'button' && elementText(el) === 'Retry');
    expect(retryBtn).toBeTruthy();
    expect(errorTree[0]?.props.className).toContain('has-inspector');

    // Clicking Retry keeps the inspector mounted with a disabled "Retrying…" state (no empty flash),
    // then displays the entity inspector once the retry resolves.
    retryBtn!.props.onClick();
    const retryingTree = render(firstId);
    expect(retryingTree.find((el) => typeof el.type === 'function' && el.type.name === 'ErrorBanner')).toBeTruthy();
    const retryingBtn = retryingTree.find((el) => el.type === 'button' && elementText(el) === 'Retrying…');
    expect(retryingBtn?.props.disabled).toBe(true);
    expect(retryingTree.find((el) => el.type === 'aside')?.props['aria-busy']).toBe(true);
    await flushPromises();
    const recoveredTree = render(firstId);
    expect(getEntity).toHaveBeenCalledTimes(2);
    expect(recoveredTree.find((el) => typeof el.type === 'function' && el.type.name === 'ErrorBanner')).toBeUndefined();
    expect(recoveredTree.some((el) => el.type === 'h2' && elementText(el) === firstDetail.entity.name)).toBe(true);

    // Selecting another entity after a failure clears the previous error state
    render(firstId);
    const thirdId = firstId;
    getEntity.mockClear();
    // Force a failure on firstId by calling Retry? Already resolved above; instead switch directly to secondId
    // which is mocked to fail on its 1st call (#3 overall) and succeed on a fresh switch/retry.
    render(secondId);
    await flushPromises();
    const secondError = render(secondId);
    expect(secondError.find((el) => typeof el.type === 'function' && el.type.name === 'ErrorBanner')).toBeTruthy();

    // Switching back to thirdId clears the error on the effect pass
    render(thirdId);
    const afterSwitch = render(thirdId);
    expect(afterSwitch.find((el) => typeof el.type === 'function' && el.type.name === 'ErrorBanner')).toBeUndefined();
    await flushPromises();
  });

  it('clears entity-scoped retrying state when switching entities mid-flight', async () => {
    const firstId = graph.nodes[0]!.id;
    const secondId = graph.nodes[1]!.id;
    let resolveDeferred: (() => void) | undefined;
    const deferred = new Promise<never>((_, reject) => {
      resolveDeferred = () => reject(new Error('HTTP 503: Still down'));
    });
    vi.spyOn(vellumClient, 'getEntity')
      .mockRejectedValueOnce(new Error('HTTP 500: Backend unavailable'))
      .mockReturnValueOnce(deferred)
      .mockRejectedValueOnce(new Error('HTTP 503: Second entity down'));

    startHooks();
    const View = (GraphView as unknown as { type: (props: Props) => ReactNode }).type;
    const render = (selectedEntityId: string | null) => {
      hooks.next = 0;
      hooks.refNext = 0;
      hooks.effectNext = 0;
      const tree = View({
        spaceId: 'personal-lab',
        graph,
        sources,
        theme: 'light',
        selectedEntityId,
        onSelectEntity: noop,
        onOpenSource: noop,
      });
      if (hooks.refs[1] && !hooks.refs[1].current) {
        hooks.refs[1].current = { addEventListener: noop, removeEventListener: noop, querySelector: () => null };
      }
      flushEffects();
      return elements(tree);
    };

    render(firstId);
    await flushPromises();
    const retryA = render(firstId).find((el) => el.type === 'button' && elementText(el) === 'Retry')!;
    retryA.props.onClick();
    // Retry on A is now in flight
    expect(render(firstId).find((el) => el.type === 'aside')?.props['aria-busy']).toBe(true);

    // Switch to B while A's retry is still in flight (A's effect aborts without running .then/.catch)
    render(secondId);
    await flushPromises();
    const secondErrorTree = render(secondId);
    const retryB = secondErrorTree.find((el) => el.type === 'button' && elementText(el) === 'Retry');
    expect(retryB).toBeTruthy();
    expect(retryB?.props.disabled).toBe(false);
    expect(secondErrorTree.find((el) => el.type === 'aside')?.props['aria-busy']).toBeUndefined();

    // Settling the aborted promise for A has no effect
    resolveDeferred?.();
    await flushPromises();
  });
});

describe('CreateSpaceModal punctuation-only name guidance', () => {
  afterEach(() => {
    resetHooks();
    vi.restoreAllMocks();
  });

  it('shows plain guidance when name has only punctuation and Space ID was not edited', async () => {
    const createSpace = vi.spyOn(vellumClient, 'createSpace');
    startHooks();
    const render = () => {
      hooks.next = 0;
      hooks.refNext = 0;
      hooks.effectNext = 0;
      return elements(CreateSpaceModal({ onClose: noop, onSuccess: noop }));
    };

    const inputs = render().filter((el) => el.type === 'input');
    const nameInput = inputs[0]!;
    nameInput.props.onChange({ target: { value: '!!!' } });

    const form = render().find((el) => el.type === 'form')!;
    await form.props.onSubmit({ preventDefault: noop });

    const alert = render().find((el) => el.props.role === 'alert');
    expect(elementText(alert)).toBe('Add a letter or number to the name, or enter a Space ID below.');
    expect(createSpace).not.toHaveBeenCalled();

    // Manually entering an invalid slug still reports the ID format error.
    const slugInput = render().filter((el) => el.type === 'input')[1]!;
    slugInput.props.onChange({ target: { value: 'INVALID ID' } });
    await render().find((el) => el.type === 'form')!.props.onSubmit({ preventDefault: noop });
    expect(elementText(render().find((el) => el.props.role === 'alert')))
      .toBe('Start the ID with a lowercase letter or number. Use only those characters and hyphens.');
    expect(createSpace).not.toHaveBeenCalled();
  });
});

describe('EntityPageView ambiguous candidates separation', () => {
  afterEach(() => {
    resetHooks();
    vi.restoreAllMocks();
  });

  it('renders ambiguous entity candidates as separate list items with capitalized kinds', async () => {
    vi.spyOn(vellumClient, 'getEntityPage').mockResolvedValue({
      status: 'ambiguous',
      candidates: [
        { id: 'ent-1', name: 'Kestrel Ferry', kind: 'system' },
        { id: 'ent-2', name: 'Kestrel Dock', kind: 'place' },
      ],
      truncated: false,
      omitted: { candidates: 0 },
    });
    vi.stubGlobal('window', { scrollTo: noop });

    startHooks();
    const render = () => {
      hooks.next = 0;
      hooks.refNext = 0;
      hooks.effectNext = 0;
      const tree = EntityPageView({ spaceId: 'personal-lab', entityId: 'kestrel' });
      flushEffects();
      return tree;
    };

    render();
    await flushPromises();
    const html = renderToStaticMarkup(render() as ReactElement);
    expect(html).toContain('Choose an entity');
    expect(html).toContain('<ul class="entity-page__candidates">');
    expect(html.match(/<li>/g)).toHaveLength(2);
    expect(html).toContain('Kestrel Ferry');
    expect(html).toContain('>System</span>');
    expect(html).toContain('Kestrel Dock');
    expect(html).toContain('>Place</span>');
    expect(html).toContain('href="#entity?entity=ent-1&amp;space=personal-lab"');
    expect(html).toContain('href="#entity?entity=ent-2&amp;space=personal-lab"');
    vi.unstubAllGlobals();
  });

  it('uses type="button" on Retry and clears stale error state when entityId changes', async () => {
    const secondEntityId = graph.nodes[0]!.id;
    const secondPage = store.getEntityPage('personal-lab', secondEntityId);
    vi.spyOn(vellumClient, 'getEntityPage')
      .mockRejectedValueOnce(new Error('HTTP 500: Dossier unavailable'))
      .mockResolvedValueOnce(secondPage);
    vi.stubGlobal('window', { scrollTo: noop });

    startHooks();
    const render = (entityId: string | null) => {
      hooks.next = 0;
      hooks.refNext = 0;
      hooks.effectNext = 0;
      const tree = EntityPageView({ spaceId: 'personal-lab', entityId });
      flushEffects();
      return tree;
    };

    render('ent-broken');
    await flushPromises();
    const errorEls = elements(render('ent-broken'));
    const retryBtn = errorEls.find((el) => el.type === 'button' && elementText(el) === 'Retry');
    expect(retryBtn?.props.type).toBe('button');

    // Switching entityId clears the prior error and loads the new dossier
    render(secondEntityId);
    await flushPromises();
    const html = renderToStaticMarkup(render(secondEntityId) as ReactElement);
    expect(html).not.toContain('Unable to load this page');
    expect(html).toContain(graph.nodes[0]!.name);
    vi.unstubAllGlobals();
  });
});

describe('SourceReaderDrawer prop-change reset and QueueView idle timer gating', () => {
  afterEach(() => {
    resetHooks();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('clears stale SourceReaderDrawer error state when sourceId changes', async () => {
    const goodSource = sources[0]!;
    vi.spyOn(vellumClient, 'getSource')
      .mockRejectedValueOnce(new Error('HTTP 500: Read failed'))
      .mockResolvedValueOnce({ source: goodSource, rawContent: 'Fresh source body.' });
    vi.stubGlobal('HTMLElement', class {});
    vi.stubGlobal('document', { addEventListener: noop, removeEventListener: noop, activeElement: null });
    vi.stubGlobal('window', {
      addEventListener: noop,
      removeEventListener: noop,
      setTimeout: () => 1,
      clearTimeout: noop,
    });

    startHooks();
    const View = (SourceReaderDrawer as unknown as { type: (props: Props) => ReactNode }).type;
    const render = (sourceId: string) => {
      hooks.next = 0;
      hooks.refNext = 0;
      hooks.effectNext = 0;
      const tree = View({ spaceId: 'personal-lab', sourceId, onClose: noop });
      flushEffects();
      return elements(tree);
    };

    render('src-missing');
    await flushPromises();
    expect(render('src-missing').some((el) => typeof el.type === 'function' && el.type.name === 'ErrorBanner')).toBe(true);

    render(goodSource.id);
    await flushPromises();
    const loaded = render(goodSource.id);
    expect(loaded.some((el) => typeof el.type === 'function' && el.type.name === 'ErrorBanner')).toBe(false);
    expect(loaded.some((el) => el.type === 'h2' && elementText(el) === goodSource.title)).toBe(true);
  });

  it('only starts the 5s lease countdown interval in QueueView when a leased item has leaseExpiresAt', () => {
    const setIntervalSpy = vi.spyOn(globalThis, 'setInterval').mockReturnValue(42 as unknown as ReturnType<typeof setInterval>);
    const clearIntervalSpy = vi.spyOn(globalThis, 'clearInterval').mockImplementation(() => {});
    const queue = store.getQueue('personal-lab');
    const idleItems = queue.items.filter((w) => w.status !== 'leased');
    const leasedItem = {
      ...idleItems[0]!,
      id: 'wrk-leased-1',
      status: 'leased' as const,
      leaseExpiresAt: new Date(Date.now() + 60_000).toISOString(),
    };

    startHooks();
    const View = (QueueView as unknown as { type: (props: Props) => ReactNode }).type;
    const render = (items: typeof queue.items) => {
      hooks.next = 0;
      hooks.refNext = 0;
      hooks.effectNext = 0;
      View({ spaceId: 'personal-lab', stats: queue.stats, items, onSuccess: noop, onError: noop });
      flushEffects();
    };

    // No leased jobs -> no interval started
    render(idleItems);
    expect(setIntervalSpy).not.toHaveBeenCalled();

    // A leased job with leaseExpiresAt -> starts interval
    render([...idleItems, leasedItem]);
    expect(setIntervalSpy).toHaveBeenCalledTimes(1);

    // Back to idle -> clears interval
    render(idleItems);
    expect(clearIntervalSpy).toHaveBeenCalledWith(42);
  });

  it('handles Escape in capture phase LIFO order and stops propagation to underlying views', () => {
    let captureListener: ((e: KeyboardEvent) => void) | null = null;
    const addEventListener = vi.fn((type: string, fn: EventListenerOrEventListenerObject, capture?: boolean) => {
      if (type === 'keydown' && capture === true) captureListener = fn as (e: KeyboardEvent) => void;
    });
    const removeEventListener = vi.fn((type: string, fn: EventListenerOrEventListenerObject, capture?: boolean) => {
      if (type === 'keydown' && capture === true && captureListener === fn) captureListener = null;
    });
    vi.stubGlobal('window', { addEventListener, removeEventListener });

    const closeOuterInitial = vi.fn();
    const closeOuterUpdated = vi.fn();
    const closeInner = vi.fn();
    startHooks();

    function Stacked({ outer, inner, outerClose }: { outer: boolean; inner: boolean; outerClose: () => void }) {
      useEscape(outer, outerClose, false);
      useEscape(inner, closeInner, true);
      return null;
    }

    const render = (outer: boolean, inner: boolean, outerClose = closeOuterInitial) => {
      hooks.next = 0;
      hooks.refNext = 0;
      hooks.effectNext = 0;
      Stacked({ outer, inner, outerClose });
      flushEffects();
    };

    render(true, true, closeOuterInitial);
    expect(captureListener).toBeTruthy();

    // Re-rendering the outer overlay with a fresh callback must NOT re-push it above inner or churn listeners.
    render(true, true, closeOuterUpdated);
    expect(addEventListener).toHaveBeenCalledTimes(1);

    // First Escape closes only the topmost overlay and stops propagation (preventing underlying view close).
    const firstEvent = {
      key: 'Escape',
      preventDefault: vi.fn(),
      stopPropagation: vi.fn(),
    } as unknown as KeyboardEvent;
    captureListener!(firstEvent);
    expect(closeInner).toHaveBeenCalledTimes(1);
    expect(closeOuterInitial).not.toHaveBeenCalled();
    expect(closeOuterUpdated).not.toHaveBeenCalled();
    expect(firstEvent.preventDefault).toHaveBeenCalledTimes(1);
    expect(firstEvent.stopPropagation).toHaveBeenCalledTimes(1);

    // Unmounting inner leaves outer active; second Escape invokes outer's latest callback reference.
    render(true, false, closeOuterUpdated);
    const secondEvent = {
      key: 'Escape',
      preventDefault: vi.fn(),
      stopPropagation: vi.fn(),
    } as unknown as KeyboardEvent;
    captureListener!(secondEvent);
    expect(closeOuterInitial).not.toHaveBeenCalled();
    expect(closeOuterUpdated).toHaveBeenCalledTimes(1);
    expect(secondEvent.preventDefault).not.toHaveBeenCalled();
    expect(secondEvent.stopPropagation).toHaveBeenCalledTimes(1);

    // Unmounting all overlays removes the capture listener cleanly.
    render(false, false, closeOuterUpdated);
    expect(captureListener).toBeNull();
  });
});
