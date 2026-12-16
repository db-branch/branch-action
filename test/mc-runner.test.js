import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { runMigrationCheck } from '../src/migration-check/runner.js';

function makeCoreMock(inputs = {}) {
  const secrets = [];
  const outputs = {};
  const warnings = [];
  const infos = [];
  const summaries = [];
  return {
    secrets,
    outputs,
    warnings,
    infos,
    summaries,
    getInput: (name) => inputs[name] ?? '',
    setSecret: (val) => secrets.push(val),
    setOutput: (name, val) => {
      outputs[name] = val;
    },
    warning: (msg) => warnings.push(msg),
    info: (msg) => infos.push(msg),
    summary: {
      addRaw: (raw) => {
        summaries.push(raw);
        return { write: async () => {} };
      },
    },
  };
}

describe('runMigrationCheck', () => {
  it('runs MySQL migration check end-to-end with dry-run online DDL probe, PR comment, and deletes both branches', async () => {
    const createdBranches = [];
    const deletedBranches = [];
    const client = {
      createBranch: async ({ name }) => {
        createdBranches.push(name);
        return { alreadyExists: false, operation: { id: `op_c_${name}`, state: 'running' } };
      },
      getOperation: async (id) => ({ id, state: 'succeeded' }),
      getBranch: async (name) => ({
        name,
        base: 'shop',
        runtime: 'mysql@8.4.13',
        status: 'ready',
        connection: { host: '10.0.0.95', port: 40001, user: name },
      }),
      getBranchDsn: async (name) => `mysql://${name}:pw_secret@10.0.0.95:40001/`,
      deleteBranch: async (name) => {
        deletedBranches.push(name);
        return { notFound: false, operation: { id: `op_d_${name}`, state: 'running' } };
      },
      close: () => {},
    };

    const primaryAdapter = {
      engine: 'mysql',
      getConnectionForProbe: async () => ({ query: async () => [[]], end: async () => {} }),
      snapshotSchema: async () =>
        primaryAdapter._after
          ? 'CREATE TABLE `shop`.`orders` (`id` bigint NOT NULL, `note` text NULL);\n'
          : 'CREATE TABLE `shop`.`orders` (`id` bigint NOT NULL);\n',
      measureRowCounts: async () => [
        { schema: 'shop', table: 'orders', rows: primaryAdapter._after ? 10 : 10, exact: true },
      ],
      prepareStatementCapture: async () => ({ mode: 'performance_schema', baselineId: 1 }),
      sampleLockWaits: async () => ({ maxWaitMs: 250, waits: [], observedAlters: [] }),
      collectExecutedStatements: async () => [
        { schema: 'shop', sql: '/* comment */ SET @x = 1; ALTER TABLE orders ADD COLUMN note TEXT', durationMs: 40, lockTimeMs: 0, rowsAffected: 0 },
      ],
      close: async () => {},
    };

    let commentPosted = null;
    const core = makeCoreMock({
      host: 'https://db.example.com:7080',
      token: 'dbb_tok',
      base: 'shop',
      'migrate-command': 'echo migrate',
      'github-token': 'ghs_tok',
      language: 'ja',
      'fail-on': 'blocking-ddl',
    });

    const report = await runMigrationCheck({
      core,
      context: {
        repo: { owner: 'db-branch', repo: 'app' },
        payload: { pull_request: { number: 15 } },
        runId: 300,
      },
      clientFactory: () => client,
      mysqlAdapterFactory: () => primaryAdapter,
      dryRunProbeFn: async (_conn, stmts) =>
        stmts.flatMap((s) =>
          s.sql
            .split(';')
            .map((p) => p.replace(/^\/\*[\s\S]*?\*\/\s*/, '').trim())
            .filter((p) => /^ALTER\b/i.test(p))
            .map((p) => ({ ...s, sql: p, online: 'instant', method: 'ALGORITHM=INSTANT', reason: '' })),
        ),
      execCommandFn: async (_cmd, opts) => {
        assert.equal(opts.env.DATABASE_URL, 'mysql://mc-15-300:pw_secret@10.0.0.95:40001/');
        primaryAdapter._after = true;
        return { exitCode: 0, output: 'migrated ok' };
      },
      octokitFactory: () => ({
        rest: {
          issues: {
            listComments: async () => ({ data: [] }),
            createComment: async ({ body }) => {
              commentPosted = body;
              return { data: { id: 501, html_url: 'https://github.com/db-branch/app/pull/15#issuecomment-501' } };
            },
          },
        },
      }),
      sleep: async () => {},
      now: (() => {
        let t = 1000;
        return () => (t += 100);
      })(),
    });

    assert.deepEqual(createdBranches, ['mc-15-300', 'mc-15-300-ddl']);
    assert.deepEqual(deletedBranches, ['mc-15-300-ddl', 'mc-15-300']);
    assert.equal(report.succeeded, true);
    assert.equal(core.outputs.status, 'passed');
    assert.equal(core.outputs['has-blocking-ddl'], 'false');
    assert.equal(core.outputs['comment-id'], '501');
    assert.ok(commentPosted.includes('INSTANT'));
    assert.ok(!commentPosted.includes('pw_secret'));
    assert.ok(!commentPosted.includes('dbb_tok'));
  });

  it('runs PostgreSQL check, enforces fail-on=blocking-ddl, deletes branch on failure unless keep-on-failure=true', async () => {
    const deleted = [];
    const client = {
      createBranch: async ({ name }) => ({ alreadyExists: false, operation: { id: `op_${name}`, state: 'running' } }),
      getOperation: async (id) => ({ id, state: 'succeeded' }),
      getBranch: async (name) => ({
        name,
        base: 'pgshop',
        runtime: 'postgres@18.6',
        status: 'ready',
        connection: { host: '10.0.0.95', port: 40009, user: name },
      }),
      getBranchDsn: async (name) => `postgres://${name}:pgpw@10.0.0.95:40009/postgres`,
      deleteBranch: async (name) => {
        deleted.push(name);
        return { notFound: false, operation: { id: `op_d_${name}`, state: 'running' } };
      },
      close: () => {},
    };

    let after = false;
    const pgAdapter = {
      engine: 'postgres',
      getServerVersionNum: async () => 180006,
      snapshotSchema: async () =>
        after
          ? 'CREATE TABLE public.users (id bigint NOT NULL);\n'
          : 'CREATE TABLE public.users (id integer NOT NULL);\n',
      measureRowCounts: async () => [{ schema: 'public', table: 'users', rows: 100, exact: true }],
      sampleLockWaits: async () => ({ maxWaitMs: 0, waits: [] }),
      getObservedData: () => ({
        observedLocks: [{ relation: 'users', mode: 'AccessExclusiveLock', query: 'ALTER TABLE public.users ALTER COLUMN id TYPE bigint' }],
        observedQueries: ['ALTER TABLE public.users ALTER COLUMN id TYPE bigint'],
      }),
      close: async () => {},
    };

    const core1 = makeCoreMock({
      host: 'https://db.example.com:7080',
      token: 'dbb_tok',
      base: 'pgshop',
      'migrate-command': 'npx prisma migrate deploy',
      'fail-on': 'blocking-ddl',
      comment: 'false',
    });

    await assert.rejects(
      () =>
        runMigrationCheck({
          core: core1,
          context: { runId: 400 },
          clientFactory: () => client,
          postgresAdapterFactory: () => pgAdapter,
          execCommandFn: async () => {
            after = true;
            return { exitCode: 0, output: '' };
          },
          sleep: async () => {},
        }),
      /blocking|table copy|locking/i,
    );
    assert.deepEqual(deleted, ['mc-run-400']);
    assert.equal(core1.outputs.status, 'blocking-ddl');
    assert.equal(core1.outputs['has-blocking-ddl'], 'true');

    // Failure with keep-on-failure: true keeps branch, and fail-on: none passes while scrubbing secrets
    deleted.length = 0;
    const core2 = makeCoreMock({
      host: 'https://db.example.com:7080',
      token: 'dbb_tok',
      base: 'pgshop',
      'migrate-command': 'exit 1',
      'keep-on-failure': 'true',
      'fail-on': 'none',
      comment: 'false',
    });
    const failReport = await runMigrationCheck({
      core: core2,
      context: { runId: 401 },
      clientFactory: () => client,
      postgresAdapterFactory: () => pgAdapter,
      execCommandFn: async () => ({ exitCode: 1, output: 'failed connecting postgres://mc-run-401:pgpw@10.0.0.95:40009/postgres with dbb_tok' }),
      sleep: async () => {},
    });
    assert.deepEqual(deleted, []);
    assert.equal(failReport.branchKept, true);
    assert.equal(core2.outputs.status, 'failed');
    assert.ok(!failReport.errorOutput.includes('pgpw'));
    assert.ok(!failReport.errorOutput.includes('dbb_tok'));
  });

  it('exercises default command execution, lock sampler ticks, processlist_only warning, and missing github-token', async () => {
    const client = {
      createBranch: async ({ name }) => ({ alreadyExists: false, operation: { id: `op_${name}`, state: 'running' } }),
      getOperation: async (id) => ({ id, state: 'succeeded' }),
      getBranch: async (name) => ({
        name,
        base: 'shop',
        runtime: 'mariadb@11.4.14',
        status: 'ready',
        connection: { host: '10.0.0.95', port: 40001, user: name },
      }),
      getBranchDsn: async (name) => `mysql://${name}:pw@10.0.0.95:40001/`,
      deleteBranch: async () => ({ notFound: false, operation: { id: 'op_d', state: 'running' } }),
      close: () => {},
    };

    let after = false;
    let pollCount = 0;
    const mariaAdapter = {
      engine: 'mariadb',
      snapshotSchema: async () => {
        if (!after) {
          after = true;
          return 'CREATE TABLE `shop`.`t` (`id` int);\n';
        }
        return 'CREATE TABLE `shop`.`t` (`id` int, `x` int);\n';
      },
      measureRowCounts: async () => [{ schema: 'shop', table: 't', rows: 5, exact: true }],
      prepareStatementCapture: async () => ({ mode: 'processlist_only' }),
      sampleLockWaits: async () => {
        pollCount++;
        return { maxWaitMs: 30, waits: [], observedAlters: [] };
      },
      collectExecutedStatements: async () => [],
      close: async () => {},
    };

    const core = makeCoreMock({
      host: 'https://db.example.com:7080',
      token: 'dbb_tok',
      base: 'shop',
      database: 'custom_db',
      'migrate-command': 'node -e "setTimeout(() => console.log(process.env.DB_BRANCH_NAME), 35)"',
      'lock-poll-interval': '10ms',
      comment: 'true',
      language: 'en',
    });

    const report = await runMigrationCheck({
      core,
      context: { payload: { pull_request: { number: 22 } }, runId: 500 },
      clientFactory: () => client,
      mysqlAdapterFactory: () => mariaAdapter,
    });

    assert.equal(report.succeeded, true);
    assert.ok(pollCount >= 1);
    assert.ok(report.warnings.some((w) => /performance_schema/i.test(w)));
    assert.ok(core.warnings.some((w) => /github-token/i.test(w)));
    assert.equal(report.operations[0].online, 'unknown');
  });

  it('cleans up disposable branch if pollOperation fails after createBranch succeeds, and stops sampler when exec throws', async () => {
    const deleted = [];
    let pollOpCalls = 0;
    const client = {
      createBranch: async ({ name }) => ({ alreadyExists: false, operation: { id: `op_${name}`, state: 'running' } }),
      getOperation: async () => {
        pollOpCalls++;
        if (pollOpCalls === 1) return { id: 'op_1', state: 'failed', error: 'out of space' };
        return { id: 'op_del', state: 'succeeded' };
      },
      deleteBranch: async (name) => {
        deleted.push(name);
        return { notFound: false, operation: { id: 'op_del', state: 'running' } };
      },
      close: () => {},
    };

    await assert.rejects(
      () =>
        runMigrationCheck({
          core: makeCoreMock({
            host: 'https://db.example.com:7080',
            token: 'dbb_tok',
            base: 'shop',
            'migrate-command': 'echo up',
            comment: 'false',
          }),
          context: { runId: 600 },
          clientFactory: () => client,
          sleep: async () => {},
        }),
      /out of space/,
    );
    assert.deepEqual(deleted, ['mc-run-600']);

    // Verify database overrides DATABASE_URL and sampler stops even when execCommandFn rejects
    let seenUrl = '';
    const clientOk = {
      createBranch: async ({ name }) => ({ alreadyExists: false, operation: { id: `op_${name}`, state: 'running' } }),
      getOperation: async (id) => ({ id, state: 'succeeded' }),
      getBranch: async (name) => ({
        name,
        base: 'pgshop',
        runtime: 'postgres@18.6',
        status: 'ready',
        connection: { host: '10.0.0.95', port: 40009, user: name },
      }),
      getBranchDsn: async (name) => `postgres://${name}:s%40cret@10.0.0.95:40009/postgres`,
      deleteBranch: async () => ({ notFound: false, operation: { id: 'op_d', state: 'running' } }),
      close: () => {},
    };
    const pgMock = {
      engine: 'postgres',
      snapshotSchema: async () => '',
      measureRowCounts: async () => [],
      sampleLockWaits: async () => ({ maxWaitMs: 0, waits: [] }),
      close: async () => {},
    };
    await assert.rejects(
      () =>
        runMigrationCheck({
          core: makeCoreMock({
            host: 'https://db.example.com:7080',
            token: 'dbb_tok',
            base: 'pgshop',
            database: 'app_db',
            'migrate-command': 'up',
            comment: 'false',
          }),
          context: { runId: 601 },
          clientFactory: () => clientOk,
          postgresAdapterFactory: () => pgMock,
          execCommandFn: async (_cmd, opts) => {
            seenUrl = opts.env.DATABASE_URL;
            throw new Error('spawn failed with s@cret and s%40cret');
          },
          sleep: async () => {},
        }),
      (err) => !err.message.includes('s@cret') && !err.message.includes('s%40cret'),
    );
    assert.equal(seenUrl, 'postgres://mc-run-601:s%40cret@10.0.0.95:40009/app_db');
  });
});
