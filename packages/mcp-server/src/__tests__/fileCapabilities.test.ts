import { createHmac, randomBytes } from 'node:crypto';
import { describe, expect, vi } from 'vitest';
import type { AddFileSourceResult, ClaimWorkResult, McpConnectionRecord } from '@vellum/core';
import { FileTokens } from '../fileTokens.js';
import { principals, proof, spaceId, why } from './securityFixture.js';
import {
  upload, path, headers, secret, it, file, type UploadRef, type DownloadRef, localListener,
  requestUpload, rawUpload,
} from './fileTransferFixture.js';

describe('scoped capabilities and live authorization', () => {
  it('fails closed on unauthenticated, missing scope, membership, space or tenant access', async ({ lab }) => {
    const added = await lab.invoke<AddFileSourceResult>('alpha', 'kb_add_source', {
      ...file,
    });
    const sourceId = added.source.id;
    const url = lab.url + path(sourceId);
    expect((await fetch(url)).status).toBe(401);
    expect((await fetch(lab.url + upload, { method: 'POST', headers, body: 'log' })).status).toBe(401);
    for (const actor of ['reader', 'annex', 'outsider'] as const) {
      expect((await lab.request(actor, path(sourceId))).status).toBe(403);
      expect((await rawUpload(lab, actor, 'log')).status).toBe(403);
    }
    for (const [actor, ids] of [['alpha', ['unknown']], ['beta', [sourceId, 'unknown']]] as const) {
      for (const id of ids) {
        const unavailable = await lab.request(actor, path(id));
        expect(unavailable.status).toBe(404);
        expect(await unavailable.json()).toEqual({ error: 'Source file not found' });
        expect(await lab.invoke(actor, 'kb_get_source_file_ref', { sourceId: id }, 'denied')).toEqual({
          code: 'TOOL_ERROR',
          error: 'Source file not found',
        });
      }
    }
    expect(await lab.invoke('outsider', 'kb_request_upload', { why }, 'denied')).toMatchObject({
      error: 'Space access denied',
    });
    expect(
      (await lab.store.queryAudit(principals.alpha, { spaceId, action: 'auth.denied' })).totalMatched,
    ).toBeGreaterThan(0);
  });

  it('limits a leased upload to the signed target and serves converted HTML as a safe attachment', async ({ lab }) => {
    const { source } = await lab.invoke<AddFileSourceResult>('alpha', 'kb_add_source', file);
    const sourceId = source.id;
    await lab.invoke('alpha', 'queue_enqueue', { type: 'convert_document', inputRefs: [sourceId], why });
    const { workItem } = await lab.invoke<ClaimWorkResult>('alpha', 'queue_claim', { capabilities: ['convert_document'], why });
    const args = { ...proof(workItem), sourceId, method: 'html_convert', artifactKind: 'converted', why };
    expect(await lab.invoke('writer', 'kb_request_upload', args, 'denied')).toMatchObject({ code: 'FORBIDDEN_SCOPE' });
    const ref = await lab.invoke<UploadRef>('alpha', 'kb_request_upload', args);
    const send = (url = ref.uploadUrl, token = ref.uploadToken) =>
      fetch(url, { method: 'POST', headers: { ...headers, 'X-Vellum-Upload-Token': token }, body: 'data' });
    expect((await send(lab.url + upload)).status).toBe(401);
    expect((await send(ref.uploadUrl.replace(sourceId, 'other'))).status).toBe(401);
    expect((await send(ref.uploadUrl.replace(spaceId, 'annex'))).status).toBe(401);
    expect((await send(ref.uploadUrl, ref.uploadToken + 'x')).status).toBe(401);
    const expired = vi.spyOn(Date, 'now').mockReturnValue(Date.parse(ref.expiresAt));
    try {
      expect((await send()).status).toBe(401);
    } finally {
      expired.mockRestore();
    }
    const lookup = vi.spyOn(lab.store, 'getConnection').mockResolvedValueOnce({
      ...principals.alpha, trustedDirectAdd: undefined, status: 'active', spacePermissions: { [spaceId]: 'companion' },
      name: 'Survey', kind: 'bearer', clientOrigin: 'local', clientLabel: 'Survey', createdAt: '', updatedAt: '',
    });
    expect((await send()).status).toBe(401);
    lookup.mockRestore();
    const body = new FormData();
    body.append('file', new Blob(['<html>converted</html>'], { type: 'text/html' }), 'converted.html');
    body.append('why', why);
    const posted = await fetch(ref.uploadUrl, { method: 'POST', headers: { 'X-Vellum-Upload-Token': ref.uploadToken }, body });
    expect(posted.status).toBe(201);
    const { artifactId } = await posted.json() as { artifactId: string };
    await lab.invoke('alpha', 'queue_commit', {
      ...proof(workItem), why, idempotencyKey: 'convert', result: { artifacts: [artifactId] },
    });
    const download = await lab.invoke<DownloadRef>('alpha', 'kb_get_source_file_ref', { sourceId, artifactId });
    const get = (url: string) => fetch(url, { headers: { 'X-Vellum-File-Token': download.fileToken } });
    expect((await get(download.downloadUrl.replace(artifactId, 'other'))).status).toBe(401);
    const response = await get(download.downloadUrl + '?disposition=inline');
    expect(response.headers.get('content-disposition')).toMatch(/^attachment/);
    expect(response.headers.get('content-type')).toBe('application/octet-stream');
    expect(response.headers.get('x-content-type-options')).toBe('nosniff');
    expect(response.headers.get('content-security-policy')).toContain('sandbox');
    expect(await response.text()).toBe('<html>converted</html>');
    expect(await lab.store.getSource(principals.alpha, spaceId, sourceId)).toMatchObject({ rawContent: 'Ferry log' });
  });

  it('binds signed grants to kind, source, space, identity and expiry with no credential fallback', async ({ lab }) => {
    const ref = await lab.invoke<UploadRef>('alpha', 'kb_request_upload', { why });
    const send = (token: string, override = ref.uploadUrl) =>
      fetch(override + '?uploadToken=' + token, { method: 'POST', headers, body: 'log' });
    const first = await send(ref.uploadToken);
    expect(first.status).toBe(201);
    const sourceId = ((await first.json()) as AddFileSourceResult).source.id;
    const download = await lab.invoke<DownloadRef>('alpha', 'kb_get_source_file_ref', { sourceId });
    expect((await send(download.fileToken)).status).toBe(401);
    expect((await send(ref.uploadToken, ref.uploadUrl.replace(spaceId, 'annex'))).status).toBe(401);
    const get = (token: string, url = download.downloadUrl, extra = {}) =>
      fetch(url, {
        headers: { 'X-Vellum-File-Token': token, ...extra },
      });
    expect((await get(ref.uploadToken)).status).toBe(401);
    expect((await get(download.fileToken, lab.url + path('another'))).status).toBe(401);
    expect((await get(download.fileToken, download.downloadUrl.replace(spaceId, 'annex'))).status).toBe(401);
    expect((await get(download.fileToken, download.downloadUrl, lab.headers('beta'))).status).toBe(401);
    expect((await get(download.fileToken, download.downloadUrl, lab.headers('otherAgent'))).status).toBe(401);
    for (const bad of [
      '',
      'invalid',
      download.fileToken + 'a',
      download.fileToken.replace(/\..$/, '.xx') + '!=',
      download.fileToken.slice(0, -1) + (download.fileToken.endsWith('A') ? 'B' : 'A'),
    ]) {
      expect((await get(bad, download.downloadUrl, lab.headers('alpha'))).status).toBe(401);
    }
    expect((await fetch(download.downloadUrl + '?fileToken=' + download.fileToken + '&fileToken=another')).status).toBe(
      401,
    );
    const now = vi.spyOn(Date, 'now').mockReturnValue(Date.parse(download.expiresAt));
    try {
      expect((await get(download.fileToken)).status).toBe(401);
      expect((await send(ref.uploadToken)).status).toBe(401);
    } finally {
      now.mockRestore();
    }
    const target = { kind: 'download' as const, spaceId, sourceId };
    expect(new FileTokens(secret).verify(download.fileToken, target)).toMatchObject({
      displayName: 'File transfer',
      tenantId: principals.alpha.tenantId,
      principalId: principals.alpha.principalId,
      connectionId: principals.alpha.connectionId,
      allowedSpaces: [spaceId],
      scopes: ['read_sources'],
    });
    expect(new FileTokens().verify(download.fileToken, target)).toBeNull();
    // A grant issued just before an upgrade still carries the retired ceiling.
    const payload = Buffer.from(JSON.stringify({
      ...target, tenantId: 't_alpha', principalId: 'owner', connectionId: 'lab', maxSensitivity: 'internal',
      trustedDirectAdd: false, exp: Date.now() + 60_000,
    })).toString('base64url');
    const signature = createHmac('sha256', secret).update('vellum_tok_file_' + payload).digest('base64url');
    const legacy = new FileTokens(secret).verify('vellum_tok_file_' + payload + '.' + signature, target);
    expect(legacy).toMatchObject({ principalId: 'owner', allowedSpaces: [spaceId], scopes: ['read_sources'] });
    expect(legacy).not.toHaveProperty('maxSensitivity');
  });

  it('shares an ephemeral key across stateless requests only within its server', async ({ lab }) => {
    const ref = await requestUpload(lab, await localListener(lab), 2);
    const send = (url: string, header: string) =>
      fetch(url, { method: 'POST', headers: { ...headers, [header]: ref.uploadToken }, body: 'log' });
    expect((await send(ref.uploadUrl, 'X-Vellum-Upload-Token')).status).toBe(201);
    expect((await send(lab.url + upload, 'X-Vellum-Upload-Token')).status).toBe(401);
    expect((await send(ref.uploadUrl, 'X-Vellum-File-Token')).status).toBe(401);
  });

  it('checks live membership again when a grant is redeemed', async ({ lab }) => {
    const sourceId = (
      await lab.invoke<AddFileSourceResult>('alpha', 'kb_add_source', file)
    ).source.id;
    const ref = await lab.invoke<DownloadRef>('alpha', 'kb_get_source_file_ref', { sourceId });
    const space = (await lab.store.getSpace(principals.alpha.tenantId, spaceId))!;
    const get = () => fetch(ref.downloadUrl + '?fileToken=' + ref.fileToken);
    expect((await get()).status).toBe(200);
    const grant = await lab.invoke<UploadRef>('alpha', 'kb_request_upload', { why });
    const send = () => fetch(grant.uploadUrl, {
      method: 'POST', body: 'new',
      headers: { ...headers, 'X-Vellum-Upload-Token': grant.uploadToken },
    });
    space.members[0]!.role = 'reader';
    await lab.store.upsertSpace(space);
    expect((await send()).status).toBe(403);
    space.members = [];
    await lab.store.upsertSpace(space);
    expect((await get()).status).toBe(403);
  });

  it('refuses transfers handed out before the agent reconnected', async ({ lab }) => {
    const { source } = await lab.invoke<AddFileSourceResult>('alpha', 'kb_add_source', file);
    const { tenantId, principalId, connectionId } = principals.alpha;
    const at = new Date().toISOString();
    let record: McpConnectionRecord = {
      connectionId, tenantId, principalId, kind: 'oauth', name: 'Lab', clientOrigin: 'https://claude.ai', clientLabel: 'Claude',
      spacePermissions: { [spaceId]: 'write' }, status: 'active', createdAt: at, updatedAt: at,
    };
    vi.spyOn(lab.store, 'getConnection').mockImplementation(async () => record);
    const tokens = new FileTokens(secret);
    const issue = (sessionGeneration?: number) => {
      const principal = { ...principals.alpha, sessionGeneration };
      return [tokens.issue(principal, { kind: 'upload', spaceId }).token,
        tokens.issue(principal, { kind: 'download', spaceId, sourceId: source.id }).token] as const;
    };
    const statuses = async ([send, get]: ReturnType<typeof issue>) => [
      (await fetch(lab.url + upload, { method: 'POST', body: randomBytes(8).toString('hex'), headers: { ...headers, 'X-Vellum-Upload-Token': send } })).status,
      (await fetch(lab.url + path(source.id), { headers: { 'X-Vellum-File-Token': get } })).status,
    ];
    // Records and tokens from before reconnecting existed carry no sign-in, which means the first.
    const [legacy, first, second] = [issue(), issue(1), issue(2)];
    expect([await statuses(legacy), await statuses(first), await statuses(second)]).toEqual([[201, 200], [201, 200], [401, 401]]);
    record = { ...record, status: 'revoked', revokedAt: at };
    expect(await statuses(first)).toEqual([401, 401]);
    record = { ...record, status: 'active', sessionGeneration: 2, reconnectedAt: at };
    expect([await statuses(legacy), await statuses(first), await statuses(second)]).toEqual([[401, 401], [401, 401], [201, 200]]);
  });

  it('requires session CSRF proof and matching Origin, and never promotes untrusted callers', async ({ lab }) => {
    const url = await localListener(lab, { expectedOrigin: 'https://viewer.example' },
      { ...principals.alpha, trustedDirectAdd: false, authMethod: 'microsoft' });
    const send = (extra: Record<string, string>) => fetch(url + upload, {
      method: 'POST', body: 'measurement', headers: { ...headers, Cookie: 'session=fixture', ...extra },
    });
    const csrf = { 'X-CSRF-Token': 'fixture-proof' };
    const same = { Origin: 'https://viewer.example' };
    expect((await send({})).status).toBe(403);
    expect((await send(csrf)).status).toBe(403);
    expect((await send(same)).status).toBe(403);
    expect((await send({ ...csrf, Origin: 'https://elsewhere.example' })).status).toBe(403);
    const accepted = await send({ ...same, ...csrf });
    expect(accepted.status).toBe(201);
    const uploaded = (await accepted.json()) as AddFileSourceResult;
    expect(uploaded).toMatchObject({ source: { status: 'pending_review' } });
    expect((await lab.store.getQueueStats(principals.alpha, spaceId)).queued).toBe(0);

    // Owner rejecting the untrusted upload blocks direct REST file downloads too.
    const reviews = await lab.store.listReviews(principals.alpha, spaceId, 'open');
    const rev = reviews.find((r) => r.sourceIds.includes(uploaded.source.id))!;
    await lab.store.resolveReview(principals.alpha, {
      spaceId,
      reviewId: rev.id,
      optionId: 'reject',
      why: 'Reject untrusted file',
    });
    expect((await lab.request('alpha', path(uploaded.source.id))).status).toBe(404);
  });
});

