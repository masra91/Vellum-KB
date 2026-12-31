import { createHash } from 'node:crypto';
import { canonicalSpacePermission, isConnectionActive, MAX_CONNECTION_NAME } from '@vellum/core';
import { SPACE_PERMISSION_CHOICES, SPACE_PERMISSION_LABELS, type McpConnectionRecord, type SpacePermissionSet } from '@vellum/core/contracts';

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
  max-width: 600px;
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
.field { margin-top: 24px; }
label { display: block; }
.field label, legend { padding: 0; font-size: 15px; font-weight: 600; }
.hint { margin-top: 2px; color: var(--stone); font-size: 13px; }
input, select {
  box-sizing: border-box;
  min-height: 44px;
  padding: 0 12px;
  background: var(--vellum);
  border: 1px solid var(--stone);
  border-radius: 9px;
  color: var(--ink);
  font: 15px var(--sans);
}
input { width: 100%; margin-top: 8px; }
fieldset { min-width: 0; margin: 24px 0 0; padding: 0; border: 0; }
ul { margin: 12px 0 0; padding: 0; list-style: none; }
li {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  padding: 10px 0;
  border-top: 1px solid var(--hair);
}
li label { min-width: 0; font-weight: 600; }
li code { display: block; color: var(--stone); font: 12px/1.5 var(--mono); }
li select { flex: none; width: 188px; max-width: 100%; }
/* Without :has(), both parts stay visible and the headings say which choice each belongs to. */
form:has(.agents input:checked) .new-only { display: none; }
.choice {
  display: flex;
  gap: 12px;
  margin-top: 8px;
  padding: 12px 14px;
  border: 1px solid var(--hair-strong);
  border-radius: 9px;
  cursor: pointer;
}
.choice:hover { background: var(--parchment); }
.choice:has(input:checked) { background: var(--parchment); border-color: var(--viridian); }
.choice input { flex: none; width: 20px; min-height: 20px; height: 20px; margin: 1px 0 0; padding: 0; accent-color: var(--viridian); }
.choice > span { min-width: 0; flex: 1; }
.choice small { display: block; margin-top: 2px; color: var(--stone); font-size: 13px; }
.choice code { display: block; color: var(--ink-2); font: 12px/1.5 var(--mono); }
.agents .subhead { margin-top: 16px; font-weight: 600; }
.status {
  display: inline-block;
  margin-left: 6px;
  padding: 0 8px;
  border: 1px solid var(--stone);
  border-radius: 9px;
  color: var(--ink-2);
  font-size: 12px;
  font-weight: 600;
}
.status.active { border-color: var(--viridian); color: var(--viridian-ink); }
dl {
  display: grid;
  grid-template-columns: auto 1fr;
  gap: 4px 12px;
  margin: 0;
  padding: 14px 0;
  border-top: 1px solid var(--hair);
  color: var(--ink-2);
  font-size: 13px;
}
dt { color: var(--ink); font-weight: 600; }
dd { margin: 0; }
.note {
  padding-top: 14px;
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
button:focus-visible, a:focus-visible, input:focus-visible, select:focus-visible { outline: 2px solid var(--slate); outline-offset: 2px; }
@media (max-width: 480px) {
  main { padding: 24px 20px; }
  li { align-items: start; flex-direction: column; gap: 6px; }
  li select { width: 100%; }
  dl { grid-template-columns: minmax(0, 1fr); }
  dd + dt { margin-top: 6px; }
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

const roleDescriptions: Record<SpacePermissionSet, string> = {
  none: 'The space stays hidden.',
  read: 'Search and read knowledge, sources, reviews and the work queue.',
  worker: 'Read the space, process queued jobs and enqueue follow-up work.',
  companion: 'Read the space, add sources, propose corrections and pass along your answers to review questions.',
  'worker+companion': 'Both roles for agents that do queue work and help you add or review knowledge.',
  admin: 'An existing grant can still approve sources and directives, requeue failed jobs and read the audit log.',
};
const options = SPACE_PERMISSION_CHOICES.map(permission =>
  `<option value="${permission}"${permission === 'none' ? ' selected' : ''}>${SPACE_PERMISSION_LABELS[permission]}</option>`).join('');

function permissionMeaning(permission: SpacePermissionSet) {
  return `<dt>${SPACE_PERMISSION_LABELS[permission]}</dt><dd>${roleDescriptions[permission]}</dd>`;
}

/** The client's name as shown to the owner. Only the allowlisted callback host is trusted. */
export function clientLabel(redirect: string) {
  const { hostname } = new URL(redirect);
  if (hostname === 'chatgpt.com') return 'ChatGPT';
  if (hostname === 'claude.ai' || hostname === 'claude.com') return 'Claude';
  if (['localhost', '127.0.0.1', '[::1]'].includes(hostname)) return 'Local MCP client';
  return hostname;
}

function spaceRow({ spaceId, name }: { spaceId: string; name: string }, index: number) {
  return `<li><label for="space-${index}">${escapeHtml(name)}<code>${escapeHtml(spaceId)}</code></label>` +
    `<select id="space-${index}" name="space_${escapeHtml(spaceId)}">${options}</select></li>`;
}

const day = (value: string) => `<time datetime="${escapeHtml(value)}">${escapeHtml(value.slice(0, 10))}</time>`;

function agentRow(agent: McpConnectionRecord, spaceNames: ReadonlyMap<string, string>) {
  const { connectionId, name, clientLabel: label, clientOrigin, spacePermissions, lastUsedAt, revokedAt, expiresAt } = agent;
  const status = agent.status === 'revoked' ? 'Revoked' : isConnectionActive(agent) ? 'Active' : 'Expired';
  const permissions = Object.entries(spacePermissions)
    .map(([spaceId, permission]) => {
      const trust = agent.trustedDirectAdd?.[spaceId] === true ? ' (adds sources without review)' : '';
      return `${escapeHtml(spaceNames.get(spaceId) ?? spaceId)}: ${SPACE_PERMISSION_LABELS[canonicalSpacePermission(permission)]}${trust}`;
    }).join(', ');
  const ended = status === 'Revoked' && revokedAt ? ` · Revoked ${day(revokedAt)}`
    : status === 'Expired' && expiresAt ? ` · Expired ${day(expiresAt)}` : '';
  return `<label class="choice"><input type="radio" name="existingConnectionId" value="${escapeHtml(connectionId)}">` +
    `<span><strong>${escapeHtml(name)}</strong> <span class="status${status === 'Active' ? ' active' : ''}">${status}</span>` +
    `<code>${escapeHtml(connectionId)}</code>` +
    `<small>${escapeHtml(label)} · ${escapeHtml(clientOrigin)}</small>` +
    `<small>${lastUsedAt ? `Last used ${day(lastUsedAt)}` : 'Never used'}${ended}</small>` +
    `<small>Permissions: ${permissions || 'No access'}</small></span></label>`;
}

function agentChoice(agents: readonly McpConnectionRecord[], hidden: number, spaceNames: ReadonlyMap<string, string>) {
  if (!agents.length) return '';
  return `<fieldset>
<legend>Which agent is signing in?</legend>
<label class="choice"><input type="radio" name="existingConnectionId" value="" checked><span><strong>Create a new agent</strong><small>Starts with its own ID, history and permissions.</small></span></label>
<div class="agents">
<p class="subhead">Reconnect an existing agent</p>
<p class="hint">Keeps the agent’s ID, name, history and permissions shown here, and signs out its previous session immediately. A revoked or expired agent becomes active again.</p>
${agents.map(agent => agentRow(agent, spaceNames)).join('\n')}
${hidden ? `<p class="hint">${hidden} older ${hidden === 1 ? 'agent is' : 'agents are'} not shown.</p>` : ''}
</div>
</fieldset>`;
}

/** `redirect` must already have passed the OAuth callback allowlist. */
export function consentPage({ redirect, spaces, agents = [], hiddenAgents = 0, proof }: {
  redirect: string; spaces: { spaceId: string; name: string }[]; proof: string;
  /** Agents owned by the signed-in principal, and how many more were left out. */
  agents?: readonly McpConnectionRecord[]; hiddenAgents?: number;
}) {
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
<form method="post" autocomplete="off">
<input type="hidden" name="proof" value="${escapeHtml(proof)}">
${agentChoice(agents, hiddenAgents, new Map(spaces.map(space => [space.spaceId, space.name])))}
<div class="new-only">
<div class="field">
<label for="connection-name">${agents.length ? 'New agent name' : 'Connection name'}</label>
<p class="hint" id="connection-name-hint">Optional. Helps you recognize this connection later.</p>
<input id="connection-name" name="connection_name" type="text" maxlength="${MAX_CONNECTION_NAME}" value="${escapeHtml(clientLabel(redirect))}" aria-describedby="connection-name-hint">
</div>
<fieldset aria-describedby="spaces-hint">
<legend>${agents.length ? 'New agent permissions' : 'Space permissions'}</legend>
<p class="hint" id="spaces-hint">Choose what this connection may do in each space.</p>
${spaces.length ? `<ul>\n${spaces.map(spaceRow).join('\n')}\n</ul>` : '<p class="hint">You have no spaces yet. This connection will start with no access.</p>'}
</fieldset>
</div>
<dl>
${SPACE_PERMISSION_CHOICES.map(permissionMeaning).join('\n')}
${agents.some(agent => Object.values(agent.spacePermissions).includes('admin')) ? permissionMeaning('admin') : ''}
</dl>
<p class="note"><span class="new-only">Spaces you leave unselected, and spaces you create later, default to <strong>No access</strong>.</span> You can change or revoke these permissions at any time in <strong>Connect MCP</strong>, and changes apply immediately. The connection stays active while used and expires after 30 days without use.</p>
<div class="actions">
<button type="submit" name="approve" value="yes">Allow access</button>
<a href="/">Cancel</a>
</div>
</form>
</main>
</body>
</html>
`,
  };
}
