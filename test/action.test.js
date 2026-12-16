import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ApiError } from '../src/client.js';
import { parseDsnOutputs, parseInputs, pollOperation, runAction } from '../src/action.js';

function makeCoreMock(inputs = {}) {
  const secrets = [];
  const outputs = {};
  const warnings = [];
  const infos = [];
  return {
    secrets,
    outputs,
    warnings,
    infos,
    getInput: (name) => inputs[name] ?? '',
    setSecret: (val) => secrets.push(val),
    setOutput: (name, val) => {
      outputs[name] = val;
    },
    warning: (msg) => warnings.push(msg),
    info: (msg) => infos.push(msg),
  };
}

describe('parseInputs', () => {
  it('parses valid create inputs and masks token immediately', () => {
    const core = makeCoreMock({
      host: 'https://db.example.com:7080/',
      token: 'dbb_abc_123',
      command: 'create',
      base: 'prod',
      ttl: '12h',
      record: 'true',
      'wait-timeout': '3m',
      'if-exists': 'reset',
    });
    const parsed = parseInputs(core, { payload: { pull_request: { number: 42 } }, runId: 100 });
    assert.deepEqual(core.secrets, ['dbb_abc_123']);
    assert.equal(parsed.baseUrl, 'https://db.example.com:7080');
    assert.equal(parsed.token, 'dbb_abc_123');
    assert.equal(parsed.command, 'create');
    assert.equal(parsed.base, 'prod');
    assert.equal(parsed.name, 'pr-42');
    assert.equal(parsed.ttl, '12h');
    assert.equal(parsed.record, true);
    assert.equal(parsed.waitTimeoutMs, 180_000);
    assert.equal(parsed.ifExists, 'reset');
  });

  it('gives fork-specific error when token is missing on a fork PR and generic error otherwise', () => {
    const forkCore = makeCoreMock({
      host: 'https://db.example.com:7080',
      token: '',
      base: 'prod',
    });
    assert.throws(
      () => parseInputs(forkCore, { payload: { pull_request: { number: 5, head: { repo: { fork: true } } } } }),
      /fork/i,
    );

    assert.throws(
      () =>
        parseInputs(forkCore, {
          payload: { pull_request: { number: 5, head: { repo: null }, base: { repo: { full_name: 'org/repo' } } } },
        }),
      /fork/i,
    );

    assert.throws(
      () =>
        parseInputs(forkCore, {
          payload: {
            pull_request: {
              number: 5,
              head: { repo: { full_name: 'someone/repo' } },
              base: { repo: { full_name: 'org/repo' } },
            },
          },
        }),
      /fork/i,
    );

    const nonForkCore = makeCoreMock({
      host: 'https://db.example.com:7080',
      token: '',
      base: 'prod',
    });
    assert.throws(
      () => parseInputs(nonForkCore, { payload: { pull_request: { number: 5 } } }),
      /token.*required/i,
    );
  });

  it('validates command, if-exists, base, booleans, and ttl', () => {
    assert.throws(
      () => parseInputs(makeCoreMock({ host: 'https://h:7080', token: 't', command: 'drop', base: 'b' }), { runId: 1 }),
      /command/i,
    );
    assert.throws(
      () => parseInputs(makeCoreMock({ host: 'https://h:7080', token: 't', command: 'create', base: '' }), { runId: 1 }),
      /base/i,
    );
    assert.throws(
      () => parseInputs(makeCoreMock({ host: 'https://h:7080', token: 't', base: 'b', 'if-exists': 'overwrite' }), { runId: 1 }),
      /if-exists/i,
    );
    assert.throws(
      () => parseInputs(makeCoreMock({ host: 'https://h:7080', token: 't', base: 'b', record: 'yes' }), { runId: 1 }),
      /boolean/i,
    );
    assert.throws(
      () => parseInputs(makeCoreMock({ host: 'https://h:7080', token: 't', base: 'b', ttl: '0s' }), { runId: 1 }),
      /positive/i,
    );
  });
});

