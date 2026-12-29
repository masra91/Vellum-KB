import React, { useState } from 'react';
import { PageHeader } from '../components/PageHeader';
import { ErrorBanner } from '../components/Feedback';
import type { AuthProvider } from '@vellum/core';
import { errorMessage } from '../lib/errors';
import { ALL_FEDERATED_PROVIDERS, getAuthLoginUrl } from '../api/client';
import type { FederatedProviderStatus, SessionInfo } from '../data/syntheticFallback';
import { formatRelativeTime } from '../lib/format';
import { IconApple, IconGoogle, IconMicrosoft, IconShield } from '../components/Icons';
import { LatticeMark } from '../components/LatticeMark';
import { SensitivityPill } from '../components/Pills';

interface SignInViewProps {
  session: SessionInfo;
  onNotify: (msg: string) => void;
  onSignOut: () => Promise<{ ok: boolean; error?: string }>;
}

function formatAuthMethod(method: AuthProvider): string {
  switch (method) {
    case 'microsoft':
      return 'Microsoft Entra ID';
    case 'google':
      return 'Google OIDC';
    case 'apple':
      return 'Apple OIDC';
    case 'api_token':
      return 'API Token (api_token)';
    default:
      return String(method);
  }
}

const providerIcons = { microsoft: IconMicrosoft, google: IconGoogle, apple: IconApple };

