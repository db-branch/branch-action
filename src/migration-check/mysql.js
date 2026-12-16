import mysql from 'mysql2/promise';

const SYSTEM_SCHEMAS = ['mysql', 'information_schema', 'performance_schema', 'sys'];

const EXPLICIT_LOCK_WAIT_STATES = new Set([
  'locked',
  'system lock',
  'waiting for table metadata lock',
  'waiting for schema metadata lock',
  'waiting for stored function metadata lock',
  'waiting for stored procedure metadata lock',
  'waiting for trigger metadata lock',
  'waiting for event metadata lock',
  'waiting for tablespace metadata lock',
  'waiting for global read lock',
  'waiting for backup lock',
  'waiting for commit lock',
  'waiting for table level lock',
  'waiting for row lock',
  'waiting for lock',
]);

/**
 * Return true only when a MySQL/MariaDB PROCESSLIST STATE represents an actual lock wait
 * (excluding daemon/queue idle states such as "Waiting on empty queue").
 */
export function isRealMySQLLockWaitState(state) {
  const s = String(state ?? '').trim().toLowerCase();
  if (!s) return false;
  if (EXPLICIT_LOCK_WAIT_STATES.has(s)) return true;
  return /^waiting for [a-z0-9_ -]+ lock$/.test(s);
}

function qId(name) {
  return `\`${String(name).replaceAll('`', '``')}\``;
}

function qStr(val) {
  return `'${String(val).replaceAll('\\', '\\\\').replaceAll("'", "''")}'`;
}

function isGeneratedExtra(extra) {
  const upper = String(extra ?? '').toUpperCase();
  return upper.includes('VIRTUAL GENERATED') || upper.includes('STORED GENERATED');
}

function formatColumnDef(col) {
  const parts = [`  ${qId(col.COLUMN_NAME)} ${col.COLUMN_TYPE}`];
  const extraStr = String(col.EXTRA ?? '');
  if (isGeneratedExtra(extraStr)) {
    const kind = extraStr.toUpperCase().includes('STORED') ? 'STORED' : 'VIRTUAL';
    parts.push(`GENERATED ALWAYS AS (${col.GENERATION_EXPRESSION ?? ''}) ${kind}`);
  }
  parts.push(col.IS_NULLABLE === 'YES' ? 'NULL' : 'NOT NULL');

  if (!isGeneratedExtra(extraStr) && col.COLUMN_DEFAULT !== null && col.COLUMN_DEFAULT !== undefined) {
    const isExprDefault =
      /\bDEFAULT_GENERATED\b/i.test(extraStr) ||
      /^(CURRENT_TIMESTAMP|NULL|b'[01]+')(\(\d*\))?$/i.test(String(col.COLUMN_DEFAULT));
    const defVal = isExprDefault ? String(col.COLUMN_DEFAULT) : qStr(col.COLUMN_DEFAULT);
    parts.push(`DEFAULT ${defVal}`);
  }

  const cleanedExtra = extraStr
    .replace(/\bDEFAULT_GENERATED\b/gi, '')
    .replace(/\b(VIRTUAL|STORED) GENERATED\b/gi, '')
    .trim();
  if (cleanedExtra) {
    parts.push(cleanedExtra);
  }
  return parts.join(' ');
}

function groupBy(rows, keyFn) {
  const map = new Map();
  for (const row of rows) {
    const key = keyFn(row);
    let list = map.get(key);
    if (!list) {
      list = [];
      map.set(key, list);
    }
    list.push(row);
  }
  return map;
}

/**
 * Build deterministic, normalized DDL text from information_schema metadata.
 */
