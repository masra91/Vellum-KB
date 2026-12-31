import type { PrincipalContext } from '@vellum/core';
import { errorMessage } from '../lib/errors';
import type { FederatedProviderStatus, SessionInfo, SyntheticStore, TokenSummaryDTO } from '../data/syntheticFallback';
import {
  NonJsonResponse, ServerUnreachableError, ApiHttpError, isNoAnswer, combineSignals,
  parseResponse,
} from './http';

type ClientMode = 'live' | 'synthetic';

export function getAuthLoginUrl(provider: FederatedProviderStatus['provider']): string {
  return `/auth/login/${encodeURIComponent(provider)}`;
}

export const ALL_FEDERATED_PROVIDERS: ReadonlyArray<Pick<FederatedProviderStatus, 'provider' | 'label' | 'primary'>> = [
  { provider: 'microsoft', label: 'Microsoft', primary: true },
  { provider: 'google', label: 'Google' },
  { provider: 'apple', label: 'Apple' },
];

function buildProviderStatuses(enabledProviders: readonly string[]): FederatedProviderStatus[] {
  const enabledSet = new Set(enabledProviders.map((p) => p.toLowerCase()));
  return ALL_FEDERATED_PROVIDERS.map((entry) => {
    const configured = enabledSet.has(entry.provider);
    return {
      provider: entry.provider,
      label: entry.label,
      configured,
      primary: entry.primary,
      statusNote: configured ? 'Enabled on server' : 'Not configured on server',
    };
  });
}

function isExplicitDemoQuery(): boolean {
  if (typeof window === 'undefined') return false;
  try {
    return new URLSearchParams(window.location.search).get('demo') === '1';
  } catch {
    return false;
  }
}

interface VellumApiClientOptions {
  syntheticStore?: SyntheticStore;
  fetchImpl?: typeof fetch;
  forceDemo?: boolean;
}

export class ViewerSession {
  protected mode: ClientMode = 'synthetic';
  private probed = false;
  private sessionGeneration = 0;
  private csrfToken: string | null = null;
  private cookieSession = false;
  private store?: SyntheticStore;
  private fetchImpl: typeof fetch;
  private forceDemo: boolean | undefined;
  private injectedStore: boolean;

  constructor(syntheticStoreOrOpts?: SyntheticStore | VellumApiClientOptions) {
    const opts = syntheticStoreOrOpts && 'listSpaces' in syntheticStoreOrOpts
      ? { syntheticStore: syntheticStoreOrOpts }
      : syntheticStoreOrOpts;
    this.store = opts?.syntheticStore;
    this.fetchImpl = opts?.fetchImpl ?? ((...args) => fetch(...args));
    this.forceDemo = opts?.forceDemo;
    this.injectedStore = Boolean(this.store);
  }

  protected get synthetic(): SyntheticStore {
    if (!this.store) throw new Error('Initialize the viewer session before loading study data.');
    return this.store;
  }

  getMode(): ClientMode {
    return this.mode;
  }

  getCsrfToken(): string | null {
    return this.csrfToken;
  }

  private checkSession(generation: number, signal?: AbortSignal): void {
    signal?.throwIfAborted();
    if (generation !== this.sessionGeneration) {
      throw new DOMException('Session changed', 'AbortError');
    }
  }

  private async ensureCsrfToken(signal?: AbortSignal, required = false): Promise<string | null> {
    if (this.mode !== 'live') return null;
    if (this.csrfToken) return this.csrfToken;
    const generation = this.sessionGeneration;
    try {
      const res = await this.fetchJson<{ csrfToken?: string }>('/auth/csrf', signal, 1500);
      this.checkSession(generation, signal);
      if (res?.csrfToken) {
        this.csrfToken = res.csrfToken;
        return this.csrfToken;
      }
    } catch (err) {
      if (required) throw err;
      // CSRF endpoint may be absent in local-dev synthetic server mode
    }
    if (required) throw new Error('Unable to verify this session. Sign in again and retry.');
    return null;
  }

  protected async fetchJson<T>(
    url: string,
    externalSignal?: AbortSignal,
    timeoutMs = 5000,
    body?: object,
    requireCsrf = false,
    method: 'POST' | 'PATCH' = 'POST',
  ): Promise<T> {
    const generation = this.sessionGeneration;
    const init: RequestInit = { credentials: 'same-origin' };
    // Let fetch supply the multipart boundary for files.
    if (body !== undefined) {
      init.method = method;
      const multipart = body instanceof FormData;
      init.body = multipart ? body : JSON.stringify(body);
      const headers: Record<string, string> = {};
      if (!multipart) headers['Content-Type'] = 'application/json';
      const token = await this.ensureCsrfToken(externalSignal, (multipart || requireCsrf) && this.cookieSession);
      if (token) headers['X-CSRF-Token'] = token;
      init.headers = headers;
    }

    const { signal, cleanup } = combineSignals(timeoutMs, externalSignal);
    try {
      this.checkSession(generation, signal);
      init.signal = signal;
      const res = await this.fetchImpl(url, init);
      const contentType = res.headers.get('content-type') ?? '';
      const text = await res.text().catch((cause: unknown) => {
        this.checkSession(generation, signal);
        // Response headers already establish that this is a live server.
        if (!res.ok) return '';
        throw new Error('Unable to read the server response.', { cause });
      });
      this.checkSession(generation, signal);

      return parseResponse<T>(res, contentType, text);
    } finally {
      cleanup();
    }
  }