describe('parseDsnOutputs', () => {
  it('masks dsn and password before returning outputs for postgres and mysql', () => {
    const secretsPg = [];
    const pgOut = parseDsnOutputs(
      { name: 'pr-1', connection: { host: 'node1', port: 41203, user: 'pr-1' } },
      'postgres://pr-1:s3cr%40t@node1:41203/postgres',
      (v) => secretsPg.push(v),
    );
    assert.deepEqual(pgOut, {
      name: 'pr-1',
      host: 'node1',
      port: '41203',
      user: 'pr-1',
      password: 's3cr@t',
      database: 'postgres',
      url: 'postgres://pr-1:s3cr%40t@node1:41203/postgres',
    });
    assert.ok(secretsPg.includes('postgres://pr-1:s3cr%40t@node1:41203/postgres'));
    assert.ok(secretsPg.includes('s3cr%40t'));
    assert.ok(secretsPg.includes('s3cr@t'));

    const secretsMy = [];
    const myOut = parseDsnOutputs(
      { name: 'pr-2', connection: { host: 'node2', port: 40001, user: 'pr-2' } },
      'mysql://pr-2:pw123@node2:40001/',
      (v) => secretsMy.push(v),
    );
    assert.equal(myOut.database, '');
    assert.equal(myOut.password, 'pw123');
    assert.ok(secretsMy.includes('pw123'));
  });

  it('handles literal percent signs in DSN password without throwing URIError', () => {
    const secrets = [];
    const out = parseDsnOutputs(
      { name: 'pr-1', connection: { host: 'node1', port: 41203, user: 'pr-1' } },
      'postgres://pr-1:abc%ZZdef@node1:41203/postgres',
      (v) => secrets.push(v),
    );
    assert.equal(out.password, 'abc%ZZdef');
    assert.ok(secrets.includes('abc%ZZdef'));
  });

  it('masks dsn even when URL parsing fails', () => {
    const secrets = [];
    assert.throws(
      () => parseDsnOutputs({ name: 'pr-1' }, 'not a valid dsn', (v) => secrets.push(v)),
      /parse DSN/i,
    );
    assert.ok(secrets.includes('not a valid dsn'));
  });
});

describe('pollOperation', () => {
  it('polls with exponential backoff and retries transient 503', async () => {
    let time = 0;
    const sleeps = [];
    const responses = [
      new ApiError(503, 'no_leader', 'electing leader', undefined, 200),
      { id: 'op_1', kind: 'branch.create', state: 'running', phase: 'cloning' },
      { id: 'op_1', kind: 'branch.create', state: 'running', phase: 'starting' },
      { id: 'op_1', kind: 'branch.create', state: 'succeeded' },
    ];
    let idx = 0;
    const client = {
      getOperation: async () => {
        const item = responses[idx++];
        if (item instanceof Error) throw item;
        return item;
      },
    };
    const op = await pollOperation(client, 'op_1', {
      deadlineMs: 10_000,
      initialDelayMs: 100,
      maxDelayMs: 300,
      sleep: async (ms) => {
        sleeps.push(ms);
        time += ms;
      },
      now: () => time,
    });
    assert.equal(op.state, 'succeeded');
    assert.deepEqual(sleeps, [200, 100, 150]);
  });

  it('does not spin-loop when Retry-After is 0 on transient errors', async () => {
    let time = 0;
    const sleeps = [];
    let calls = 0;
    const client = {
      getOperation: async () => {
        calls++;
        if (calls < 3) {
          throw new ApiError(503, 'no_leader', 'electing leader', undefined, 0);
        }
        return { id: 'op_1', kind: 'branch.create', state: 'succeeded' };
      },
    };
    const op = await pollOperation(client, 'op_1', {
      deadlineMs: 5000,
      initialDelayMs: 100,
      maxDelayMs: 300,
      sleep: async (ms) => {
        sleeps.push(ms);
        time += ms;
      },
      now: () => time,
    });
    assert.equal(op.state, 'succeeded');
    assert.deepEqual(sleeps, [100, 150]);
  });

  it('throws on failed operation or timeout', async () => {
    const failClient = {
      getOperation: async () => ({ id: 'op_1', kind: 'branch.create', state: 'failed', error: 'no capacity' }),
    };
    await assert.rejects(
      () => pollOperation(failClient, 'op_1', { deadlineMs: 1000, sleep: async () => {}, now: () => 0 }),
      /no capacity/,
    );

    let t = 0;
    const slowClient = {
      getOperation: async () => ({ id: 'op_1', kind: 'branch.create', state: 'running', phase: 'cloning' }),
    };
    await assert.rejects(
      () =>
        pollOperation(slowClient, 'op_1', {
          deadlineMs: 250,
          initialDelayMs: 100,
          maxDelayMs: 200,
          sleep: async (ms) => {
            t += ms;
          },
          now: () => t,
        }),
      /timed out/i,
    );
  });
});