export function buildMySQLNormalizedDdl({
  tables = [],
  columns = [],
  indexes = [],
  foreignKeys = [],
  checks = [],
  views = [],
  triggers = [],
}) {
  const tableKey = (s, t) => `${s}\0${t}`;
  const colsByTable = groupBy(columns, (r) => tableKey(r.TABLE_SCHEMA, r.TABLE_NAME));
  const idxByTable = groupBy(indexes, (r) => tableKey(r.TABLE_SCHEMA, r.TABLE_NAME));
  const fkByTable = groupBy(foreignKeys, (r) => tableKey(r.CONSTRAINT_SCHEMA, r.TABLE_NAME));
  const chkByTable = groupBy(checks, (r) => tableKey(r.CONSTRAINT_SCHEMA, r.TABLE_NAME));

  const sortedTables = [...tables]
    .filter((t) => t.TABLE_TYPE === 'BASE TABLE')
    .sort((a, b) => tableKey(a.TABLE_SCHEMA, a.TABLE_NAME).localeCompare(tableKey(b.TABLE_SCHEMA, b.TABLE_NAME)));

  const blocks = [];
  for (const tbl of sortedTables) {
    const key = tableKey(tbl.TABLE_SCHEMA, tbl.TABLE_NAME);
    const lines = [];

    for (const col of colsByTable.get(key) ?? []) {
      lines.push(formatColumnDef(col));
    }

    const idxGroups = groupBy(idxByTable.get(key) ?? [], (r) => r.INDEX_NAME);
    const sortedIdxNames = [...idxGroups.keys()].sort((a, b) => {
      if (a === 'PRIMARY') return -1;
      if (b === 'PRIMARY') return 1;
      return a.localeCompare(b);
    });

    for (const idxName of sortedIdxNames) {
      const cols = [...idxGroups.get(idxName)].sort((a, b) => Number(a.SEQ_IN_INDEX) - Number(b.SEQ_IN_INDEX));
      const colList = cols
        .map((c) => (c.SUB_PART ? `${qId(c.COLUMN_NAME)}(${c.SUB_PART})` : qId(c.COLUMN_NAME)))
        .join(', ');
      const idxType = String(cols[0]?.INDEX_TYPE ?? 'BTREE').toUpperCase();
      if (idxName === 'PRIMARY') {
        lines.push(`  PRIMARY KEY (${colList})`);
      } else if (Number(cols[0]?.NON_UNIQUE) === 0) {
        lines.push(`  UNIQUE KEY ${qId(idxName)} (${colList})`);
      } else if (idxType === 'FULLTEXT' || idxType === 'SPATIAL') {
        lines.push(`  ${idxType} KEY ${qId(idxName)} (${colList})`);
      } else {
        const usingClause = idxType !== 'BTREE' ? ` USING ${idxType}` : '';
        lines.push(`  KEY ${qId(idxName)} (${colList})${usingClause}`);
      }
    }

    const fkGroups = groupBy(fkByTable.get(key) ?? [], (r) => r.CONSTRAINT_NAME);
    for (const fkName of [...fkGroups.keys()].sort()) {
      const fks = [...fkGroups.get(fkName)].sort((a, b) => Number(a.ORDINAL_POSITION ?? 0) - Number(b.ORDINAL_POSITION ?? 0));
      const first = fks[0];
      const localCols = fks.map((r) => qId(r.COLUMN_NAME)).join(', ');
      const refCols = fks.map((r) => qId(r.REFERENCED_COLUMN_NAME)).join(', ');
      lines.push(
        `  CONSTRAINT ${qId(fkName)} FOREIGN KEY (${localCols}) REFERENCES ${qId(first.REFERENCED_TABLE_SCHEMA)}.${qId(first.REFERENCED_TABLE_NAME)} (${refCols}) ON DELETE ${first.DELETE_RULE} ON UPDATE ${first.UPDATE_RULE}`,
      );
    }

    const tableChecks = [...(chkByTable.get(key) ?? [])].sort((a, b) =>
      String(a.CONSTRAINT_NAME).localeCompare(String(b.CONSTRAINT_NAME)),
    );
    for (const chk of tableChecks) {
      lines.push(`  CONSTRAINT ${qId(chk.CONSTRAINT_NAME)} CHECK (${chk.CHECK_CLAUSE})`);
    }

    const enginePart = tbl.ENGINE ? ` ENGINE=${tbl.ENGINE}` : '';
    const collPart = tbl.TABLE_COLLATION ? ` COLLATE=${tbl.TABLE_COLLATION}` : '';
    blocks.push(`CREATE TABLE ${qId(tbl.TABLE_SCHEMA)}.${qId(tbl.TABLE_NAME)} (\n${lines.join(',\n')}\n)${enginePart}${collPart};`);
  }

  const sortedViews = [...views].sort((a, b) =>
    tableKey(a.TABLE_SCHEMA, a.TABLE_NAME).localeCompare(tableKey(b.TABLE_SCHEMA, b.TABLE_NAME)),
  );
  for (const v of sortedViews) {
    blocks.push(`CREATE VIEW ${qId(v.TABLE_SCHEMA)}.${qId(v.TABLE_NAME)} AS ${String(v.VIEW_DEFINITION ?? '').trim()};`);
  }

  const sortedTriggers = [...triggers].sort((a, b) =>
    tableKey(a.TRIGGER_SCHEMA, a.TRIGGER_NAME).localeCompare(tableKey(b.TRIGGER_SCHEMA, b.TRIGGER_NAME)),
  );
  for (const tr of sortedTriggers) {
    blocks.push(
      `CREATE TRIGGER ${qId(tr.TRIGGER_SCHEMA)}.${qId(tr.TRIGGER_NAME)} ${tr.ACTION_TIMING} ${tr.EVENT_MANIPULATION} ON ${qId(tr.EVENT_OBJECT_TABLE)} FOR EACH ROW ${String(tr.ACTION_STATEMENT ?? '').trim()};`,
    );
  }

  return blocks.join('\n\n') + (blocks.length > 0 ? '\n' : '');
}

/**
 * Strip SQL comments outside quotes and split multi-statement SQL by semicolons.
 */
