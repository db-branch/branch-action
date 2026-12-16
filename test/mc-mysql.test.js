import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildMySQLNormalizedDdl,
  createMySQLAdapter,
  isRealMySQLLockWaitState,
  probeMySQLOnlineDdl,
  rewriteMySQLAlter,
} from '../src/migration-check/mysql.js';

function makeMockConn(responder) {
  const queries = [];
  return {
    queries,
    query: async (sql, params = []) => {
      queries.push({ sql, params });
      return responder(sql, params);
    },
    end: async () => {},
  };
}

describe('MySQL DDL normalization and ALTER rewriting', () => {
  it('builds deterministic normalized DDL from information_schema metadata', () => {
    const ddl = buildMySQLNormalizedDdl({
      tables: [
        { TABLE_SCHEMA: 'app', TABLE_NAME: 'orders', TABLE_TYPE: 'BASE TABLE', ENGINE: 'InnoDB', TABLE_COLLATION: 'utf8mb4_0900_ai_ci' },
        { TABLE_SCHEMA: 'app', TABLE_NAME: 'users', TABLE_TYPE: 'BASE TABLE', ENGINE: 'InnoDB', TABLE_COLLATION: 'utf8mb4_0900_ai_ci' },
      ],
      columns: [
        { TABLE_SCHEMA: 'app', TABLE_NAME: 'users', COLUMN_NAME: 'id', COLUMN_TYPE: 'bigint', IS_NULLABLE: 'NO', COLUMN_DEFAULT: null, EXTRA: 'auto_increment', GENERATION_EXPRESSION: '' },
        { TABLE_SCHEMA: 'app', TABLE_NAME: 'users', COLUMN_NAME: 'email', COLUMN_TYPE: 'varchar(255)', IS_NULLABLE: 'NO', COLUMN_DEFAULT: null, EXTRA: '', GENERATION_EXPRESSION: '' },
        { TABLE_SCHEMA: 'app', TABLE_NAME: 'orders', COLUMN_NAME: 'id', COLUMN_TYPE: 'bigint', IS_NULLABLE: 'NO', COLUMN_DEFAULT: null, EXTRA: 'auto_increment', GENERATION_EXPRESSION: '' },
        { TABLE_SCHEMA: 'app', TABLE_NAME: 'orders', COLUMN_NAME: 'user_id', COLUMN_TYPE: 'bigint', IS_NULLABLE: 'NO', COLUMN_DEFAULT: null, EXTRA: '', GENERATION_EXPRESSION: '' },
        { TABLE_SCHEMA: 'app', TABLE_NAME: 'orders', COLUMN_NAME: 'status', COLUMN_TYPE: 'varchar(32)', IS_NULLABLE: 'NO', COLUMN_DEFAULT: 'pending', EXTRA: '', GENERATION_EXPRESSION: '' },
      ],
      indexes: [
        { TABLE_SCHEMA: 'app', TABLE_NAME: 'users', INDEX_NAME: 'PRIMARY', NON_UNIQUE: 0, SEQ_IN_INDEX: 1, COLUMN_NAME: 'id', SUB_PART: null, INDEX_TYPE: 'BTREE' },
        { TABLE_SCHEMA: 'app', TABLE_NAME: 'users', INDEX_NAME: 'uq_email', NON_UNIQUE: 0, SEQ_IN_INDEX: 1, COLUMN_NAME: 'email', SUB_PART: null, INDEX_TYPE: 'BTREE' },
        { TABLE_SCHEMA: 'app', TABLE_NAME: 'orders', INDEX_NAME: 'PRIMARY', NON_UNIQUE: 0, SEQ_IN_INDEX: 1, COLUMN_NAME: 'id', SUB_PART: null, INDEX_TYPE: 'BTREE' },
        { TABLE_SCHEMA: 'app', TABLE_NAME: 'orders', INDEX_NAME: 'idx_user', NON_UNIQUE: 1, SEQ_IN_INDEX: 1, COLUMN_NAME: 'user_id', SUB_PART: null, INDEX_TYPE: 'BTREE' },
      ],
      foreignKeys: [
        {
          CONSTRAINT_SCHEMA: 'app',
          TABLE_NAME: 'orders',
          CONSTRAINT_NAME: 'fk_orders_user',
          COLUMN_NAME: 'user_id',
          REFERENCED_TABLE_SCHEMA: 'app',
          REFERENCED_TABLE_NAME: 'users',
          REFERENCED_COLUMN_NAME: 'id',
          DELETE_RULE: 'CASCADE',
          UPDATE_RULE: 'NO ACTION',
        },
      ],
      checks: [
        { CONSTRAINT_SCHEMA: 'app', TABLE_NAME: 'orders', CONSTRAINT_NAME: 'chk_status', CHECK_CLAUSE: "(`status` <> '')" },
      ],
      views: [
        { TABLE_SCHEMA: 'app', TABLE_NAME: 'active_orders', VIEW_DEFINITION: 'select `orders`.`id` from `orders`' },
      ],
      triggers: [],
    });

    assert.match(ddl, /CREATE TABLE `app`\.`orders`/);
    assert.match(ddl, /`status` varchar\(32\) NOT NULL DEFAULT 'pending'/);
    assert.match(ddl, /CONSTRAINT `fk_orders_user` FOREIGN KEY \(`user_id`\) REFERENCES `app`\.`users` \(`id`\) ON DELETE CASCADE ON UPDATE NO ACTION/);
    assert.match(ddl, /CONSTRAINT `chk_status` CHECK \(\(`status` <> ''\)\)/);
    assert.match(ddl, /CREATE VIEW `app`\.`active_orders`/);
    // Deterministic order: orders before users
    assert.ok(ddl.indexOf('`app`.`orders`') < ddl.indexOf('`app`.`users`'));
  });

  it('rewrites ALTER TABLE statements for INSTANT / INPLACE probing and detects explicit clauses', () => {
    assert.deepEqual(rewriteMySQLAlter('ALTER TABLE orders ADD COLUMN note VARCHAR(255)', 'ALGORITHM=INSTANT'), {
      rewritten: 'ALTER TABLE orders ADD COLUMN note VARCHAR(255), ALGORITHM=INSTANT',
      explicitMode: null,
    });
    assert.deepEqual(rewriteMySQLAlter('ALTER TABLE `orders` MODIFY COLUMN status TEXT;', 'ALGORITHM=INPLACE, LOCK=NONE'), {
      rewritten: 'ALTER TABLE `orders` MODIFY COLUMN status TEXT, ALGORITHM=INPLACE, LOCK=NONE',
      explicitMode: null,
    });
    assert.deepEqual(rewriteMySQLAlter('ALTER TABLE orders ADD COLUMN x INT, ALGORITHM=COPY', 'ALGORITHM=INSTANT'), {
      rewritten: null,
      explicitMode: 'blocking',
    });
    assert.deepEqual(rewriteMySQLAlter("ALTER TABLE orders ADD COLUMN x VARCHAR(20) DEFAULT 'LOCK=NONE' -- trailing comment", 'ALGORITHM=INSTANT'), {
      rewritten: "ALTER TABLE orders ADD COLUMN x VARCHAR(20) DEFAULT 'LOCK=NONE', ALGORITHM=INSTANT",
      explicitMode: null,
    });
    assert.deepEqual(rewriteMySQLAlter('ALTER TABLE orders ADD COLUMN x INT, ALGORITHM=DEFAULT, LOCK=NONE', 'ALGORITHM=INSTANT'), {
      rewritten: 'ALTER TABLE orders ADD COLUMN x INT, ALGORITHM=INSTANT',
      explicitMode: null,
    });
    assert.deepEqual(rewriteMySQLAlter("ALTER TABLE orders ADD COLUMN x VARCHAR(20) DEFAULT 'it\\'s' # hash comment", 'ALGORITHM=INSTANT'), {
      rewritten: "ALTER TABLE orders ADD COLUMN x VARCHAR(20) DEFAULT 'it\\'s', ALGORITHM=INSTANT",
      explicitMode: null,
    });
    assert.deepEqual(rewriteMySQLAlter('CREATE TABLE foo (id INT)', 'ALGORITHM=INSTANT'), {
      rewritten: null,
      explicitMode: null,
    });
  });
});

