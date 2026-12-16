import { ApiError, createClient, scrubToken } from './client.js';
import { parseDurationMs } from './duration.js';
import { resolveBranchName } from './name.js';
import { validateHostUrl } from './tls.js';

const VALID_COMMANDS = new Set(['create', 'delete']);
const VALID_IF_EXISTS = new Set(['reuse', 'reset', 'fail']);
const TRANSIENT_STATUSES = new Set([502, 503, 504]);
const TERMINAL_BAD_STATUSES = new Set(['failed', 'lost', 'deleting']);
export const DEFAULT_WAKE_TIMEOUT = '120s';

export function parseWakeTimeoutInput(raw) {
  const s = String(raw ?? '').trim() || DEFAULT_WAKE_TIMEOUT;
  return { wakeTimeout: s, wakeTimeoutMs: parseDurationMs(s) };
}

function defaultSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function parseBooleanInput(raw, name, defaultValue) {
  const s = String(raw ?? '').trim().toLowerCase();
  if (!s) return defaultValue;
  if (s === 'true') return true;
  if (s === 'false') return false;
  throw new Error(`Input "${name}" must be a boolean ("true" or "false"), got ${JSON.stringify(raw)}`);
}

export function isForkPullRequest(context) {
  const pr = context?.payload?.pull_request;
  if (!pr) return false;
  if (pr.head?.repo?.fork || pr.head?.repo === null) return true;
  const headFull = pr.head?.repo?.full_name;
  const baseFull = pr.base?.repo?.full_name;
  return Boolean(headFull && baseFull && headFull !== baseFull);
}

function safeDecodeURIComponent(val) {
  try {
    return decodeURIComponent(val);
  } catch {
    return val;
  }
}

/**
 * Parse and validate all action inputs. Masks the API token immediately.
 *
 * @param {{ getInput: (name: string) => string, setSecret: (val: string) => void }} core
 * @param {object} context
 */
