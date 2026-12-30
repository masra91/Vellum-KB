import React, { useEffect, useRef, useState } from 'react';
import { PageHeader } from '../components/PageHeader';
import { TabList } from '../components/TabList';
import { copyText } from '../lib/clipboard';
import { IconCheck, IconCopy, IconShield } from '../components/Icons';

const FALLBACK_ENDPOINT = 'https://vellum.mason-allen.dev/mcp';

/** The MCP endpoint of the server that served this page, never with a trailing slash. */
export function resolveMcpEndpoint(loc?: { protocol?: string; origin?: string }): string {
  const { protocol, origin } = loc ?? {};
  if ((protocol === 'http:' || protocol === 'https:') && origin && origin !== 'null') {
    return `${origin.replace(/\/+$/, '')}/mcp`;
  }
  return FALLBACK_ENDPOINT;
}

export type McpClientId = 'chatgpt' | 'claude' | 'cli' | 'clubhouse';

const CLIENT_TABS: { value: McpClientId; label: string; id: string }[] = [
  { value: 'chatgpt', label: 'ChatGPT', id: 'connect-tab-chatgpt' },
  { value: 'claude', label: 'Claude', id: 'connect-tab-claude' },
  { value: 'cli', label: 'Claude Code / Codex / Cursor / CLI', id: 'connect-tab-cli' },
  { value: 'clubhouse', label: 'Clubhouse', id: 'connect-tab-clubhouse' },
];

const TOOL_GROUPS = [
  { name: 'Read & Recall', count: 7, detail: 'Search, evidence, entities, connections, source passages, changes and citation checks.' },
  { name: 'Ingest & Review', count: 7, detail: 'Add sources and files, suggest directives, and list or resolve reviews.' },
  { name: 'Work Queue', count: 7, detail: 'Enqueue, claim, heartbeat, commit, fail, check and requeue work.' },
  { name: 'Audit', count: 1, detail: 'Query the audit trail.' },
];

type CopyHandler = (key: string, text: string, label: string) => void;

function CopyButton({ copyKey, text, label, announceAs = label, children, copied, onCopy, primary }: {
  copyKey: string;
  text: string;
  label: string;
  announceAs?: string;
  children: string;
  copied: string | null;
  onCopy: CopyHandler;
  primary?: boolean;
}) {
  const done = copied === copyKey;
  return (
    <button type="button" className={`btn btn--sm connect-copy ${primary ? 'btn--primary' : ''}`}
      aria-label={done ? `Copied ${label}` : `Copy ${label}`} onClick={() => onCopy(copyKey, text, announceAs)}>
      {done ? <IconCheck size={14} /> : <IconCopy size={14} />}
      {done ? 'Copied' : children}
    </button>
  );
}

function Snippet({ title, code, copyKey, copied, onCopy }: {
  title: string;
  code: string;
  copyKey: string;
  copied: string | null;
  onCopy: CopyHandler;
}) {
  return (
    <div className="connect-snippet stack">
      <div className="split-row wrap">
        <h3 className="connect-snippet__title">{title}</h3>
        <CopyButton copyKey={copyKey} text={code} label={`${title} snippet`} copied={copied} onCopy={onCopy}>
          Copy
        </CopyButton>
      </div>
      <pre className="connect-code"><code>{code}</code></pre>
    </div>
  );
}

const BLANK_CLIENT = <>Leave <strong>Client ID</strong> and <strong>Client Secret</strong> blank.</>;

