import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { parseCheckInputs, resolveCheckBranchNames } from '../src/migration-check/inputs.js';

function makeCoreMock(inputs = {}) {
  const secrets = [];
  return {
    secrets,
    getInput: (name) => inputs[name] ?? '',
    setSecret: (val) => secrets.push(val),
  };
}

describe('parseCheckInputs', () => {
  it('parses valid inputs, applies defaults, and masks secrets immediately', () => {
    const core = makeCoreMock({
      host: 'https://db.example.com:7080/',
      token: 'dbb_tok_123',
      base: 'shop',
      'migrate-command': 'npx prisma migrate deploy',
      'github-token': 'ghs_tok_456',
    });
    const parsed = parseCheckInputs(core, {
      payload: { pull_request: { number: 42 } },
      runId: 987654,
    });

    assert.deepEqual(core.secrets, ['dbb_tok_123', 'ghs_tok_456']);
    assert.equal(parsed.baseUrl, 'https://db.example.com:7080');
    assert.equal(parsed.token, 'dbb_tok_123');
    assert.equal(parsed.githubToken, 'ghs_tok_456');
    assert.equal(parsed.base, 'shop');
    assert.equal(parsed.migrateCommand, 'npx prisma migrate deploy');
    assert.equal(parsed.failOn, 'error');
    assert.equal(parsed.comment, true);
    assert.equal(parsed.language, 'en');
    assert.equal(parsed.keepOnFailure, false);
    assert.equal(parsed.ttl, '1h');
    assert.equal(parsed.waitTimeoutMs, 300_000);
    assert.equal(parsed.wakeTimeout, '120s');
    assert.equal(parsed.wakeTimeoutMs, 120_000);
    assert.equal(parsed.lockPollIntervalMs, 100);
    assert.equal(parsed.rowCountThreshold, 100_000);
    assert.equal(parsed.primaryName, 'mc-42-987654');
    assert.equal(parsed.dryRunName, 'mc-42-987654-ddl');
  });

  it('rejects missing required fields and invalid enums or numbers', () => {
    assert.throws(
      () =>
        parseCheckInputs(
          makeCoreMock({ host: 'https://h:7080', token: '', base: 'shop', 'migrate-command': 'up' }),
          { payload: { pull_request: { number: 5, head: { repo: { fork: true } } } } },
        ),
      /fork/i,
    );
    assert.throws(
      () =>
        parseCheckInputs(
          makeCoreMock({ host: 'https://h:7080', token: 't', base: '', 'migrate-command': 'up' }),
          { runId: 1 },
        ),
      /base/i,
    );
    assert.throws(
      () =>
        parseCheckInputs(
          makeCoreMock({ host: 'https://h:7080', token: 't', base: 'shop', 'migrate-command': '   ' }),
          { runId: 1 },
        ),
      /migrate-command/i,
    );
    assert.throws(
      () =>
        parseCheckInputs(
          makeCoreMock({ host: 'https://h:7080', token: 't', base: 'shop', 'migrate-command': 'up', 'fail-on': 'warn' }),
          { runId: 1 },
        ),
      /fail-on/i,
    );
    assert.throws(
      () =>
        parseCheckInputs(
          makeCoreMock({ host: 'https://h:7080', token: 't', base: 'shop', 'migrate-command': 'up', language: 'fr' }),
          { runId: 1 },
        ),
      /language/i,
    );
    assert.throws(
      () =>
        parseCheckInputs(
          makeCoreMock({
            host: 'https://h:7080',
            token: 't',
            base: 'shop',
            'migrate-command': 'up',
            'row-count-threshold': '-1',
          }),
          { runId: 1 },
        ),
      /row-count-threshold/i,
    );
    assert.throws(
      () =>
        parseCheckInputs(
          makeCoreMock({
            host: 'https://h:7080',
            token: 't',
            base: 'shop',
            'migrate-command': 'up',
            comment: 'maybe',
          }),
          { runId: 1 },
        ),
      /boolean/i,
    );
    assert.throws(
      () =>
        parseCheckInputs(
          makeCoreMock({
            host: 'https://h:7080',
            token: 't',
            base: 'shop',
            'migrate-command': 'up',
            'wake-timeout': 'not-a-duration',
          }),
          { runId: 1 },
        ),
      /Invalid duration/i,
    );

    const customWake = parseCheckInputs(
      makeCoreMock({
        host: 'https://h:7080',
        token: 't',
        base: 'shop',
        'migrate-command': 'up',
        'wake-timeout': '45s',
      }),
      { runId: 99 },
    );
    assert.equal(customWake.wakeTimeout, '45s');
    assert.equal(customWake.wakeTimeoutMs, 45_000);
  });

  it('resolves non-colliding branch names for long explicit names and non-PR events', () => {
    const explicit = resolveCheckBranchNames('very-long-service-migration-check-branch-name', {});
    assert.ok(explicit.primaryName.length <= 32);
    assert.ok(explicit.dryRunName.length <= 32);
    assert.notEqual(explicit.primaryName, explicit.dryRunName);

    const prOnly = resolveCheckBranchNames('', { payload: { pull_request: { number: 7 } } });
    assert.equal(prOnly.primaryName, 'mc-pr-7');
    assert.equal(prOnly.dryRunName, 'mc-pr-7-ddl');

    const runOnly = resolveCheckBranchNames('', { runId: 555 });
    assert.equal(runOnly.primaryName, 'mc-run-555');
    assert.equal(runOnly.dryRunName, 'mc-run-555-ddl');

    assert.throws(() => resolveCheckBranchNames('', {}), /branch name/i);
  });
});