export function splitAndCleanSql(sql) {
  const src = String(sql ?? '');
  const stmts = [];
  let buf = '';
  let quote = null;

  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    const next = src[i + 1];

    if (quote) {
      buf += ch;
      if (ch === '\\' && quote !== '`' && i + 1 < src.length) {
        buf += src[++i];
      } else if (ch === quote) {
        if (src[i + 1] === quote) {
          buf += src[++i];
        } else {
          quote = null;
        }
      }
      continue;
    }

    if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch;
      buf += ch;
      continue;
    }

    if (ch === '-' && next === '-') {
      while (i < src.length && src[i] !== '\n') i++;
      buf += '\n';
      continue;
    }
    if (ch === '#') {
      while (i < src.length && src[i] !== '\n') i++;
      buf += '\n';
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < src.length && !(src[i] === '*' && src[i + 1] === '/')) i++;
      i++;
      buf += ' ';
      continue;
    }

    if (ch === ';') {
      const trimmed = buf.trim();
      if (trimmed) stmts.push(trimmed);
      buf = '';
      continue;
    }

    buf += ch;
  }

  const tail = buf.trim();
  if (tail) stmts.push(tail);
  return stmts;
}

function stripQuotedText(sql) {
  let out = '';
  let quote = null;
  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i];
    if (quote) {
      if (ch === '\\' && quote !== '`' && i + 1 < sql.length) {
        i++;
      } else if (ch === quote) {
        if (sql[i + 1] === quote) i++;
        else quote = null;
      }
      out += ' ';
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch;
      out += ' ';
      continue;
    }
    out += ch;
  }
  return out;
}

export function isAlterTableSql(sql) {
  const parts = splitAndCleanSql(sql);
  return parts.some((p) => /^ALTER\s+(?:IGNORE\s+)?TABLE\b/i.test(p));
}

/**
 * Rewrite a single clean ALTER TABLE statement to append an ALGORITHM / LOCK probe clause.
 * Returns { rewritten: string | null, explicitMode: 'blocking' | 'online' | null }.
 */
export function rewriteMySQLAlter(sql, clause) {
  const cleanedParts = splitAndCleanSql(sql);
  const trimmed = cleanedParts[0] ?? '';
  if (!/^ALTER\s+(?:IGNORE\s+)?TABLE\b/i.test(trimmed)) {
    return { rewritten: null, explicitMode: null };
  }

  // Match ALGORITHM=/LOCK= only outside quoted strings/identifiers.
  const unquoted = stripQuotedText(trimmed);
  const algoRe = /\bALGORITHM\s*=\s*(COPY|INPLACE|INSTANT|DEFAULT)\b/gi;
  const lockRe = /\bLOCK\s*=\s*(NONE|SHARED|EXCLUSIVE|DEFAULT)\b/gi;
  const algoMatches = [...unquoted.matchAll(algoRe)];
  const lockMatches = [...unquoted.matchAll(lockRe)];

  const algo = algoMatches.at(-1)?.[1]?.toUpperCase() ?? null;
  const lock = lockMatches.at(-1)?.[1]?.toUpperCase() ?? null;

  if (algo === 'COPY' || lock === 'EXCLUSIVE' || lock === 'SHARED') {
    return { rewritten: null, explicitMode: 'blocking' };
  }
  if ((algo === 'INSTANT' || algo === 'INPLACE') && (!lock || lock === 'NONE')) {
    return { rewritten: null, explicitMode: 'online' };
  }

  // Strip DEFAULT clauses or redundant LOCK=NONE so probe clause appends cleanly.
  let baseSql = trimmed;
  if (algo === 'DEFAULT' || lock === 'DEFAULT' || lock === 'NONE') {
    const stripDefaultInUnquoted = (orig) => {
      let res = '';
      let q = null;
      let i = 0;
      while (i < orig.length) {
        const ch = orig[i];
        if (q) {
          res += ch;
          if (ch === '\\' && q !== '`' && i + 1 < orig.length) res += orig[++i];
          else if (ch === q) {
            if (orig[i + 1] === q) res += orig[++i];
            else q = null;
          }
          i++;
          continue;
        }
        if (ch === "'" || ch === '"' || ch === '`') {
          q = ch;
          res += ch;
          i++;
          continue;
        }
        const slice = orig.slice(i);
        const dm = /^(?:,\s*)?\b(?:ALGORITHM|LOCK)\s*=\s*(?:DEFAULT|NONE)\b\s*,?/i.exec(slice);
        if (dm) {
          const full = dm[0];
          if (full.startsWith(',') && full.endsWith(',')) res += ',';
          i += full.length;
          continue;
        }
        res += ch;
        i++;
      }
      return res.replace(/,\s*$/, '').trim();
    };
    baseSql = stripDefaultInUnquoted(trimmed);
  }

  return { rewritten: `${baseSql}, ${clause}`, explicitMode: null };
}

