import { useEffect, useId, useRef, useState } from 'react';
import type { McpConnectionRecord, SpacePermissionSet, SpaceRecord } from '@vellum/core';
import { SPACE_PERMISSION_CHOICES, SPACE_PERMISSION_LABELS } from '../../../core/src/contracts.js';
import { canonicalSpacePermission, isConnectionActive, scopesForSpacePermission } from '../../../core/src/connections.js';
import { vellumClient } from '../api/client';
import { copyText } from '../lib/clipboard';
import { errorMessage, isAbortError } from '../lib/errors';
import { formatRelativeTime } from '../lib/format';
import { EmptyState, ErrorBanner } from './Feedback';
import { IconCopy } from './Icons';

type ManagerProps = {
  spaces: readonly SpaceRecord[];
  onNotify: (message: string) => void;
};

type LoadState =
  | { status: 'loading' }
  | { status: 'error'; message: string }
  | { status: 'ready'; connections: McpConnectionRecord[] };

export function ConnectionsManager({ spaces, onNotify }: ManagerProps) {
  const [load, setLoad] = useState<LoadState>({ status: 'loading' });
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    vellumClient.listConnections(controller.signal).then((connections) => {
      if (!controller.signal.aborted) setLoad({ status: 'ready', connections });
    }).catch((error: unknown) => {
      if (!controller.signal.aborted && !isAbortError(error)) {
        setLoad({ status: 'error', message: errorMessage(error, 'Try again.') });
      }
    });
    return () => controller.abort();
  }, [attempt]);

  function replaceConnection(connection: McpConnectionRecord) {
    setLoad((current) => current.status === 'ready'
      ? { status: 'ready', connections: current.connections.map((item) =>
        item.connectionId === connection.connectionId ? connection : item) }
      : current);
  }

  return (
    <section className="connections-manager stack" aria-labelledby="connections-heading">
      <h2 id="connections-heading" className="connect-panel__title">Connections Manager</h2>
      {load.status === 'loading' && <p className="muted-note" role="status">Loading connections…</p>}
      {load.status === 'error' && (
        <ErrorBanner>
          <span>Could not load connections. {load.message}</span>
          <button type="button" className="btn btn--sm" onClick={() => {
            setLoad({ status: 'loading' });
            setAttempt((count) => count + 1);
          }}>Retry</button>
        </ErrorBanner>
      )}
      {load.status === 'ready' && (load.connections.length ? (
        <div className="connections-grid">
          {load.connections.toSorted((a, b) => Number(a.status === 'revoked') - Number(b.status === 'revoked'))
            .map((connection) => (
              <ConnectionCard key={connection.connectionId} connection={connection} spaces={spaces}
                onNotify={onNotify} onUpdate={replaceConnection} />
            ))}
        </div>
      ) : (
        <EmptyState title="No connections yet">
          Use the setup guide below to connect ChatGPT, Claude, or a CLI client.
        </EmptyState>
      ))}
    </section>
  );
}

function RelativeDate({ value, fallback }: { value?: string; fallback?: string }) {
  return value ? <time dateTime={value}>{formatRelativeTime(value)}</time> : fallback;
}

