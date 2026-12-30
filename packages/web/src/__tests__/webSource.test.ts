import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { VellumApiClient } from '../api/client';
import { ClaimQuotes } from '../components/ClaimQuotes';
import { WebSourceLine } from '../components/WebSource';
import { createSyntheticStore } from '../data/syntheticFallback';

const url = 'https://example.com/tides';
const capturedAt = '2026-01-15T09:30:00Z';
const web = { url, capturedAt };
const spaceId = 'personal-lab';
const input = { spaceId, title: 'Tides', content: 'High water.', why: 'Keep the reading', kind: 'article' as const };
const html = (props: { url?: string; capturedAt?: string }) => renderToStaticMarkup(createElement(WebSourceLine, props));

describe('Web source provenance in the Viewer', () => {
  it('renders an http(s) address as a plain new-tab link beside the capture time', () => {
    for (const address of [url, 'http://example.com/']) {
      const markup = html({ url: address, capturedAt });
      expect(markup).toContain(`href="${address}" target="_blank" rel="noopener noreferrer"`);
      expect(markup).toContain(`dateTime="${capturedAt}"`);
      expect(markup).toContain('2026');
    }
    expect(html({ capturedAt: '2026-01-15' })).toContain('>2026-01-15</time>');
  });

  it.each([
    'javascript:alert(1)', 'JAVASCRIPT:alert(1)', ' javascript:alert(1)', 'java\nscript:alert(1)',
    'data:text/html,x', 'file:///etc/passwd', 'ftp://example.com', 'vbscript:x', '//example.com', '/relative',
  ])('never turns %j into an href', address => {
    expect(html({ url: address })).not.toMatch(/href=|<a /);
  });

  it('renders nothing for a source without provenance', () => {
    expect(html({})).toBe('');
  });

  it('shows provenance with each quoted source', () => {
    const store = createSyntheticStore();
    const source = { ...store.getSource(spaceId, 'src-01')!.source, ...web };
    const markup = renderToStaticMarkup(createElement(ClaimQuotes, {
      claim: { quotes: [{ sourceId: source.id, quote: 'High water' }] } as never,
      sources: new Map([[source.id, source]]), onOpenSource: () => {}, children: null,
    }));
    expect(markup).toContain(`href="${url}"`);
  });

  it('keeps and returns the fields in the standalone study, and validates them', async () => {
    const store = createSyntheticStore();
    const { source } = store.addSource({ ...input, ...web });
    expect(source).toMatchObject(web);
    expect(store.search(spaceId, 'High water', { kinds: ['source'] }).hits).toContainEqual(expect.objectContaining({ id: source.id, ...web }));
    const upload = await store.uploadFileSource({
      spaceId, why: input.why, file: new File(['Tides'], 'tides.txt', { type: 'text/plain' }), ...web,
    });
    expect(upload.source).toMatchObject(web);
    expect(() => store.addSource({ ...input, url: 'javascript:alert(1)' })).toThrow('Invalid url');
    expect(() => store.addSource({ ...input, capturedAt: 'noon' })).toThrow('Invalid capturedAt');
    // Owners using the Viewer may leave both out.
    expect(store.addSource(input).source).not.toHaveProperty('url');
  });

  it('sends the fields with a live file upload', async () => {
    const bodies: FormData[] = [];
    const fetchImpl = vi.fn(async (path: RequestInfo | URL, init?: RequestInit) => {
      if (init?.body instanceof FormData) bodies.push(init.body);
      const body = path === '/auth/providers' ? { enabledProviders: [] }
        : { ok: true, csrfToken: 'proof', principal: { authMethod: 'api_token' } };
      return new Response(JSON.stringify(body), { headers: { 'Content-Type': 'application/json' } });
    });
    const client = new VellumApiClient({ fetchImpl });
    await client.initSession();
    const file = new File(['Tides'], 'tides.txt', { type: 'text/plain' });
    await client.uploadFileSource({ spaceId, file, why: 'Keep', ...web });
    await client.uploadFileSource({ spaceId, file, why: 'Keep' });
    expect(Object.fromEntries(bodies[0]!)).toMatchObject(web);
    expect(bodies[1]!.has('url')).toBe(false);
    expect(bodies[1]!.has('capturedAt')).toBe(false);
  });
});
