/**
 * Metrx API Client
 *
 * Handles authenticated requests to the Metrx API.
 * Uses API key authentication (same as the SDK).
 *
 * The API key is passed via the METRX_API_KEY environment variable
 * or configured at runtime.
 */

import { deskProblemFromBody } from '../errors.js';
import { DEFAULT_API_URL, SERVER_NAME, SERVER_VERSION } from '../constants.js';
import type { ApiResponse } from '../types.js';

// API Docs URL for error messages
const API_DOCS_URL = 'https://docs.metrxbot.com';
const API_KEY_SETTINGS_URL = 'https://app.metrxbot.com/settings/security';
const ONBOARD_URL = 'https://app.metrxbot.com/sign-up?source=mcp';

export class MetrxApiClient {
  private readonly baseUrl: string;
  private readonly apiKey: string;
  private readonly maxRetries: number;

  constructor(apiKey?: string, baseUrl?: string, maxRetries?: number) {
    this.apiKey = apiKey || process.env.METRX_API_KEY || '';
    this.baseUrl = (baseUrl || process.env.METRX_API_URL || DEFAULT_API_URL).replace(/\/+$/, '');
    this.maxRetries = maxRetries ?? 3;

    if (!this.apiKey) {
      throw new Error(
        `METRX_API_KEY not set.\n` +
          `  Sign up free: ${ONBOARD_URL}\n` +
          `  Manage keys:  ${API_KEY_SETTINGS_URL}\n` +
          `  Then test:    METRX_API_KEY=sk_live_xxx npx @metrxbot/mcp-server --test`
      );
    }
  }

  /**
   * Common request headers for all API calls.
   */
  private get headers(): Record<string, string> {
    return {
      Authorization: `Bearer ${this.apiKey}`,
      'Content-Type': 'application/json',
      'X-MCP-Client': `${SERVER_NAME}/${SERVER_VERSION}`,
    };
  }

  /**
   * Parse API error response and return user-friendly message
   */
  private parseApiError(status: number, errorBody: string): string {
    try {
      const parsed = JSON.parse(errorBody);

      if (parsed.error?.code === 'INVALID_API_KEY' || parsed.error?.code === 'EXPIRED_API_KEY') {
        return `API key is invalid or expired. Generate a new one at ${API_KEY_SETTINGS_URL}`;
      }

      if (parsed.error?.code === 'RATE_LIMITED') {
        const retryAfter = parsed.error?.retryAfter || 60;
        return `Rate limited. Please try again in ${retryAfter} seconds. Learn more at ${API_DOCS_URL}/rate-limiting`;
      }

      if (parsed.error?.message) {
        return `${parsed.error.message}. See ${API_DOCS_URL} for help`;
      }

      // W1-4b scoped API keys: a 403 whose body says exactly which scope the
      // call needs. Name it — "check your API key permissions" sends the caller
      // looking for a setting without saying which one.
      if (parsed.error === 'insufficient_scope') {
        const required =
          typeof parsed.required_scope === 'string' ? parsed.required_scope : 'unknown';
        const granted = Array.isArray(parsed.granted_scopes)
          ? parsed.granted_scopes.join(', ')
          : '';
        const message = typeof parsed.message === 'string' ? ` ${parsed.message}` : '';
        return (
          `Insufficient API key scope: this call needs '${required}' (key holds [${granted}]).` +
          `${message} An org owner or admin can mint a key with that scope at ${API_KEY_SETTINGS_URL}`
        );
      }

      // Budgets (PR #481): soft_block / hard_block act only at the Metrx gateway,
      // and the server refuses them (409) while the gateway's budget sync
      // (its Cloudflare settings) is unconfigured. Keep the server's reason and
      // the code, so a caller can tell this apart from a 409 "limit reached".
      if (parsed.code === 'ENFORCEMENT_UNAVAILABLE') {
        const reason =
          typeof parsed.error === 'string' && parsed.error.trim()
            ? parsed.error.trim()
            : 'Gateway budget enforcement is not switched on.';
        return `Budget enforcement unavailable (${status} ENFORCEMENT_UNAVAILABLE): ${reason}`;
      }

      // Routes that refuse API keys of every scope (requireSession).
      if (parsed.error === 'session_required') {
        const message =
          typeof parsed.message === 'string'
            ? parsed.message
            : 'This endpoint requires a signed-in user.';
        return `${message} API keys of any scope cannot call it — use the dashboard.`;
      }

      // Older routes answer with a plain-string error ("Admin access required",
      // "Unknown agent_key ..."). Keep the server's words instead of replacing
      // them with a generic status line; 400s also carry validation details[].
      if (typeof parsed.error === 'string' && parsed.error.trim()) {
        const details = Array.isArray(parsed.details)
          ? parsed.details
              .map((d: unknown) => (typeof d === 'string' ? d : JSON.stringify(d)))
              .join('; ')
          : '';
        const reason = details ? `${parsed.error}: ${details}` : parsed.error;
        switch (status) {
          case 403:
            return `Access forbidden (403): ${reason}`;
          case 404:
            // "not found" stays in the text: loop-metrics keys its flag-off copy on it.
            return `Resource not found (404): ${reason}`;
          case 400:
          case 409:
          case 422:
            return `API request failed (${status}): ${reason}`;
          default:
            break; // 401/429/5xx keep their status-based guidance below
        }
      }
    } catch {
      // Not JSON, use status-based messages
    }

    switch (status) {
      case 401:
        return `API key is invalid or expired. Generate a new one at ${API_KEY_SETTINGS_URL}`;
      case 403:
        return `Access forbidden. Check your API key permissions at ${API_KEY_SETTINGS_URL}`;
      case 404:
        return `Resource not found. Check your request URL. See ${API_DOCS_URL}`;
      case 429:
        return `Rate limited. Please try again later. Learn more at ${API_DOCS_URL}/rate-limiting`;
      case 500:
      case 502:
      case 503:
        return `Server error (${status}). Please try again later. See ${API_DOCS_URL}`;
      default:
        return `API request failed (${status}). See ${API_DOCS_URL} for help`;
    }
  }