  private async fetchEnabledProviders(signal?: AbortSignal): Promise<string[] | null> {
    try {
      const data = await this.fetchJson<{ enabledProviders?: string[]; providers?: Array<string | { provider: string; configured?: boolean }> }>(
        '/auth/providers', signal, 2000,
      );
      if (Array.isArray(data?.enabledProviders)) {
        return data.enabledProviders;
      }
      if (Array.isArray(data?.providers)) {
        return data.providers
          .map((p) => (typeof p === 'string' ? p : p.configured ? p.provider : ''))
          .filter(Boolean);
      }
    } catch {
      // Fall back to session.enabledProviders when /auth/providers is not served
    }
    return null;
  }

  async initSession(signal?: AbortSignal): Promise<SessionInfo> {
    signal?.throwIfAborted();
    const generation = ++this.sessionGeneration;
    this.csrfToken = null;
    this.cookieSession = false;
    // Sample data is opt-in only: ?demo=1, forceDemo, or a store handed in by a test.
    if (this.forceDemo ?? (this.injectedStore || isExplicitDemoQuery())) {
      this.probed = true;
      this.mode = 'synthetic';
    }

    if (!this.probed) {
      try {
        const health = await this.fetchJson<{ ok?: boolean }>('/health', signal, 1500);
        this.checkSession(generation, signal);
        if (health?.ok !== true) throw new Error('Unexpected health response from the server.');
        this.mode = 'live';
      } catch (err) {
        // A cancelled React mount must not affect the next mount.
        this.checkSession(generation, signal);
        // An HTTP status establishes that the server is reachable.
        if (err instanceof ApiHttpError) this.mode = 'live';
        else if (err instanceof NonJsonResponse || isNoAnswer(err)) throw new ServerUnreachableError(err);
        else throw err;
      }
      this.probed = true;
    }

    if (this.mode === 'synthetic') {
      if (!this.store) {
        const { createSyntheticStore } = await import('../data/syntheticFallback');
        this.checkSession(generation, signal);
        this.store ??= createSyntheticStore();
      }
      return this.synthetic.getSession();
    }

    const providersPromise = this.fetchEnabledProviders(signal);
    let data: {
      authenticated?: boolean;
      principal?: PrincipalContext;
      enabledProviders?: string[];
      providers?: FederatedProviderStatus[];
      tokens?: TokenSummaryDTO[];
    };
    try {
      data = await this.fetchJson('/api/auth/session', signal, 3000);
    } catch (err) {
      // Only a session 401 represents sign-out. Never substitute demo data for a live error.
      if (!(err instanceof ApiHttpError && err.status === 401)) {
        this.checkSession(generation, signal);
        throw isNoAnswer(err) ? new ServerUnreachableError(err) : err;
      }
      data = { authenticated: false };
    }

    const enabled = await providersPromise;
    this.checkSession(generation, signal);
    const providers = enabled !== null
      ? buildProviderStatuses(enabled)
      : data.providers ?? buildProviderStatuses(data.enabledProviders ?? []);
    const principal = data.authenticated === false || !data.principal ? null : data.principal;
    if (principal) {
      this.cookieSession = principal.authMethod !== 'api_token';
      void this.ensureCsrfToken(signal);
    } else {
      this.csrfToken = null;
    }
    return {
      authenticated: Boolean(principal),
      mode: 'live',
      allowlistMode: 'single-user-fail-closed',
      principal,
      providers,
      tokens: principal && Array.isArray(data.tokens) ? data.tokens : [],
    };
  }

  protected post<T>(url: string, body: object, timeoutMs = 8000): Promise<T> {
    return this.fetchJson(url, undefined, timeoutMs, body);
  }

  protected writeVerified<T>(url: string, body: object, method: 'POST' | 'PATCH' = 'POST'): Promise<T> {
    return this.fetchJson(url, undefined, 8000, body, true, method);
  }

  async logout(): Promise<{ ok: boolean; mode: ClientMode; error?: string }> {
    if (this.mode === 'live') {
      try {
        await this.post('/auth/logout', {}, 3000);
      } catch (err) {
        // 401 means the session already expired. A 403 is ambiguous: the hosted
        // server answers it both for an expired session and for a rejected proof.
        const status = err instanceof ApiHttpError ? err.status : undefined;
        if (status !== 401 && !(status === 403 && await this.sessionHasEnded())) {
          return { ok: false, mode: 'live', error: errorMessage(err, 'Unable to sign out.') };
        }
      }
      this.sessionGeneration++;
      this.csrfToken = null;
      this.cookieSession = false;
      return { ok: true, mode: 'live' };
    }
    this.sessionGeneration++;
    this.store?.releaseOriginals();
    this.store = undefined;
    return { ok: true, mode: 'synthetic' };
  }

  /** True only when the server positively says there is no session. */
  private async sessionHasEnded(): Promise<boolean> {
    try {
      const data = await this.fetchJson<{ authenticated?: boolean }>('/api/auth/session', undefined, 3000);
      return data.authenticated === false;
    } catch (err) {
      return err instanceof ApiHttpError && err.status === 401;
    }
  }
}