function isAlterUnsupportedError(err) {
  const errno = Number(err?.errno ?? 0);
  // 1064 is ER_PARSE_ERROR whose message often echoes ", ALGORITHM=INSTANT".
  if (errno === 1064) {
    return false;
  }
  // 1845: ER_ALTER_OPERATION_NOT_SUPPORTED
  // 1846: ER_ALTER_OPERATION_NOT_SUPPORTED_REASON
  // 4024: ER_ALTER_OPERATION_NOT_SUPPORTED_REASON_COPY / MariaDB equivalents
  if (errno === 1845 || errno === 1846 || errno === 4024) {
    return true;
  }
  const msg = String(err?.message ?? '');
  return /(?:ALGORITHM|LOCK)\s*=\s*\w+\s+is not supported|not supported.*Try (?:ALGORITHM|LOCK)=/i.test(msg);
}

async function probeSingleAlter(conn, sql, stmtMeta) {
  const instantAttempt = rewriteMySQLAlter(sql, 'ALGORITHM=INSTANT');
  if (instantAttempt.explicitMode) {
    try {
      await conn.query(sql);
      return {
        ...stmtMeta,
        sql,
        online: instantAttempt.explicitMode,
        method: instantAttempt.explicitMode === 'online' ? 'explicit-online' : 'explicit-blocking',
        reason: instantAttempt.explicitMode === 'blocking' ? 'Explicit ALGORITHM=COPY or LOCK=SHARED/EXCLUSIVE' : '',
      };
    } catch (err) {
      return {
        ...stmtMeta,
        sql,
        online: isAlterUnsupportedError(err) ? 'blocking' : 'unknown',
        method: 'explicit',
        reason: err instanceof Error ? err.message : String(err),
      };
    }
  }

  let classified = null;
  let needsOriginalExec = false;

  try {
    await conn.query(instantAttempt.rewritten);
    classified = { ...stmtMeta, sql, online: 'instant', method: 'ALGORITHM=INSTANT', reason: '' };
  } catch (instantErr) {
    if (!isAlterUnsupportedError(instantErr)) {
      classified = {
        ...stmtMeta,
        sql,
        online: 'unknown',
        method: 'probe-error',
        reason: instantErr instanceof Error ? instantErr.message : String(instantErr),
      };
      needsOriginalExec = true;
    } else {
      const inplaceAttempt = rewriteMySQLAlter(sql, 'ALGORITHM=INPLACE, LOCK=NONE');
      try {
        await conn.query(inplaceAttempt.rewritten);
        classified = { ...stmtMeta, sql, online: 'inplace', method: 'ALGORITHM=INPLACE, LOCK=NONE', reason: '' };
      } catch (inplaceErr) {
        if (isAlterUnsupportedError(inplaceErr)) {
          classified = {
            ...stmtMeta,
            sql,
            online: 'blocking',
            method: 'table-copy-or-lock',
            reason: inplaceErr instanceof Error ? inplaceErr.message : String(inplaceErr),
          };
        } else {
          classified = {
            ...stmtMeta,
            sql,
            online: 'unknown',
            method: 'probe-error',
            reason: inplaceErr instanceof Error ? inplaceErr.message : String(inplaceErr),
          };
        }
        needsOriginalExec = true;
      }
    }
  }

  if (needsOriginalExec) {
    try {
      await conn.query(sql);
    } catch {
      // Ignore replay fallback failure.
    }
  }
  return classified;
}

/**
 * Replay captured statements sequentially on a dry-run connection and probe
 * each ALTER TABLE with ALGORITHM=INSTANT then ALGORITHM=INPLACE, LOCK=NONE.
 */
export async function probeMySQLOnlineDdl(conn, statements) {
  const results = [];
  let activeSchema = '';

  for (const stmt of statements) {
    const parts = splitAndCleanSql(stmt.sql);
    for (const part of parts) {
      if (stmt.schema && stmt.schema !== activeSchema && !/^(CREATE\s+(DATABASE|SCHEMA)|USE)\b/i.test(part)) {
        try {
          await conn.query(`USE ${qId(stmt.schema)}`);
          activeSchema = stmt.schema;
        } catch {
          // Best-effort schema switch; query itself may use qualified names.
        }
      }

      if (!/^ALTER\s+(?:IGNORE\s+)?TABLE\b/i.test(part)) {
        try {
          await conn.query(part);
        } catch {
          // Non-ALTER replay errors shouldn't abort probing.
        }
        continue;
      }

      results.push(await probeSingleAlter(conn, part, stmt));
    }
  }

  return results;
}

function schemaFilter(column, database) {
  if (database) {
    return { clause: `${column} = ?`, params: [database] };
  }
  const placeholders = SYSTEM_SCHEMAS.map(() => '?').join(', ');
  return { clause: `${column} NOT IN (${placeholders})`, params: [...SYSTEM_SCHEMAS] };
}

/**
 * Create a MySQL / MariaDB inspection adapter using a dedicated monitoring connection.
 */