  /**
   * Fetch with exponential backoff retry logic.
   * Retries only on 5xx errors and network errors, not on 4xx errors, and only
   * for GET: a POST or PATCH that met a 5xx or a dropped connection may already
   * have been applied, so retrying it could write twice (a second goal version
   * from one metrx_set_team_goal call, 4b-2). Writes are tried once.
   *
   * @param url - The URL to fetch
   * @param options - Fetch options
   * @returns The fetch response
   * @throws Error if all retries fail or on non-retryable errors
   */
  private async fetchWithRetry(url: string, options: RequestInit): Promise<Response> {
    let lastError: Error | null = null;
    const initialDelayMs = 1000; // 1 second
    const delayMultiplier = 2;
    const method = (options.method ?? 'GET').toUpperCase();
    const retries = method === 'GET' || method === 'HEAD' ? this.maxRetries : 0;

    for (let attempt = 0; attempt <= retries; attempt++) {
      try {
        const response = await fetch(url, options);

        // Don't retry on 4xx errors (client errors)
        if (response.status >= 400 && response.status < 500) {
          return response;
        }

        // Retry on 5xx errors
        if (response.status >= 500) {
          if (attempt < retries) {
            const delayMs = initialDelayMs * Math.pow(delayMultiplier, attempt);
            await new Promise((resolve) => setTimeout(resolve, delayMs));
            continue;
          }
          return response;
        }

        // Success (2xx, 3xx)
        return response;
      } catch (err) {
        lastError = err instanceof Error ? err : new Error(String(err));

        // Retry on network errors only if we haven't exhausted retries
        if (attempt < retries) {
          const delayMs = initialDelayMs * Math.pow(delayMultiplier, attempt);
          await new Promise((resolve) => setTimeout(resolve, delayMs));
          continue;
        }
      }
    }

    // If we get here, all retries failed
    throw lastError || new Error('Unknown error during fetch');
  }

