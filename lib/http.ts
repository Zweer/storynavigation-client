import { isCloudflareChallenge } from './challenge.js';
import { ChallengeError, CsrfError, HttpError, ParseError, ServerError } from './errors.js';
import type { ChallengeSolver } from './solver.js';

/** Options for the low-level {@link HttpClient}. */
export interface HttpClientOptions {
  /** Base URL for the deployment (primary or `/mystorysaver-data` mirror). */
  baseUrl: string;
  /** Number of retry attempts for transient failures. Defaults to 2. */
  maxRetries?: number;
  /** Base backoff delay in ms (exponential). Defaults to 300. */
  retryBackoffMs?: number;
  /** Per-request timeout in ms. Defaults to 30000. */
  timeoutMs?: number;
  /**
   * Multiplier applied to the timeout on each retry: attempt `n` (0-based) uses
   * `timeoutMs * timeoutGrowth ** n`. Defaults to 1 (constant timeout).
   */
  timeoutGrowth?: number;
  /**
   * Retry `500` responses (`ServerError`) like other transient failures.
   * Defaults to `false`, because some endpoints are deterministically broken
   * server-side; enable it for flaky endpoints such as `get-user-medias`.
   */
  retryServerErrors?: boolean;
  /** Injectable fetch, mainly for testing. Defaults to the global `fetch`. */
  fetch?: typeof fetch;
  /**
   * Optional Cloudflare challenge solver. When set, the session is bootstrapped
   * through the solver instead of a raw GET, and a challenge on a POST triggers
   * a single re-solve.
   */
  solver?: ChallengeSolver;
  /**
   * Initial User-Agent to send. The solver's returned User-Agent takes
   * precedence and overwrites this after a successful solve.
   */
  userAgent?: string;
  /**
   * Reuse one session (cookies + User-Agent) across usernames. The Laravel
   * session and the Cloudflare clearance are global; only the `Referer` depends
   * on the username. Defaults to `true`; set `false` to bootstrap a fresh
   * session whenever the username changes. Expiry is still handled by the
   * 419 / challenge re-bootstrap in {@link HttpClient.post}.
   */
  reuseSession?: boolean;
}

const DEFAULT_MAX_RETRIES = 2;
const DEFAULT_BACKOFF_MS = 300;
const DEFAULT_TIMEOUT_MS = 30_000;

/**
 * Low-level HTTP client that owns the fragile Laravel session + CSRF flow.
 *
 * Responsibilities:
 * - Bootstrap an anonymous session via `GET /user/<username>` and capture the
 *   `laravel_session` + `XSRF-TOKEN` cookies.
 * - URL-decode the `XSRF-TOKEN` into the `X-XSRF-TOKEN` header.
 * - Send the required headers/cookies on every POST.
 * - Retry transient failures with exponential backoff.
 * - Re-bootstrap the session once when the server rejects the CSRF token
 *   (`419`), so long-running clients recover from session expiry.
 * - Map known statuses to typed errors (419 → CsrfError, 500 → ServerError).
 */
export class HttpClient {
  private readonly baseUrl: string;
  private readonly maxRetries: number;
  private readonly retryBackoffMs: number;
  private readonly timeoutMs: number;
  private readonly timeoutGrowth: number;
  private readonly retryServerErrors: boolean;
  private readonly fetchImpl: typeof fetch;
  private readonly reuseSession: boolean;

  /**
   * Minimal, single-domain cookie jar (name → raw value). Path/Domain/expiry
   * are intentionally ignored: this client only ever talks to one host, and
   * session freshness is handled by the CSRF re-bootstrap in {@link post}.
   */
  private readonly cookies = new Map<string, string>();
  /** The username whose page was used to bootstrap the session. */
  private bootstrappedFor: string | null = null;
  /** Optional Cloudflare challenge solver. */
  private readonly solver?: ChallengeSolver;
  /** Current User-Agent, seeded from options and overwritten by the solver. */
  private userAgent: string | undefined;

  constructor(options: HttpClientOptions) {
    this.baseUrl = options.baseUrl.replace(/\/$/, '');
    this.maxRetries = options.maxRetries ?? DEFAULT_MAX_RETRIES;
    this.retryBackoffMs = options.retryBackoffMs ?? DEFAULT_BACKOFF_MS;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.timeoutGrowth = options.timeoutGrowth ?? 1;
    this.retryServerErrors = options.retryServerErrors ?? false;
    this.fetchImpl = options.fetch ?? globalThis.fetch;
    this.reuseSession = options.reuseSession ?? true;
    this.solver = options.solver;
    this.userAgent = options.userAgent;
  }