describe('createMySQLAdapter', () => {
  it('measures exact counts under threshold and estimated counts above threshold', async () => {
    const conn = makeMockConn((sql) => {
      if (sql.includes('information_schema.TABLES')) {
        return [[
          { TABLE_SCHEMA: 'app', TABLE_NAME: 'small_tbl', TABLE_ROWS: 120 },
          { TABLE_SCHEMA: 'app', TABLE_NAME: 'huge_tbl', TABLE_ROWS: 2500000 },
        ]];
      }
      if (sql.includes('SELECT COUNT(*) AS cnt FROM `app`.`small_tbl`')) {
        return [[{ cnt: 142 }]];
      }
      throw new Error(`Unexpected SQL: ${sql}`);
    });

    const adapter = createMySQLAdapter({
      connectionFactory: async () => conn,
      host: '127.0.0.1',
      port: 40001,
      user: 'u',
      password: 'p',
    });

    const counts = await adapter.measureRowCounts(100_000);
    assert.deepEqual(counts, [
      { schema: 'app', table: 'small_tbl', rows: 142, exact: true },
      { schema: 'app', table: 'huge_tbl', rows: 2500000, exact: false },
    ]);
    await adapter.close();
  });

  it('captures statements via performance_schema and samples metadata/data lock waits', async () => {
    let stmtCall = 0;
    const conn = makeMockConn((sql) => {
      if (sql.includes('@@performance_schema')) {
        return [[{ ps: 1, gl: 0, lo: 'FILE' }]];
      }
      if (sql.includes('setup_consumers') && sql.includes('UPDATE')) {
        return [[]];
      }
      if (sql.includes('setup_consumers') && sql.includes('SELECT')) {
        return [[{ NAME: 'events_statements_history_long', ENABLED: 'YES' }]];
      }
      if (sql.includes('performance_schema.threads')) {
        return [[{ THREAD_ID: 77 }]];
      }
      if (sql.includes('MAX(TIMER_START)')) {
        return [[{ max_timer: '9007199254740993123' }]];
      }
      if (sql.includes('performance_schema.metadata_locks')) {
        return [[{ pid: 12, durationMs: 450, state: 'Waiting for table metadata lock', objectSchema: 'app', objectName: 'orders', query: 'ALTER TABLE orders MODIFY status TEXT' }]];
      }
      if (sql.includes('performance_schema.data_lock_waits')) {
        return [[{ requestingPid: 13, blockingPid: 12 }]];
      }
      if (sql.includes('information_schema.PROCESSLIST')) {
        return [[{ ID: 12, STATE: 'Waiting for table metadata lock', TIME: 1, TIME_MS: 800, INFO: 'ALTER TABLE orders MODIFY status TEXT' }]];
      }
      if (sql.includes('events_statements_history_long')) {
        stmtCall++;
        return [[
          {
            EVENT_ID: 101,
            CURRENT_SCHEMA: 'app',
            SQL_TEXT: 'CREATE TABLE t_new (id INT PRIMARY KEY)',
            TIMER_WAIT: 5_000_000_000,
            LOCK_TIME: 0,
            ROWS_AFFECTED: 0,
          },
          {
            EVENT_ID: 102,
            CURRENT_SCHEMA: 'app',
            SQL_TEXT: 'ALTER TABLE orders MODIFY COLUMN status TEXT',
            TIMER_WAIT: 1_200_000_000_000,
            LOCK_TIME: 800_000_000_000,
            ROWS_AFFECTED: 50,
          },
        ]];
      }
      return [[]];
    });

    const adapter = createMySQLAdapter({
      connectionFactory: async () => conn,
      host: '127.0.0.1',
      port: 40001,
      user: 'u',
      password: 'p',
    });

    const captureCtx = await adapter.prepareStatementCapture();
    assert.equal(captureCtx.mode, 'performance_schema');
    assert.equal(captureCtx.baselineTimer, '9007199254740993123');
    assert.equal(captureCtx.monitorThreadId, 77);

    const sample = await adapter.sampleLockWaits();
    assert.equal(sample.maxWaitMs, 800);
    assert.equal(sample.waits.length, 3);
    assert.equal(sample.observedAlters.length, 1);

    const stmts = await adapter.collectExecutedStatements(captureCtx);
    assert.equal(stmtCall, 1);
    assert.equal(stmts.length, 2);
    assert.equal(stmts[1].durationMs, 1200);
    assert.equal(stmts[1].lockTimeMs, 800);
    assert.equal(stmts[1].rowsAffected, 50);
    await adapter.close();
  });

  it('falls back gracefully when performance_schema is OFF and MariaDB tables are missing', async () => {
    const conn = makeMockConn((sql) => {
      if (sql.includes('@@performance_schema')) {
        return [[{ ps: 0, gl: 0, lo: 'NONE' }]];
      }
      if (sql.includes('information_schema.PROCESSLIST')) {
        if (sql.includes('TIME_MS')) {
          throw new Error("Unknown column 'TIME_MS' in 'field list'");
        }
        return [[{ ID: 20, STATE: 'copy to tmp table', TIME: 2, INFO: 'ALTER TABLE orders MODIFY status TEXT' }]];
      }
      return [[]];
    });

    const adapter = createMySQLAdapter({
      connectionFactory: async () => conn,
      host: '127.0.0.1',
      port: 40001,
      user: 'u',
      password: 'p',
      isMariaDB: true,
    });

    const ctx = await adapter.prepareStatementCapture();
    assert.equal(ctx.mode, 'processlist_only');
    const sample = await adapter.sampleLockWaits();
    assert.equal(sample.observedAlters[0], 'ALTER TABLE orders MODIFY status TEXT');
    const stmts = await adapter.collectExecutedStatements(ctx, sample.observedAlters);
    assert.equal(stmts.length, 1);
    assert.equal(stmts[0].source, 'processlist');
    await adapter.close();
  });
});