export function ConnectionCard({ connection, spaces, onNotify, onUpdate }: ManagerProps & {
  connection: McpConnectionRecord;
  onUpdate: (connection: McpConnectionRecord) => void;
}) {
  const { connectionId, name, clientLabel, clientOrigin, expiresAt, reconnectedAt } = connection;
  const heading = useId();
  const [confirming, setConfirming] = useState(false);
  const [saving, setSaving] = useState<'grants' | 'revoke' | null>(null);
  const [error, setError] = useState('');
  const [now, setNow] = useState(Date.now);
  const focusAfterRender = useRef<'confirm' | 'revoke' | 'status' | null>(null);
  const confirmButton = useRef<HTMLButtonElement>(null);
  const revokeButton = useRef<HTMLButtonElement>(null);
  const statusPill = useRef<HTMLSpanElement>(null);
  const mounted = useRef(false);
  const active = isConnectionActive(connection, now);
  const status = connection.status === 'revoked' ? 'Revoked' : active ? 'Active' : 'Expired';

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  useEffect(() => {
    if (!active || !expiresAt) return;
    const delay = Math.max(0, Date.parse(expiresAt) - Date.now());
    const timer = setTimeout(() => setNow(Date.now()), Math.min(delay, 2_147_483_647));
    return () => clearTimeout(timer);
  }, [active, expiresAt, now]);

  useEffect(() => {
    const target = focusAfterRender.current;
    if (target === 'confirm') confirmButton.current?.focus();
    if (target === 'revoke') revokeButton.current?.focus();
    if (target === 'status') statusPill.current?.focus();
    focusAfterRender.current = null;
  }, [confirming, connection.status, saving]);

  async function copyId() {
    const ok = await copyText(connectionId);
    if (mounted.current) onNotify(ok ? `Copied connection ID "${connectionId}".`
      : 'Could not copy the connection ID. Select it and copy it manually.');
  }

  async function save(change: 'grants' | 'revoke', request: () => Promise<McpConnectionRecord>) {
    setSaving(change);
    setError('');
    try {
      const updated = await request();
      if (!mounted.current) return;
      if (change === 'revoke') {
        focusAfterRender.current = 'status';
        setConfirming(false);
      }
      onUpdate(updated);
      onNotify(change === 'revoke'
        ? `Revoked ${updated.name}. Existing tokens can no longer access Vellum or refresh.`
        : `Updated permissions for ${updated.name}.`);
    } catch (err) {
      if (!mounted.current || isAbortError(err)) return;
      setError(`Could not ${change === 'revoke' ? 'revoke the connection' : 'update permissions'}. ${errorMessage(err, 'Try again.')}`);
      if (change === 'revoke') focusAfterRender.current = 'confirm';
    } finally {
      if (mounted.current) setSaving(null);
    }
  }

  function updatePermission(spaceId: string, permission: SpacePermissionSet) {
    const spacePermissions = Object.fromEntries(spaces.map((space) => [
      space.spaceId,
      space.spaceId === spaceId ? permission : (connection.spacePermissions[space.spaceId] ?? 'none'),
    ]));
    void save('grants', () => vellumClient.updateConnectionGrants(connectionId, { spacePermissions }));
  }

  return (
    <article className="vellum-card connect-card connection-card stack" aria-labelledby={heading}>
      <div className="split-row wrap connection-card__header">
        <h3 id={heading}>{name}</h3>
        <div className="chip-group">
          <span className="pill pill--slate">{connection.kind === 'oauth' ? 'OAuth' : 'Bearer'}</span>
          <span ref={statusPill} tabIndex={-1}
            className={`pill ${active ? 'pill--viridian' : 'pill--stone'}`}>{status}</span>
        </div>
      </div>
      <p className="muted-note">{clientLabel} · {clientOrigin}</p>
      <div className="split-row wrap connection-card__id">
        <div><span className="muted-note">Connection ID</span><code>{connectionId}</code></div>
        <button type="button" className="btn btn--sm" aria-label={`Copy ID for ${name}`} onClick={copyId}>
          <IconCopy size={14} /> Copy ID
        </button>
      </div>
      <dl className="connection-card__dates">
        <div><dt>Created</dt><dd><RelativeDate value={connection.createdAt} /></dd></div>
        {reconnectedAt && <div><dt>Reconnected</dt><dd><RelativeDate value={reconnectedAt} /></dd></div>}
        <div><dt>Last used</dt><dd><RelativeDate value={connection.lastUsedAt} fallback="Never used" /></dd></div>
        <div><dt>{connection.kind === 'oauth' ? 'Ends if unused by' : 'Expires'}</dt><dd><RelativeDate value={expiresAt} fallback="No expiry" /></dd></div>
        <div><dt>Owner</dt><dd><code>{connection.principalId}</code></dd></div>
      </dl>
      {!active && connection.kind === 'oauth' && (
        <p className="muted-note">To reconnect this agent, sign in again from its client and choose it on the approval page. It keeps this ID, its history and its permissions.</p>
      )}
      {active && (
        <>
          <fieldset className="connection-grants" disabled={Boolean(saving) || confirming}>
            <legend>Space permissions</legend>
            {spaces.map(({ spaceId, name: spaceName }) => (
              <div className="connection-grants__row" key={spaceId}>
                <span>{spaceName}<code className="muted-note">{spaceId}</code></span>
                <select className="select" aria-label={`Permission for ${spaceName} (${spaceId})`}
                  value={canonicalSpacePermission(connection.spacePermissions[spaceId])}
                  onChange={(event) => updatePermission(spaceId, event.target.value as SpacePermissionSet)}>
                  {SPACE_PERMISSION_CHOICES.map((permission) => (
                    <option key={permission} value={permission}>{SPACE_PERMISSION_LABELS[permission]}</option>
                  ))}
                  {connection.spacePermissions[spaceId] === 'admin' && <option value="admin">{SPACE_PERMISSION_LABELS.admin}</option>}
                </select>
                {scopesForSpacePermission(connection.spacePermissions[spaceId] ?? 'none').includes('add_source') && (
                  <label className="connection-trust">
                    <input type="checkbox" checked={connection.trustedDirectAdd?.[spaceId] === true}
                      aria-label={`Trust ${name} to add sources directly in ${spaceName}`}
                      onChange={event => {
                        const enabled = event.target.checked;
                        void save('grants', () => vellumClient.updateConnectionGrants(connectionId, {
                          spacePermissions: connection.spacePermissions, trustedDirectAdd: { [spaceId]: enabled },
                          why: enabled ? 'Allow direct source additions in ' + spaceId : 'Require source approval in ' + spaceId,
                        }));
                      }} />
                    Allow direct source additions without review
                  </label>
                )}
              </div>
            ))}
            {!spaces.length && <p className="muted-note">No spaces available.</p>}
          </fieldset>
          <div className="connection-card__actions stack">
            {confirming ? (
              <>
                <p>Revoke access for {name}? Existing tokens will stop working immediately.</p>
                <div className="chip-group">
                  <button type="button" className="btn btn--sm btn--danger" ref={confirmButton}
                    disabled={Boolean(saving)} onClick={() => void save('revoke', () => vellumClient.revokeConnection(connectionId))}>
                    Confirm revoke
                  </button>
                  <button type="button" className="btn btn--sm" disabled={Boolean(saving)} onClick={() => {
                    focusAfterRender.current = 'revoke';
                    setConfirming(false);
                  }}>Cancel</button>
                </div>
              </>
            ) : (
              <button type="button" className="btn btn--sm btn--danger" ref={revokeButton}
                disabled={Boolean(saving)} onClick={() => {
                  setError('');
                  focusAfterRender.current = 'confirm';
                  setConfirming(true);
                }}>Revoke</button>
            )}
          </div>
        </>
      )}
      {saving && <p className="muted-note" role="status">{saving === 'revoke' ? 'Revoking…' : 'Saving permissions…'}</p>}
      {error && <ErrorBanner>{error}</ErrorBanner>}
    </article>
  );
}
