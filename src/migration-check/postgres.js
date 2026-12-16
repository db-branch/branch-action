import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import pg from 'pg';

const execFileAsync = promisify(execFile);

const VOLATILE_DEFAULT_RE =
  /\b(random|clock_timestamp|timeofday|statement_timestamp|txid_current|pg_current_xact_id|gen_random_uuid|uuid_generate_v\d+|nextval)\s*\(/i;

function qIdent(name) {
  return `"${String(name).replaceAll('"', '""')}"`;
}

function qLit(val) {
  return `'${String(val).replaceAll("'", "''")}'`;
}

function defaultPgDumpExec(args, env) {
  return execFileAsync('pg_dump', args, {
    env,
    maxBuffer: 20 * 1024 * 1024,
  });
}

/**
 * Normalize raw pg_dump --schema-only output so pre/post comparisons have zero noise.
 */
export function normalizePgDump(raw) {
  const lines = String(raw ?? '').replace(/\r\n/g, '\n').split('\n');
  const kept = [];
  for (const line of lines) {
    const t = line.trim();
    if (/^\\(restrict|unrestrict)\b/.test(t)) continue;
    if (/^--\s*(PostgreSQL database dump|Dumped from database version|Dumped by pg_dump version|Name: .+; Type: .+; Schema: .+; Owner:)/.test(t)) continue;
    if (t === '--') continue;
    if (/^SET\s+(statement_timeout|lock_timeout|idle_in_transaction_session_timeout|transaction_timeout|client_encoding|standard_conforming_strings|check_function_bodies|xmloption|client_min_messages|row_security|default_tablespace|default_table_access_method)\s*=/.test(t)) continue;
    if (/^SELECT\s+pg_catalog\.set_config\('search_path'/.test(t)) continue;
    kept.push(line.replace(/\s+$/, ''));
  }
  const joined = kept.join('\n').replace(/\n{3,}/g, '\n\n').trim();
  return joined ? `${joined}\n` : '';
}

/**
 * Build deterministic normalized PostgreSQL DDL from pg_catalog metadata (fallback when pg_dump is unavailable).
 */
export function buildPostgresNormalizedDdl({
  enums = [],
  sequences = [],
  tables = [],
  columns = [],
  constraints = [],
  indexes = [],
  views = [],
}) {
  const blocks = [];

  for (const e of [...enums].sort((a, b) => `${a.schema}.${a.name}`.localeCompare(`${b.schema}.${b.name}`))) {
    const labels = (e.labels || []).map(qLit).join(', ');
    blocks.push(`CREATE TYPE ${e.schema}.${e.name} AS ENUM (${labels});`);
  }

  for (const s of [...sequences].sort((a, b) => `${a.schema}.${a.name}`.localeCompare(`${b.schema}.${b.name}`))) {
    blocks.push(`CREATE SEQUENCE ${s.schema}.${s.name}${s.dataType ? ` AS ${s.dataType}` : ''};`);
  }

  const colMap = new Map();
  for (const c of columns) {
    const key = `${c.schema}.${c.table}`;
    if (!colMap.has(key)) colMap.set(key, []);
    colMap.get(key).push(c);
  }
  const conMap = new Map();
  for (const c of constraints) {
    const key = `${c.schema}.${c.table}`;
    if (!conMap.has(key)) conMap.set(key, []);
    conMap.get(key).push(c);
  }

  for (const t of [...tables].sort((a, b) => `${a.schema}.${a.name}`.localeCompare(`${b.schema}.${b.name}`))) {
    const key = `${t.schema}.${t.name}`;
    const lines = [];
    for (const c of colMap.get(key) ?? []) {
      const defPart = c.defaultExpr ? ` DEFAULT ${c.defaultExpr}` : '';
      const nullPart = c.notNull ? ' NOT NULL' : '';
      lines.push(`    ${c.name} ${c.type}${defPart}${nullPart}`);
    }
    for (const con of [...(conMap.get(key) ?? [])].sort((a, b) => a.name.localeCompare(b.name))) {
      lines.push(`    CONSTRAINT ${con.name} ${con.def}`);
    }
    blocks.push(`CREATE TABLE ${t.schema}.${t.name} (\n${lines.join(',\n')}\n);`);
  }

  for (const idx of [...indexes].sort((a, b) => `${a.schema}.${a.name}`.localeCompare(`${b.schema}.${b.name}`))) {
    const def = String(idx.def ?? '').trim().replace(/;+$/, '');
    if (def) blocks.push(`${def};`);
  }

  for (const v of [...views].sort((a, b) => `${a.schema}.${a.name}`.localeCompare(`${b.schema}.${b.name}`))) {
    const def = String(v.def ?? '').trim().replace(/;+$/, '');
    blocks.push(`CREATE VIEW ${v.schema}.${v.name} AS ${def};`);
  }

  return blocks.length > 0 ? `${blocks.join('\n\n')}\n` : '';
}

function unquoteName(raw) {
  return String(raw ?? '')
    .trim()
    .replace(/^"(.*)"$/, '$1');
}

function splitTopLevelCommas(body) {
  const parts = [];
  let depth = 0;
  let quote = null;
  let start = 0;
  for (let i = 0; i < body.length; i++) {
    const ch = body[i];
    if (quote) {
      if (ch === '\\' && quote === "'" && i + 1 < body.length) {
        i++;
      } else if (ch === quote) {
        if (body[i + 1] === quote) i++;
        else quote = null;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === '(') depth++;
    else if (ch === ')') depth = Math.max(0, depth - 1);
    else if (ch === ',' && depth === 0) {
      parts.push(body.slice(start, i).trim());
      start = i + 1;
    }
  }
  const tail = body.slice(start).trim();
  if (tail) parts.push(tail);
  return parts;
}

/**
 * Find keyword index outside quotes and parentheses.
 */
function findTopLevelKeyword(str, keywordRe) {
  let depth = 0;
  let quote = null;
  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    if (quote) {
      if (ch === quote) {
        if (str[i + 1] === quote) i++;
        else quote = null;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === '(') depth++;
    else if (ch === ')') depth = Math.max(0, depth - 1);
    else if (depth === 0 && (i === 0 || /\s/.test(str[i - 1]))) {
      const m = keywordRe.exec(str.slice(i));
      if (m && m.index === 0) {
        return i;
      }
    }
  }
  return -1;
}

function parseColumnLine(line) {
  if (/^(?:CONSTRAINT|PRIMARY\s+KEY|UNIQUE|FOREIGN\s+KEY|CHECK|EXCLUDE)\b/i.test(line)) {
    return null;
  }
  const m = /^("[^"]+"|\S+)\s+([\s\S]+)$/.exec(line);
  if (!m) return null;
  const name = unquoteName(m[1]);
  const rest = m[2].trim();

  const notNullIdx = findTopLevelKeyword(rest, /^NOT\s+NULL\b/i);
  const notNull = notNullIdx !== -1;

  let defaultExpr = null;
  const defIdx = findTopLevelKeyword(rest, /^DEFAULT\b/i);
  if (defIdx !== -1) {
    const afterDef = rest.slice(defIdx + 'DEFAULT'.length).trim();
    const endIdx = findTopLevelKeyword(afterDef, /^(?:NOT\s+NULL|NULL|CONSTRAINT|GENERATED|COLLATE)\b/i);
    defaultExpr = (endIdx === -1 ? afterDef : afterDef.slice(0, endIdx)).trim();
  }

  let typeCutoff = rest.length;
  for (const kw of [/^DEFAULT\b/i, /^NOT\s+NULL\b/i, /^NULL\b/i, /^CONSTRAINT\b/i, /^GENERATED\b/i, /^COLLATE\b/i]) {
    const idx = findTopLevelKeyword(rest, kw);
    if (idx !== -1 && idx < typeCutoff) typeCutoff = idx;
  }
  const type = rest.slice(0, typeCutoff).trim();

  return { name, type, notNull, defaultExpr };
}

/**
 * Extract CREATE TABLE ... (...) blocks using quote- and parenthesis-aware scanning.
 */
function extractCreateTableBlocks(text) {
  const results = [];
  const headerRe = /CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?([^\s(]+)\s*\(/gi;
  let match;
  while ((match = headerRe.exec(text)) !== null) {
    const tableName = match[1].replaceAll('"', '');
    const openParenIdx = match.index + match[0].length - 1;
    let depth = 1;
    let quote = null;
    let i = openParenIdx + 1;
    for (; i < text.length && depth > 0; i++) {
      const ch = text[i];
      if (quote) {
        if (ch === quote) {
          if (text[i + 1] === quote) i++;
          else quote = null;
        }
        continue;
      }
      if (ch === "'" || ch === '"') {
        quote = ch;
        continue;
      }
      if (ch === '(') depth++;
      else if (ch === ')') depth--;
    }
    if (depth === 0) {
      const body = text.slice(openParenIdx + 1, i - 1);
      results.push({ tableName, body });
      headerRe.lastIndex = i;
    }
  }
  return results;
}

function parsePostgresDdlModel(ddl) {
  const tables = new Map();
  const indexes = new Map();
  const constraints = new Map();

  const text = String(ddl ?? '');
  for (const { tableName, body } of extractCreateTableBlocks(text)) {
    const cols = new Map();
    for (const part of splitTopLevelCommas(body)) {
      const col = parseColumnLine(part);
      if (col) {
        cols.set(col.name, col);
      } else if (/^CONSTRAINT\s+([^\s]+)/i.test(part)) {
        const cm = /^CONSTRAINT\s+([^\s]+)\s+([\s\S]+)$/i.exec(part);
        if (cm) {
          constraints.set(`${tableName}.${unquoteName(cm[1])}`, {
            table: tableName,
            name: unquoteName(cm[1]),
            def: cm[2].trim(),
          });
        }
      }
    }
    tables.set(tableName, cols);
  }

  const idxRe = /CREATE\s+(UNIQUE\s+)?INDEX\s+(?:CONCURRENTLY\s+)?(?:IF\s+NOT\s+EXISTS\s+)?([^\s]+)\s+ON\s+([^\s(]+)[^;]*;/gi;
  let im;
  while ((im = idxRe.exec(text)) !== null) {
    const idxName = unquoteName(im[2]);
    const tableName = im[3].replaceAll('"', '');
    indexes.set(`${tableName}.${idxName}`, {
      table: tableName,
      name: idxName,
      statement: im[0].trim(),
    });
  }

  const alterConRe = /ALTER\s+TABLE\s+(?:ONLY\s+)?([^\s]+)\s+ADD\s+CONSTRAINT\s+([^\s]+)\s+([^;]+);/gi;
  let am;
  while ((am = alterConRe.exec(text)) !== null) {
    const tableName = am[1].replaceAll('"', '');
    const conName = unquoteName(am[2]);
    constraints.set(`${tableName}.${conName}`, {
      table: tableName,
      name: conName,
      def: am[3].trim(),
    });
  }

  return { tables, indexes, constraints };
}

function isSafePgWidening(oldType, newType) {
  const o = String(oldType ?? '').toLowerCase().trim();
  const n = String(newType ?? '').toLowerCase().trim();
  if (o === n) return true;
  const vmOld = /^(?:character varying|varchar)\((\d+)\)$/.exec(o);
  if (vmOld) {
    if (n === 'text' || n === 'character varying' || n === 'varchar') return true;
    const vmNew = /^(?:character varying|varchar)\((\d+)\)$/.exec(n);
    if (vmNew) {
      return Number(vmNew[1]) >= Number(vmOld[1]);
    }
  }
  return false;
}

function classifyObservedQuery(sql, serverVersionNum) {
  const s = String(sql ?? '').trim();
  if (/^CREATE\s+(UNIQUE\s+)?INDEX\s+CONCURRENTLY\b/i.test(s)) {
    return {
      target: s.slice(0, 80),
      statement: s,
      online: 'online',
      reason: 'CREATE INDEX CONCURRENTLY (ShareUpdateExclusiveLock)',
    };
  }
  if (/^CREATE\s+(UNIQUE\s+)?INDEX\b/i.test(s)) {
    return {
      target: s.slice(0, 80),
      statement: s,
      online: 'blocking',
      reason: 'Non-concurrent CREATE INDEX acquires ShareLock (blocks writes)',
    };
  }
  if (/^ALTER\s+TABLE\b[\s\S]*\bALTER\s+COLUMN\b[\s\S]*\bTYPE\b/i.test(s)) {
    return {
      target: s.slice(0, 80),
      statement: s,
      online: 'blocking',
      reason: 'ALTER COLUMN TYPE may rewrite table under AccessExclusiveLock',
    };
  }
  if (/^ALTER\s+TABLE\b[\s\S]*\bSET\s+NOT\s+NULL\b/i.test(s)) {
    return {
      target: s.slice(0, 80),
      statement: s,
      online: 'blocking',
      reason: 'SET NOT NULL scans table under AccessExclusiveLock',
    };
  }
  if (/^ALTER\s+TABLE\b[\s\S]*\bADD\s+(?:COLUMN\s+)?[\s\S]*\bDEFAULT\b/i.test(s)) {
    if (serverVersionNum < 110000 || VOLATILE_DEFAULT_RE.test(s)) {
      return {
        target: s.slice(0, 80),
        statement: s,
        online: 'blocking',
        reason: 'Volatile default or PG < 11 rewrites table under AccessExclusiveLock',
      };
    }
    return {
      target: s.slice(0, 80),
      statement: s,
      online: 'online',
      reason: 'Metadata-only ADD COLUMN with non-volatile default (PG 11+)',
    };
  }
  if (/^(DROP\s+TABLE|TRUNCATE)\b/i.test(s)) {
    return {
      target: s.slice(0, 80),
      statement: s,
      online: 'blocking',
      reason: 'Acquires AccessExclusiveLock',
    };
  }
  return null;
}

/**
 * Analyze PostgreSQL schema changes, observed queries, and observed pg_locks
 * to classify whether each operation is online, blocking, or unknown.
 */
export function analyzePostgresOnlineDdl({
  beforeDdl,
  afterDdl,
  observedQueries = [],
  observedLocks = [],
  serverVersionNum = 180000,
}) {
  const before = parsePostgresDdlModel(beforeDdl);
  const after = parsePostgresDdlModel(afterDdl);
  const items = [];
  const coveredRelations = new Set();

  for (const [tableName, afterCols] of after.tables.entries()) {
    const beforeCols = before.tables.get(tableName);
    if (!beforeCols) {
      items.push({
        target: tableName,
        statement: `CREATE TABLE ${tableName}`,
        online: 'online',
        reason: 'New table creation does not lock existing tables',
      });
      coveredRelations.add(tableName.split('.').pop());
      continue;
    }

    for (const [colName, afterCol] of afterCols.entries()) {
      const beforeCol = beforeCols.get(colName);
      if (!beforeCol) {
        if (!afterCol.defaultExpr) {
          items.push({
            target: `${tableName}.${colName}`,
            statement: `ALTER TABLE ${tableName} ADD COLUMN ${colName} ${afterCol.type}${afterCol.notNull ? ' NOT NULL' : ''}`,
            online: afterCol.notNull ? 'unknown' : 'online',
            reason: afterCol.notNull
              ? 'NOT NULL column added without visible default'
              : 'Metadata-only nullable ADD COLUMN',
          });
        } else if (serverVersionNum >= 110000 && !VOLATILE_DEFAULT_RE.test(afterCol.defaultExpr)) {
          items.push({
            target: `${tableName}.${colName}`,
            statement: `ALTER TABLE ${tableName} ADD COLUMN ${colName} ${afterCol.type} DEFAULT ${afterCol.defaultExpr}`,
            online: 'online',
            reason: 'Metadata-only ADD COLUMN with non-volatile default (PG 11+)',
          });
        } else {
          items.push({
            target: `${tableName}.${colName}`,
            statement: `ALTER TABLE ${tableName} ADD COLUMN ${colName} ${afterCol.type} DEFAULT ${afterCol.defaultExpr}`,
            online: 'blocking',
            reason: 'Volatile default (or PG < 11) rewrites table under AccessExclusiveLock',
          });
        }
        coveredRelations.add(tableName.split('.').pop());
        continue;
      }

      if (beforeCol.type !== afterCol.type) {
        const safe = isSafePgWidening(beforeCol.type, afterCol.type);
        items.push({
          target: `${tableName}.${colName}`,
          statement: `ALTER TABLE ${tableName} ALTER COLUMN ${colName} TYPE ${afterCol.type}`,
          online: safe ? 'online' : 'blocking',
          reason: safe
            ? `Binary-coercible widening (${beforeCol.type} -> ${afterCol.type}); no table rewrite`
            : `Type change (${beforeCol.type} -> ${afterCol.type}) rewrites table under AccessExclusiveLock`,
        });
        coveredRelations.add(tableName.split('.').pop());
      }

      if (!beforeCol.notNull && afterCol.notNull) {
        items.push({
          target: `${tableName}.${colName}`,
          statement: `ALTER TABLE ${tableName} ALTER COLUMN ${colName} SET NOT NULL`,
          online: 'blocking',
          reason: 'SET NOT NULL scans table under AccessExclusiveLock',
        });
        coveredRelations.add(tableName.split('.').pop());
      }
    }

    for (const [colName] of beforeCols.entries()) {
      if (!afterCols.has(colName)) {
        items.push({
          target: `${tableName}.${colName}`,
          statement: `ALTER TABLE ${tableName} DROP COLUMN ${colName}`,
          online: 'blocking',
          reason: 'DROP COLUMN acquires AccessExclusiveLock',
        });
        coveredRelations.add(tableName.split('.').pop());
      }
    }
  }

  for (const [tableName] of before.tables.entries()) {
    if (!after.tables.has(tableName)) {
      items.push({
        target: tableName,
        statement: `DROP TABLE ${tableName}`,
        online: 'blocking',
        reason: 'DROP TABLE acquires AccessExclusiveLock',
      });
      coveredRelations.add(tableName.split('.').pop());
    }
  }

  const seenIdxNames = new Set();
  for (const [key, idx] of after.indexes.entries()) {
    if (!before.indexes.has(key)) {
      seenIdxNames.add(idx.name);
      const isConcurrent = observedQueries.some(
        (q) => /\bCREATE\s+(?:UNIQUE\s+)?INDEX\s+CONCURRENTLY\b/i.test(q) && q.includes(idx.name),
      );
      items.push({
        target: `${idx.table}.${idx.name}`,
        statement: idx.statement,
        online: isConcurrent ? 'online' : 'blocking',
        reason: isConcurrent
          ? 'CREATE INDEX CONCURRENTLY (ShareUpdateExclusiveLock)'
          : 'CREATE INDEX without CONCURRENTLY acquires ShareLock (blocks writes)',
      });
      coveredRelations.add(idx.table.split('.').pop());
    }
  }

  for (const [key, con] of after.constraints.entries()) {
    if (!before.constraints.has(key) && /\b(FOREIGN\s+KEY|CHECK)\b/i.test(con.def)) {
      items.push({
        target: `${con.table}.${con.name}`,
        statement: `ALTER TABLE ${con.table} ADD CONSTRAINT ${con.name} ${con.def}`,
        online: /\bNOT\s+VALID\b/i.test(con.def) ? 'online' : 'blocking',
        reason: /\bNOT\s+VALID\b/i.test(con.def)
          ? 'NOT VALID constraint skips full-table validation scan'
          : 'Constraint validation scans table while holding lock',
      });
      coveredRelations.add(con.table.split('.').pop());
    }
  }

  for (const q of observedQueries) {
    const trimmed = String(q ?? '').trim();
    if (!trimmed) continue;
    const alreadyInItems = items.some((it) => {
      if (it.statement === trimmed) return true;
      const parts = it.target.split('.');
      const tbl = parts[parts.length >= 2 ? 1 : 0];
      const col = parts[2];
      if (col && trimmed.includes(tbl) && trimmed.includes(col)) return true;
      return seenIdxNames.size > 0 && [...seenIdxNames].some((n) => trimmed.includes(n));
    });
    if (alreadyInItems) continue;
    const classified = classifyObservedQuery(trimmed, serverVersionNum);
    if (classified) {
      items.push(classified);
    }
  }

  const seenLockKeys = new Set();
  for (const lock of observedLocks) {
    const rel = String(lock.relation ?? '');
    if (rel && coveredRelations.has(rel)) continue;
    const lockKey = `${rel}|${lock.mode}|${lock.query ?? ''}`;
    if (seenLockKeys.has(lockKey)) continue;
    seenLockKeys.add(lockKey);

    if (lock.query) {
      const classified = classifyObservedQuery(lock.query, serverVersionNum);
      if (classified) {
        items.push(classified);
        continue;
      }
    }
    items.push({
      target: rel || 'unknown',
      statement: lock.query || `Observed ${lock.mode} on ${rel || 'unknown'}`,
      online: 'unknown',
      reason: `Observed ${lock.mode} lock; statement could not be classified safely`,
    });
  }

  return items;
}

/**
 * Create a PostgreSQL inspection adapter using a dedicated monitoring connection.
 */
export function createPostgresAdapter({
  host,
  port,
  user,
  password,
  database = 'postgres',
  clientFactory = (opts) => new pg.Client(opts),
  pgDumpExec = defaultPgDumpExec,
}) {
  let clientPromise = null;

  async function getClient() {
    if (!clientPromise) {
      const client = clientFactory({
        host,
        port: Number(port),
        user,
        password,
        database: database || 'postgres',
      });
      clientPromise = client.connect().then(
        () => client,
        async (err) => {
          clientPromise = null;
          await client.end().catch(() => {});
          throw err;
        },
      );
    }
    return clientPromise;
  }

  async function queryRows(sql, params = []) {
    const client = await getClient();
    const res = await client.query(sql, params);
    return res.rows ?? [];
  }

  const observedLocksMap = new Map();
  const observedQueries = new Set();

  return {
    engine: 'postgres',

    async getServerVersionNum() {
      try {
        const rows = await queryRows("SELECT current_setting('server_version_num') AS ver");
        return Number(rows[0]?.ver ?? 180000);
      } catch {
        return 180000;
      }
    },

    async snapshotSchema() {
      const dbName = database || 'postgres';
      try {
        const { stdout } = await pgDumpExec(
          ['-h', host, '-p', String(port), '-U', user, '-d', dbName, '--schema-only', '--no-owner', '--no-privileges'],
          { ...process.env, PGPASSWORD: password },
        );
        return normalizePgDump(stdout);
      } catch {
        // Fall back to pg_catalog queries when pg_dump is absent or has a major version mismatch.
      }

      const enums = await queryRows(`
        SELECT n.nspname AS schema, t.typname AS name,
               ARRAY_AGG(e.enumlabel ORDER BY e.enumsortorder) AS labels
        FROM pg_type t
        JOIN pg_namespace n ON n.oid = t.typnamespace
        JOIN pg_enum e ON e.enumtypid = t.oid
        WHERE t.typtype = 'e'
          AND n.nspname NOT IN ('pg_catalog', 'information_schema', 'pg_toast')
        GROUP BY n.nspname, t.typname
        ORDER BY n.nspname, t.typname
      `);

      const sequences = await queryRows(`
        SELECT n.nspname AS schema, c.relname AS name, format_type(s.seqtypid, NULL) AS "dataType"
        FROM pg_class c
        JOIN pg_namespace n ON n.oid = c.relnamespace
        LEFT JOIN pg_sequence s ON s.seqrelid = c.oid
        WHERE c.relkind = 'S'
          AND n.nspname NOT IN ('pg_catalog', 'information_schema', 'pg_toast')
        ORDER BY n.nspname, c.relname
      `);

      const tables = await queryRows(`
        SELECT n.nspname AS schema, c.relname AS name
        FROM pg_class c
        JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE c.relkind IN ('r', 'p')
          AND n.nspname NOT IN ('pg_catalog', 'information_schema', 'pg_toast')
          AND n.nspname NOT LIKE 'pg_temp_%'
        ORDER BY n.nspname, c.relname
      `);

      const columns = await queryRows(`
        SELECT n.nspname AS schema, c.relname AS "table", a.attname AS name,
               format_type(a.atttypid, a.atttypmod) AS type,
               a.attnotnull AS not_null,
               pg_get_expr(d.adbin, d.adrelid) AS default_expr
        FROM pg_attribute a
        JOIN pg_class c ON c.oid = a.attrelid
        JOIN pg_namespace n ON n.oid = c.relnamespace
        LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
        WHERE c.relkind IN ('r', 'p')
          AND a.attnum > 0
          AND NOT a.attisdropped
          AND n.nspname NOT IN ('pg_catalog', 'information_schema', 'pg_toast')
          AND n.nspname NOT LIKE 'pg_temp_%'
        ORDER BY n.nspname, c.relname, a.attnum
      `);

      const constraints = await queryRows(`
        SELECT n.nspname AS schema, c.relname AS "table", con.conname AS name,
               pg_get_constraintdef(con.oid, true) AS def
        FROM pg_constraint con
        JOIN pg_class c ON c.oid = con.conrelid
        JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname NOT IN ('pg_catalog', 'information_schema', 'pg_toast')
        ORDER BY n.nspname, c.relname, con.conname
      `);

      const indexes = await queryRows(`
        SELECT n.nspname AS schema, t.relname AS "table", ic.relname AS name,
               pg_get_indexdef(i.indexrelid) AS def
        FROM pg_index i
        JOIN pg_class t ON t.oid = i.indrelid
        JOIN pg_class ic ON ic.oid = i.indexrelid
        JOIN pg_namespace n ON n.oid = t.relnamespace
        LEFT JOIN pg_constraint con ON con.conindid = i.indexrelid
        WHERE con.oid IS NULL
          AND n.nspname NOT IN ('pg_catalog', 'information_schema', 'pg_toast')
        ORDER BY n.nspname, t.relname, ic.relname
      `);

      const views = await queryRows(`
        SELECT n.nspname AS schema, c.relname AS name,
               pg_get_viewdef(c.oid, true) AS def
        FROM pg_class c
        JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE c.relkind = 'v'
          AND n.nspname NOT IN ('pg_catalog', 'information_schema', 'pg_toast')
        ORDER BY n.nspname, c.relname
      `);

      return buildPostgresNormalizedDdl({
        enums,
        sequences,
        tables,
        columns: columns.map((r) => ({
          schema: r.schema,
          table: r.table,
          name: r.name,
          type: r.type,
          notNull: Boolean(r.not_null),
          defaultExpr: r.default_expr,
        })),
        constraints,
        indexes,
        views,
      });
    },

    async measureRowCounts(threshold) {
      const tables = await queryRows(`
        SELECT n.nspname AS schema, c.relname AS "table", c.reltuples
        FROM pg_class c
        JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE c.relkind IN ('r', 'p')
          AND n.nspname NOT IN ('pg_catalog', 'information_schema', 'pg_toast')
          AND n.nspname NOT LIKE 'pg_temp_%'
        ORDER BY n.nspname, c.relname
      `);

      const results = [];
      for (const tbl of tables) {
        const est = Number(tbl.reltuples ?? 0);
        if (est <= threshold) {
          const rows = await queryRows(
            `SELECT COUNT(*) AS cnt FROM ${qIdent(tbl.schema)}.${qIdent(tbl.table)}`,
          );
          results.push({
            schema: tbl.schema,
            table: tbl.table,
            rows: Number(rows[0]?.cnt ?? 0),
            exact: true,
          });
        } else {
          results.push({
            schema: tbl.schema,
            table: tbl.table,
            rows: Math.max(0, Math.round(est)),
            exact: false,
          });
        }
      }
      return results;
    },

    async sampleLockWaits() {
      const waits = [];
      const seenWaitKeys = new Set();
      let maxWaitMs = 0;

      try {
        const rows = await queryRows(`
          SELECT a.pid,
                 a.backend_type,
                 a.usename,
                 a.state,
                 a.wait_event_type,
                 a.wait_event,
                 CASE
                   WHEN a.wait_event_type = 'Lock'
                     THEN EXTRACT(EPOCH FROM (now() - COALESCE(a.state_change, a.query_start))) * 1000
                   ELSE NULL
                 END AS wait_ms,
                 LEFT(COALESCE(a.query, ''), 500) AS query,
                 l.locktype,
                 l.mode,
                 l.granted,
                 COALESCE(c.relname, '') AS relation
          FROM pg_stat_activity a
          LEFT JOIN pg_locks l ON l.pid = a.pid AND (NOT l.granted OR l.mode IN ('AccessExclusiveLock', 'ShareLock', 'ShareRowExclusiveLock', 'ExclusiveLock'))
          LEFT JOIN pg_class c ON c.oid = l.relation
          WHERE a.datname = current_database()
            AND a.pid <> pg_backend_pid()
            AND a.backend_type IN ('client backend', 'parallel worker')
            AND a.usename = current_user
            AND a.state = 'active'
        `);

        for (const r of rows) {
          if (r.backend_type && r.backend_type !== 'client backend' && r.backend_type !== 'parallel worker') {
            continue;
          }
          if (r.usename && r.usename !== user) {
            continue;
          }
          if (r.state && r.state !== 'active') {
            continue;
          }

          const q = String(r.query ?? '').trim();
          if (q && /^(ALTER|CREATE|DROP|TRUNCATE|REINDEX)\b/i.test(q)) {
            observedQueries.add(q);
          }

          if (r.wait_event_type === 'Lock' || (r.locktype && r.granted === false)) {
            const ms = r.wait_ms !== null && r.wait_ms !== undefined && Number.isFinite(Number(r.wait_ms))
              ? Math.max(0, Number(r.wait_ms))
              : null;
            if (ms !== null && r.wait_event_type === 'Lock' && ms > maxWaitMs) {
              maxWaitMs = ms;
            }
            const waitKey = `${r.pid}|${r.relation ?? ''}|${r.mode ?? ''}|${r.wait_event ?? ''}`;
            if (!seenWaitKeys.has(waitKey)) {
              seenWaitKeys.add(waitKey);
              waits.push({
                source: 'pg_locks',
                pid: r.pid,
                durationMs: ms,
                relation: r.relation || '',
                state: r.wait_event || r.mode || 'Lock',
                query: q,
              });
            }
          }

          if (r.granted === true && r.mode && ['AccessExclusiveLock', 'ShareLock', 'ShareRowExclusiveLock', 'ExclusiveLock'].includes(r.mode)) {
            const lockKey = `${r.relation ?? ''}|${r.mode}|${q}`;
            if (!observedLocksMap.has(lockKey)) {
              observedLocksMap.set(lockKey, {
                relation: r.relation || '',
                mode: r.mode,
                query: q,
              });
            }
          }
        }
      } catch {
        // Ignore transient query errors during sampling.
      }

      return {
        maxWaitMs,
        waits,
        observedLocks: [...observedLocksMap.values()],
        observedQueries: [...observedQueries],
      };
    },

    getObservedData() {
      return {
        observedLocks: [...observedLocksMap.values()],
        observedQueries: [...observedQueries],
      };
    },

    async close() {
      if (clientPromise) {
        const client = await clientPromise;
        clientPromise = null;
        await client.end();
      }
    },
  };
}