describe('runAction', () => {
  it('creates a new branch, polls operation, masks secrets, and sets outputs', async () => {
    const core = makeCoreMock({
      host: 'https://db.example.com:7080',
      token: 'dbb_tok',
      command: 'create',
      base: 'shop',
      ttl: '24h',
    });
    let closed = false;
    let opPoll = 0;
    const mockClient = {
      createBranch: async (req) => {
        assert.deepEqual(req, { name: 'pr-9', base: 'shop', ttl: '24h', record: false });
        return { alreadyExists: false, operation: { id: 'op_c1', state: 'running' } };
      },
      getOperation: async () => ({ id: 'op_c1', state: ++opPoll >= 2 ? 'succeeded' : 'running' }),
      getBranch: async () => ({
        name: 'pr-9',
        base: 'shop',
        status: 'ready',
        connection: { host: 'node1', port: 40001, user: 'pr-9' },
      }),
      getBranchDsn: async () => 'mysql://pr-9:pw999@node1:40001/',
      close: () => {
        closed = true;
      },
    };

    await runAction({
      core,
      context: { payload: { pull_request: { number: 9 } }, runId: 1 },
      clientFactory: () => mockClient,
      sleep: async () => {},
      now: () => 0,
    });

    assert.equal(closed, true);
    assert.deepEqual(core.outputs, {
      name: 'pr-9',
      host: 'node1',
      port: '40001',
      user: 'pr-9',
      password: 'pw999',
      database: '',
      url: 'mysql://pr-9:pw999@node1:40001/',
    });
    assert.ok(core.secrets.includes('dbb_tok'));
    assert.ok(core.secrets.includes('pw999'));
    assert.ok(core.secrets.includes('mysql://pr-9:pw999@node1:40001/'));
  });

  it('handles if-exists reuse (including provisioning wait and base mismatch warning)', async () => {
    const core = makeCoreMock({
      host: 'https://db.example.com:7080',
      token: 'dbb_tok',
      base: 'shop',
      'if-exists': 'reuse',
    });
    let polls = 0;
    const mockClient = {
      createBranch: async () => ({ alreadyExists: true }),
      getBranch: async () => ({
        name: 'run-55',
        base: 'other-base',
        status: ++polls >= 2 ? 'ready' : 'provisioning',
        connection: { host: 'node2', port: 41000, user: 'run-55' },
      }),
      getBranchDsn: async () => 'postgres://run-55:secretpw@node2:41000/postgres',
      close: () => {},
    };

    await runAction({
      core,
      context: { payload: {}, runId: 55 },
      clientFactory: () => mockClient,
      sleep: async () => {},
      now: () => 0,
    });

    assert.equal(core.outputs.database, 'postgres');
    assert.equal(core.warnings.length, 1);
    assert.match(core.warnings[0], /other-base/);
  });

  it('handles if-exists reset', async () => {
    const core = makeCoreMock({
      host: 'https://db.example.com:7080',
      token: 'dbb_tok',
      base: 'shop',
      'if-exists': 'reset',
    });
    let resetCalled = false;
    const mockClient = {
      createBranch: async () => ({ alreadyExists: true }),
      getBranch: async () => ({
        name: 'pr-3',
        base: 'shop',
        status: 'ready',
        connection: { host: 'node1', port: 40002, user: 'pr-3' },
      }),
      resetBranch: async () => {
        resetCalled = true;
        return { id: 'op_r1', state: 'running' };
      },
      getOperation: async () => ({ id: 'op_r1', state: 'succeeded' }),
      getBranchDsn: async () => 'mysql://pr-3:newpw@node1:40002/',
      close: () => {},
    };

    await runAction({
      core,
      context: { payload: { pull_request: { number: 3 } } },
      clientFactory: () => mockClient,
      sleep: async () => {},
      now: () => 0,
    });

    assert.equal(resetCalled, true);
    assert.equal(core.outputs.password, 'newpw');
  });

  it('handles if-exists fail', async () => {
    const core = makeCoreMock({
      host: 'https://db.example.com:7080',
      token: 'dbb_tok',
      base: 'shop',
      'if-exists': 'fail',
    });
    let closed = false;
    const mockClient = {
      createBranch: async () => ({ alreadyExists: true }),
      close: () => {
        closed = true;
      },
    };

    await assert.rejects(
      () =>
        runAction({
          core,
          context: { payload: { pull_request: { number: 3 } } },
          clientFactory: () => mockClient,
        }),
      /already exists/i,
    );
    assert.equal(closed, true);
  });

  it('deletes existing branch and succeeds when branch is already absent (404)', async () => {
    const core1 = makeCoreMock({
      host: 'https://db.example.com:7080',
      token: 'dbb_tok',
      command: 'delete',
    });
    const client1 = {
      deleteBranch: async () => ({ notFound: false, operation: { id: 'op_d1', state: 'running' } }),
      getOperation: async () => ({ id: 'op_d1', state: 'succeeded' }),
      close: () => {},
    };
    await runAction({
      core: core1,
      context: { payload: { pull_request: { number: 12 } } },
      clientFactory: () => client1,
      sleep: async () => {},
      now: () => 0,
    });
    assert.equal(core1.outputs.name, 'pr-12');

    const core2 = makeCoreMock({
      host: 'https://db.example.com:7080',
      token: 'dbb_tok',
      command: 'delete',
    });
    const client2 = {
      deleteBranch: async () => ({ notFound: true }),
      close: () => {},
    };
    await runAction({
      core: core2,
      context: { payload: { pull_request: { number: 12 } } },
      clientFactory: () => client2,
    });
    assert.equal(core2.outputs.name, 'pr-12');
    assert.match(core2.infos[0], /does not exist/i);
  });

  it('waits if existing branch is deleting during create or delete', async () => {
    const core = makeCoreMock({
      host: 'https://db.example.com:7080',
      token: 'dbb_tok',
      command: 'create',
      base: 'shop',
      'if-exists': 'reuse',
    });
    let createCalls = 0;
    let getCalls = 0;
    const mockClient = {
      createBranch: async () => {
        createCalls++;
        if (createCalls === 1) return { alreadyExists: true };
        return { alreadyExists: false, operation: { id: 'op_c2', state: 'running' } };
      },
      getBranch: async () => {
        getCalls++;
        if (getCalls === 1) return { name: 'pr-7', base: 'shop', status: 'deleting' };
        if (getCalls === 2) return null;
        return { name: 'pr-7', base: 'shop', status: 'ready', connection: { host: 'n1', port: 40001, user: 'pr-7' } };
      },
      getOperation: async () => ({ id: 'op_c2', state: 'succeeded' }),
      getBranchDsn: async () => 'mysql://pr-7:pw@n1:40001/',
      close: () => {},
    };
    await runAction({
      core,
      context: { payload: { pull_request: { number: 7 } } },
      clientFactory: () => mockClient,
      sleep: async () => {},
      now: () => 0,
    });
    assert.equal(createCalls, 2);
    assert.equal(core.outputs.name, 'pr-7');
  });

  it('handles 409 conflict while branch is deleting during delete command', async () => {
    const core = makeCoreMock({
      host: 'https://db.example.com:7080',
      token: 'dbb_tok',
      command: 'delete',
    });
    let getCalls = 0;
    const mockClient = {
      deleteBranch: async () => {
        throw new ApiError(409, 'conflict', 'branch is deleting');
      },
      getBranch: async () => {
        getCalls++;
        if (getCalls <= 2) return { name: 'pr-8', status: 'deleting' };
        return null;
      },
      close: () => {},
    };
    await runAction({
      core,
      context: { payload: { pull_request: { number: 8 } } },
      clientFactory: () => mockClient,
      sleep: async () => {},
      now: () => 0,
    });
    assert.equal(core.outputs.name, 'pr-8');
    assert.equal(getCalls, 3);
  });

  it('fails cleanly and scrubs token if branch fails or disappears during wait', async () => {
    const core = makeCoreMock({
      host: 'https://db.example.com:7080',
      token: 'dbb_secret_99',
      command: 'create',
      base: 'shop',
    });
    const failedClient = {
      createBranch: async () => ({ alreadyExists: false, operation: { id: 'op_1', state: 'running' } }),
      getOperation: async () => ({ id: 'op_1', state: 'succeeded' }),
      getBranch: async () => ({ name: 'pr-10', status: 'failed', status_reason: 'disk full dbb_secret_99' }),
      close: () => {},
    };
    await assert.rejects(
      () =>
        runAction({
          core,
          context: { payload: { pull_request: { number: 10 } } },
          clientFactory: () => failedClient,
          sleep: async () => {},
          now: () => 0,
        }),
      (err) => /"failed": disk full \*\*\*/.test(err.message) && !err.message.includes('dbb_secret_99'),
    );

    const goneClient = {
      createBranch: async () => ({ alreadyExists: false, operation: { id: 'op_2', state: 'running' } }),
      getOperation: async () => ({ id: 'op_2', state: 'succeeded' }),
      getBranch: async () => null,
      close: () => {},
    };
    await assert.rejects(
      () =>
        runAction({
          core,
          context: { payload: { pull_request: { number: 10 } } },
          clientFactory: () => goneClient,
        }),
      /disappeared/i,
    );
  });

  it('retries create when branch vanishes right after 409 already_exists and works with default sleep', async () => {
    const core = makeCoreMock({
      host: 'https://db.example.com:7080',
      token: 'dbb_tok',
      command: 'create',
      base: 'shop',
    });
    let creates = 0;
    let ops = 0;
    const client = {
      createBranch: async () => {
        creates++;
        if (creates === 1) return { alreadyExists: true };
        return { alreadyExists: false, operation: { id: 'op_3', state: 'running' } };
      },
      getBranch: async () => {
        if (creates === 1) return null;
        return { name: 'pr-11', base: 'shop', status: 'ready', connection: { host: 'n1', port: 40001, user: 'pr-11' } };
      },
      getOperation: async () => ({ id: 'op_3', state: ++ops >= 2 ? 'succeeded' : 'running' }),
      getBranchDsn: async () => 'mysql://pr-11:pw@n1:40001/',
      close: () => {},
    };
    await runAction({
      core,
      context: { payload: { pull_request: { number: 11 } } },
      clientFactory: () => client,
    });
    assert.equal(creates, 2);
    assert.equal(core.outputs.name, 'pr-11');
  });

  it('handles timeout while waiting for branch ready or deleting, and non-deleting 409 on delete', async () => {
    let t = 0;
    const core1 = makeCoreMock({ host: 'https://db.example.com:7080', token: 'dbb_tok', base: 'shop', 'wait-timeout': '200ms' });
    const stuckClient = {
      createBranch: async () => ({ alreadyExists: false, operation: { id: 'op_1', state: 'running' } }),
      getOperation: async () => ({ id: 'op_1', state: 'succeeded' }),
      getBranch: async () => ({ name: 'run-1', status: 'provisioning' }),
      close: () => {},
    };
    await assert.rejects(
      () =>
        runAction({
          core: core1,
          context: { runId: 1 },
          clientFactory: () => stuckClient,
          sleep: async (ms) => {
            t += ms;
          },
          now: () => t,
        }),
      /timed out waiting for branch/i,
    );

    let t2 = 0;
    const core2 = makeCoreMock({ host: 'https://db.example.com:7080', token: 'dbb_tok', command: 'delete', 'wait-timeout': '200ms' });
    const stuckDelClient = {
      deleteBranch: async () => {
        throw new ApiError(409, 'conflict', 'deleting');
      },
      getBranch: async () => ({ name: 'run-1', status: 'deleting' }),
      close: () => {},
    };
    await assert.rejects(
      () =>
        runAction({
          core: core2,
          context: { runId: 1 },
          clientFactory: () => stuckDelClient,
          sleep: async (ms) => {
            t2 += ms;
          },
          now: () => t2,
        }),
      /timed out waiting for branch "run-1" deletion/i,
    );

    const core3 = makeCoreMock({ host: 'https://db.example.com:7080', token: 'dbb_tok', command: 'delete' });
    const goneOnConflictClient = {
      deleteBranch: async () => {
        throw new ApiError(409, 'conflict', 'conflict');
      },
      getBranch: async () => null,
      close: () => {},
    };
    await runAction({
      core: core3,
      context: { runId: 2 },
      clientFactory: () => goneOnConflictClient,
    });
    assert.equal(core3.outputs.name, 'run-2');

    const core4 = makeCoreMock({ host: 'https://db.example.com:7080', token: 'dbb_tok', command: 'delete' });
    const inUseClient = {
      deleteBranch: async () => {
        throw new ApiError(409, 'in_use', 'forked children exist');
      },
      close: () => {},
    };
    await assert.rejects(
      () => runAction({ core: core4, context: { runId: 2 }, clientFactory: () => inUseClient }),
      /forked children exist/,
    );
  });

  it('wakes paused branch on if-exists reuse (including concurrent resume 409, pre-v0.8.0 dsn 409 fallback, and reset)', async () => {
    // 1) paused -> resumeBranch -> ready
    let status = 'paused';
    let resumed = 0;
    const core1 = makeCoreMock({
      host: 'https://db.example.com:7080',
      token: 'dbb_tok',
      base: 'shop',
      'if-exists': 'reuse',
      'wake-timeout': '90s',
    });
    const client1 = {
      createBranch: async () => ({ alreadyExists: true }),
      getBranch: async () => ({ name: 'pr-7', base: 'shop', status, connection: { host: 'node1', port: 40001, user: 'pr-7' } }),
      resumeBranch: async () => {
        resumed++;
        status = 'resuming';
        return { id: 'op_res1', state: 'running' };
      },
      getOperation: async () => {
        status = 'ready';
        return { id: 'op_res1', state: 'succeeded' };
      },
      getBranchDsn: async () => 'mysql://pr-7:pw7@node1:40001/',
      close: () => {},
    };
    await runAction({
      core: core1,
      context: { payload: { pull_request: { number: 7 } } },
      clientFactory: () => client1,
      sleep: async () => {},
      now: () => 0,
    });
    assert.equal(resumed, 1);
    assert.equal(core1.outputs.password, 'pw7');

    // 2) Concurrent wake returns 409 in_use -> keep polling until ready; pre-v0.8.0 ignores ?wake=true on /dsn -> 409 fallback triggers resume
    let st2 = 'paused';
    let dsnCalls = 0;
    let resCalls2 = 0;
    const client2 = {
      createBranch: async () => ({ alreadyExists: true }),
      getBranch: async () => ({ name: 'pr-8', base: 'shop', status: st2, connection: { host: 'node1', port: 40002, user: 'pr-8' } }),
      resumeBranch: async () => {
        resCalls2++;
        if (resCalls2 === 1) {
          st2 = 'resuming';
          throw new ApiError(409, 'in_use', 'already resuming');
        }
        st2 = 'ready';
        return { id: 'op_res2', state: 'running' };
      },
      getOperation: async () => ({ id: 'op_res2', state: 'succeeded' }),
      getBranchDsn: async () => {
        dsnCalls++;
        if (dsnCalls === 1) {
          // Simulates older server (< v0.8.0) ignoring ?wake=true and branch pausing right before /dsn
          st2 = 'paused';
          throw new ApiError(409, 'conflict', 'branch pr-8 is paused');
        }
        return 'mysql://pr-8:pw8@node1:40002/';
      },
      close: () => {},
    };
    let getPolls = 0;
    const origGet2 = client2.getBranch;
    client2.getBranch = async () => {
      getPolls++;
      const cur = await origGet2();
      if (getPolls >= 3 && dsnCalls === 0) {
        st2 = 'ready';
      }
      return cur;
    };
    const core2 = makeCoreMock({ host: 'https://db.example.com:7080', token: 'dbb_tok', base: 'shop', 'if-exists': 'reuse' });
    await runAction({
      core: core2,
      context: { payload: { pull_request: { number: 8 } } },
      clientFactory: () => client2,
      sleep: async () => {},
      now: () => 0,
    });
    assert.equal(dsnCalls, 2);
    assert.equal(core2.outputs.password, 'pw8');

    // 3) wake-timeout enforced independently (both shorter and longer than wait-timeout), and non-409 error on resumeBranch propagates
    let tLong = 0;
    let getLong = 0;
    const longWakeClient = {
      createBranch: async () => ({ alreadyExists: true }),
      getBranch: async () => {
        getLong++;
        return {
          name: 'pr-8b',
          base: 'shop',
          status: getLong >= 4 ? 'ready' : 'paused',
          connection: { host: 'n1', port: 40001, user: 'pr-8b' },
        };
      },
      resumeBranch: async () => ({ id: 'op_res_long', state: 'running' }),
      getOperation: async () => ({ id: 'op_res_long', state: 'succeeded' }),
      getBranchDsn: async () => 'mysql://pr-8b:pw8b@n1:40001/',
      close: () => {},
    };
    const coreLong = makeCoreMock({
      host: 'https://db.example.com:7080',
      token: 'dbb_tok',
      base: 'shop',
      'wait-timeout': '200ms',
      'wake-timeout': '5s',
    });
    await runAction({
      core: coreLong,
      context: { payload: { pull_request: { number: 88 } } },
      clientFactory: () => longWakeClient,
      sleep: async (ms) => {
        tLong += ms;
      },
      now: () => tLong,
    });
    assert.ok(tLong >= 500);
    assert.equal(coreLong.outputs.password, 'pw8b');

    let t = 0;
    const slowWakeClient = {
      createBranch: async () => ({ alreadyExists: true }),
      getBranch: async () => ({ name: 'pr-9', base: 'shop', status: 'paused' }),
      resumeBranch: async () => ({ id: 'op_slow', state: 'running' }),
      getOperation: async () => ({ id: 'op_slow', state: 'running' }),
      close: () => {},
    };
    await assert.rejects(
      () =>
        runAction({
          core: makeCoreMock({ host: 'https://db.example.com:7080', token: 'dbb_tok', base: 'shop', 'wake-timeout': '100ms' }),
          context: { payload: { pull_request: { number: 9 } } },
          clientFactory: () => slowWakeClient,
          sleep: async (ms) => {
            t += ms;
          },
          now: () => t,
        }),
      /timed out/i,
    );

    const errClient = {
      createBranch: async () => ({ alreadyExists: true }),
      getBranch: async () => ({ name: 'pr-10', base: 'shop', status: 'paused' }),
      resumeBranch: async () => {
        throw new ApiError(422, 'invalid_state', 'node memory full');
      },
      close: () => {},
    };
    await assert.rejects(
      () =>
        runAction({
          core: makeCoreMock({ host: 'https://db.example.com:7080', token: 'dbb_tok', base: 'shop' }),
          context: { payload: { pull_request: { number: 10 } } },
          clientFactory: () => errClient,
          sleep: async () => {},
          now: () => 0,
        }),
      /node memory full/,
    );

    // 4) Client without resumeBranch falls back to getBranch(..., { wake: true })
    let fbCalls = 0;
    const fallbackClient = {
      createBranch: async () => ({ alreadyExists: true }),
      getBranch: async (_n, opts) => {
        fbCalls++;
        if (opts?.wake) {
          return { name: 'pr-11', base: 'shop', status: 'ready', connection: { host: 'n1', port: 40001, user: 'pr-11' } };
        }
        return { name: 'pr-11', base: 'shop', status: fbCalls >= 3 ? 'ready' : 'paused', connection: { host: 'n1', port: 40001, user: 'pr-11' } };
      },
      getBranchDsn: async () => 'mysql://pr-11:pw11@n1:40001/',
      close: () => {},
    };
    const coreFb = makeCoreMock({ host: 'https://db.example.com:7080', token: 'dbb_tok', base: 'shop' });
    await runAction({
      core: coreFb,
      context: { payload: { pull_request: { number: 11 } } },
      clientFactory: () => fallbackClient,
      sleep: async () => {},
      now: () => 0,
    });
    assert.equal(coreFb.outputs.password, 'pw11');
  });
});
