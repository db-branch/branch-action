const UNIT_MS = {
  ns: 1e-6,
  us: 1e-3,
  'µs': 1e-3,
  'μs': 1e-3,
  ms: 1,
  s: 1000,
  m: 60_000,
  h: 3_600_000,
};

const SEGMENT_RE = /(\d+(?:\.\d+)?|\.\d+)(ns|us|µs|μs|ms|s|m|h)/gy;

/**
 * Parse a Go-style positive duration string (e.g. "24h", "5m", "1h30m") into milliseconds.
 *
 * @param {string} raw
 * @returns {number}
 */
export function parseDurationMs(raw) {
  const s = String(raw ?? '').trim();
  if (!s) {
    throw new Error('Duration must not be empty');
  }
  if (s.startsWith('-')) {
    throw new Error(`Invalid duration ${JSON.stringify(raw)}: must be positive`);
  }

  let total = 0;
  let matched = 0;
  SEGMENT_RE.lastIndex = 0;
  let match;
  while ((match = SEGMENT_RE.exec(s)) !== null) {
    matched = SEGMENT_RE.lastIndex;
    total += Number(match[1]) * UNIT_MS[match[2]];
  }

  if (matched !== s.length) {
    throw new Error(`Invalid duration ${JSON.stringify(raw)}: expected Go duration such as "24h" or "5m"`);
  }

  const ms = Math.floor(total);
  if (!Number.isFinite(ms) || ms <= 0) {
    throw new Error(`Invalid duration ${JSON.stringify(raw)}: must be positive (at least 1ms)`);
  }

  return ms;
}
