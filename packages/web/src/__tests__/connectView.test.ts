import { MCP_TOOL_PERMISSIONS, type McpConnectionRecord } from '@vellum/core';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { App } from '../App';
import { ConnectionCard } from '../components/ConnectionsManager';
import { SpaceChip } from '../components/SpaceChip';
import { copyText } from '../lib/clipboard';
import { ConnectView, resolveMcpEndpoint, type McpClientId } from '../views/ConnectView';

const FALLBACK = 'https://vellum.mason-allen.dev/mcp';
const render = (initialClient?: McpClientId) =>
  renderToStaticMarkup(createElement(ConnectView, { onNotify: () => {}, initialClient }));

afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

describe('resolveMcpEndpoint', () => {
  it.each([
    [{ protocol: 'https:', origin: 'https://kb.example.test' }, 'https://kb.example.test/mcp'],
    [{ protocol: 'http:', origin: 'http://127.0.0.1:4178//' }, 'http://127.0.0.1:4178/mcp'],
  ])('uses the serving web origin %o', (loc, expected) => {
    expect(resolveMcpEndpoint(loc)).toBe(expected);
  });

  it.each([
    undefined,
    {},
    { protocol: 'file:', origin: 'file://' },
    { protocol: 'https:', origin: '' },
    { protocol: 'https:', origin: 'null' },
    { protocol: 'https:' },
  ])('falls back to the hosted endpoint for %o', (loc) => {
    expect(resolveMcpEndpoint(loc)).toBe(FALLBACK);
  });
});

describe('ConnectView', () => {
  it('shows the endpoint, the slash warning and a labelled tab panel', () => {
    const html = render();
    expect(html).toContain(`<code class="connect-endpoint">${FALLBACK}</code>`);
    expect(html).toContain('no trailing slash');
    expect(html).toContain('aria-label="Copy URL"');
    expect(html).not.toContain('aria-live=');
    expect(html.match(/role="tab"/g)).toHaveLength(4);
    expect(html.match(/aria-controls="connect-panel"/g)).toHaveLength(4);
    expect(html).toMatch(/id="connect-panel" role="tabpanel" aria-labelledby="connect-tab-chatgpt"/);
  });

  it('tells a visitor what to choose when a cold start defeats auto-detect', () => {
    const html = render();
    expect(html).toContain('If auto-detect times out while Vellum is starting');
    expect(html).toContain('<strong>OAuth → Automatic registration (DCR)</strong>');
  });

  it.each([
    ['chatgpt', ['Connect ChatGPT', 'Streamable HTTP', 'Client Secret']],
    ['claude', ['Connect Claude', 'claude.ai', 'Client Secret']],
    ['cli', [
      `claude mcp add --transport http vellum ${FALLBACK}`,
      `codex mcp add vellum --url ${FALLBACK}`,
      'streamable-http',
      'Authorization: Bearer &lt;token&gt;',
      'S256',
    ]],
    ['clubhouse', ['Connect Clubhouse', 'headless', 'Client Secret']],
  ] as const)('gives %s its own steps', (client, expected) => {
    const html = render(client);
    expect(html).toContain(`aria-labelledby="connect-tab-${client}"`);
    for (const text of expected) expect(html).toContain(text);
  });

  it('shows every MCP tool and the role descriptions', () => {
    const html = render();
    for (const heading of ['All connections', 'Read only', 'Worker', 'Companion', 'Owner only']) {
      expect(html).toContain(heading);
    }
    for (const tool of Object.keys(MCP_TOOL_PERMISSIONS)) {
      expect(html).toContain(`<code>${tool}</code>`);
    }
    expect(html).toContain(`${Object.keys(MCP_TOOL_PERMISSIONS).length} MCP tools`);
    expect(html).toContain('OAuth additions wait for your approval');
    expect(html).toContain('Existing Admin (legacy) grants retain these capabilities.');
  });

  it('mounts the manager only for sessions permitted to manage connections', () => {
    expect(render()).not.toContain('connections-heading');
    const html = renderToStaticMarkup(createElement(ConnectView, {
      onNotify: () => {}, canManageConnections: true, sessionGen: 1,
    }));
    expect(html).toContain('id="connections-heading" class="connect-panel__title">Connections</h2>');
    expect(html).toContain('Loading connections…');
  });

  it('explains that OAuth connections expire after 30 days without use', () => {
    expect(render('chatgpt')).toContain('Sign in again after 30 days of inactivity.');
    expect(render()).toContain('Connections expire after 30 days of inactivity.');
  });

  it('shows last use and the inactivity deadline and marks an idle connection expired', () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const day = 86400_000;
    const used = Date.now();
    const lastUsedAt = new Date(used).toISOString();
    const expiresAt = new Date(used + 30 * day).toISOString();
    const connection: McpConnectionRecord = {
      connectionId: 'conn_research', tenantId: 'tenant', principalId: 'owner',
      kind: 'oauth', status: 'active', name: 'Research client', clientLabel: 'Claude',
      clientOrigin: 'https://claude.ai', spacePermissions: {}, createdAt: lastUsedAt,
      updatedAt: lastUsedAt, lastUsedAt, expiresAt,
    };
    const card = () => renderToStaticMarkup(createElement(ConnectionCard, {
      connection, spaces: [], onNotify: () => {}, onUpdate: () => {},
    }));

    const active = card();
    expect(active).toContain('>Active</span>');
    expect(active).toContain(`<dt>Last used</dt><dd><time dateTime="${lastUsedAt}">just now</time>`);
    expect(active).toContain(`<dt>Ends if unused by</dt><dd><time dateTime="${expiresAt}">in 30d</time>`);

    vi.setSystemTime(used + 31 * day);
    const expired = card();
    expect(expired).toContain('>Expired</span>');
    expect(expired).toContain(`<time dateTime="${lastUsedAt}">31d ago</time>`);
    expect(expired).not.toContain('Space permissions');
  });

  it('shows the lasting id, owner and last reconnection, and how to bring back a revoked agent', () => {
    const at = new Date().toISOString();
    const connection: McpConnectionRecord = {
      connectionId: 'conn_lasting', tenantId: 'tenant', principalId: 'owner-account', kind: 'oauth', status: 'active',
      name: 'Research client', clientLabel: 'Claude', clientOrigin: 'https://claude.ai', spacePermissions: {},
      createdAt: at, updatedAt: at,
    };
    const card = (change: Partial<McpConnectionRecord>) => renderToStaticMarkup(createElement(ConnectionCard, {
      connection: { ...connection, ...change }, spaces: [], onNotify: () => {}, onUpdate: () => {},
    }));
    const never = card({});
    expect(never).toContain('<code>conn_lasting</code>');
    expect(never).toContain('<dt>Owner</dt><dd><code>owner-account</code></dd>');
    expect(never).not.toContain('Reconnected');
    expect(never).not.toContain('Sign in from the app and select this agent');
    expect(card({ sessionGeneration: 2, reconnectedAt: at })).toContain(`<dt>Reconnected</dt><dd><time dateTime="${at}">just now</time>`);
    expect(card({ status: 'revoked', revokedAt: at })).toContain('Sign in from the app and select this agent');
    expect(card({ status: 'revoked', revokedAt: at, kind: 'bearer' })).not.toContain('Sign in from the app and select this agent');
  });

  it('is what a visitor sees at the connect address before any session exists', () => {
    vi.stubGlobal('window', {
      location: { hash: '#connect', protocol: 'https:', origin: 'https://kb.example.test', search: '' },
    });
    const html = renderToStaticMarkup(createElement(App));
    expect(html).toContain('https://kb.example.test/mcp');
    expect(html).toMatch(/<button[^>]*aria-current="page"[^>]*>(?:(?!<\/button>).)*Connect apps/);
  });
});

