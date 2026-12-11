import { HttpResponse, http } from 'msw';
import { describe, expect, it, vi } from 'vitest';

import { ChallengeError, CsrfError, HttpError, ParseError, ServerError } from '../lib/errors.js';
import { HttpClient } from '../lib/http.js';
import type { ChallengeSolver, SolvedSession } from '../lib/solver.js';
import { BASE_URL, mockSession, SESSION_SET_COOKIES, server } from './setup.js';

/** A CF-challenge 403 response: `cf-mitigated` header + "Just a moment" body. */
function challengeResponse(): HttpResponse {
  return new HttpResponse('<html><title>Just a moment...</title></html>', {
    status: 403,
    headers: { 'cf-mitigated': 'challenge', server: 'cloudflare' },
  });
}

describe('HttpClient session + CSRF', () => {
  it('bootstraps the session and sends decoded CSRF token + cookies on POST', async () => {
    // Arrange
    mockSession();
    let captured: Request | undefined;
    server.use(
      http.post(`${BASE_URL}/get-user-profile`, ({ request }) => {
        captured = request;
        return HttpResponse.json({ ok: true });
      }),
    );
    const client = new HttpClient({ baseUrl: BASE_URL });

    // Act
    await client.post('get-user-profile', { userName: 'nasa' }, 'nasa');

    // Assert — token URL-decoded (token-xyz== not token-xyz%3D%3D)
    expect(captured?.headers.get('x-xsrf-token')).toBe('token-xyz==');
    expect(captured?.headers.get('x-requested-with')).toBe('XMLHttpRequest');
    expect(captured?.headers.get('referer')).toBe(`${BASE_URL}/user/nasa`);
    expect(captured?.headers.get('cookie')).toContain('laravel_session=session-abc');
    expect(captured?.headers.get('cookie')).toContain('XSRF-TOKEN=token-xyz%3D%3D');
  });

  it('bootstraps the session only once per username', async () => {
    // Arrange
    const bootstrap = vi.fn(() => {
      const headers = new Headers();
      for (const cookie of SESSION_SET_COOKIES) {
        headers.append('Set-Cookie', cookie);
      }
      return new HttpResponse('<html></html>', { headers });
    });
    server.use(
      http.get(`${BASE_URL}/user/:username`, bootstrap),
      http.post(`${BASE_URL}/get-user-medias`, () => HttpResponse.json([])),
    );
    const client = new HttpClient({ baseUrl: BASE_URL });

    // Act
    await client.post('get-user-medias', {}, 'nasa');
    await client.post('get-user-medias', {}, 'nasa');

    // Assert
    expect(bootstrap).toHaveBeenCalledTimes(1);
  });
});

