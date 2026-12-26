import { createHash } from 'node:crypto';
import {
  createRemoteJWKSet,
  importPKCS8,
  jwtVerify,
  SignJWT,
  type JWTPayload,
  type JWTVerifyGetKey,
} from 'jose';
import { check } from '../storage.js';
import { equal, fresh } from './bearerTokens.js';
import type { Provider, Identity } from './allowlist.js';

export interface Client {
  clientId: string;
  clientSecret: string;
}
export interface AppleClient {
  clientId: string;
  teamId: string;
  keyId: string;
  privateKey: string;
}
export interface ProviderConfig {
  microsoft?: Client;
  google?: Client;
  apple?: AppleClient;
}
const ms = 'https://login.microsoftonline.com/consumers/oauth2/v2.0';
export const providers = {
  microsoft: {
    issuer: 'https://login.microsoftonline.com/9188040d-6c67-4c5b-b112-36a304b66dad/v2.0',
    authorize: ms + '/authorize',
    token: ms + '/token',
    keys: 'https://login.microsoftonline.com/consumers/discovery/v2.0/keys',
    scope: 'openid profile',
    pkce: true,
    mode: 'query',
  },
  google: {
    issuer: 'https://accounts.google.com',
    authorize: 'https://accounts.google.com/o/oauth2/v2/auth',
    token: 'https://oauth2.googleapis.com/token',
    keys: 'https://www.googleapis.com/oauth2/v3/certs',
    scope: 'openid profile',
    pkce: true,
    mode: 'query',
  },
  apple: {
    issuer: 'https://appleid.apple.com',
    authorize: 'https://appleid.apple.com/auth/authorize',
    token: 'https://appleid.apple.com/auth/token',
    keys: 'https://appleid.apple.com/auth/keys',
    scope: 'name',
    pkce: false,
    mode: 'form_post',
  },
} as const;
export const challenge = (verifier: string) => createHash('sha256').update(verifier).digest('base64url');
export const sessionCookie = '__Host-vellum';
export const transactionCookie = '__Host-vellum-login';
export const cookie = (name: string, value = '', age = 0, crossSite = false) =>
  name +
  '=' +
  value +
  '; Path=/; Secure; HttpOnly; Max-Age=' +
  age +
  '; SameSite=' +
  (crossSite ? 'None' : 'Lax');
export const recoveryCsp = "default-src 'none'; base-uri 'none'; frame-ancestors 'none'";
export function signInRecovery(principalId?: string) {
  const bootstrap =
    principalId && /^(microsoft|google|apple)-[0-9a-f]{64}$/.test(principalId)
      ? '<p>Your verified principal ID is <code>' + principalId + '</code>.</p>'
      : '';
  return {
    headers: {
      'Content-Security-Policy': recoveryCsp,
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      'Referrer-Policy': 'no-referrer',
    },
    body:
      '<!doctype html><html lang="en"><title>Vellum sign-in</title><h1>Sign-in could not be completed</h1>' +
      bootstrap +
      '<p><a href="/auth/login">Try again</a></p></html>',
  };
}