describe('probeMySQLOnlineDdl', () => {
  it('classifies INSTANT, INPLACE LOCK=NONE, and table-copy/locking ALTERs on a dry-run connection', async () => {
    const executed = [];
    const dryConn = {
      query: async (sql) => {
        executed.push(sql);
        if (sql.includes('ADD COLUMN fast_col') && sql.includes('ALGORITHM=INSTANT')) {
          return [[]];
        }
        if (sql.includes('ADD INDEX idx_email') && sql.includes('ALGORITHM=INSTANT')) {
          const err = new Error('ALGORITHM=INSTANT is not supported for this operation');
          err.errno = 1845;
          throw err;
        }
        if (sql.includes('ADD INDEX idx_email') && sql.includes('ALGORITHM=INPLACE, LOCK=NONE')) {
          return [[]];
        }
        if (sql.includes('MODIFY COLUMN status TEXT') && sql.includes('ALGORITHM=')) {
          const err = new Error('ALGORITHM=INPLACE is not supported. Reason: Cannot change column type INPLACE. Try ALGORITHM=COPY.');
          err.errno = 1846;
          throw err;
        }
        return [[]];
      },
      end: async () => {},
    };

    const results = await probeMySQLOnlineDdl(dryConn, [
      { schema: 'app', sql: 'CREATE TABLE extra (id INT)' },
      { schema: 'app', sql: 'ALTER TABLE users ADD COLUMN fast_col INT' },
      { schema: 'app', sql: 'ALTER TABLE users ADD INDEX idx_email (email)' },
      { schema: 'app', sql: 'ALTER TABLE orders MODIFY COLUMN status TEXT' },
    ]);

    assert.equal(results.length, 3);
    assert.equal(results[0].online, 'instant');
    assert.equal(results[1].online, 'inplace');
    assert.equal(results[2].online, 'blocking');
    assert.match(results[2].reason, /Cannot change column type INPLACE/);
    // Must replay non-ALTER CREATE TABLE and fallback original ALTER so subsequent steps succeed
    assert.ok(executed.includes('CREATE TABLE extra (id INT)'));
    assert.ok(executed.includes('ALTER TABLE orders MODIFY COLUMN status TEXT'));
  });

  it('snapshots full schema via adapter and covers generated columns, triggers, general_log, and error paths', async () => {
    const ddl = buildMySQLNormalizedDdl({
      tables: [{ TABLE_SCHEMA: 'app', TABLE_NAME: 'items', TABLE_TYPE: 'BASE TABLE', ENGINE: 'InnoDB', TABLE_COLLATION: 'utf8mb4_unicode_ci' }],
      columns: [
        { TABLE_SCHEMA: 'app', TABLE_NAME: 'items', COLUMN_NAME: 'id', COLUMN_TYPE: 'int', IS_NULLABLE: 'NO', COLUMN_DEFAULT: null, EXTRA: 'auto_increment', GENERATION_EXPRESSION: '' },
        { TABLE_SCHEMA: 'app', TABLE_NAME: 'items', COLUMN_NAME: 'body', COLUMN_TYPE: 'text', IS_NULLABLE: 'YES', COLUMN_DEFAULT: null, EXTRA: '', GENERATION_EXPRESSION: '' },
        { TABLE_SCHEMA: 'app', TABLE_NAME: 'items', COLUMN_NAME: 'len', COLUMN_TYPE: 'int', IS_NULLABLE: 'YES', COLUMN_DEFAULT: null, EXTRA: 'VIRTUAL GENERATED', GENERATION_EXPRESSION: 'char_length(`body`)' },
        { TABLE_SCHEMA: 'app', TABLE_NAME: 'items', COLUMN_NAME: 'created_at', COLUMN_TYPE: 'timestamp', IS_NULLABLE: 'NO', COLUMN_DEFAULT: 'CURRENT_TIMESTAMP', EXTRA: 'DEFAULT_GENERATED on update CURRENT_TIMESTAMP', GENERATION_EXPRESSION: '' },
      ],
      indexes: [
        { TABLE_SCHEMA: 'app', TABLE_NAME: 'items', INDEX_NAME: 'PRIMARY', NON_UNIQUE: 0, SEQ_IN_INDEX: 1, COLUMN_NAME: 'id', SUB_PART: null, INDEX_TYPE: 'BTREE' },
        { TABLE_SCHEMA: 'app', TABLE_NAME: 'items', INDEX_NAME: 'ft_body', NON_UNIQUE: 1, SEQ_IN_INDEX: 1, COLUMN_NAME: 'body', SUB_PART: 100, INDEX_TYPE: 'FULLTEXT' },
        { TABLE_SCHEMA: 'app', TABLE_NAME: 'items', INDEX_NAME: 'h_id', NON_UNIQUE: 1, SEQ_IN_INDEX: 1, COLUMN_NAME: 'id', SUB_PART: null, INDEX_TYPE: 'HASH' },
      ],
      foreignKeys: [],
      triggers: [
        { TRIGGER_SCHEMA: 'app', TRIGGER_NAME: 'tr_items_ins', EVENT_MANIPULATION: 'INSERT', EVENT_OBJECT_TABLE: 'items', ACTION_TIMING: 'BEFORE', ACTION_STATEMENT: 'SET NEW.body = TRIM(NEW.body)' },
      ],
    });
    assert.match(ddl, /GENERATED ALWAYS AS \(char_length\(`body`\)\) VIRTUAL NULL/);
    assert.match(ddl, /DEFAULT CURRENT_TIMESTAMP on update CURRENT_TIMESTAMP/);
    assert.match(ddl, /FULLTEXT KEY `ft_body` \(`body`\(100\)\)/);
    assert.match(ddl, /KEY `h_id` \(`id`\) USING HASH/);
    assert.match(ddl, /CREATE TRIGGER `app`\.`tr_items_ins`/);

    const conn = makeMockConn((sql) => {
      if (sql.includes('CHECK_CONSTRAINTS')) throw new Error('no check table');
      if (sql.includes('information_schema.TABLES')) {
        return [[{ TABLE_SCHEMA: 'app', TABLE_NAME: 't', TABLE_TYPE: 'BASE TABLE', ENGINE: 'InnoDB', TABLE_COLLATION: 'utf8mb4_0900_ai_ci' }]];
      }
      if (sql.includes('information_schema.COLUMNS')) {
        return [[{ TABLE_SCHEMA: 'app', TABLE_NAME: 't', COLUMN_NAME: 'id', COLUMN_TYPE: 'int', IS_NULLABLE: 'NO', COLUMN_DEFAULT: null, EXTRA: '', GENERATION_EXPRESSION: '' }]];
      }
      if (sql.includes('@@performance_schema')) {
        return [[{ ps: 0, gl: 1, lo: 'TABLE' }]];
      }
      if (sql.includes('mysql.general_log')) {
        return [[{ argument: 'ALTER TABLE t ADD COLUMN x INT' }]];
      }
      return [[]];
    });

    const adapter = createMySQLAdapter({
      connectionFactory: async () => conn,
      host: '127.0.0.1',
      port: 40001,
      user: 'u',
      password: 'p',
      database: 'app',
    });
    const schema = await adapter.snapshotSchema();
    assert.match(schema, /CREATE TABLE `app`\.`t`/);
    const glCtx = await adapter.prepareStatementCapture();
    assert.equal(glCtx.mode, 'general_log');
    const stmts = await adapter.collectExecutedStatements(glCtx);
    assert.equal(stmts.length, 1);
    assert.equal(stmts[0].source, 'general_log');
    await adapter.close();

    // Also test explicit INSTANT/COPY and unknown probe error paths
    const errConn = {
      query: async (sql) => {
        if (sql.includes('USE ')) throw new Error('cannot use');
        if (sql.includes('ADD COLUMN z')) throw new Error('syntax error');
        return [[]];
      },
    };
    const probeRes = await probeMySQLOnlineDdl(errConn, [
      { schema: 'app', sql: '/* comment */ ALTER TABLE t ADD COLUMN a INT, ALGORITHM=INSTANT' },
      { schema: 'app', sql: '-- line\nALTER TABLE t ADD COLUMN b INT, ALGORITHM=COPY' },
      { schema: 'app', sql: 'ALTER TABLE t ADD COLUMN z INT' },
    ]);
    assert.equal(probeRes[0].online, 'online');
    assert.equal(probeRes[1].online, 'blocking');
    assert.equal(probeRes[2].online, 'unknown');

    // Consumer disabled & non-updatable falls back to processlist_only
    const disabledPsConn = makeMockConn((sql) => {
      if (sql.includes('@@performance_schema')) return [[{ ps: 1, gl: 0, lo: 'FILE' }]];
      if (sql.includes('UPDATE performance_schema.setup_consumers')) throw new Error('Access denied');
      if (sql.includes('setup_consumers')) return [[{ NAME: 'events_statements_history_long', ENABLED: 'NO' }]];
      return [[]];
    });
    const disabledAdapter = createMySQLAdapter({
      connectionFactory: async () => disabledPsConn,
      host: '127.0.0.1',
      port: 40001,
      user: 'u',
      password: 'p',
    });
    assert.equal((await disabledAdapter.prepareStatementCapture()).mode, 'processlist_only');
    await disabledAdapter.close();

    // SSL preferred falls back cleanly when server does not support SSL
    let sslAttempts = 0;
    const sslFallbackAdapter = createMySQLAdapter({
      connectionFactory: async (opts) => {
        sslAttempts++;
        if (opts.ssl) {
          throw new Error('Server does not support secure connection');
        }
        return makeMockConn(() => [[]]);
      },
      host: '127.0.0.1',
      port: 40001,
      user: 'u',
      password: 'p',
    });
    await sslFallbackAdapter.getConnectionForProbe();
    assert.equal(sslAttempts, 2);
    await sslFallbackAdapter.close();

    // Multi-statement SQL_TEXT splits and probes each ALTER TABLE without crashing on PS_CURRENT_THREAD_ID
    const multiExecuted = [];
    const multiRes = await probeMySQLOnlineDdl(
      {
        query: async (sql) => {
          multiExecuted.push(sql);
          return [[]];
        },
      },
      [{ schema: 'app', sql: 'ALTER TABLE a ADD COLUMN x INT; ALTER TABLE b ADD COLUMN y INT -- end' }],
    );
    assert.equal(multiRes.length, 2);
    assert.ok(multiExecuted.includes('ALTER TABLE a ADD COLUMN x INT, ALGORITHM=INSTANT'));
    assert.ok(multiExecuted.includes('ALTER TABLE b ADD COLUMN y INT, ALGORITHM=INSTANT'));

    // Syntax error echoing ALGORITHM=INSTANT must be classified unknown, not blocking
    const syntaxRes = await probeMySQLOnlineDdl(
      {
        query: async () => {
          const err = new Error("You have an error in your SQL syntax near 'BAD, ALGORITHM=INSTANT'");
          err.errno = 1064;
          throw err;
        },
      },
      [{ schema: 'app', sql: 'ALTER TABLE t ADD COLUMN c BAD' }],
    );
    assert.equal(syntaxRes[0].online, 'unknown');
  });

  it('ignores non-lock-wait states and non-migration sessions, and handles data_lock_waits without mixing 0 into maxWaitMs', async () => {
    assert.equal(isRealMySQLLockWaitState('Waiting on empty queue'), false);
    assert.equal(isRealMySQLLockWaitState('Waiting for next activation'), false);
    assert.equal(isRealMySQLLockWaitState('Waiting for handler commit'), false);
    assert.equal(isRealMySQLLockWaitState('Waiting for table metadata lock'), true);
    assert.equal(isRealMySQLLockWaitState('Waiting for table level lock'), true);
    assert.equal(isRealMySQLLockWaitState('Locked'), true);
    assert.equal(isRealMySQLLockWaitState('System lock'), true);

    const seenSqls = [];
    const conn = makeMockConn((sql, params) => {
      seenSqls.push({ sql, params });
      if (sql.includes('performance_schema.metadata_locks')) {
        return [[]];
      }
      if (sql.includes('performance_schema.data_lock_waits')) {
        if (sql.includes('information_schema.innodb_trx')) {
          throw new Error('Access denied; you need the PROCESS privilege');
        }
        return [[{ requestingPid: 13, blockingPid: 12, query: 'UPDATE orders SET status = 1' }]];
      }
      if (sql.includes('sys.innodb_lock_waits')) {
        throw new Error('SELECT command denied');
      }
      if (sql.includes('information_schema.PROCESSLIST')) {
        // Simulate event_scheduler or daemon leaking if mock ignored SQL WHERE
        return [
          { ID: 2, USER: 'event_scheduler', COMMAND: 'Daemon', STATE: 'Waiting on empty queue', TIME: 5, INFO: null },
          { ID: 9, USER: 'u', COMMAND: 'Query', STATE: 'Waiting for table metadata lock', TIME: 0, INFO: 'ALTER TABLE orders ADD COLUMN x INT' },
        ];
      }
      return [[]];
    });

    const adapter = createMySQLAdapter({
      connectionFactory: async () => conn,
      host: '127.0.0.1',
      port: 40001,
      user: 'u',
      password: 'p',
    });

    const sample = await adapter.sampleLockWaits();
    const procQuery = seenSqls.find((q) => q.sql.includes('information_schema.PROCESSLIST'));
    assert.match(procQuery.sql, /USER = \?/);
    assert.match(procQuery.sql, /COMMAND NOT IN \('Daemon', 'Sleep'\)/);
    assert.deepEqual(procQuery.params, ['u']);
    // event_scheduler's 5s 'Waiting on empty queue' is ignored; data_lock_waits without wait time has durationMs null
    assert.equal(sample.maxWaitMs, 0);
    assert.equal(sample.dataLockWaitCount, 1);
    assert.ok(sample.waits.some((w) => w.source === 'data_lock_waits' && w.durationMs === null));
    assert.ok(!sample.waits.some((w) => w.state === 'Waiting on empty queue'));
    await adapter.close();

    // sys.innodb_lock_waits fallback enforces user & pid filter and handles empty-string wait duration
    const sysSqls = [];
    const sysConn = makeMockConn((sql, params) => {
      sysSqls.push({ sql, params });
      if (sql.includes('information_schema.innodb_trx')) throw new Error('Access denied');
      if (sql.includes('sys.innodb_lock_waits')) {
        return [[{ requestingPid: 31, blockingPid: 30, durationMs: '', query: 'UPDATE orders SET a=1' }]];
      }
      return [[]];
    });
    const sysAdapter = createMySQLAdapter({
      connectionFactory: async () => sysConn,
      host: '127.0.0.1',
      port: 40001,
      user: 'u',
      password: 'p',
    });
    const sysSample = await sysAdapter.sampleLockWaits();
    const sysQ = sysSqls.find((q) => q.sql.includes('sys.innodb_lock_waits'));
    assert.match(sysQ.sql, /req\.PROCESSLIST_USER = \?/);
    assert.match(sysQ.sql, /w\.waiting_pid <> CONNECTION_ID\(\)/);
    assert.deepEqual(sysQ.params, ['u']);
    assert.equal(sysSample.maxWaitMs, 0);
    assert.equal(sysSample.waits[0].durationMs, null);
    await sysAdapter.close();
  });
});