describe('HttpClient error mapping', () => {
  it('maps 500 to ServerError without retrying', async () => {
    // Arrange
    mockSession();
    const handler = vi.fn(() => HttpResponse.json({ message: 'Server Error' }, { status: 500 }));
    server.use(http.post(`${BASE_URL}/paginate-medias`, handler));
    const client = new HttpClient({ baseUrl: BASE_URL, maxRetries: 2 });

    // Act & Assert
    await expect(client.post('paginate-medias', {}, 'nasa')).rejects.toBeInstanceOf(ServerError);
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it('retries 500 with retryServerErrors and recovers', async () => {
    // Arrange
    mockSession();
    let calls = 0;
    server.use(
      http.post(`${BASE_URL}/get-user-medias`, () => {
        calls += 1;
        return calls < 3
          ? HttpResponse.json({ message: 'Server Error' }, { status: 500 })
          : HttpResponse.json({ ok: true });
      }),
    );
    const client = new HttpClient({
      baseUrl: BASE_URL,
      maxRetries: 2,
      retryBackoffMs: 1,
      retryServerErrors: true,
    });

    // Act & Assert
    await expect(client.post('get-user-medias', {}, 'nasa')).resolves.toEqual({ ok: true });
    expect(calls).toBe(3);
  });

  it('surfaces ServerError once retries are exhausted', async () => {
    // Arrange
    mockSession();
    const handler = vi.fn(() => HttpResponse.json({ message: 'Server Error' }, { status: 500 }));
    server.use(http.post(`${BASE_URL}/get-user-medias`, handler));
    const client = new HttpClient({
      baseUrl: BASE_URL,
      maxRetries: 1,
      retryBackoffMs: 1,
      retryServerErrors: true,
    });

    // Act & Assert
    await expect(client.post('get-user-medias', {}, 'nasa')).rejects.toBeInstanceOf(ServerError);
    expect(handler).toHaveBeenCalledTimes(2);
  });

  it('grows the timeout on each retry with timeoutGrowth', async () => {
    // Arrange
    const durations: number[] = [];
    const fakeFetch = (async (_url: string, init?: RequestInit) => {
      if (init?.method === 'GET') {
        return new Response('', { headers: { 'set-cookie': 'laravel_session=s' } });
      }
      const start = Date.now();
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          durations.push(Date.now() - start);
          reject(new DOMException('aborted', 'AbortError'));
        });
      });
    }) as unknown as typeof fetch;
    const client = new HttpClient({
      baseUrl: BASE_URL,
      fetch: fakeFetch,
      maxRetries: 1,
      retryBackoffMs: 1,
      timeoutMs: 30,
      timeoutGrowth: 4,
    });

    // Act
    await expect(client.post('get-user-medias', {}, 'nasa')).rejects.toBeDefined();

    // Assert: second attempt waits roughly 4x longer than the first
    expect(durations).toHaveLength(2);
    expect(durations[1]).toBeGreaterThan(durations[0] * 2);
  });

  it('retries transient errors then surfaces HttpError', async () => {
    // Arrange
    mockSession();
    const handler = vi.fn(() => new HttpResponse(null, { status: 503 }));
    server.use(http.post(`${BASE_URL}/get-user-profile`, handler));
    const client = new HttpClient({ baseUrl: BASE_URL, maxRetries: 2, retryBackoffMs: 1 });

    // Act & Assert
    await expect(client.post('get-user-profile', {}, 'nasa')).rejects.toBeInstanceOf(HttpError);
    expect(handler).toHaveBeenCalledTimes(3); // initial + 2 retries
  });

  it('recovers when a transient error is followed by success', async () => {
    // Arrange
    mockSession();
    let calls = 0;
    server.use(
      http.post(`${BASE_URL}/get-user-profile`, () => {
        calls += 1;
        return calls === 1
          ? new HttpResponse(null, { status: 503 })
          : HttpResponse.json({ found: true });
      }),
    );
    const client = new HttpClient({ baseUrl: BASE_URL, maxRetries: 2, retryBackoffMs: 1 });

    // Act
    const result = await client.post<{ found: boolean }>('get-user-profile', {}, 'nasa');

    // Assert
    expect(result.found).toBe(true);
    expect(calls).toBe(2);
  });
});

describe('HttpClient CSRF re-bootstrap (session expiry recovery)', () => {
  it('re-bootstraps once on 419 then succeeds', async () => {
    // Arrange
    const bootstrap = vi.fn(() => {
      const headers = new Headers();
      for (const cookie of SESSION_SET_COOKIES) {
        headers.append('Set-Cookie', cookie);
      }
      return new HttpResponse('<html></html>', { headers });
    });
    let postCalls = 0;
    server.use(
      http.get(`${BASE_URL}/user/:username`, bootstrap),
      http.post(`${BASE_URL}/get-user-profile`, () => {
        postCalls += 1;
        // First call: expired session → 419. After re-bootstrap: success.
        return postCalls === 1
          ? HttpResponse.json({ message: 'CSRF token mismatch.' }, { status: 419 })
          : HttpResponse.json({ found: true });
      }),
    );
    const client = new HttpClient({ baseUrl: BASE_URL });

    // Act
    const result = await client.post<{ found: boolean }>('get-user-profile', {}, 'nasa');

    // Assert — initial bootstrap + one re-bootstrap after the 419
    expect(result.found).toBe(true);
    expect(bootstrap).toHaveBeenCalledTimes(2);
    expect(postCalls).toBe(2);
  });

  it('surfaces CsrfError when 419 persists after a re-bootstrap', async () => {
    // Arrange
    mockSession();
    const handler = vi.fn(() =>
      HttpResponse.json({ message: 'CSRF token mismatch.' }, { status: 419 }),
    );
    server.use(http.post(`${BASE_URL}/get-user-profile`, handler));
    const client = new HttpClient({ baseUrl: BASE_URL, maxRetries: 2 });

    // Act & Assert — one initial attempt + one after re-bootstrap, then give up
    await expect(client.post('get-user-profile', {}, 'nasa')).rejects.toBeInstanceOf(CsrfError);
    expect(handler).toHaveBeenCalledTimes(2);
  });
});