describe('active space ID', () => {
  const space = { spaceId: 'harbor-research', name: 'Harbor Research', headSequence: 7 };

  it('is shown with a Copy ID button only when a space is supplied', () => {
    const signedIn = renderToStaticMarkup(
      createElement(ConnectView, { onNotify: () => {}, activeSpace: space }));
    expect(signedIn).toContain('<code class="connect-space-id">harbor-research</code>');
    expect(signedIn).toContain('aria-label="Copy ID"');
    const signedOut = render();
    expect(signedOut).not.toContain('Active space ID');
    expect(signedOut).not.toContain('Copy ID');
    expect(signedOut).not.toContain('harbor-research');
  });

  it.each([
    [true, 'Copied space ID "harbor-research".'],
    [false, 'Could not copy space ID "harbor-research". Copy it manually.'],
  ])('is copied from the topbar chip (clipboard works: %s)', async (works, message) => {
    const writeText = vi.fn(async () => {
      if (!works) throw new Error('denied');
    });
    vi.stubGlobal('navigator', { clipboard: { writeText } });
    const onNotify = vi.fn();
    const chip = SpaceChip({ space, onNotify });
    expect(chip.type).toBe('button');
    expect(chip.props['aria-label']).toBe('Copy active space ID harbor-research (Harbor Research)');
    await chip.props.onClick();
    expect(writeText).toHaveBeenCalledWith('harbor-research');
    expect(onNotify).toHaveBeenCalledWith(message);
  });
});

describe('copyText', () => {
  it('writes through the clipboard API', async () => {
    const writeText = vi.fn(async () => {});
    vi.stubGlobal('navigator', { clipboard: { writeText } });
    await expect(copyText('value')).resolves.toBe(true);
    expect(writeText).toHaveBeenCalledWith('value');
  });

  it.each([true, false])('falls back to a selection copy that returns %s', async (copied) => {
    vi.stubGlobal('navigator', {});
    const area = { style: {}, setAttribute: vi.fn(), select: vi.fn(), remove: vi.fn(), value: '' };
    vi.stubGlobal('document', {
      activeElement: null,
      createElement: () => area,
      body: { appendChild: vi.fn() },
      execCommand: () => copied,
    });
    await expect(copyText('value')).resolves.toBe(copied);
    expect(area.value).toBe('value');
    expect(area.remove).toHaveBeenCalled();
  });
});