// Each JWT type has a separate audience. Access tokens cannot be substituted
// for browser sessions, OIDC transactions or consent proofs.
export function signer(origin: string, secret: string) {
  check(
    new URL(origin).origin === origin && origin.startsWith('https://') && Buffer.byteLength(secret) >= 32,
    'Invalid origin or signing key',
  );
  const key = Buffer.from(secret);
  return {
    async sign(audience: string, data: JWTPayload, ttl: number) {
      return new SignJWT(data)
        .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
        .setIssuer(origin)
        .setAudience(audience)
        .setIssuedAt()
        .setExpirationTime(Math.floor(Date.now() / 1000) + ttl)
        .sign(key);
    },
    async verify(audience: string, value: string) {
      return (
        await jwtVerify(value, key, {
          issuer: origin,
          audience,
          algorithms: ['HS256'],
          typ: 'JWT',
          requiredClaims: ['iat', 'exp'],
        })
      ).payload;
    },
  };
}
export type Signer = ReturnType<typeof signer>;
export async function issueSession(jwt: Signer, identity: Identity, displayName: string) {
  const csrf = fresh(),
    age = 8 * 3600;
  const value = await jwt.sign('session', { identity, displayName: displayName.slice(0, 100), csrf }, age);
  return { cookie: cookie(sessionCookie, value, age), csrf };
}
export async function appleSecret(apple: AppleClient) {
  const key = await importPKCS8(apple.privateKey.replaceAll('\\n', '\n'), 'ES256');
  return new SignJWT({})
    .setProtectedHeader({ alg: 'ES256', kid: apple.keyId })
    .setIssuer(apple.teamId)
    .setSubject(apple.clientId)
    .setAudience(providers.apple.issuer)
    .setIssuedAt()
    .setExpirationTime('5m')
    .sign(key);
}
export function createFederatedAuth(origin: string, jwt: Signer, config: ProviderConfig) {
  const keys = new Map<Provider, JWTVerifyGetKey>();
  const enabled = (Object.keys(providers) as Provider[]).filter((name) => {
    const c = config[name];
    if (!c?.clientId || ('clientSecret' in c ? !c.clientSecret : !(c.keyId && c.teamId && c.privateKey)))
      return false;
    keys.set(name, createRemoteJWKSet(new URL(providers[name].keys)));
    return true;
  });
  function localPath(path: unknown) {
    check(
      typeof path === 'string' && path.startsWith('/') && !path.startsWith('//') && !/[\\\r\n\t]/.test(path),
      'Invalid login continuation',
    );
    return path;
  }
  const callback = (name: Provider) => origin + '/auth/callback/' + name;
  return {
    enabled,
    async start(name: Provider, continuation = '/') {
      check(enabled.includes(name), 'Provider disabled');
      localPath(continuation);
      const spec = providers[name],
        clientId = config[name]!.clientId;
      const state = fresh(),
        nonce = fresh(),
        verifier = fresh();
      const dest = new URL(spec.authorize);
      dest.search = new URLSearchParams({
        client_id: clientId,
        response_type: 'code',
        redirect_uri: callback(name),
        response_mode: spec.mode,
        scope: spec.scope,
        state,
        nonce,
      }).toString();
      if (spec.pkce) {
        dest.searchParams.set('code_challenge', challenge(verifier));
        dest.searchParams.set('code_challenge_method', 'S256');
      }
      const value = await jwt.sign('login', { name, clientId, state, nonce, verifier, continuation }, 600);
      check(value.length < 3800, 'Login parameters too long');
      return {
        location: dest.href,
        cookie: cookie(transactionCookie, value, 600, spec.mode === 'form_post'),
      };
    },
    async complete(name: Provider, transaction: string, params: URLSearchParams) {
      check(enabled.includes(name), 'Provider disabled');
      const spec = providers[name],
        client = config[name]!;
      const login = await jwt.verify('login', transaction);
      const code = params.get('code');
      check(
        login.name === name &&
          login.clientId === client.clientId &&
          code &&
          !params.has('error') &&
          equal(params.get('state'), String(login.state)),
        'Login mismatch',
      );
      const body = new URLSearchParams({
        code,
        grant_type: 'authorization_code',
        redirect_uri: callback(name),
        client_id: client.clientId,
        client_secret: 'clientSecret' in client ? client.clientSecret : await appleSecret(client),
      });
      if (spec.pkce) body.set('code_verifier', String(login.verifier));
      const response = await fetch(spec.token, {
        method: 'POST',
        body,
        redirect: 'error',
        signal: AbortSignal.timeout(10000),
      });
      check(response.ok, 'Provider rejected code');
      const { id_token } = (await response.json()) as { id_token: string };
      const { payload } = await jwtVerify(id_token, keys.get(name)!, {
        issuer: spec.issuer,
        audience: client.clientId,
        algorithms: ['RS256'],
        maxTokenAge: 600,
        requiredClaims: ['sub', 'iss', 'aud', 'iat', 'exp', 'nonce'],
      });
      check(
        typeof payload.sub === 'string' &&
          payload.sub &&
          equal(payload.nonce, String(login.nonce)) &&
          (payload.azp === undefined || payload.azp === client.clientId) &&
          (!Array.isArray(payload.aud) || payload.aud.length === 1 || payload.azp === client.clientId),
        'Invalid identity',
      );
      const identity: Identity = { provider: name, issuer: spec.issuer, subject: payload.sub };
      const displayName = typeof payload.name === 'string' ? payload.name : name + ' account';
      return { identity, displayName, continuation: localPath(login.continuation) };
    },
  };
}