describe('HttpClient session reuse across usernames', () => {
  function bootstrapSpy() {
    const bootstrap = vi.fn(() => {
      const headers = new Headers();
      for (const cookie of SESSION_SET_COOKIES) {
        headers.append('Set-Cookie', cookie);
      }
      return new HttpResponse('<html></html>', { headers });
    });
    server.use(http.get(`${BASE_URL}/user/:username`, bootstrap));
    return bootstrap;
  }

  it('bootstraps once for several usernames by default and keeps the per-user Referer', async () => {
    // Arrange
    const bootstrap = bootstrapSpy();
    const referers: (string | null)[] = [];
    server.use(
      http.post(`${BASE_URL}/get-user-medias`, ({ request }) => {
        referers.push(request.headers.get('referer'));
        return HttpResponse.json([]);
      }),
    );
    const client = new HttpClient({ baseUrl: BASE_URL });

    // Act
    await client.post('get-user-medias', {}, 'nasa');
    await client.post('get-user-medias', {}, 'esa');

    // Assert
    expect(bootstrap).toHaveBeenCalledTimes(1);
    expect(referers).toEqual([`${BASE_URL}/user/nasa`, `${BASE_URL}/user/esa`]);
  });

  it('bootstraps per username with reuseSession: false', async () => {
    // Arrange
    const bootstrap = bootstrapSpy();
    server.use(http.post(`${BASE_URL}/get-user-medias`, () => HttpResponse.json([])));
    const client = new HttpClient({ baseUrl: BASE_URL, reuseSession: false });

    // Act
    await client.post('get-user-medias', {}, 'nasa');
    await client.post('get-user-medias', {}, 'esa');

    // Assert
    expect(bootstrap).toHaveBeenCalledTimes(2);
  });

  it('solves once for several usernames and re-solves once on expiry', async () => {
    // Arrange
    const solve = vi.fn(
      async (): Promise<SolvedSession> => ({
        cookies: { cf_clearance: 'cf', laravel_session: 's', 'XSRF-TOKEN': 't' },
        userAgent: 'UA/1.0',
      }),
    );
    let calls = 0;
    server.use(
      http.post(`${BASE_URL}/get-user-medias`, () => {
        calls += 1;
        // Third call (second user's first attempt after two OK calls) expires.
        return calls === 3 ? new HttpResponse(null, { status: 419 }) : HttpResponse.json([]);
      }),
    );
    const client = new HttpClient({ baseUrl: BASE_URL, solver: { solve } });

    // Act
    await client.post('get-user-medias', {}, 'a');
    await client.post('get-user-medias', {}, 'b');
    expect(solve).toHaveBeenCalledTimes(1);
    await client.post('get-user-medias', {}, 'c');

    // Assert — the 419 triggers exactly one extra solve
    expect(solve).toHaveBeenCalledTimes(2);
  });
});