  /**
   * Bootstrap a session for the given username if not already done.
   * Safe to call repeatedly — it only bootstraps once (once per username when
   * `reuseSession` is `false`) unless {@link invalidateSession} was called
   * (e.g. after a `419`).
   *
   * @param userName - The public username whose page seeds the session.
   */
  async ensureSession(userName: string): Promise<void> {
    if (
      this.cookies.has('laravel_session') &&
      (this.reuseSession || this.bootstrappedFor === userName)
    ) {
      return;
    }

    const encoded = encodeURIComponent(userName);
    const url = `${this.baseUrl}/user/${encoded}`;

    // With a solver configured, delegate the session bootstrap entirely: it
    // passes any Cloudflare challenge and returns the replayable cookies + UA.
    if (this.solver) {
      const solved = await this.solver.solve(url);
      for (const [name, value] of Object.entries(solved.cookies)) {
        this.cookies.set(name, value);
      }
      this.userAgent = solved.userAgent;
      this.bootstrappedFor = userName;
      return;
    }

    const response = await this.withTimeout((signal) =>
      this.fetchImpl(url, { method: 'GET', signal }),
    );

    if (!response.ok) {
      if (response.status === 403) {
        const bodyText = await response.text();
        if (this.isChallengeResponse(response, bodyText)) {
          throw new ChallengeError(
            'Cloudflare challenge on session bootstrap — configure a ChallengeSolver (e.g. ByparrSolver)',
            `/user/${encoded}`,
          );
        }
      }
      throw new HttpError(response.status, `/user/${encoded}`, 'Failed to bootstrap session');
    }

    this.captureCookies(response);
    this.bootstrappedFor = userName;
  }

  /** Drop the current session so the next call re-bootstraps from scratch. */
  private invalidateSession(): void {
    this.cookies.clear();
    this.bootstrappedFor = null;
    this.userAgent = undefined;
  }

  /**
   * Detect a Cloudflare anti-bot challenge. Delegates to the shared
   * {@link isCloudflareChallenge} predicate so the main host and the media CDN
   * share one definition.
   */
  private isChallengeResponse(response: Response, bodyText?: string): boolean {
    return isCloudflareChallenge(response, bodyText);
  }

  /**
   * The serialized cookie header (`name=value; …`) for the current session,
   * including `cf_clearance`. Intended for replaying the same session on the
   * media CDN, which is now also behind Cloudflare.
   */
  getCookieHeader(): string {
    return this.serializeCookies();
  }

  /**
   * The current User-Agent (the solver's UA after a successful solve). The
   * media CDN binds `cf_clearance` to this UA, so it must be replayed verbatim.
   */
  getUserAgent(): string | undefined {
    return this.userAgent;
  }

  /**
   * Re-solve the Cloudflare challenge for the already-bootstrapped username,
   * refreshing the session cookies + User-Agent. Used to recover a stale
   * `cf_clearance` when a media download hits a challenge.
   *
   * @returns `true` when the session was re-solved; `false` when it cannot be
   *   (no solver configured, or no session was ever bootstrapped).
   */
  async resolveChallenge(): Promise<boolean> {
    if (!this.solver || this.bootstrappedFor === null) {
      return false;
    }
    const userName = this.bootstrappedFor;
    this.invalidateSession();
    await this.ensureSession(userName);
    return true;
  }

  /**
   * Perform an authenticated POST against an endpoint, returning parsed JSON.
   *
   * Retries transient failures with exponential backoff. On a `419 CsrfError`
   * (expired/invalid session) it re-bootstraps the session **once** and retries,
   * so long-running pollers recover automatically.
   *
   * @param endpoint - Path without leading slash, e.g. `get-user-profile`.
   * @param body - JSON-serializable request body.
   * @param userName - Username used for the `Referer` header and session bootstrap.
   */
  async post<T>(endpoint: string, body: unknown, userName: string): Promise<T> {
    await this.ensureSession(userName);

    let csrfReboots = 0;
    let challengeResolves = 0;
    let lastError: unknown;
    for (let attempt = 0; attempt <= this.maxRetries; attempt += 1) {
      try {
        return await this.postOnce<T>(
          endpoint,
          body,
          userName,
          this.timeoutMs * this.timeoutGrowth ** attempt,
        );
      } catch (error) {
        lastError = error;

        // A 419 means the session/CSRF token expired. Re-bootstrap once and
        // retry the same attempt slot (does not consume a transient retry).
        if (error instanceof CsrfError && csrfReboots === 0) {
          csrfReboots += 1;
          this.invalidateSession();
          await this.ensureSession(userName);
          attempt -= 1;
          continue;
        }

        // A Cloudflare challenge on a POST means the clearance expired. With a
        // solver configured, re-solve once and retry; a second consecutive
        // challenge falls through to the throw.
        if (error instanceof ChallengeError && this.solver && challengeResolves === 0) {
          challengeResolves += 1;
          this.invalidateSession();
          await this.ensureSession(userName);
          attempt -= 1;
          continue;
        }

        // Deterministic errors (500 unless `retryServerErrors`, or a second 419) are not retried.
        if (!this.isRetryable(error) || attempt === this.maxRetries) {
          throw error;
        }
        await this.delay(this.retryBackoffMs * 2 ** attempt);
      }
    }

    // Unreachable, but satisfies the type checker.
    throw lastError instanceof Error ? lastError : new Error('Request failed');
  }

