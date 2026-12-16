import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import https from 'node:https';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ApiError, createClient } from '../src/client.js';

describe('DbBranchClient over HTTPS', () => {
  let tmpDir;
  let certPem;
  let keyPem;
  let server;
  let baseUrl;
  let handler;

  before(async () => {
    tmpDir = mkdtempSync(join(tmpdir(), 'dbb-action-test-'));
    const keyPath = join(tmpDir, 'key.pem');
    const certPath = join(tmpDir, 'cert.pem');
    execFileSync('openssl', [
      'req', '-x509', '-newkey', 'rsa:2048',
      '-keyout', keyPath, '-out', certPath,
      '-days', '1', '-nodes', '-subj', '/CN=127.0.0.1',
      '-addext', 'subjectAltName=IP:127.0.0.1,DNS:localhost',
    ]);
    certPem = readFileSync(certPath, 'utf8');
    keyPem = readFileSync(keyPath, 'utf8');

    server = https.createServer({ key: keyPem, cert: certPem }, (req, res) => {
      handler(req, res);
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    baseUrl = `https://127.0.0.1:${addr.port}`;
  });

  after(async () => {
    await new Promise((resolve) => server.close(resolve));
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it('rejects self-signed TLS cert by default when caCert is omitted', async () => {
    handler = (_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ name: 'pr-1', status: 'ready' }));
    };
    const client = createClient({ baseUrl, token: 'dbb_secret_token' });
    try {
      await assert.rejects(() => client.getBranch('pr-1'), /certificate|self-signed/i);
    } finally {
      client.close();
    }
  });

  it('connects with caCert and sends Bearer token', async () => {
    let authHeader = '';
    handler = (req, res) => {
      authHeader = req.headers.authorization;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ name: 'pr-1', status: 'ready' }));
    };
    const client = createClient({ baseUrl, token: 'dbb_secret_token', caCert: certPem });
    try {
      const branch = await client.getBranch('pr-1');
      assert.equal(branch.name, 'pr-1');
      assert.equal(authHeader, 'Bearer dbb_secret_token');
    } finally {
      client.close();
    }
  });

  it('connects with insecureSkipTlsVerify and warns', async () => {
    const warnings = [];
    handler = (_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ dsn: 'postgres://pr-1:pw@127.0.0.1:5432/postgres' }));
    };
    const client = createClient({
      baseUrl,
      token: 'dbb_secret_token',
      insecureSkipTlsVerify: true,
      warn: (m) => warnings.push(m),
    });
    try {
      const dsn = await client.getBranchDsn('pr-1');
      assert.equal(dsn, 'postgres://pr-1:pw@127.0.0.1:5432/postgres');
      assert.equal(warnings.length, 1);
    } finally {
      client.close();
    }
  });

  it('handles createBranch 202, 409 already_exists, and other errors', async () => {
    let bodyReceived = '';
    handler = (req, res) => {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        bodyReceived = Buffer.concat(chunks).toString('utf8');
        if (req.url === '/v1/branches' && bodyReceived.includes('existing')) {
          res.writeHead(409, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: { code: 'already_exists', message: 'branch exists' } }));
          return;
        }
        if (req.url === '/v1/branches' && bodyReceived.includes('bad-base')) {
          res.writeHead(404, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: { code: 'not_found', message: 'base not found' } }));
          return;
        }
        res.writeHead(202, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ id: 'op_123', state: 'running' }));
      });
    };

    const client = createClient({ baseUrl, token: 'dbb_tok', caCert: certPem });
    try {
      const created = await client.createBranch({ name: 'pr-1', base: 'shop', ttl: '24h', record: true });
      assert.equal(created.alreadyExists, false);
      assert.equal(created.operation.id, 'op_123');
      assert.deepEqual(JSON.parse(bodyReceived), { name: 'pr-1', base: 'shop', ttl: '24h', record: true });

      const dup = await client.createBranch({ name: 'existing', base: 'shop', ttl: '', record: false });
      assert.equal(dup.alreadyExists, true);

      await assert.rejects(
        () => client.createBranch({ name: 'pr-2', base: 'bad-base', ttl: '24h', record: false }),
        (err) => err instanceof ApiError && err.status === 404 && err.code === 'not_found' && /base not found/.test(err.message),
      );
    } finally {
      client.close();
    }
  });

  it('handles getBranch 404, resetBranch, deleteBranch 202/404, and getOperation', async () => {
    handler = (req, res) => {
      if (req.method === 'GET' && req.url === '/v1/branches/missing') {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { code: 'not_found', message: 'not found' } }));
        return;
      }
      if (req.method === 'POST' && req.url === '/v1/branches/pr-1/reset') {
        res.writeHead(202, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ id: 'op_reset', state: 'running' }));
        return;
      }
      if (req.method === 'DELETE' && req.url === '/v1/branches/pr-1') {
        res.writeHead(202, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ id: 'op_del', state: 'running' }));
        return;
      }
      if (req.method === 'DELETE' && req.url === '/v1/branches/missing') {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { code: 'not_found', message: 'not found' } }));
        return;
      }
      if (req.method === 'GET' && req.url === '/v1/operations/op_1') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ id: 'op_1', state: 'succeeded' }));
        return;
      }
      res.writeHead(500);
      res.end('unexpected');
    };

    const client = createClient({ baseUrl, token: 'dbb_tok', caCert: certPem });
    try {
      assert.equal(await client.getBranch('missing'), null);
      const resetOp = await client.resetBranch('pr-1');
      assert.equal(resetOp.id, 'op_reset');
      const delRes = await client.deleteBranch('pr-1');
      assert.equal(delRes.notFound, false);
      assert.equal(delRes.operation.id, 'op_del');
      const delMissing = await client.deleteBranch('missing');
      assert.equal(delMissing.notFound, true);
      const op = await client.getOperation('op_1');
      assert.equal(op.state, 'succeeded');
    } finally {
      client.close();
    }
  });

  it('refuses HTTP redirects and scrubs token from non-JSON error responses', async () => {
    const secretToken = 'dbb_super_secret_token_999';
    let call = 0;
    handler = (_req, res) => {
      call++;
      if (call === 1) {
        res.writeHead(302, { Location: 'https://evil.example.com/steal' });
        res.end();
        return;
      }
      if (call === 2) {
        res.writeHead(503, { 'Retry-After': '3', 'Content-Type': 'text/plain' });
        res.end(`${'x'.repeat(490)} ${secretToken}`);
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('not-json');
    };

    const client = createClient({ baseUrl, token: secretToken, caCert: certPem });
    try {
      await assert.rejects(() => client.getBranch('pr-1'), /redirect.*302/i);

      await assert.rejects(
        () => client.getBranch('pr-1'),
        (err) => {
          assert.ok(err instanceof ApiError);
          assert.equal(err.status, 503);
          assert.equal(err.retryAfterMs, 3000);
          assert.ok(
            !err.message.includes(secretToken) && !err.message.includes('dbb_super'),
            'token (including partial boundary prefix) must be scrubbed from error message',
          );
          return true;
        },
      );

      await assert.rejects(() => client.getBranch('pr-1'), /invalid json/i);
    } finally {
      client.close();
    }
  });

  it('handles request timeouts, network errors, delete errors, and invalid DSN payloads', async () => {
    handler = (req, res) => {
      if (req.url === '/v1/branches/slow') {
        return; // intentionally hang
      }
      if (req.method === 'DELETE' && req.url === '/v1/branches/in-use') {
        res.writeHead(409, { 'Retry-After': 'not-a-number', 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { code: 'in_use', message: 'forked children exist' } }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({}));
    };

    const client = createClient({ baseUrl, token: 'dbb_tok', caCert: certPem, requestTimeoutMs: 50 });
    try {
      await assert.rejects(() => client.getBranch('slow'), /timed out/i);
      await assert.rejects(() => client.getBranchDsn('pr-1'), /missing dsn/i);
      await assert.rejects(
        () => client.deleteBranch('in-use'),
        (err) => err instanceof ApiError && err.code === 'in_use' && err.retryAfterMs === null,
      );
    } finally {
      client.close();
    }

    const deadClient = createClient({ baseUrl: 'https://127.0.0.1:1', token: 'dbb_tok', caCert: certPem });
    try {
      await assert.rejects(() => deadClient.getBranch('pr-1'), /ECONNREFUSED|connect/i);
    } finally {
      deadClient.close();
    }
  });

  it('handles resumeBranch and optional wake query options on getBranch and getBranchDsn', async () => {
    const seen = [];
    handler = (req, res) => {
      seen.push(`${req.method} ${req.url}`);
      if (req.method === 'POST' && req.url === '/v1/branches/pr-1/resume') {
        res.writeHead(202, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ id: 'op_resume', state: 'running' }));
        return;
      }
      if (req.method === 'GET' && req.url === '/v1/branches/pr-1?wake=true&wake_timeout=90s') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ name: 'pr-1', status: 'ready' }));
        return;
      }
      if (req.method === 'GET' && req.url === '/v1/branches/pr-1/dsn?wake=true&wake_timeout=5m') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ dsn: 'mysql://pr-1:pw@127.0.0.1:40001/' }));
        return;
      }
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { code: 'not_found', message: 'unexpected path' } }));
    };

    const client = createClient({ baseUrl, token: 'dbb_tok', caCert: certPem });
    try {
      const op = await client.resumeBranch('pr-1');
      assert.equal(op.id, 'op_resume');
      const br = await client.getBranch('pr-1', { wake: true, wakeTimeout: '90s', wakeTimeoutMs: 90_000 });
      assert.equal(br.status, 'ready');
      const dsn = await client.getBranchDsn('pr-1', { wake: true, wakeTimeout: '10m', wakeTimeoutMs: 600_000 });
      assert.equal(dsn, 'mysql://pr-1:pw@127.0.0.1:40001/');
      assert.deepEqual(seen, [
        'POST /v1/branches/pr-1/resume',
        'GET /v1/branches/pr-1?wake=true&wake_timeout=90s',
        'GET /v1/branches/pr-1/dsn?wake=true&wake_timeout=5m',
      ]);
    } finally {
      client.close();
    }
  });
});
