import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  analyzePostgresOnlineDdl,
  buildPostgresNormalizedDdl,
  createPostgresAdapter,
  normalizePgDump,
} from '../src/migration-check/postgres.js';

describe('PostgreSQL DDL normalization', () => {
  it('strips volatile pg_dump headers, restrict tokens, and session SET statements', () => {
    const raw = [
      '--',
      '-- PostgreSQL database dump',
      '--',
      '',
      '\\restrict wFQU7YFLa9h910gFHsOngDVlwYAzj9AfpmmtlyOTFNC2SjTxPqmRjlQYDMFZc1q',
      '',
      '-- Dumped from database version 18.6',
      '-- Dumped by pg_dump version 18.6',
      '',
      'SET statement_timeout = 0;',
      "SELECT pg_catalog.set_config('search_path', '', false);",
      'SET default_table_access_method = heap;',
      '',
      'CREATE TABLE public.users (',
      '    id integer NOT NULL,',
      '    email text NOT NULL',
      ');',
      '',
      '\\unrestrict wFQU7YFLa9h910gFHsOngDVlwYAzj9AfpmmtlyOTFNC2SjTxPqmRjlQYDMFZc1q',
      '',
    ].join('\n');

    const normalized = normalizePgDump(raw);
    assert.ok(!normalized.includes('\\restrict'));
    assert.ok(!normalized.includes('\\unrestrict'));
    assert.ok(!normalized.includes('Dumped from'));
    assert.ok(!normalized.includes('SET statement_timeout'));
    assert.ok(!normalized.includes('set_config'));
    assert.match(normalized, /CREATE TABLE public\.users/);
  });

  it('builds deterministic normalized DDL from pg_catalog metadata fallback', () => {
    const ddl = buildPostgresNormalizedDdl({
      enums: [{ schema: 'public', name: 'order_status', labels: ['pending', 'paid'] }],
      sequences: [{ schema: 'public', name: 'orders_id_seq', dataType: 'bigint' }],
      tables: [{ schema: 'public', name: 'orders' }],
      columns: [
        { schema: 'public', table: 'orders', name: 'id', type: 'bigint', notNull: true, defaultExpr: "nextval('orders_id_seq'::regclass)" },
        { schema: 'public', table: 'orders', name: 'status', type: 'public.order_status', notNull: true, defaultExpr: "'pending'::order_status" },
      ],
      constraints: [
        { schema: 'public', table: 'orders', name: 'orders_pkey', def: 'PRIMARY KEY (id)' },
      ],
      indexes: [
        { schema: 'public', table: 'orders', name: 'idx_orders_status', def: 'CREATE INDEX idx_orders_status ON public.orders USING btree (status)' },
      ],
      views: [
        { schema: 'public', name: 'paid_orders', def: "SELECT id FROM public.orders WHERE status = 'paid'::order_status" },
      ],
    });

    assert.match(ddl, /CREATE TYPE public\.order_status AS ENUM \('pending', 'paid'\);/);
    assert.match(ddl, /CREATE TABLE public\.orders \(/);
    assert.match(ddl, /CONSTRAINT orders_pkey PRIMARY KEY \(id\)/);
    assert.match(ddl, /CREATE INDEX idx_orders_status/);
    assert.match(ddl, /CREATE VIEW public\.paid_orders AS/);
  });
});

describe('createPostgresAdapter', () => {
  it('uses pg_dump when available and falls back to pg_catalog on pg_dump failure', async () => {
    const mockClient = {
      connect: async () => {},
      end: async () => {},
      query: async (sql) => {
        if (sql.includes('server_version_num')) {
          return { rows: [{ ver: '180006' }] };
        }
        if (sql.includes('pg_type')) return { rows: [] };
        if (sql.includes('relkind = \'S\'')) return { rows: [] };
        if (sql.includes("relkind IN ('r', 'p')") && sql.includes('reltuples')) {
          return {
            rows: [
              { schema: 'public', table: 'small_t', reltuples: 10 },
              { schema: 'public', table: 'big_t', reltuples: 500000 },
            ],
          };
        }
        if (sql.includes('SELECT COUNT(*) AS cnt FROM "public"."small_t"')) {
          return { rows: [{ cnt: '15' }] };
        }
        if (sql.includes("relkind IN ('r', 'p')")) {
          return { rows: [{ schema: 'public', name: 'users' }] };
        }
        if (sql.includes('pg_attribute')) {
          return { rows: [{ schema: 'public', table: 'users', name: 'id', type: 'integer', not_null: true, default_expr: null }] };
        }
        if (sql.includes('pg_constraint')) return { rows: [] };
        if (sql.includes('pg_index')) return { rows: [] };
        if (sql.includes("relkind = 'v'")) return { rows: [] };
        if (sql.includes('pg_stat_activity')) {
          return {
            rows: [
              {
                pid: 101,
                state: 'active',
                wait_event_type: 'Lock',
                wait_event: 'relation',
                wait_ms: 420,
                query: 'ALTER TABLE public.users ALTER COLUMN id TYPE bigint',
                locktype: 'relation',
                mode: 'AccessExclusiveLock',
                granted: false,
                relation: 'users',
              },
              {
                pid: 102,
                state: 'active',
                wait_event_type: null,
                wait_event: null,
                wait_ms: 0,
                query: 'CREATE INDEX idx_u ON public.users (id)',
                locktype: 'relation',
                mode: 'ShareLock',
                granted: true,
                relation: 'users',
              },
            ],
          };
        }
        return { rows: [] };
      },
    };

    const adapterOkDump = createPostgresAdapter({
      clientFactory: () => mockClient,
      pgDumpExec: async () => ({ stdout: '\\restrict abc\nCREATE TABLE public.users (id int);\n\\unrestrict abc\n' }),
      host: '127.0.0.1',
      port: 40009,
      user: 'u',
      password: 'p',
      database: 'postgres',
    });

    assert.equal(await adapterOkDump.snapshotSchema(), 'CREATE TABLE public.users (id int);\n');
    const counts = await adapterOkDump.measureRowCounts(100_000);
    assert.deepEqual(counts, [
      { schema: 'public', table: 'small_t', rows: 15, exact: true },
      { schema: 'public', table: 'big_t', rows: 500000, exact: false },
    ]);
    const locks = await adapterOkDump.sampleLockWaits();
    assert.equal(locks.maxWaitMs, 420);
    assert.equal(locks.waits.length, 1);
    assert.equal(locks.observedLocks.length, 1);
    assert.equal(await adapterOkDump.getServerVersionNum(), 180006);
    await adapterOkDump.close();

    const adapterFallback = createPostgresAdapter({
      clientFactory: () => mockClient,
      pgDumpExec: async () => {
        throw new Error('pg_dump: error: aborting because of server version mismatch');
      },
      host: '127.0.0.1',
      port: 40009,
      user: 'u',
      password: 'p',
      database: 'postgres',
    });
    const fallbackDdl = await adapterFallback.snapshotSchema();
    assert.match(fallbackDdl, /CREATE TABLE public\.users/);
    await adapterFallback.close();

    // Test client.connect() failure cleans up client via end()
    let endedOnFail = false;
    const failingAdapter = createPostgresAdapter({
      clientFactory: () => ({
        connect: async () => {
          throw new Error('ECONNREFUSED');
        },
        end: async () => {
          endedOnFail = true;
        },
      }),
      pgDumpExec: async () => {
        throw new Error('no pg_dump');
      },
      host: '127.0.0.1',
      port: 40009,
      user: 'u',
      password: 'p',
      database: 'postgres',
    });
    await assert.rejects(() => failingAdapter.snapshotSchema(), /ECONNREFUSED/);
    assert.equal(endedOnFail, true);
    await failingAdapter.close();
  });

  it('filters pg_stat_activity to active client/parallel backends of current_user and excludes autovacuum/background/non-Lock waits', async () => {
    const queries = [];
    const client = {
      connect: async () => {},
      end: async () => {},
      query: async (sql) => {
        queries.push(sql);
        return {
          rows: [
            // Even if mock returns a non-Lock or autovacuum row, JS filter must ignore it
            { pid: 50, backend_type: 'autovacuum worker', usename: 'postgres', state: 'active', wait_event_type: 'Lock', wait_event: 'relation', wait_ms: 9000, query: 'VACUUM', locktype: 'relation', mode: 'ShareUpdateExclusiveLock', granted: false, relation: 'users' },
            { pid: 51, backend_type: 'client backend', usename: 'u', state: 'idle', wait_event_type: 'Client', wait_event: 'ClientRead', wait_ms: 5000, query: '', locktype: null, mode: null, granted: null, relation: '' },
            { pid: 52, backend_type: 'client backend', usename: 'other_user', state: 'active', wait_event_type: 'Lock', wait_event: 'relation', wait_ms: 7000, query: 'ALTER TABLE users ADD COLUMN z INT', locktype: 'relation', mode: 'AccessExclusiveLock', granted: false, relation: 'users' },
          ],
        };
      },
    };
    const adapter = createPostgresAdapter({
      clientFactory: () => client,
      host: '127.0.0.1',
      port: 40009,
      user: 'u',
      password: 'p',
      database: 'postgres',
    });
    const sample = await adapter.sampleLockWaits();
    assert.match(queries[0], /backend_type IN \('client backend', 'parallel worker'\)/);
    assert.match(queries[0], /usename = current_user/);
    assert.match(queries[0], /state = 'active'/);
    assert.equal(sample.maxWaitMs, 0);
    assert.equal(sample.waits.length, 0);
    await adapter.close();
  });
});

describe('analyzePostgresOnlineDdl', () => {
  it('classifies safe PG 11+ ADD COLUMN, CREATE INDEX CONCURRENTLY, blocking ALTERs, and unknown operations', () => {
    const beforeDdl = [
      'CREATE TABLE public.orders (',
      '    id integer NOT NULL,',
      '    status character varying(20),',
      '    total integer',
      ');',
    ].join('\n');
    const afterDdl = [
      'CREATE TABLE public.audit_log (',
      '    id integer NOT NULL',
      ');',
      '',
      'CREATE TABLE public.orders (',
      '    id integer NOT NULL,',
      '    status character varying(100) NOT NULL,',
      "    note text DEFAULT 'none'::text,",
      '    token uuid DEFAULT gen_random_uuid(),',
      '    total bigint',
      ');',
      '',
      'CREATE INDEX idx_orders_status ON public.orders USING btree (status);',
    ].join('\n');

    const results = analyzePostgresOnlineDdl({
      beforeDdl,
      afterDdl,
      serverVersionNum: 180006,
      observedQueries: [
        'CREATE INDEX CONCURRENTLY idx_orders_fast ON public.orders (id)',
      ],
      observedLocks: [
        { relation: 'orders', mode: 'AccessExclusiveLock', query: 'ALTER TABLE public.orders ALTER COLUMN total TYPE bigint' },
      ],
    });

    const byTarget = (sub) => results.find((r) => r.target.includes(sub) || r.statement.includes(sub));
    assert.equal(byTarget('audit_log').online, 'online');
    assert.equal(byTarget('note').online, 'online');
    assert.equal(byTarget('token').online, 'blocking');
    assert.equal(byTarget('total').online, 'blocking');
    const statusOps = results.filter((r) => r.target.includes('status'));
    assert.ok(statusOps.some((r) => r.online === 'online' && r.statement.includes('TYPE')));
    assert.ok(statusOps.some((r) => r.online === 'blocking' && r.statement.includes('SET NOT NULL')));
    assert.equal(byTarget('idx_orders_status').online, 'blocking');
    assert.equal(byTarget('idx_orders_fast').online, 'online');

    // Unclassified observed lock with unknown statement must be marked unknown (never guessed safe)
    const unk = analyzePostgresOnlineDdl({
      beforeDdl: 'CREATE TABLE public.t (id integer);\n',
      afterDdl: 'CREATE TABLE public.t (id integer);\n',
      observedQueries: [
        'CREATE INDEX idx_obs ON public.t (id)',
        'ALTER TABLE public.t ALTER COLUMN id TYPE bigint',
        'ALTER TABLE public.t ALTER COLUMN id SET NOT NULL',
        'ALTER TABLE public.t ADD COLUMN c text DEFAULT \'x\'',
        'ALTER TABLE public.t ADD COLUMN d uuid DEFAULT gen_random_uuid()',
        'TRUNCATE public.t',
      ],
      observedLocks: [
        { relation: 't', mode: 'ShareLock', query: '' },
        { relation: 'other', mode: 'AccessExclusiveLock', query: 'DROP TABLE public.other' },
      ],
      serverVersionNum: 180006,
    });
    assert.ok(unk.some((r) => r.online === 'unknown'));
    assert.ok(unk.some((r) => r.statement.includes('CREATE INDEX idx_obs') && r.online === 'blocking'));
    assert.ok(unk.some((r) => r.statement.includes('ADD COLUMN c') && r.online === 'online'));
    assert.ok(unk.some((r) => r.statement.includes('ADD COLUMN d') && r.online === 'blocking'));
    assert.ok(unk.some((r) => r.statement.includes('DROP TABLE') && r.online === 'blocking'));

    // Also cover DROP TABLE, DROP COLUMN, ADD CONSTRAINT (valid & NOT VALID), and safe varchar widening
    const complexBefore = [
      'CREATE TABLE public.drop_me (id integer);',
      'CREATE TABLE public.keep_me (id integer, old_col text, code character varying(10));',
    ].join('\n');
    const complexAfter = [
      'CREATE TABLE public.keep_me (id integer, code character varying(50), extra text);',
      'ALTER TABLE ONLY public.keep_me ADD CONSTRAINT fk_keep FOREIGN KEY (id) REFERENCES public.other(id);',
      'ALTER TABLE ONLY public.keep_me ADD CONSTRAINT chk_keep CHECK (id > 0) NOT VALID;',
    ].join('\n');
    const complexRes = analyzePostgresOnlineDdl({
      beforeDdl: complexBefore,
      afterDdl: complexAfter,
      serverVersionNum: 180006,
    });
    assert.ok(complexRes.some((r) => r.statement === 'DROP TABLE public.drop_me' && r.online === 'blocking'));
    assert.ok(complexRes.some((r) => r.statement === 'ALTER TABLE public.keep_me DROP COLUMN old_col' && r.online === 'blocking'));
    assert.ok(complexRes.some((r) => r.target === 'public.keep_me.fk_keep' && r.online === 'blocking'));
    assert.ok(complexRes.some((r) => r.target === 'public.keep_me.chk_keep' && r.online === 'online'));
    assert.ok(complexRes.some((r) => r.target === 'public.keep_me.code' && r.online === 'online'));

    // Handles COLLATE "pg_catalog"."default" and ');' inside CHECK/DEFAULT strings
    const trickyBefore = [
      'CREATE TABLE public.tricky (',
      '    id integer NOT NULL,',
      '    label text COLLATE "pg_catalog"."default" DEFAULT \'a);b\' NOT NULL',
      ');',
    ].join('\n');
    const trickyAfter = [
      'CREATE TABLE public.tricky (',
      '    id integer NOT NULL,',
      '    label text COLLATE "pg_catalog"."default" DEFAULT \'a);b\' NOT NULL,',
      '    extra text COLLATE "pg_catalog"."default" DEFAULT \'ok\'',
      ');',
    ].join('\n');
    const trickyRes = analyzePostgresOnlineDdl({
      beforeDdl: trickyBefore,
      afterDdl: trickyAfter,
      serverVersionNum: 180006,
    });
    assert.equal(trickyRes.length, 1);
    assert.equal(trickyRes[0].target, 'public.tricky.extra');
    assert.equal(trickyRes[0].online, 'online');

    // Also test inline CONSTRAINT inside CREATE TABLE + escaped quote ''
    const inlineBefore = 'CREATE TABLE public.c (id integer, CONSTRAINT chk_old CHECK (id > 0));\n';
    const inlineAfter = "CREATE TABLE public.c (id integer, note text DEFAULT 'it''s ok', CONSTRAINT chk_old CHECK (id > 0), CONSTRAINT chk_new CHECK (id < 100));\n";
    const inlineRes = analyzePostgresOnlineDdl({
      beforeDdl: inlineBefore,
      afterDdl: inlineAfter,
      serverVersionNum: 180006,
    });
    assert.ok(inlineRes.some((r) => r.target === 'public.c.note' && r.online === 'online'));
    assert.ok(inlineRes.some((r) => r.target === 'public.c.chk_new' && r.online === 'blocking'));

    // Array type character varying(10)[] -> text must NOT be classified as safe widening
    const arrRes = analyzePostgresOnlineDdl({
      beforeDdl: 'CREATE TABLE public.arr (tags character varying(10)[]);\n',
      afterDdl: 'CREATE TABLE public.arr (tags text);\n',
      serverVersionNum: 180006,
    });
    assert.equal(arrRes[0].online, 'blocking');
  });
});
