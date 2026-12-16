import { isForkPullRequest, parseBooleanInput, parseWakeTimeoutInput } from '../action.js';
import { parseDurationMs } from '../duration.js';
import { normalizeBranchName } from '../name.js';
import { validateHostUrl } from '../tls.js';

const VALID_FAIL_ON = new Set(['none', 'blocking-ddl', 'error']);
const VALID_LANGUAGES = new Set(['en', 'ja']);

function parseNonNegativeInt(raw, name, defaultValue) {
  const s = String(raw ?? '').trim();
  if (!s) return defaultValue;
  if (!/^\d+$/.test(s)) {
    throw new Error(`Input "${name}" must be a non-negative integer, got ${JSON.stringify(raw)}`);
  }
  const n = Number(s);
  if (!Number.isSafeInteger(n) || n < 0) {
    throw new Error(`Input "${name}" must be a non-negative integer, got ${JSON.stringify(raw)}`);
  }
  return n;
}

/**
 * Resolve distinct primary and dry-run disposable branch names (max 32 chars each).
 *
 * @param {string} explicitName
 * @param {object} context
 * @returns {{ primaryName: string, dryRunName: string }}
 */
export function resolveCheckBranchNames(explicitName, context) {
  const trimmed = String(explicitName ?? '').trim();
  let baseSlug;
  if (trimmed) {
    baseSlug = trimmed;
  } else {
    const prNumber = context?.payload?.pull_request?.number;
    const runId = context?.runId;
    if (Number.isInteger(prNumber) && prNumber > 0 && Number.isInteger(runId) && runId > 0) {
      baseSlug = `mc-${prNumber}-${runId}`;
    } else if (Number.isInteger(prNumber) && prNumber > 0) {
      baseSlug = `mc-pr-${prNumber}`;
    } else if (Number.isInteger(runId) && runId > 0) {
      baseSlug = `mc-run-${runId}`;
    } else {
      throw new Error(
        'Unable to determine default branch name from GitHub event context (no pull_request.number or runId); pass the "name" input explicitly.',
      );
    }
  }

  return {
    primaryName: normalizeBranchName(baseSlug),
    dryRunName: normalizeBranchName(`${baseSlug}-ddl`),
  };
}

/**
 * Parse and validate all migration-check action inputs. Masks secrets immediately.
 *
 * @param {{ getInput: (name: string) => string, setSecret: (val: string) => void }} core
 * @param {object} context
 */
export function parseCheckInputs(core, context) {
  const token = core.getInput('token').trim();
  if (token) {
    core.setSecret(token);
  }
  const githubToken = core.getInput('github-token').trim();
  if (githubToken) {
    core.setSecret(githubToken);
  }

  const baseUrl = validateHostUrl(core.getInput('host'));

  if (!token) {
    if (isForkPullRequest(context)) {
      throw new Error(
        'Input "token" is empty. GitHub Actions does not expose repository secrets to pull_request workflows triggered from forks.',
      );
    }
    throw new Error('Input "token" is required and must not be empty');
  }

  const base = core.getInput('base').trim();
  if (!base) {
    throw new Error('Input "base" is required and must not be empty');
  }

  const migrateCommand = core.getInput('migrate-command').trim();
  if (!migrateCommand) {
    throw new Error('Input "migrate-command" is required and must not be empty');
  }

  const failOn = (core.getInput('fail-on') || 'error').trim().toLowerCase();
  if (!VALID_FAIL_ON.has(failOn)) {
    throw new Error(`Invalid fail-on ${JSON.stringify(failOn)}: expected "none", "blocking-ddl", or "error"`);
  }

  const language = (core.getInput('language') || 'en').trim().toLowerCase();
  if (!VALID_LANGUAGES.has(language)) {
    throw new Error(`Invalid language ${JSON.stringify(language)}: expected "en" or "ja"`);
  }

  const comment = parseBooleanInput(core.getInput('comment'), 'comment', true);
  const keepOnFailure = parseBooleanInput(core.getInput('keep-on-failure'), 'keep-on-failure', false);
  const insecureSkipTlsVerify = parseBooleanInput(
    core.getInput('insecure-skip-tls-verify'),
    'insecure-skip-tls-verify',
    false,
  );
  const caCert = core.getInput('ca-cert');

  const rawTtl = core.getInput('ttl').trim();
  const ttl = rawTtl || '1h';
  parseDurationMs(ttl);

  const waitTimeoutMs = parseDurationMs(core.getInput('wait-timeout').trim() || '5m');
  const { wakeTimeout, wakeTimeoutMs } = parseWakeTimeoutInput(core.getInput('wake-timeout'));
  const lockPollIntervalMs = parseDurationMs(core.getInput('lock-poll-interval').trim() || '100ms');
  const rowCountThreshold = parseNonNegativeInt(core.getInput('row-count-threshold'), 'row-count-threshold', 100_000);

  const { primaryName, dryRunName } = resolveCheckBranchNames(core.getInput('name'), context);
  const database = core.getInput('database').trim();
  const workingDirectory = core.getInput('working-directory').trim();

  return {
    baseUrl,
    token,
    githubToken,
    base,
    migrateCommand,
    failOn,
    comment,
    language,
    keepOnFailure,
    ttl,
    waitTimeoutMs,
    wakeTimeout,
    wakeTimeoutMs,
    lockPollIntervalMs,
    rowCountThreshold,
    caCert,
    insecureSkipTlsVerify,
    primaryName,
    dryRunName,
    database,
    workingDirectory,
  };
}