export function parseInputs(core, context) {
  const token = core.getInput('token').trim();
  if (token) {
    core.setSecret(token);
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

  const command = (core.getInput('command') || 'create').trim().toLowerCase();
  if (!VALID_COMMANDS.has(command)) {
    throw new Error(`Invalid command ${JSON.stringify(command)}: expected "create" or "delete"`);
  }

  const ifExists = (core.getInput('if-exists') || 'reuse').trim().toLowerCase();
  if (!VALID_IF_EXISTS.has(ifExists)) {
    throw new Error(`Invalid if-exists ${JSON.stringify(ifExists)}: expected "reuse", "reset", or "fail"`);
  }

  const base = core.getInput('base').trim();
  if (command === 'create' && !base) {
    throw new Error('Input "base" is required when command is "create"');
  }

  const name = resolveBranchName(core.getInput('name'), context);
  const ttl = core.getInput('ttl').trim();
  if (ttl) {
    parseDurationMs(ttl);
  }

  const waitTimeoutRaw = core.getInput('wait-timeout').trim() || '5m';
  const waitTimeoutMs = parseDurationMs(waitTimeoutRaw);
  const { wakeTimeout, wakeTimeoutMs } = parseWakeTimeoutInput(core.getInput('wake-timeout'));

  const record = parseBooleanInput(core.getInput('record'), 'record', false);
  const insecureSkipTlsVerify = parseBooleanInput(
    core.getInput('insecure-skip-tls-verify'),
    'insecure-skip-tls-verify',
    false,
  );
  const caCert = core.getInput('ca-cert');

  return {
    baseUrl,
    token,
    command,
    base,
    name,
    ttl,
    record,
    caCert,
    insecureSkipTlsVerify,
    waitTimeoutMs,
    wakeTimeout,
    wakeTimeoutMs,
    ifExists,
  };
}

/**
 * Extract connection outputs from a Branch + DSN and mask password and url.
 *
 * @param {object} branch
 * @param {string} dsn
 * @param {(val: string) => void} setSecret
 */
export function parseDsnOutputs(branch, dsn, setSecret) {
  setSecret(dsn);

  let parsed;
  try {
    parsed = new URL(dsn);
  } catch {
    throw new Error('Failed to parse DSN returned by db-branch API');
  }

  let password = '';
  if (parsed.password) {
    setSecret(parsed.password);
    password = safeDecodeURIComponent(parsed.password);
    if (password) {
      setSecret(password);
    }
  }

  const host = branch?.connection?.host || parsed.hostname;
  const portNum = branch?.connection?.port ?? parsed.port;
  const port = portNum !== undefined && portNum !== null ? String(portNum) : '';
  const user = branch?.connection?.user || (parsed.username ? safeDecodeURIComponent(parsed.username) : '');
  const database = parsed.pathname.replace(/^\/+/, '');

  return {
    name: branch.name,
    host,
    port,
    user,
    password,
    database,
    url: dsn,
  };
}

async function pollUntil({
  step,
  deadlineMs,
  getDeadlineMs = null,
  initialDelayMs = 500,
  maxDelayMs = 5000,
  sleep = defaultSleep,
  now = Date.now,
  describeTimeout,
}) {
  let delay = initialDelayMs;
  let lastState = 'unknown';

  while (true) {
    let retryDelay = null;
    try {
      const outcome = await step();
      if (outcome.done) {
        return outcome.value;
      }
      lastState = outcome.state;
    } catch (err) {
      if (err instanceof ApiError && TRANSIENT_STATUSES.has(err.status)) {
        lastState = `HTTP ${err.status} (${err.code})`;
        retryDelay = err.retryAfterMs;
      } else {
        throw err;
      }
    }

    const currentDeadlineMs = getDeadlineMs ? getDeadlineMs() : deadlineMs;
    const remaining = currentDeadlineMs - now();
    if (remaining <= 0) {
      throw new Error(describeTimeout(lastState));
    }

    const effectiveRetry = retryDelay !== null && retryDelay > 0 ? retryDelay : null;
    const waitMs = Math.min(effectiveRetry ?? delay, remaining);
    await sleep(waitMs);
    if (effectiveRetry === null) {
      delay = Math.min(maxDelayMs, Math.round(delay * 1.5));
    }
  }
}

/**
 * Poll GET /v1/operations/{id} with exponential backoff until terminal state.
 */
export function pollOperation(client, opId, timing) {
  return pollUntil({
    ...timing,
    describeTimeout: (lastState) => `Timed out waiting for operation ${opId} (${lastState})`,
    step: async () => {
      const op = await client.getOperation(opId);
      if (op.state === 'succeeded') {
        return { done: true, value: op };
      }
      if (op.state === 'failed') {
        throw new Error(`Operation ${opId} (${op.kind || 'unknown'}) failed: ${op.error || 'unknown error'}`);
      }
      const desc = op.phase ? `${op.state}, phase: ${op.phase}` : op.state;
      return { done: false, state: desc };
    },
  });
}

async function startWake(client, name, timing, wakeOptions) {
  const now = timing.now || Date.now;
  const wakeTiming = {
    ...timing,
    deadlineMs: now() + (wakeOptions?.wakeTimeoutMs ?? 120_000),
  };
  if (typeof client.resumeBranch === 'function') {
    try {
      const op = await client.resumeBranch(name);
      if (op?.id) {
        await pollOperation(client, op.id, wakeTiming);
      }
      return wakeTiming;
    } catch (err) {
      // Another caller may have started resuming between getBranch and resumeBranch.
      if (!(err instanceof ApiError && err.status === 409 && (err.code === 'in_use' || err.code === 'conflict'))) {
        throw err;
      }
      return wakeTiming;
    }
  }
  await client.getBranch(name, {
    wake: true,
    wakeTimeout: wakeOptions?.wakeTimeout,
    wakeTimeoutMs: wakeOptions?.wakeTimeoutMs,
  });
  return wakeTiming;
}

export function waitForBranchReady(client, name, timing, wakeOptions = null) {
  let effectiveDeadlineMs = timing.deadlineMs;
  const now = timing.now || Date.now;
  let waking = false;

  return pollUntil({
    ...timing,
    getDeadlineMs: () => effectiveDeadlineMs,
    describeTimeout: (lastState) => `Timed out waiting for branch "${name}" to become ready (${lastState})`,
    step: async () => {
      const branch = await client.getBranch(name);
      if (!branch) {
        throw new Error(`Branch "${name}" disappeared while waiting for it to become ready`);
      }
      if (branch.status === 'ready') {
        return { done: true, value: branch };
      }
      if (TERMINAL_BAD_STATUSES.has(branch.status)) {
        const reason = branch.status_reason ? `: ${branch.status_reason}` : '';
        throw new Error(`Branch "${name}" entered status "${branch.status}"${reason}`);
      }
      if (branch.status === 'paused' && wakeOptions) {
        if (!waking) {
          waking = true;
          const wakeTiming = await startWake(client, name, { ...timing, now }, wakeOptions);
          effectiveDeadlineMs = wakeTiming.deadlineMs;
          return { done: false, state: 'status: resuming' };
        }
      } else if (branch.status !== 'paused') {
        waking = false;
      }
      return { done: false, state: `status: ${branch.status}` };
    },
  });
}

function waitForBranchDeleted(client, name, timing) {
  return pollUntil({
    ...timing,
    describeTimeout: (lastState) => `Timed out waiting for branch "${name}" deletion (${lastState})`,
    step: async () => {
      const branch = await client.getBranch(name);
      if (!branch) {
        return { done: true, value: null };
      }
      return { done: false, state: `status: ${branch.status}` };
    },
  });
}

export async function fetchBranchDsn(client, name, timing, wakeOptions = null) {
  const reqOpts = wakeOptions
    ? {
        wake: true,
        wakeTimeout: wakeOptions.wakeTimeout,
        wakeTimeoutMs: wakeOptions.wakeTimeoutMs,
      }
    : undefined;
  try {
    return await client.getBranchDsn(name, reqOpts);
  } catch (err) {
    // Core servers older than v0.8.0 ignore ?wake=true and return 409 conflict when paused.
    if (wakeOptions && err instanceof ApiError && (err.status === 409 || err.status === 504)) {
      const current = await client.getBranch(name);
      if (current && current.status !== 'ready') {
        await waitForBranchReady(client, name, timing, wakeOptions);
        return await client.getBranchDsn(name, reqOpts);
      }
    }
    throw err;
  }
}

export async function createAndWait(client, inputs, timing, onCreated, wakeOptions = null) {
  const created = await client.createBranch({
    name: inputs.name,
    base: inputs.base,
    ttl: inputs.ttl,
    record: inputs.record,
  });
  if (created.alreadyExists) {
    return null;
  }
  onCreated?.();
  await pollOperation(client, created.operation.id, timing);
  return waitForBranchReady(client, inputs.name, timing, wakeOptions);
}

async function handleCreate(client, inputs, core, timing) {
  const wakeOptions = {
    wakeTimeout: inputs.wakeTimeout,
    wakeTimeoutMs: inputs.wakeTimeoutMs,
  };
  let branch = await createAndWait(client, inputs, timing, undefined, wakeOptions);

  if (!branch) {
    if (inputs.ifExists === 'fail') {
      throw new Error(`Branch "${inputs.name}" already exists and if-exists is set to "fail"`);
    }

    const existing = await client.getBranch(inputs.name);
    if (!existing) {
      branch = await createAndWait(client, inputs, timing, undefined, wakeOptions);
      if (!branch) {
        throw new Error(`Branch "${inputs.name}" already exists`);
      }
    } else if (existing.status === 'deleting') {
      await waitForBranchDeleted(client, inputs.name, timing);
      branch = await createAndWait(client, inputs, timing, undefined, wakeOptions);
      if (!branch) {
        throw new Error(`Branch "${inputs.name}" already exists`);
      }
    } else {
      if (existing.base && existing.base !== inputs.base) {
        core.warning(
          `Existing branch "${inputs.name}" uses base "${existing.base}" instead of requested "${inputs.base}"`,
        );
      }
      const readyExisting =
        existing.status === 'ready' ? existing : await waitForBranchReady(client, inputs.name, timing, wakeOptions);

      if (inputs.ifExists === 'reuse') {
        branch = readyExisting;
      } else {
        const resetOp = await client.resetBranch(inputs.name);
        await pollOperation(client, resetOp.id, timing);
        branch = await waitForBranchReady(client, inputs.name, timing, wakeOptions);
      }
    }
  }

  const dsn = await fetchBranchDsn(client, inputs.name, timing, wakeOptions);
  const outputs = parseDsnOutputs(branch, dsn, (val) => core.setSecret(val));
  for (const [key, val] of Object.entries(outputs)) {
    core.setOutput(key, val);
  }
}

export async function deleteBranchAndWait(client, name, timing, info) {
  let del;
  try {
    del = await client.deleteBranch(name);
  } catch (err) {
    if (err instanceof ApiError && err.status === 409 && err.code === 'conflict') {
      const existing = await client.getBranch(name);
      if (!existing) {
        info?.(`Branch "${name}" does not exist; nothing to delete.`);
        return;
      }
      if (existing.status === 'deleting') {
        await waitForBranchDeleted(client, name, timing);
        return;
      }
    }
    throw err;
  }

  if (del.notFound) {
    info?.(`Branch "${name}" does not exist; nothing to delete.`);
    return;
  }

  await pollOperation(client, del.operation.id, timing);
}

async function handleDelete(client, inputs, core, timing) {
  await deleteBranchAndWait(client, inputs.name, timing, (msg) => core.info(msg));
  core.setOutput('name', inputs.name);
}

/**
 * Execute the db-branch GitHub Action.
 *
 * @param {{
 *   core: object,
 *   context: object,
 *   clientFactory?: typeof createClient,
 *   sleep?: (ms: number) => Promise<void>,
 *   now?: () => number,
 * }} deps
 */
export async function runAction({
  core,
  context,
  clientFactory = createClient,
  sleep = defaultSleep,
  now = Date.now,
}) {
  const inputs = parseInputs(core, context);
  const timing = {
    deadlineMs: now() + inputs.waitTimeoutMs,
    sleep,
    now,
  };

  const client = clientFactory({
    baseUrl: inputs.baseUrl,
    token: inputs.token,
    caCert: inputs.caCert,
    insecureSkipTlsVerify: inputs.insecureSkipTlsVerify,
    warn: (msg) => core.warning(msg),
  });

  try {
    if (inputs.command === 'create') {
      await handleCreate(client, inputs, core, timing);
    } else {
      await handleDelete(client, inputs, core, timing);
    }
  } catch (err) {
    const msg = scrubToken(err instanceof Error ? err.message : String(err), inputs.token);
    throw new Error(msg);
  } finally {
    client.close();
  }
}