export const SignInView = React.memo(function SignInView({ session, onNotify, onSignOut }: SignInViewProps) {
  const [activeProvider, setActiveProvider] = useState<FederatedProviderStatus['provider']>('microsoft');
  const [signingOut, setSigningOut] = useState(false);
  const [signOutError, setSignOutError] = useState<string | null>(null);

  function handleProviderAction(provider: FederatedProviderStatus['provider']) {
    setActiveProvider(provider);
    if (session.mode === 'live') {
      window.location.assign(getAuthLoginUrl(provider));
      return;
    }
    onNotify(
      `Standalone synthetic preview has no live OIDC server (live mode navigates to ${getAuthLoginUrl(provider)}).`,
    );
  }

  async function handleSignOut() {
    setSigningOut(true);
    setSignOutError(null);
    try {
      const res = await onSignOut();
      if (!res.ok) {
        setSignOutError(res.error ?? 'Sign-out failed on the server. Your session was not cleared.');
      }
    } catch (err) {
      setSignOutError(errorMessage(err, 'Sign-out failed on the server.'));
    } finally {
      setSigningOut(false);
    }
  }

  const isSignedIn = session.authenticated && session.principal !== null;
  const principal = session.principal;

  return (
    <div className="view-enter">
      <PageHeader
        eyebrow="Identity &amp; Scoped Access"
        title={isSignedIn ? 'Account, Sign-In & MCP Tokens' : 'Sign in to Vellum'}
        subtitle="Microsoft-first federated OIDC/PKCE authentication with Google and Apple ready to plug in, fail-closed to your single-user allowlist."
      >
        <div className="page-header__actions">
          <span className="pill pill--viridian">
            <IconShield size={13} />
            Single-user allowlist · Fail-closed
          </span>
          <span className="pill pill--mono pill--slate">
            {session.mode === 'live' ? 'Live @vellum/mcp-server' : 'Standalone synthetic study'}
          </span>
        </div>
      </PageHeader>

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
                color: 'var(--viridian-ink)',
              }}
            >
              <LatticeMark size={26} />
            </div>
            <div>
              <h2 id="auth-card-heading" className="font-voice" style={{ margin: 0, fontSize: '1.25rem' }}>
                {isSignedIn ? 'Active Vellum Session' : 'Sign in to Vellum'}
              </h2>
              <p style={{ margin: '2px 0 0', fontSize: '0.8rem', color: 'var(--stone)' }}>
                {isSignedIn && principal ? (
                  <>
                    Signed in as <strong>{principal.displayName}</strong> via{' '}
                    <span className="font-mono">{formatAuthMethod(principal.authMethod)}</span>
                  </>
                ) : (
                  'Signed out — authenticate with a configured provider to access your private spaces.'
                )}
              </p>
            </div>
          </div>

          {!isSignedIn && (
            <div className="notice-banner notice-banner--ember" role="status">
              <IconShield size={15} />
              <span>
                Your browser is currently signed out. Choose an enabled provider below to sign in.
              </span>
            </div>
          )}

          <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
            {ALL_FEDERATED_PROVIDERS.map(({ provider, label, primary }) => {
              const Icon = providerIcons[provider];
              const configured = session.providers.find((p) => p.provider === provider)?.configured;
              return (
                <button key={provider} type="button" className={primary ? 'provider-btn provider-btn--primary' : 'provider-btn'}
                  aria-pressed={activeProvider === provider} onClick={() => handleProviderAction(provider)}>
                  <span className="provider-btn__left">
                    <Icon size={18} />
                    <span>{`Sign in with ${label}`}</span>
                  </span>
                  <span className={primary ? 'pill pill--mono' : 'pill pill--stone'}
                    style={primary ? { background: 'rgba(255,255,255,0.16)', color: 'inherit' } : undefined}>
                    {configured ? 'Enabled' : primary && session.mode !== 'live' ? 'Primary' : 'Not configured'}
                  </span>
                </button>
              );
            })}
          </div>

          {signOutError && (
            <ErrorBanner>{signOutError}</ErrorBanner>
          )}

          {isSignedIn && (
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
          )}

          {isSignedIn && principal && (
            <div
              className="vellum-card vellum-card--recessed"
              style={{ padding: '13px 15px', display: 'flex', flexDirection: 'column', gap: 8 }}
            >
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
                <span style={{ fontSize: '0.78rem', fontWeight: 600 }}>Active Principal Context</span>
                <SensitivityPill value={principal.maxSensitivity} />
              </div>
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(2, minmax(0, 1fr))', gap: '6px 12px', fontSize: '0.76rem' }}>
                {[
                  ['Principal ID', principal.principalId],
                  ['Auth Method', principal.authMethod],
                  ['Tenant', principal.tenantId],
                  ['Connection', principal.connectionId],
                ].map(([label, value]) => (
                  <div key={label}>
                    <div style={{ color: 'var(--stone)', fontSize: '0.69rem' }}>{label}</div>
                    <div className="font-mono">{value}</div>
                  </div>
                ))}
                <div style={{ gridColumn: '1 / -1' }}>
                  <div style={{ color: 'var(--stone)', fontSize: '0.69rem' }}>Allowed Spaces</div>
                  <div className="font-mono">{principal.allowedSpaces.join(', ')}</div>
                </div>
              </div>
            </div>
          )}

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
            {session.mode === 'synthetic' && (
              <span className="pill pill--mono pill--viridian">{session.tokens.length} demo</span>
            )}
            {session.mode === 'live' && (
              <span className="pill pill--mono pill--slate">Server-managed</span>
            )}
          </div>

          {session.mode === 'live' && session.tokens.length === 0 ? (
            <div className="vellum-card vellum-card--recessed" style={{ padding: '18px 18px', display: 'flex', flexDirection: 'column', gap: 10 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontWeight: 600, fontSize: '0.88rem' }}>
                <IconShield size={16} />
                <span>Server-side hashed token registry</span>
              </div>
              <p style={{ margin: 0, fontSize: '0.84rem', color: 'var(--ink-2)', lineHeight: 1.55 }}>
                Managed server-side via hashed connection token table — raw tokens are never exposed to the browser.
              </p>
              <p style={{ margin: 0, fontSize: '0.78rem', color: 'var(--stone)', lineHeight: 1.5 }}>
                Agent connections authenticate directly to <code className="font-mono">/mcp</code> using OAuth 2.1 or scoped bearer tokens verified via SHA-256 + timing-safe comparison.
              </p>
            </div>
          ) : (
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
          )}
        </section>
      </div>
    </div>
  );
});