describe('HttpClient challenge solver', () => {
  function fakeSolver(): ChallengeSolver & { solve: ReturnType<typeof vi.fn> } {
    const solved: SolvedSession = {
      cookies: {
        cf_clearance: 'cf',
        laravel_session: 'session-abc',
        'XSRF-TOKEN': 'token-xyz%3D%3D',
      },
      userAgent: 'UA/1.0',
    };
    const solve = vi.fn(async (): Promise<SolvedSession> => solved);
    return { solve };
  }

  it('bootstraps via the solver and injects cookies + User-Agent on POST', async () => {
    // Arrange — no bootstrap GET handler: the solver path must bypass it.
    const solver = fakeSolver();
    let captured: Request | undefined;
    server.use(
      http.post(`${BASE_URL}/get-user-profile`, ({ request }) => {
        captured = request;
        return HttpResponse.json({ found: true });
      }),
    );
    const client = new HttpClient({ baseUrl: BASE_URL, solver });

    // Act
    await client.post('get-user-profile', { userName: 'nasa' }, 'nasa');

    // Assert
    expect(solver.solve).toHaveBeenCalledTimes(1);
    expect(captured?.headers.get('user-agent')).toBe('UA/1.0');
    expect(captured?.headers.get('x-xsrf-token')).toBe('token-xyz==');
    expect(captured?.headers.get('cookie')).toContain('laravel_session=session-abc');
    expect(captured?.headers.get('cookie')).toContain('cf_clearance=cf');
  });

  it('re-solves once on a CF 403 challenge then succeeds', async () => {
    // Arrange
    const solver = fakeSolver();
    let postCalls = 0;
    server.use(
      http.post(`${BASE_URL}/get-user-profile`, () => {
        postCalls += 1;
        return postCalls === 1 ? challengeResponse() : HttpResponse.json({ found: true });
      }),
    );
    const client = new HttpClient({ baseUrl: BASE_URL, solver });

    // Act
    const result = await client.post<{ found: boolean }>('get-user-profile', {}, 'nasa');

    // Assert — initial solve + one re-solve; POST retried once.
    expect(result.found).toBe(true);
    expect(solver.solve).toHaveBeenCalledTimes(2);
    expect(postCalls).toBe(2);
  });

  it('throws ChallengeError on a second consecutive CF 403 challenge', async () => {
    // Arrange
    const solver = fakeSolver();
    const handler = vi.fn(() => challengeResponse());
    server.use(http.post(`${BASE_URL}/get-user-profile`, handler));
    const client = new HttpClient({ baseUrl: BASE_URL, solver, maxRetries: 2 });

    // Act & Assert — initial solve + one re-solve, POST hit twice, then throw.
    await expect(client.post('get-user-profile', {}, 'nasa')).rejects.toBeInstanceOf(
      ChallengeError,
    );
    expect(solver.solve).toHaveBeenCalledTimes(2);
    expect(handler).toHaveBeenCalledTimes(2);
  });

  it('throws ChallengeError on a CF 403 bootstrap when no solver is configured', async () => {
    // Arrange
    server.use(http.get(`${BASE_URL}/user/:username`, () => challengeResponse()));
    const client = new HttpClient({ baseUrl: BASE_URL });

    // Act & Assert
    await expect(client.post('get-user-profile', {}, 'nasa')).rejects.toThrow(/configure/i);
    await expect(client.post('get-user-profile', {}, 'nasa')).rejects.toBeInstanceOf(
      ChallengeError,
    );
  });
});

describe('HttpClient session accessors', () => {
  function fakeSolver(): ChallengeSolver & { solve: ReturnType<typeof vi.fn> } {
    const solved: SolvedSession = {
      cookies: {
        cf_clearance: 'cf',
        laravel_session: 'session-abc',
        'XSRF-TOKEN': 'token-xyz%3D%3D',
      },
      userAgent: 'UA/1.0',
    };
    const solve = vi.fn(async (): Promise<SolvedSession> => solved);
    return { solve };
  }

  it('exposes the serialized cookie header after a raw bootstrap', async () => {
    // Arrange
    mockSession();
    server.use(http.post(`${BASE_URL}/get-user-profile`, () => HttpResponse.json({ ok: true })));
    const client = new HttpClient({ baseUrl: BASE_URL });

    // Act
    await client.post('get-user-profile', {}, 'nasa');

    // Assert
    expect(client.getCookieHeader()).toContain('laravel_session=session-abc');
    expect(client.getCookieHeader()).toContain('XSRF-TOKEN=token-xyz%3D%3D');
    expect(client.getUserAgent()).toBeUndefined();
  });

  it('exposes cookies + User-Agent after a solver bootstrap', async () => {
    // Arrange
    const solver = fakeSolver();
    server.use(http.post(`${BASE_URL}/get-user-profile`, () => HttpResponse.json({ ok: true })));
    const client = new HttpClient({ baseUrl: BASE_URL, solver });

    // Act
    await client.post('get-user-profile', {}, 'nasa');

    // Assert
    expect(client.getCookieHeader()).toContain('cf_clearance=cf');
    expect(client.getUserAgent()).toBe('UA/1.0');
  });

  it('resolveChallenge returns false before any bootstrap', async () => {
    // Arrange
    const client = new HttpClient({ baseUrl: BASE_URL, solver: fakeSolver() });

    // Act & Assert
    expect(await client.resolveChallenge()).toBe(false);
  });
});

describe('HttpClient JSON parsing', () => {
  it('maps a non-JSON 200 body to a non-retryable ParseError', async () => {
    // Arrange — server answers 200 with an HTML challenge page
    mockSession();
    const handler = vi.fn(() =>
      HttpResponse.html('<!doctype html><title>Just a moment...</title>'),
    );
    server.use(http.post(`${BASE_URL}/get-user-profile`, handler));
    const client = new HttpClient({ baseUrl: BASE_URL, maxRetries: 2 });

    // Act & Assert
    await expect(client.post('get-user-profile', {}, 'nasa')).rejects.toBeInstanceOf(ParseError);
    // Non-retryable: only called once despite maxRetries = 2
    expect(handler).toHaveBeenCalledTimes(1);
  });
});