describe('file transport contracts', () => {
  it.for(['blocked', 'deleted'] as const)('withholds %s originals even if a store returns their bytes', async (status, { lab }) => {
    const { source } = await lab.invoke<AddFileSourceResult>('alpha', 'kb_add_source', file);
    const original = await lab.store.getSourceFileStream(principals.alpha, spaceId, source.id, why);
    const record = await lab.store.getSource(principals.alpha, spaceId, source.id);
    expect(original).toBeTruthy();
    expect(record).toBeTruthy();
    const unavailable = { ...source, status };
    vi.spyOn(lab.store, 'getSourceFileStream').mockResolvedValue({ ...original!, source: unavailable });
    vi.spyOn(lab.store, 'getSource').mockResolvedValue({ ...record!, source: unavailable });
    expect(await lab.invoke('alpha', 'kb_get_source_file_ref', { sourceId: source.id }, 'denied'))
      .toEqual({ code: 'TOOL_ERROR', error: 'Source file not found' });
    const response = await lab.request('alpha', path(source.id) + '?disposition=inline');
    expect(response.status).toBe(404);
    expect(response.headers.get('x-frame-options')).toBe('DENY');
    expect(response.headers.has('content-disposition')).toBe(false);
    expect(await response.json()).toEqual({ error: 'Source file not found' });
  });

  it('honors form metadata over raw-upload defaults and distinguishes duplicate parts', async ({ lab }) => {
    const boundary = 'b'.repeat(70);
    const part = (name: string, value: string) =>
      '--' + boundary + '\r\nContent-Disposition: form-data; name="' + name + '"\r\n\r\n' + value + '\r\n';
    const reason = part('why', why);
    const text = '--' + boundary + '\r\nContent-Disposition: form-data; name="file"; filename="notes.txt"\r\n' +
      'Content-Type: text/plain\r\n\r\nField notes\r\n';
    const send = (extra: string) => fetch(lab.url + upload, {
      method: 'POST',
      headers: {
        ...lab.headers('alpha'), 'Content-Type': 'multipart/form-data; boundary="' + boundary + '"',
        'X-Vellum-Title': 'Raw title', 'X-Vellum-Auto-Enqueue': 'true',
      },
      body: reason + text + part('title', 'Form title') + part('autoEnqueue', 'false') + extra + '--' + boundary + '--',
    });
    const response = await send('');
    expect(response.status).toBe(201);
    const result = await response.json() as AddFileSourceResult;
    expect(result.source.title).toBe('Form title');
    expect(result.workItemId).toBeUndefined();
    expect((await lab.store.getQueueStats(principals.alpha, spaceId)).queued).toBe(0);
    for (const [extra, message] of [[reason, 'Invalid duplicate form field'], [text, 'Invalid duplicate file part']] as const) {
      const invalid = await send(extra);
      expect(invalid.status).toBe(400);
      expect(await invalid.json()).toEqual({ error: message });
    }
  });

  it('requires exactly one transfer credential and keeps attachments outside the inline policy', async ({ lab }) => {
    const { source } = await lab.invoke<AddFileSourceResult>('alpha', 'kb_add_source', file);
    const { downloadUrl, fileToken } = await lab.invoke<DownloadRef>('alpha', 'kb_get_source_file_ref', {
      sourceId: source.id,
    });
    const headers = { 'X-Vellum-File-Token': fileToken };
    const duplicate = await fetch(downloadUrl + '?fileToken=' + fileToken, { headers });
    expect(duplicate.status).toBe(401);
    expect(duplicate.headers.get('www-authenticate')).toBe('Bearer');
    const attachment = await fetch(downloadUrl, { headers });
    expect(attachment.status).toBe(200);
    expect(attachment.headers.get('x-frame-options')).toBe('DENY');
    expect(attachment.headers.has('content-security-policy')).toBe(false);
    expect(await attachment.text()).toBe('Ferry log');
  });
});
