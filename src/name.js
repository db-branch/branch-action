import { createHash } from 'node:crypto';

const MAX_NAME_LENGTH = 32;
const HASH_LENGTH = 6;

/**
 * Normalize a branch name to match db-branch's domain.Name rules:
 * lowercase ASCII letters, digits, and single hyphens, starting with [a-z],
 * at most 32 characters. Long names receive a deterministic hash suffix to
 * prevent truncation collisions.
 *
 * @param {string} raw
 * @returns {string}
 */
export function normalizeBranchName(raw) {
  const trimmed = String(raw ?? '').trim();
  let normalized = trimmed
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');

  if (!normalized) {
    throw new Error(`Invalid branch name ${JSON.stringify(raw)}: must contain at least one letter or digit`);
  }

  if (!/^[a-z]/.test(normalized)) {
    normalized = `b-${normalized}`;
  }

  if (normalized.length > MAX_NAME_LENGTH) {
    const hash = createHash('sha256').update(trimmed).digest('hex').slice(0, HASH_LENGTH);
    const maxPrefix = MAX_NAME_LENGTH - 1 - HASH_LENGTH;
    const prefix = normalized.slice(0, maxPrefix).replace(/-+$/g, '');
    normalized = `${prefix}-${hash}`;
  }

  return normalized;
}

/**
 * Resolve the target branch name from explicit input or GitHub event context.
 *
 * @param {string} explicitName
 * @param {{ payload?: { pull_request?: { number?: number } }, runId?: number }} context
 * @returns {string}
 */
export function resolveBranchName(explicitName, context) {
  if (explicitName && explicitName.trim() !== '') {
    return normalizeBranchName(explicitName);
  }

  const prNumber = context?.payload?.pull_request?.number;
  if (Number.isInteger(prNumber) && prNumber > 0) {
    return normalizeBranchName(`pr-${prNumber}`);
  }

  const runId = context?.runId;
  if (Number.isInteger(runId) && runId > 0) {
    return normalizeBranchName(`run-${runId}`);
  }

  throw new Error(
    'Unable to determine default branch name from GitHub event context (no pull_request.number or runId); pass the "name" input explicitly.',
  );
}