export function createMySQLAdapter({
  host,
  port,
  user,
  password,
  database = '',
  isMariaDB = false,
  connectionFactory = (opts) => mysql.createConnection(opts),
}) {
  let connPromise = null;
  let canPerfMetadataLocks = true;
  let canPerfDataLockWaits = !isMariaDB;
  let canInnodbTrxWait = !isMariaDB;
  let canSysLockWaits = !isMariaDB;
  let canProcesslistTimeMs = isMariaDB;
  const observedAlters = new Set();

  async function getConn() {
    if (!connPromise) {
      const baseOpts = {
        host,
        port: Number(port),
        user,
        password,
        ...(database ? { database } : {}),
        multipleStatements: true,
        supportBigNumbers: true,
        bigNumberStrings: false,
      };
      connPromise = connectionFactory({ ...baseOpts, ssl: { rejectUnauthorized: false } })
        .catch(async (err) => {
          const msg = String(err?.message ?? '');
          if (/does not support secure connection|HANDSHAKE_NO_SSL_SUPPORT|ER_NOT_SUPPORTED_AUTH_MODE/i.test(msg)) {
            return connectionFactory(baseOpts);
          }
          throw err;
        })
        .catch((err) => {
          connPromise = null;
          throw err;
        });
    }
    return connPromise;
  }

  async function querySafe(sql, params = []) {
    const conn = await getConn();
    const [rows] = await conn.query(sql, params);
    return rows;
  }

  return {
    engine: isMariaDB ? 'mariadb' : 'mysql',

    async getConnectionForProbe() {
      return getConn();
    },

    async snapshotSchema() {
      const tblFilter = schemaFilter('TABLE_SCHEMA', database);
      const colFilter = schemaFilter('TABLE_SCHEMA', database);
      const idxFilter = schemaFilter('TABLE_SCHEMA', database);
      const fkFilter = schemaFilter('kcu.CONSTRAINT_SCHEMA', database);
      const viewFilter = schemaFilter('TABLE_SCHEMA', database);
      const trgFilter = schemaFilter('TRIGGER_SCHEMA', database);

      const tables = await querySafe(
        `SELECT TABLE_SCHEMA, TABLE_NAME, TABLE_TYPE, ENGINE, TABLE_COLLATION
         FROM information_schema.TABLES
         WHERE ${tblFilter.clause}
         ORDER BY TABLE_SCHEMA, TABLE_NAME`,
        tblFilter.params,
      );

      const columns = await querySafe(
        `SELECT TABLE_SCHEMA, TABLE_NAME, COLUMN_NAME, COLUMN_TYPE, IS_NULLABLE,
                COLUMN_DEFAULT, EXTRA, GENERATION_EXPRESSION, ORDINAL_POSITION
         FROM information_schema.COLUMNS
         WHERE ${colFilter.clause}
         ORDER BY TABLE_SCHEMA, TABLE_NAME, ORDINAL_POSITION`,
        colFilter.params,
      );

      const indexes = await querySafe(
        `SELECT TABLE_SCHEMA, TABLE_NAME, NON_UNIQUE, INDEX_NAME, SEQ_IN_INDEX,
                COLUMN_NAME, SUB_PART, INDEX_TYPE
         FROM information_schema.STATISTICS
         WHERE ${idxFilter.clause}
         ORDER BY TABLE_SCHEMA, TABLE_NAME, INDEX_NAME, SEQ_IN_INDEX`,
        idxFilter.params,
      );

      const foreignKeys = await querySafe(
        `SELECT kcu.CONSTRAINT_SCHEMA, kcu.TABLE_NAME, kcu.CONSTRAINT_NAME,
                kcu.COLUMN_NAME, kcu.REFERENCED_TABLE_SCHEMA, kcu.REFERENCED_TABLE_NAME,
                kcu.REFERENCED_COLUMN_NAME, kcu.ORDINAL_POSITION,
                rc.UPDATE_RULE, rc.DELETE_RULE
         FROM information_schema.KEY_COLUMN_USAGE kcu
         JOIN information_schema.REFERENTIAL_CONSTRAINTS rc
           ON rc.CONSTRAINT_SCHEMA = kcu.CONSTRAINT_SCHEMA
          AND rc.CONSTRAINT_NAME = kcu.CONSTRAINT_NAME
         WHERE ${fkFilter.clause}
           AND kcu.REFERENCED_TABLE_NAME IS NOT NULL
         ORDER BY kcu.CONSTRAINT_SCHEMA, kcu.TABLE_NAME, kcu.CONSTRAINT_NAME, kcu.ORDINAL_POSITION`,
        fkFilter.params,
      );

      let checks = [];
      try {
        const chkFilter = schemaFilter('tc.CONSTRAINT_SCHEMA', database);
        checks = await querySafe(
          `SELECT tc.CONSTRAINT_SCHEMA, tc.TABLE_NAME, tc.CONSTRAINT_NAME, cc.CHECK_CLAUSE
           FROM information_schema.TABLE_CONSTRAINTS tc
           JOIN information_schema.CHECK_CONSTRAINTS cc
             ON cc.CONSTRAINT_SCHEMA = tc.CONSTRAINT_SCHEMA
            AND cc.CONSTRAINT_NAME = tc.CONSTRAINT_NAME
           WHERE tc.CONSTRAINT_TYPE = 'CHECK'
             AND ${chkFilter.clause}
           ORDER BY tc.CONSTRAINT_SCHEMA, tc.TABLE_NAME, tc.CONSTRAINT_NAME`,
          chkFilter.params,
        );
      } catch {
        checks = [];
      }

      const views = await querySafe(
        `SELECT TABLE_SCHEMA, TABLE_NAME, VIEW_DEFINITION
         FROM information_schema.VIEWS
         WHERE ${viewFilter.clause}
         ORDER BY TABLE_SCHEMA, TABLE_NAME`,
        viewFilter.params,
      );

      const triggers = await querySafe(
        `SELECT TRIGGER_SCHEMA, TRIGGER_NAME, EVENT_MANIPULATION, EVENT_OBJECT_TABLE,
                ACTION_TIMING, ACTION_STATEMENT
         FROM information_schema.TRIGGERS
         WHERE ${trgFilter.clause}
         ORDER BY TRIGGER_SCHEMA, TRIGGER_NAME`,
        trgFilter.params,
      );

      return buildMySQLNormalizedDdl({
        tables,
        columns,
        indexes,
        foreignKeys,
        checks,
        views,
        triggers,
      });
    },

    async measureRowCounts(threshold) {
      const tblFilter = schemaFilter('TABLE_SCHEMA', database);
      const tables = await querySafe(
        `SELECT TABLE_SCHEMA, TABLE_NAME, TABLE_ROWS
         FROM information_schema.TABLES
         WHERE TABLE_TYPE = 'BASE TABLE'
           AND ${tblFilter.clause}
         ORDER BY TABLE_SCHEMA, TABLE_NAME`,
        tblFilter.params,
      );

      const results = [];
      for (const tbl of tables) {
        const est = Number(tbl.TABLE_ROWS ?? 0);
        if (est <= threshold) {
          const rows = await querySafe(
            `SELECT COUNT(*) AS cnt FROM ${qId(tbl.TABLE_SCHEMA)}.${qId(tbl.TABLE_NAME)}`,
          );
          results.push({
            schema: tbl.TABLE_SCHEMA,
            table: tbl.TABLE_NAME,
            rows: Number(rows[0]?.cnt ?? 0),
            exact: true,
          });
        } else {
          results.push({
            schema: tbl.TABLE_SCHEMA,
            table: tbl.TABLE_NAME,
            rows: est,
            exact: false,
          });
        }
      }
      return results;
    },

    async prepareStatementCapture() {
      const [vars] = await querySafe(
        'SELECT @@performance_schema AS ps, @@general_log AS gl, @@log_output AS lo, NOW(6) AS startedAt',
      );
      const psOn = Number(vars?.ps ?? 0) === 1;
      const glOn = Number(vars?.gl ?? 0) === 1 && String(vars?.lo ?? '').toUpperCase().includes('TABLE');

      if (psOn) {
        try {
          await querySafe(
            `UPDATE performance_schema.setup_consumers
             SET ENABLED = 'YES'
             WHERE NAME IN ('events_statements_current', 'events_statements_history', 'events_statements_history_long')`,
          );
        } catch {
          // Best effort if setup_consumers is read-only.
        }

        let enabledTable = null;
        try {
          const consumers = await querySafe(
            `SELECT NAME, ENABLED
             FROM performance_schema.setup_consumers
             WHERE NAME IN ('events_statements_history_long', 'events_statements_history')`,
          );
          const enabledSet = new Set(
            consumers.filter((c) => String(c.ENABLED).toUpperCase() === 'YES').map((c) => c.NAME),
          );
          if (enabledSet.has('events_statements_history_long')) {
            enabledTable = 'events_statements_history_long';
          } else if (enabledSet.has('events_statements_history')) {
            enabledTable = 'events_statements_history';
          }
        } catch {
          enabledTable = null;
        }

        if (enabledTable) {
          try {
            const [threadRow] = await querySafe(
              'SELECT THREAD_ID FROM performance_schema.threads WHERE PROCESSLIST_ID = CONNECTION_ID()',
            );
            const [maxRow] = await querySafe(
              `SELECT CAST(COALESCE(MAX(TIMER_START), 0) AS CHAR) AS max_timer FROM performance_schema.${enabledTable}`,
            );
            return {
              mode: 'performance_schema',
              table: enabledTable,
              baselineTimer: String(maxRow?.max_timer ?? '0'),
              monitorThreadId: threadRow?.THREAD_ID !== undefined ? Number(threadRow.THREAD_ID) : null,
            };
          } catch {
            // Fall through if history table is unreadable.
          }
        }
      }

      if (glOn) {
        return { mode: 'general_log', startedAt: vars.startedAt };
      }

      return { mode: 'processlist_only' };
    },

    async sampleLockWaits() {
      const waits = [];
      let maxWaitMs = 0;
      let dataLockWaitCount = 0;

      if (canPerfMetadataLocks) {
        try {
          const rows = await querySafe(
            `SELECT t.PROCESSLIST_ID AS pid,
                    COALESCE(t.PROCESSLIST_TIME, 0) * 1000 AS durationMs,
                    ml.LOCK_STATUS AS state,
                    ml.OBJECT_SCHEMA AS objectSchema,
                    ml.OBJECT_NAME AS objectName,
                    LEFT(COALESCE(t.PROCESSLIST_INFO, ''), 500) AS query
             FROM performance_schema.metadata_locks ml
             JOIN performance_schema.threads t ON t.THREAD_ID = ml.OWNER_THREAD_ID
             WHERE ml.LOCK_STATUS = 'PENDING'
               AND t.TYPE = 'FOREGROUND'
               AND t.PROCESSLIST_USER = ?
               AND t.PROCESSLIST_ID <> CONNECTION_ID()`,
            [user],
          );
          for (const r of rows) {
            const ms = Number(r.durationMs ?? 0);
            if (Number.isFinite(ms) && ms > maxWaitMs) maxWaitMs = ms;
            waits.push({
              source: 'metadata_locks',
              pid: r.pid,
              durationMs: Number.isFinite(ms) ? ms : null,
              relation: r.objectName ? `${r.objectSchema}.${r.objectName}` : '',
              state: r.state || 'PENDING',
              query: r.query || '',
            });
          }
        } catch {
          canPerfMetadataLocks = false;
        }
      }

      if (canPerfDataLockWaits) {
        let dlwRows = [];
        let gotWaitDuration = false;

        if (canInnodbTrxWait) {
          try {
            dlwRows = await querySafe(
              `SELECT req.PROCESSLIST_ID AS requestingPid,
                      blk.PROCESSLIST_ID AS blockingPid,
                      TIMESTAMPDIFF(MICROSECOND, trx.trx_wait_started, NOW(6)) / 1000.0 AS durationMs,
                      LEFT(COALESCE(req.PROCESSLIST_INFO, ''), 500) AS query
               FROM performance_schema.data_lock_waits dlw
               JOIN performance_schema.threads req ON req.THREAD_ID = dlw.REQUESTING_THREAD_ID
               LEFT JOIN performance_schema.threads blk ON blk.THREAD_ID = dlw.BLOCKING_THREAD_ID
               LEFT JOIN information_schema.innodb_trx trx ON trx.trx_mysql_thread_id = req.PROCESSLIST_ID
               WHERE req.PROCESSLIST_USER = ?
                 AND req.PROCESSLIST_ID <> CONNECTION_ID()`,
              [user],
            );
            gotWaitDuration = true;
          } catch {
            canInnodbTrxWait = false;
          }
        }

        if (!gotWaitDuration && canSysLockWaits) {
          try {
            dlwRows = await querySafe(
              `SELECT w.waiting_pid AS requestingPid,
                      w.blocking_pid AS blockingPid,
                      TIME_TO_SEC(w.wait_age) * 1000 AS durationMs,
                      LEFT(COALESCE(w.waiting_query, ''), 500) AS query
               FROM sys.innodb_lock_waits w
               JOIN performance_schema.threads req ON req.PROCESSLIST_ID = w.waiting_pid
               WHERE req.PROCESSLIST_USER = ?
                 AND w.waiting_pid <> CONNECTION_ID()`,
              [user],
            );
            gotWaitDuration = true;
          } catch {
            canSysLockWaits = false;
          }
        }

        if (!gotWaitDuration) {
          try {
            dlwRows = await querySafe(
              `SELECT req.PROCESSLIST_ID AS requestingPid,
                      blk.PROCESSLIST_ID AS blockingPid,
                      LEFT(COALESCE(req.PROCESSLIST_INFO, ''), 500) AS query
               FROM performance_schema.data_lock_waits dlw
               JOIN performance_schema.threads req ON req.THREAD_ID = dlw.REQUESTING_THREAD_ID
               LEFT JOIN performance_schema.threads blk ON blk.THREAD_ID = dlw.BLOCKING_THREAD_ID
               WHERE req.PROCESSLIST_USER = ?
                 AND req.PROCESSLIST_ID <> CONNECTION_ID()`,
              [user],
            );
          } catch {
            canPerfDataLockWaits = false;
            dlwRows = [];
          }
        }

        for (const r of dlwRows) {
          dataLockWaitCount++;
          const rawMs = r.durationMs;
          const ms =
            rawMs !== undefined && rawMs !== null && rawMs !== '' && Number.isFinite(Number(rawMs))
              ? Math.max(0, Number(rawMs))
              : null;
          if (ms !== null && ms > maxWaitMs) {
            maxWaitMs = ms;
          }
          waits.push({
            source: 'data_lock_waits',
            pid: r.requestingPid,
            blockingPid: r.blockingPid,
            durationMs: ms,
            relation: '',
            state: 'data_lock_wait',
            query: r.query || '',
          });
        }
      }

      try {
        let procRows;
        const baseSelect = canProcesslistTimeMs
          ? 'SELECT ID, USER, COMMAND, STATE, TIME, TIME_MS, INFO'
          : 'SELECT ID, USER, COMMAND, STATE, TIME, INFO';
        const whereClause = `FROM information_schema.PROCESSLIST
             WHERE ID <> CONNECTION_ID()
               AND USER = ?
               AND COMMAND NOT IN ('Daemon', 'Sleep')`;
        if (canProcesslistTimeMs) {
          try {
            procRows = await querySafe(`${baseSelect} ${whereClause}`, [user]);
          } catch {
            canProcesslistTimeMs = false;
            procRows = await querySafe(
              `SELECT ID, USER, COMMAND, STATE, TIME, INFO ${whereClause}`,
              [user],
            );
          }
        } else {
          procRows = await querySafe(`${baseSelect} ${whereClause}`, [user]);
        }

        for (const r of procRows) {
          if (r.USER && r.USER !== user) continue;
          const cmd = String(r.COMMAND ?? '');
          if (cmd === 'Daemon' || cmd === 'Sleep') continue;

          const state = String(r.STATE ?? '');
          const info = String(r.INFO ?? '').trim();
          if (info && isAlterTableSql(info)) {
            observedAlters.add(info);
          }
          if (isRealMySQLLockWaitState(state)) {
            const ms = r.TIME_MS !== undefined && r.TIME_MS !== null ? Number(r.TIME_MS) : Number(r.TIME ?? 0) * 1000;
            if (Number.isFinite(ms) && ms > maxWaitMs) maxWaitMs = ms;
            waits.push({
              source: 'processlist',
              pid: r.ID,
              durationMs: Number.isFinite(ms) ? ms : null,
              relation: '',
              state,
              query: info.slice(0, 500),
            });
          }
        }
      } catch {
        // Ignore transient processlist errors.
      }

      return { maxWaitMs, waits, dataLockWaitCount, observedAlters: [...observedAlters] };
    },

    async collectExecutedStatements(captureCtx, extraObservedAlters = []) {
      if (captureCtx?.mode === 'performance_schema') {
        const table = captureCtx.table === 'events_statements_history'
          ? 'performance_schema.events_statements_history'
          : 'performance_schema.events_statements_history_long';
        const placeholders = SYSTEM_SCHEMAS.map(() => '?').join(', ');
        const params = [String(captureCtx.baselineTimer ?? '0')];
        let threadFilter = '';
        if (captureCtx.monitorThreadId !== null && captureCtx.monitorThreadId !== undefined) {
          threadFilter = 'AND THREAD_ID <> ?';
          params.push(captureCtx.monitorThreadId);
        }
        params.push(...SYSTEM_SCHEMAS);

        const rows = await querySafe(
          `SELECT EVENT_ID, THREAD_ID, TIMER_START, CURRENT_SCHEMA, SQL_TEXT, TIMER_WAIT, LOCK_TIME, ROWS_AFFECTED
           FROM ${table}
           WHERE TIMER_START > CAST(? AS UNSIGNED)
             ${threadFilter}
             AND SQL_TEXT IS NOT NULL
             AND (CURRENT_SCHEMA IS NULL OR CURRENT_SCHEMA NOT IN (${placeholders}))
           ORDER BY TIMER_START, EVENT_ID`,
          params,
        );
        return rows.map((r) => ({
          source: 'performance_schema',
          schema: r.CURRENT_SCHEMA || database || '',
          sql: String(r.SQL_TEXT),
          durationMs: Number(r.TIMER_WAIT ?? 0) / 1e9,
          lockTimeMs: Number(r.LOCK_TIME ?? 0) / 1e9,
          rowsAffected: Number(r.ROWS_AFFECTED ?? 0),
        }));
      }

      if (captureCtx?.mode === 'general_log') {
        try {
          const rows = await querySafe(
            `SELECT argument
             FROM mysql.general_log
             WHERE command_type = 'Query' AND event_time >= ?
             ORDER BY event_time`,
            [captureCtx.startedAt],
          );
          return rows.map((r) => ({
            source: 'general_log',
            schema: database || '',
            sql: String(r.argument ?? ''),
            durationMs: null,
            lockTimeMs: null,
            rowsAffected: null,
          }));
        } catch {
          // Fall through to processlist fallback if mysql.general_log is inaccessible.
        }
      }

      const merged = new Set([...observedAlters, ...extraObservedAlters]);
      return [...merged].map((sql) => ({
        source: 'processlist',
        schema: database || '',
        sql,
        durationMs: null,
        lockTimeMs: null,
        rowsAffected: null,
      }));
    },

    async close() {
      if (connPromise) {
        const conn = await connPromise;
        connPromise = null;
        await conn.end();
      }
    },
  };
}