function ClientSteps({ client, endpoint, copied, onCopy }: {
  client: McpClientId;
  endpoint: string;
  copied: string | null;
  onCopy: CopyHandler;
}) {
  const address = <>Paste the endpoint above, with <strong>no trailing slash</strong>.</>;
  const oauth = <>Choose <strong>OAuth</strong> with automatic registration (DCR). {BLANK_CLIENT}</>;
  const consent = <>Sign in with Microsoft and approve the Vellum consent screen.</>;
  const renewal = <>Rotating refresh tokens renew access automatically for up to 30 days; after that, sign in again.</>;

  if (client === 'chatgpt' || client === 'claude') {
    return (
      <>
        <h2 className="connect-panel__title">{client === 'chatgpt' ? 'Connect ChatGPT' : 'Connect Claude'}</h2>
        <ol className="connect-steps">
          <li>
            {client === 'chatgpt'
              ? <>In ChatGPT, add a custom connector that uses <strong>Streamable HTTP</strong>.</>
              : <>On claude.ai or claude.com, add a <strong>custom connector</strong>.</>}
          </li>
          <li>{address}</li>
          <li>{oauth}</li>
          <li>{consent}</li>
          <li>{renewal}</li>
        </ol>
      </>
    );
  }

  if (client === 'clubhouse') {
    return (
      <>
        <h2 className="connect-panel__title">Connect Clubhouse</h2>
        <ol className="connect-steps">
          <li>Add a remote MCP server using <strong>Streamable HTTP</strong>.</li>
          <li>{address}</li>
          <li>
            Choose <strong>OAuth 2.1</strong> automatic registration. {BLANK_CLIENT} If the agent runs headless,
            set a scoped <code>Authorization: Bearer &lt;token&gt;</code> header instead.
          </li>
          <li>For OAuth, sign in with Microsoft and approve the Vellum consent screen.</li>
        </ol>
      </>
    );
  }

  const config = JSON.stringify({ mcpServers: { vellum: { type: 'streamable-http', url: endpoint } } }, null, 2);
  return (
    <>
      <h2 className="connect-panel__title">Connect a coding agent or CLI</h2>
      <div className="connect-snippets">
        <Snippet title="Claude Code" code={`claude mcp add --transport http vellum ${endpoint}`}
          copyKey="claude-code" copied={copied} onCopy={onCopy} />
        <Snippet title="Codex CLI" code={`codex mcp add vellum --url ${endpoint}`}
          copyKey="codex" copied={copied} onCopy={onCopy} />
        <Snippet title="Cursor / .mcp.json" code={config} copyKey="mcp-json" copied={copied} onCopy={onCopy} />
      </div>
      <p>
        <strong>OAuth 2.1:</strong> the client registers itself (DCR), opens your browser for Microsoft sign-in and
        consent, and receives the result on a loopback callback protected by PKCE <code>S256</code>. {BLANK_CLIENT}{' '}
        The server accepts loopback callbacks ending in <code>/callback</code> or <code>/oauth/callback</code>; if your
        client is refused at registration, use a Bearer token.
      </p>
      <p>
        <strong>Bearer token:</strong> for headless scripts or clients without OAuth, send{' '}
        <code>Authorization: Bearer &lt;token&gt;</code> with a scoped token issued by your server operator. Keep it in
        an environment variable or secret store, and never commit it.
      </p>
    </>
  );
}

