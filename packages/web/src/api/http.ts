export class NonJsonResponse extends Error {}

/** No Vellum service answered. The viewer must say so rather than show other data. */
export class ServerUnreachableError extends Error {
  constructor(cause?: unknown) {
    super('Cannot reach the Vellum server. Check your connection, then try again.', { cause });
    this.name = 'ServerUnreachableError';
  }
}

// fetch rejects with a TypeError when the network fails; our own deadline is a TimeoutError.
export function isNoAnswer(err: unknown): boolean {
  return err instanceof TypeError || (err instanceof Error && err.name === 'TimeoutError');
}

export class ApiHttpError extends Error {
  readonly status: number;

  /** The parsed JSON body, when a refusal explains itself with more than a message. */
  readonly body?: unknown;

  constructor(status: number, message: string, body?: unknown) {
    super(message);
    this.name = 'ApiHttpError';
    this.status = status;
    this.body = body;
  }
}

export function combineSignals(timeoutMs: number, externalSignal?: AbortSignal): {
  signal: AbortSignal;
  cleanup: () => void;
} {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new DOMException('Request timed out', 'TimeoutError')), timeoutMs);

  const onExternalAbort = () => {
    controller.abort(externalSignal?.reason ?? new DOMException('Aborted', 'AbortError'));
  };

  if (externalSignal?.aborted) onExternalAbort();
  else externalSignal?.addEventListener('abort', onExternalAbort, { once: true });

  return {
    signal: controller.signal,
    cleanup: () => {
      clearTimeout(timer);
      externalSignal?.removeEventListener('abort', onExternalAbort);
    },
  };
}

export function parseResponse<T>(res: Response, contentType: string, text: string): T {
  if (!res.ok) {
    let serverMessage = `HTTP ${res.status}`;
    let body: unknown;
    if (contentType.includes('application/json') && text) {
      try {
        const parsed = JSON.parse(text) as { error?: string; message?: string };
        body = parsed;
        const detail = parsed.error || parsed.message;
        if (detail) serverMessage = `HTTP ${res.status}: ${detail}`;
      } catch {
        // keep default status message
      }
    }
    throw new ApiHttpError(res.status, serverMessage, body);
  }

  if (!contentType.includes('application/json')) {
    throw new NonJsonResponse('Unexpected response from the server.');
  }
  return (text ? JSON.parse(text) : {}) as T;
}
