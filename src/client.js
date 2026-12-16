import https from 'node:https';
import { buildHttpsOptions } from './tls.js';

const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_SERVER_WAKE_TIMEOUT_MS = 5 * 60 * 1000;

function buildWakeQuery(options) {
  if (!options?.wake) return '';
  const params = new URLSearchParams({ wake: 'true' });
  if (options.wakeTimeout) {
    const serverTimeout =
      options.wakeTimeoutMs && options.wakeTimeoutMs > MAX_SERVER_WAKE_TIMEOUT_MS ? '5m' : options.wakeTimeout;
    params.set('wake_timeout', serverTimeout);
  }
  return `?${params.toString()}`;
}

function effectiveWakeRequestTimeout(baseMs, options) {
  if (!options?.wake) return baseMs;
  const wakeMs = Math.min(options.wakeTimeoutMs || 120_000, MAX_SERVER_WAKE_TIMEOUT_MS);
  return Math.max(baseMs, wakeMs + 10_000);
}

/**
 * Scrub a secret token from arbitrary strings before logging or throwing.
 *
 * @param {string} text
 * @param {string} token
 * @returns {string}
 */
export function scrubToken(text, token) {
  const s = String(text ?? '');
  if (!token) return s;
  return s.replaceAll(token, '***');
}

/**
 * Error returned by the db-branch REST API.
 */
export class ApiError extends Error {
  /**
   * @param {number} status
   * @param {string} code
   * @param {string} message
   * @param {unknown} [details]
   * @param {number | null} [retryAfterMs]
   */
  constructor(status, code, message, details = undefined, retryAfterMs = null) {
    super(`db-branch API error (${status} ${code}): ${message}`);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.details = details;
    this.retryAfterMs = retryAfterMs;
  }
}

function parseRetryAfterMs(header) {
  if (!header) return null;
  const secs = Number(String(header).trim());
  if (Number.isFinite(secs) && secs >= 0) {
    return Math.round(secs * 1000);
  }
  return null;
}

/**
 * Create a db-branch REST API client over HTTPS.
 *
 * @param {{
 *   baseUrl: string,
 *   token: string,
 *   caCert?: string,
 *   insecureSkipTlsVerify?: boolean,
 *   warn?: (msg: string) => void,
 *   requestTimeoutMs?: number,
 * }} config
 */
export function createClient({
  baseUrl,
  token,
  caCert = '',
  insecureSkipTlsVerify = false,
  warn,
  requestTimeoutMs = DEFAULT_TIMEOUT_MS,
}) {
  const httpsOpts = buildHttpsOptions({ caCert, insecureSkipTlsVerify, warn });
  const agent = new https.Agent({
    ...httpsOpts,
    keepAlive: false,
  });

  function request(method, path, body, timeoutMs = requestTimeoutMs) {
    return new Promise((resolve, reject) => {
      const targetUrl = new URL(`${baseUrl}${path}`);
      const payload = body !== undefined ? Buffer.from(JSON.stringify(body), 'utf8') : null;
      const headers = {
        Authorization: `Bearer ${token}`,
        Accept: 'application/json',
        ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': String(payload.length) } : {}),
      };

      const req = https.request(
        targetUrl,
        { method, headers, agent, timeout: timeoutMs },
        (res) => {
          const status = res.statusCode ?? 0;
          if (status >= 300 && status < 400) {
            res.resume();
            reject(new Error(`Unexpected HTTP redirect (${status}) from ${path}; redirects are not followed`));
            return;
          }

          const chunks = [];
          res.on('data', (chunk) => chunks.push(chunk));
          res.on('end', () => {
            const rawText = Buffer.concat(chunks).toString('utf8');
            if (status >= 400) {
              const retryAfterMs = parseRetryAfterMs(res.headers['retry-after']);
              let parsedErr = null;
              try {
                parsedErr = JSON.parse(rawText);
              } catch {
                // Non-JSON error body handled below
              }
              if (parsedErr && parsedErr.error && typeof parsedErr.error.message === 'string') {
                const code = String(parsedErr.error.code || 'http_error');
                const msg = scrubToken(parsedErr.error.message, token);
                reject(new ApiError(status, code, msg, parsedErr.error.details, retryAfterMs));
                return;
              }
              const snippet = scrubToken(rawText, token).trim().slice(0, 500) || `HTTP ${status}`;
              reject(new ApiError(status, 'http_error', snippet, undefined, retryAfterMs));
              return;
            }

            if (!rawText) {
              resolve(null);
              return;
            }
            try {
              resolve(JSON.parse(rawText));
            } catch {
              reject(new Error(`Invalid JSON response from ${method} ${path} (status ${status})`));
            }
          });
        },
      );

      req.on('timeout', () => {
        req.destroy(new Error(`Request ${method} ${path} timed out after ${timeoutMs}ms`));
      });
      req.on('error', (err) => {
        reject(new Error(scrubToken(err.message, token)));
      });

      if (payload) {
        req.write(payload);
      }
      req.end();
    });
  }

  return {
    async createBranch({ name, base, ttl, record }) {
      const body = { name, base };
      if (ttl) body.ttl = ttl;
      if (record) body.record = true;
      try {
        const operation = await request('POST', '/v1/branches', body);
        return { alreadyExists: false, operation };
      } catch (err) {
        if (err instanceof ApiError && err.status === 409 && err.code === 'already_exists') {
          return { alreadyExists: true };
        }
        throw err;
      }
    },

    async getBranch(name, options) {
      const suffix = buildWakeQuery(options);
      const timeoutMs = effectiveWakeRequestTimeout(requestTimeoutMs, options);
      try {
        return await request('GET', `/v1/branches/${encodeURIComponent(name)}${suffix}`, undefined, timeoutMs);
      } catch (err) {
        if (err instanceof ApiError && err.status === 404) {
          return null;
        }
        throw err;
      }
    },

    resetBranch(name) {
      return request('POST', `/v1/branches/${encodeURIComponent(name)}/reset`);
    },

    resumeBranch(name) {
      return request('POST', `/v1/branches/${encodeURIComponent(name)}/resume`);
    },

    async deleteBranch(name) {
      try {
        const operation = await request('DELETE', `/v1/branches/${encodeURIComponent(name)}`);
        return { notFound: false, operation };
      } catch (err) {
        if (err instanceof ApiError && err.status === 404) {
          return { notFound: true };
        }
        throw err;
      }
    },

    async getBranchDsn(name, options) {
      const suffix = buildWakeQuery(options);
      const timeoutMs = effectiveWakeRequestTimeout(requestTimeoutMs, options);
      const res = await request('GET', `/v1/branches/${encodeURIComponent(name)}/dsn${suffix}`, undefined, timeoutMs);
      if (!res || typeof res.dsn !== 'string' || res.dsn.length === 0) {
        throw new Error(`API response for branch ${name} DSN is missing dsn field`);
      }
      return res.dsn;
    },

    getOperation(id) {
      return request('GET', `/v1/operations/${encodeURIComponent(id)}`);
    },

    close() {
      agent.destroy();
    },
  };
}
