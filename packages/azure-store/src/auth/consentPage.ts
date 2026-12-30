import { createHash } from 'node:crypto';

// The OAuth consent screen is served under `default-src 'none'`: no scripts, fonts or other
// requests, and a single inline stylesheet admitted by its digest. Palette values mirror
// packages/web/src/styles/tokens.css; the mark mirrors components/LatticeMark.tsx.
const css = `
:root {
  color-scheme: light dark;
  --vellum: #f4efe3;
  --linen: #fbf7ec;
  --parchment: #ece4d2;
  --viridian: #2f6b5b;
  --viridian-ink: #245547;
  --gold: #c9a35a;
  --slate: #3a6e88;
  --ink: #2b2f36;
  --ink-2: #464b52;
  --stone: #6a6456;
  --hair: #e0d6be;
  --hair-strong: #cfc2a4;
  --on-viridian: #fbf7ec;
  --serif: Georgia, 'Times New Roman', serif;
  --sans: system-ui, -apple-system, sans-serif;
  --mono: ui-monospace, SFMono-Regular, Menlo, monospace;
}
@media (prefers-color-scheme: dark) {
  :root {
    --vellum: #15242e;
    --linen: #1e3340;
    --parchment: #172834;
    --viridian: #4e9e86;
    --viridian-ink: #83daba;
    --gold: #c9a35a;
    --slate: #5e93b4;
    --ink: #ece4d2;
    --ink-2: #cfc7b5;
    --stone: #afbeb9;
    --hair: #2e4350;
    --hair-strong: #3e5868;
    --on-viridian: #15242e;
  }
}
html { background: var(--vellum); }
body {
  box-sizing: border-box;
  display: flex;
  align-items: center;
  justify-content: center;
  min-height: 100vh;
  margin: 0;
  padding: 24px 16px;
  color: var(--ink);
  font: 15px/1.5 var(--sans);
  overflow-wrap: anywhere;
}
main {
  box-sizing: border-box;
  width: 100%;
  max-width: 480px;
  padding: 32px;
  background: var(--linen);
  border: 1px solid var(--hair);
  border-radius: 16px;
  box-shadow: 0 24px 48px -32px rgba(16, 34, 48, 0.45);
}
header {
  display: flex;
  align-items: center;
  gap: 10px;
  padding-bottom: 16px;
  border-bottom: 1px solid var(--hair);
  color: var(--viridian-ink);
  font-size: 13px;
  font-weight: 600;
  letter-spacing: 0.04em;
}
svg { flex: none; }
.pip { fill: var(--gold); }
h1 {
  margin: 24px 0 16px;
  font: 500 28px/1.2 var(--serif);
  letter-spacing: -0.01em;
}
p { margin: 0; }
.label { margin-bottom: 6px; color: var(--stone); font-size: 13px; }
.chip, .callback {
  font-family: var(--mono);
  background: var(--parchment);
  border: 1px solid var(--hair);
}
.chip {
  display: inline-block;
  max-width: 100%;
  box-sizing: border-box;
  padding: 4px 12px;
  border-color: var(--hair-strong);
  border-radius: 9px;
  font-size: 14px;
  font-weight: 600;
}
.callback {
  display: block;
  margin-top: 8px;
  padding: 8px 12px;
  border-radius: 9px;
  color: var(--ink-2);
  font-size: 12px;
  overflow-wrap: anywhere;
}
.scope { margin-top: 24px; color: var(--ink-2); }
.scope strong { color: var(--ink); font-family: var(--mono); font-size: 13px; }
ul { margin: 8px 0 0; padding: 0; list-style: none; }
li { padding: 8px 0; border-top: 1px solid var(--hair); color: var(--ink); }
.note {
  padding-top: 10px;
  border-top: 1px solid var(--hair);
  color: var(--stone);
  font-size: 13px;
}
.actions { display: flex; flex-wrap: wrap; gap: 12px; margin-top: 24px; }
form { margin: 0; }
button, a {
  box-sizing: border-box;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-height: 44px;
  padding: 0 22px;
  border: 1px solid var(--hair-strong);
  border-radius: 9px;
  font: 600 15px var(--sans);
  cursor: pointer;
}
button { background: var(--viridian); border-color: var(--viridian); color: var(--on-viridian); }
button:hover { background: var(--viridian-ink); border-color: var(--viridian-ink); }
a { color: var(--ink); text-decoration: none; }
a:hover { background: var(--parchment); }
button:focus-visible, a:focus-visible { outline: 2px solid var(--slate); outline-offset: 2px; }
@media (max-width: 480px) {
  main { padding: 24px 20px; }
  .actions { flex-direction: column; }
  button, a { width: 100%; }
}
`;

const styleHash = createHash('sha256').update(css, 'utf8').digest('base64');

const entities: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const escapeHtml = (value: string) => value.replace(/[&<>"']/g, (character) => entities[character]!);

const mark =
  '<svg width="28" height="28" viewBox="0 0 24 24" aria-hidden="true" focusable="false">' +
  '<g fill="none" stroke="currentColor" stroke-linejoin="round">' +
  '<polygon points="12,2 22,12 12,22 2,12" stroke-width="1.45"/>' +
  '<polygon points="12,7 17,12 12,17 7,12" stroke-width="1.1"/>' +
  '</g><circle class="pip" cx="12" cy="12" r="1.9"/></svg>';

/** `redirect` must already have passed the OAuth callback allowlist. */
export function consentPage({ redirect, spaceId, proof }: { redirect: string; spaceId: string; proof: string }) {
  const callbackOrigin = new URL(redirect).origin;
  return {
    headers: {
      // Preserve the same-origin form POST's Origin without sending the authorization query.
      'Referrer-Policy': 'strict-origin',
      'Content-Security-Policy':
        "default-src 'none'; style-src 'sha256-" +
        styleHash +
        "'; base-uri 'none'; frame-ancestors 'none'; form-action 'self' " +
        callbackOrigin,
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    },
    body: `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Authorize Vellum</title>
<style>${css}</style>
</head>
<body>
<main>
<header>${mark}<span>Vellum · Knowledge Study</span></header>
<h1>Connect to Vellum?</h1>
<p class="label">You will be returned to</p>
<p class="chip">${escapeHtml(callbackOrigin)}</p>
<code class="callback">${escapeHtml(redirect)}</code>
<p class="scope">This connection will be allowed to work in <strong>${escapeHtml(spaceId)}</strong>:</p>
<ul>
<li>Read internal knowledge and sources</li>
<li>Propose additions</li>
<li>Process the work queue</li>
</ul>
<p class="note">The connection can renew access for up to 30 days.</p>
<div class="actions">
<form method="post"><input type="hidden" name="proof" value="${escapeHtml(proof)}"><button type="submit" name="approve" value="yes">Allow access</button></form>
<a href="/">Cancel</a>
</div>
</main>
</body>
</html>
`,
  };
}