export const ConnectView = React.memo(function ConnectView({ onNotify, activeSpace, initialClient = 'chatgpt' }: {
  onNotify: (message: string) => void;
  /** Supply only for a signed-in session: space IDs are private. */
  activeSpace?: { spaceId: string; name: string } | null;
  initialClient?: McpClientId;
}) {
  const [client, setClient] = useState<McpClientId>(initialClient);
  const [copied, setCopied] = useState<string | null>(null);
  const [status, setStatus] = useState('');
  const resetTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const endpoint = resolveMcpEndpoint(typeof window === 'undefined' ? undefined : window.location);

  useEffect(() => () => clearTimeout(resetTimer.current), []);

  const onCopy: CopyHandler = async (key, text, label) => {
    const ok = await copyText(text);
    const message = ok ? `Copied ${label}.` : `Could not copy ${label}. Select the text and copy it manually.`;
    clearTimeout(resetTimer.current);
    setCopied(ok ? key : null);
    setStatus(message);
    onNotify(message);
    resetTimer.current = setTimeout(() => {
      setCopied(null);
      setStatus('');
    }, 2500);
  };

  return (
    <div className="view-enter connect-view">
      <PageHeader
        eyebrow="Model Context Protocol"
        title="Connect MCP clients"
        subtitle="Bring your Vellum knowledge base into an assistant, coding agent or script."
      />

      <p className="sr-only" role="status" aria-live="polite">{status}</p>

      <section className="vellum-card connect-card stack" aria-labelledby="connect-endpoint-heading">
        <h2 id="connect-endpoint-heading" className="connect-panel__title">MCP endpoint</h2>
        <div className="connect-endpoint-row">
          <code className="connect-endpoint">{endpoint}</code>
          <CopyButton copyKey="endpoint" text={endpoint} label="URL" copied={copied} onCopy={onCopy} primary>
            Copy URL
          </CopyButton>
        </div>
        <p className="muted-note">Use the address exactly as shown, with <strong>no trailing slash</strong>.</p>
        <p className="muted-note">
          The server scales to zero when idle. If auto-detect briefly times out on the first wake, select{' '}
          <strong>OAuth → Automatic registration (DCR)</strong>.
        </p>
        {activeSpace && (
          <div className="connect-space stack">
            <h3 className="connect-snippet__title">Active space ID</h3>
            <div className="connect-endpoint-row">
              <code className="connect-space-id">{activeSpace.spaceId}</code>
              <CopyButton copyKey="space-id" text={activeSpace.spaceId} label="ID" announceAs="space ID"
                copied={copied} onCopy={onCopy}>
                Copy ID
              </CopyButton>
            </div>
            <p className="muted-note">MCP tools ask for this as <code>spaceId</code>. It names {activeSpace.name}.</p>
          </div>
        )}
      </section>

      <section className="connect-clients stack" aria-label="Client setup">
        <div className="connect-tabs">
          <TabList label="Choose your client" value={client} onChange={setClient} tabs={CLIENT_TABS}
            controls="connect-panel" />
        </div>
        <div id="connect-panel" role="tabpanel" aria-labelledby={`connect-tab-${client}`} tabIndex={0}
          className="vellum-card connect-card connect-panel stack">
          <ClientSteps client={client} endpoint={endpoint} copied={copied} onCopy={onCopy} />
        </div>
      </section>

      <div className="paired-grid connect-summary">
        <section className="vellum-card connect-card stack" aria-labelledby="connect-auth-heading">
          <h2 id="connect-auth-heading" className="connect-panel__title">How sign-in works</h2>
          <ul className="connect-steps">
            <li>Streamable HTTP transport with OAuth 2.1 (PKCE <code>S256</code>).</li>
            <li>Stateless Dynamic Client Registration (RFC 7591): no client secret to manage.</li>
            <li>15-minute access tokens and rotating refresh tokens, valid for up to 30 days from sign-in.</li>
            <li>Bearer token fallback for headless or non-OAuth clients.</li>
          </ul>
        </section>

        <section className="vellum-card connect-card stack" aria-labelledby="connect-tools-heading">
          <h2 id="connect-tools-heading" className="connect-panel__title">22 MCP tools</h2>
          <p>Every connection is limited to the spaces it is granted; OAuth sign-in grants your <strong>default space</strong>.</p>
          <ul className="connect-tools">
            {TOOL_GROUPS.map((group) => (
              <li key={group.name}>
                <span className="connect-tools__name">{group.name} ({group.count})</span>
                <span className="muted-note">{group.detail}</span>
              </li>
            ))}
          </ul>
          <p className="notice-banner">
            <IconShield size={15} />
            <span>
              OAuth sign-in can use 19 of them. Resolving reviews, requeuing dead-letter work and querying the audit
              trail need a Bearer token with those permissions. Additions made over OAuth wait for review.
            </span>
          </p>
        </section>
      </div>
    </div>
  );
});