  private async postOnce<T>(
    endpoint: string,
    body: unknown,
    userName: string,
    timeoutMs: number,
  ): Promise<T> {
    const url = `${this.baseUrl}/${endpoint}`;
    // The timeout must cover reading the body too, so parse inside withTimeout.
    return this.withTimeout(async (signal) => {
      const response = await this.fetchImpl(url, {
        method: 'POST',
        signal,
        headers: this.buildHeaders(userName),
        body: JSON.stringify(body),
      });

      this.captureCookies(response);

      if (response.status === 403) {
        const bodyText = await response.text();
        if (this.isChallengeResponse(response, bodyText)) {
          throw new ChallengeError(undefined, `/${endpoint}`);
        }
        throw new HttpError(response.status, `/${endpoint}`);
      }
      if (response.status === 419) {
        throw new CsrfError();
      }
      if (response.status === 500) {
        throw new ServerError(`/${endpoint}`);
      }
      if (!response.ok) {
        throw new HttpError(response.status, `/${endpoint}`);
      }

      return this.parseJson<T>(response, `/${endpoint}`);
    }, timeoutMs);
  }

  /**
   * Parse a JSON response, mapping a non-JSON body (e.g. an anti-bot challenge
   * or maintenance HTML served with `200`) to a typed, non-retryable
   * {@link ParseError} instead of a raw `SyntaxError`.
   */
  private async parseJson<T>(response: Response, endpoint: string): Promise<T> {
    const text = await response.text();
    try {
      return JSON.parse(text) as T;
    } catch {
      const snippet = text.slice(0, 120).replace(/\s+/g, ' ').trim();
      throw new ParseError(endpoint, snippet);
    }
  }

  private buildHeaders(userName: string): Record<string, string> {
    const token = this.getDecodedXsrfToken();
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      'X-Requested-With': 'XMLHttpRequest',
      Referer: `${this.baseUrl}/user/${encodeURIComponent(userName)}`,
      Origin: this.baseUrl,
      Accept: 'application/json, text/plain, */*',
    };
    if (token) {
      headers['X-XSRF-TOKEN'] = token;
    }
    if (this.userAgent) {
      headers['User-Agent'] = this.userAgent;
    }
    const cookieHeader = this.serializeCookies();
    if (cookieHeader) {
      headers.Cookie = cookieHeader;
    }
    return headers;
  }

  /**
   * The `XSRF-TOKEN` cookie arrives URL-encoded (its `=` padding as `%3D`).
   * It must be URL-decoded before being placed in the `X-XSRF-TOKEN` header,
   * otherwise the server answers `419 CSRF token mismatch`. Falls back to the
   * raw value if the cookie is not valid percent-encoding.
   */
  private getDecodedXsrfToken(): string | undefined {
    const raw = this.cookies.get('XSRF-TOKEN');
    if (!raw) {
      return undefined;
    }
    try {
      return decodeURIComponent(raw);
    } catch {
      return raw;
    }
  }

  private serializeCookies(): string {
    return [...this.cookies.entries()].map(([name, value]) => `${name}=${value}`).join('; ');
  }

  private captureCookies(response: Response): void {
    // Node's fetch exposes multiple Set-Cookie headers via getSetCookie().
    const setCookies =
      typeof response.headers.getSetCookie === 'function'
        ? response.headers.getSetCookie()
        : response.headers.get('set-cookie')
          ? [response.headers.get('set-cookie') as string]
          : [];

    for (const cookie of setCookies) {
      const [pair] = cookie.split(';');
      const eq = pair.indexOf('=');
      if (eq === -1) {
        continue;
      }
      const name = pair.slice(0, eq).trim();
      const value = pair.slice(eq + 1).trim();
      if (name) {
        this.cookies.set(name, value);
      }
    }
  }

  private isRetryable(error: unknown): boolean {
    // Deterministic errors are never retried: 500 (broken endpoints, unless
    // `retryServerErrors` is set), 419
    // (CSRF — handled separately by the re-bootstrap path), and non-JSON bodies.
    if (
      (error instanceof ServerError && !this.retryServerErrors) ||
      error instanceof CsrfError ||
      error instanceof ParseError ||
      error instanceof ChallengeError
    ) {
      return false;
    }
    // Timeouts, network errors, and unexpected HTTP statuses are transient.
    return true;
  }

  private async withTimeout<T>(
    fn: (signal: AbortSignal) => Promise<T>,
    timeoutMs: number = this.timeoutMs,
  ): Promise<T> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      return await fn(controller.signal);
    } finally {
      clearTimeout(timer);
    }
  }

  private delay(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }
}