  /**
   * Make an authenticated GET request to the Metrx API.
   */
  async get<T>(
    path: string,
    params?: Record<string, string | number | boolean>
  ): Promise<ApiResponse<T>> {
    const url = new URL(`${this.baseUrl}${path}`);
    if (params) {
      for (const [key, value] of Object.entries(params)) {
        if (value !== undefined && value !== null) {
          url.searchParams.set(key, String(value));
        }
      }
    }

    try {
      const response = await this.fetchWithRetry(url.toString(), {
        method: 'GET',
        headers: this.headers,
      });

      if (!response.ok) {
        const errorBody = await response.text().catch(() => '');
        const friendlyMessage = this.parseApiError(response.status, errorBody);
        const problem = deskProblemFromBody(errorBody);
        return {
          error: friendlyMessage,
          status: response.status,
          ...(problem ? { problem } : {}),
        };
      }

      const data = (await response.json()) as T | ApiResponse<T>;

      // API may return { data: T } or T directly
      if (data && typeof data === 'object' && 'data' in data) {
        return data as ApiResponse<T>;
      }

      return { data: data as T };
    } catch (err) {
      return {
        error: `Network error: ${err instanceof Error ? err.message : String(err)}. See ${API_DOCS_URL} for help`,
      };
    }
  }

  /**
   * Make an authenticated POST request to the Metrx API.
   */
  async post<T>(path: string, body?: Record<string, unknown>): Promise<ApiResponse<T>> {
    const url = new URL(`${this.baseUrl}${path}`);

    try {
      const response = await this.fetchWithRetry(url.toString(), {
        method: 'POST',
        headers: this.headers,
        body: body ? JSON.stringify(body) : undefined,
      });

      if (!response.ok) {
        const errorBody = await response.text().catch(() => '');
        const friendlyMessage = this.parseApiError(response.status, errorBody);
        const problem = deskProblemFromBody(errorBody);
        return {
          error: friendlyMessage,
          status: response.status,
          ...(problem ? { problem } : {}),
        };
      }

      const data = (await response.json()) as T | ApiResponse<T>;

      if (data && typeof data === 'object' && 'data' in data) {
        return data as ApiResponse<T>;
      }

      return { data: data as T };
    } catch (err) {
      return {
        error: `Network error: ${err instanceof Error ? err.message : String(err)}. See ${API_DOCS_URL} for help`,
      };
    }
  }

  /**
   * Make an authenticated PATCH request to the Metrx API.
   */
  async patch<T>(path: string, body?: Record<string, unknown>): Promise<ApiResponse<T>> {
    const url = new URL(`${this.baseUrl}${path}`);

    try {
      const response = await this.fetchWithRetry(url.toString(), {
        method: 'PATCH',
        headers: this.headers,
        body: body ? JSON.stringify(body) : undefined,
      });

      if (!response.ok) {
        const errorBody = await response.text().catch(() => '');
        const friendlyMessage = this.parseApiError(response.status, errorBody);
        const problem = deskProblemFromBody(errorBody);
        return {
          error: friendlyMessage,
          status: response.status,
          ...(problem ? { problem } : {}),
        };
      }

      const data = (await response.json()) as T | ApiResponse<T>;

      if (data && typeof data === 'object' && 'data' in data) {
        return data as ApiResponse<T>;
      }

      return { data: data as T };
    } catch (err) {
      return {
        error: `Network error: ${err instanceof Error ? err.message : String(err)}. See ${API_DOCS_URL} for help`,
      };
    }
  }

  /**
   * Lightweight ping to verify API key is valid.
   * Used by the `--test` CLI flag.
   * Attempts a GET request on the agents endpoint.
   * Returns { ok: true } on success, or { ok: false, error: string } on failure.
   */
  async ping(): Promise<{ ok: boolean; error?: string }> {
    const url = new URL(`${this.baseUrl}/agents`);

    try {
      const response = await this.fetchWithRetry(url.toString(), {
        method: 'GET',
        headers: this.headers,
      });

      if (response.ok) {
        return { ok: true };
      }

      const errorBody = await response.text().catch(() => '');
      const friendlyMessage = this.parseApiError(response.status, errorBody);
      return { ok: false, error: friendlyMessage };
    } catch (err) {
      return {
        ok: false,
        error: `Network error: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }
}
