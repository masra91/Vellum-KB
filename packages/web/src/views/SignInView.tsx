import React, { useState } from 'react';
import { getAuthLoginUrl, vellumClient } from '../api/client';
import type { SessionInfo } from '../data/syntheticFallback';
import { formatRelativeTime } from '../lib/format';
import { IconApple, IconGoogle, IconMicrosoft, IconShield } from '../components/Icons';
import { LatticeMark } from '../components/LatticeMark';
import { SensitivityPill } from '../components/Pills';

interface SignInViewProps {
  session: SessionInfo;
  onNotify: (msg: string) => void;
}

export const SignInView: React.FC<SignInViewProps> = ({ session, onNotify }) => {
  const [activeProvider, setActiveProvider] = useState<'microsoft' | 'google' | 'apple'>('microsoft');
  const [signingOut, setSigningOut] = useState(false);

  const msProvider = session.providers.find((p) => p.provider === 'microsoft');
  const googleProvider = session.providers.find((p) => p.provider === 'google');
  const appleProvider = session.providers.find((p) => p.provider === 'apple');

  function handleProviderAction(provider: 'microsoft' | 'google' | 'apple', configured: boolean) {
    setActiveProvider(provider);
    if (session.mode === 'live' && configured) {
      window.location.assign(getAuthLoginUrl(provider));
      return;
    }
    if (configured) {
      onNotify(`Microsoft Entra ID session verified (${getAuthLoginUrl(provider)}).`);
    } else {
      onNotify(
        `${provider.charAt(0).toUpperCase() + provider.slice(1)} OIDC is ready to connect via ${getAuthLoginUrl(provider)}.`,
      );
    }
  }

  async function handleSignOut() {
    setSigningOut(true);
    try {
      const res = await vellumClient.logout();
      if (res.mode === 'live' && res.ok) {
        onNotify('Signed out via POST /auth/logout.');
      } else {
        onNotify('Standalone synthetic demo session remains active (POST /auth/logout wired for live mode).');
      }
    } finally {
      setSigningOut(false);
    }
  }

  return (
    <div className="view-enter">
      <div className="page-header">
        <div>
          <p className="page-header__eyebrow">Identity & Scoped Access</p>
          <h1 className="page-header__title">Account, Sign-In &amp; MCP Tokens</h1>
          <p className="page-header__subtitle">
            Microsoft-first federated OIDC/PKCE authentication with Google and Apple ready to plug in, fail-closed to your single-user allowlist.
          </p>
        </div>
        <div className="page-header__actions">
          <span className="pill pill--viridian">
            <IconShield size={13} />
            Single-user allowlist · Fail-closed
          </span>
          <span className="pill pill--mono pill--slate">
            {session.mode === 'live' ? 'Live @vellum/mcp-server' : 'Standalone synthetic study'}
          </span>
        </div>
      </div>

      <div className="signin-grid">
        {/* Left: Calm Warm-Vellum Sign-In Card */}
        <section className="vellum-card auth-card" aria-labelledby="auth-card-heading">
          <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
            <div
              style={{
                width: 44,
                height: 44,
                borderRadius: 12,
                background: 'var(--parchment)',
                border: '1px solid var(--hair)',
                display: 'inline-flex',
                alignItems: 'center',
                justifyContent: 'center',
                color: 'var(--viridian)',
              }}
            >
              <LatticeMark size={26} depth={2} working />
            </div>
            <div>
              <h2 id="auth-card-heading" className="font-voice" style={{ margin: 0, fontSize: '1.25rem' }}>
                Sign in to Vellum
              </h2>
              <p style={{ margin: '2px 0 0', fontSize: '0.8rem', color: 'var(--stone)' }}>
                Signed in as <strong>{session.principal.displayName}</strong> via Microsoft Entra ID
              </p>
            </div>
          </div>

          <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
            <button
              type="button"
              className="provider-btn provider-btn--primary"
              aria-pressed={activeProvider === 'microsoft'}
              onClick={() => handleProviderAction('microsoft', Boolean(msProvider?.configured))}
            >
              <span className="provider-btn__left">
                <IconMicrosoft size={18} />
                <span>Sign in with Microsoft</span>
              </span>
              <span className="pill pill--mono" style={{ background: 'rgba(255,255,255,0.16)', color: 'inherit' }}>
                {msProvider?.configured ? 'Active' : 'Primary'}
              </span>
            </button>

            <button
              type="button"
              className="provider-btn"
              aria-pressed={activeProvider === 'google'}
              onClick={() => handleProviderAction('google', Boolean(googleProvider?.configured))}
            >
              <span className="provider-btn__left">
                <IconGoogle size={18} />
                <span>Sign in with Google</span>
              </span>
              <span className="pill pill--stone">
                {googleProvider?.configured ? 'Connected' : 'Ready to connect'}
              </span>
            </button>

            <button
              type="button"
              className="provider-btn"
              aria-pressed={activeProvider === 'apple'}
              onClick={() => handleProviderAction('apple', Boolean(appleProvider?.configured))}
            >
              <span className="provider-btn__left">
                <IconApple size={18} />
                <span>Sign in with Apple</span>
              </span>
              <span className="pill pill--stone">
                {appleProvider?.configured ? 'Connected' : 'Ready to connect'}
              </span>
            </button>
          </div>

          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
            <span className="font-mono" style={{ fontSize: '0.72rem', color: 'var(--stone)' }}>
              CSRF header: X-CSRF-Token · Login: /auth/login/:provider
            </span>
            <button
              type="button"
              className="btn btn--sm"
              disabled={signingOut}
              onClick={() => void handleSignOut()}
            >
              {signingOut ? 'Signing out…' : 'Sign out'}
            </button>
          </div>

          <div className="vellum-card vellum-card--recessed" style={{ padding: '13px 15px', display: 'flex', flexDirection: 'column', gap: 8 }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
              <span style={{ fontSize: '0.78rem', fontWeight: 600 }}>Active Principal Context</span>
              <SensitivityPill value={session.principal.maxSensitivity} />
            </div>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(2, minmax(0, 1fr))', gap: '6px 12px', fontSize: '0.76rem' }}>
              <div>
                <div style={{ color: 'var(--stone)', fontSize: '0.69rem' }}>Principal ID</div>
                <div className="font-mono">{session.principal.principalId}</div>
              </div>
              <div>
                <div style={{ color: 'var(--stone)', fontSize: '0.69rem' }}>Tenant</div>
                <div className="font-mono">{session.principal.tenantId}</div>
              </div>
              <div>
                <div style={{ color: 'var(--stone)', fontSize: '0.69rem' }}>Connection</div>
                <div className="font-mono">{session.principal.connectionId}</div>
              </div>
              <div>
                <div style={{ color: 'var(--stone)', fontSize: '0.69rem' }}>Allowed Spaces</div>
                <div className="font-mono">{session.principal.allowedSpaces.join(', ')}</div>
              </div>
            </div>
          </div>

          <div className="notice-banner" style={{ fontSize: '0.78rem' }}>
            <IconShield size={15} />
            <span>
              Multi-tenant partitioning (<code className="font-mono">tenantId + spaceId</code>) is active from Day 1 while{' '}
              <code className="font-mono">ALLOWED_PRINCIPALS</code> fails closed to your verified identity.
            </span>
          </div>
        </section>

        {/* Right: Scoped MCP Connection Tokens Summary (ZERO real secrets) */}
        <section className="vellum-card auth-card" aria-labelledby="tokens-heading">
          <div style={{ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: 10 }}>
            <div>
              <h2 id="tokens-heading" className="font-voice" style={{ margin: 0, fontSize: '1.22rem' }}>
                Scoped MCP Connection Tokens
              </h2>
              <p style={{ margin: '3px 0 0', fontSize: '0.8rem', color: 'var(--stone)' }}>
                Only SHA-256 digests are persisted on the server. Raw bearer secrets are never stored or rendered.
              </p>
            </div>
            <span className="pill pill--mono pill--viridian">{session.tokens.length} active</span>
          </div>

          <div className="token-list">
            {session.tokens.map((tok) => (
              <article key={tok.connectionId} className="token-item">
                <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                  <div>
                    <div style={{ fontWeight: 600, fontSize: '0.88rem' }}>{tok.label}</div>
                    <div className="font-mono" style={{ fontSize: '0.72rem', color: 'var(--stone)' }}>
                      {tok.connectionId} · {tok.hashPrefix}
                    </div>
                  </div>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                    <SensitivityPill value={tok.maxSensitivity} />
                    <span className={`pill ${tok.trustedDirectAdd ? 'pill--sprout' : 'pill--stone'}`}>
                      {tok.trustedDirectAdd ? 'Direct-add' : 'Review-gated'}
                    </span>
                  </div>
                </div>

                <div style={{ display: 'flex', flexWrap: 'wrap', gap: 5 }}>
                  {tok.scopes.map((sc) => (
                    <span key={sc} className="pill pill--mono pill--slate">
                      {sc}
                    </span>
                  ))}
                </div>

                <div style={{ display: 'flex', flexWrap: 'wrap', justifyContent: 'space-between', gap: 8, fontSize: '0.73rem', color: 'var(--stone)' }}>
                  <span>
                    Spaces: <strong className="font-mono" style={{ color: 'var(--ink-2)' }}>{tok.allowedSpaces.join(', ')}</strong>
                  </span>
                  <span className="font-mono">
                    Quota {tok.dailyItemQuota}/day · Last used {tok.lastUsedAt ? formatRelativeTime(tok.lastUsedAt) : 'never'}
                  </span>
                </div>
              </article>
            ))}
          </div>
        </section>
      </div>
    </div>
  );
};
