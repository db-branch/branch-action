import { spawn } from 'node:child_process';
import { createAndWait, deleteBranchAndWait, fetchBranchDsn, parseDsnOutputs } from '../action.js';
import { createClient, scrubToken } from '../client.js';
import { unifiedDiff } from './diff.js';
import { parseCheckInputs } from './inputs.js';
import { createMySQLAdapter, isAlterTableSql, probeMySQLOnlineDdl, splitAndCleanSql } from './mysql.js';
import { analyzePostgresOnlineDdl, createPostgresAdapter } from './postgres.js';
import { buildMarker, formatPrComment, formatReportSummaryLine, upsertPrComment } from './comment.js';

const MAX_OUTPUT_BYTES = 16 * 1024;

function defaultExecCommand(command, { cwd, env }) {
  return new Promise((resolve) => {
    const child = spawn('/bin/sh', ['-c', command], {
      cwd: cwd || undefined,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const chunks = [];
    let totalBytes = 0;

    const pushChunk = (chunk) => {
      totalBytes += chunk.length;
      chunks.push(chunk);
      while (totalBytes > MAX_OUTPUT_BYTES && chunks.length > 1) {
        const dropped = chunks.shift();
        totalBytes -= dropped.length;
      }
    };

    child.stdout?.on('data', pushChunk);
    child.stderr?.on('data', pushChunk);
    child.on('error', (err) => {
      resolve({ exitCode: 1, output: err.message });
    });
    child.on('close', (code) => {
      resolve({ exitCode: code ?? 1, output: Buffer.concat(chunks).toString('utf8') });
    });
  });
}

function addDsnSecrets(dsn, secretsSet, setSecret) {
  if (!dsn) return;
  setSecret(dsn);
  secretsSet.add(dsn);
  try {
    const parsed = new URL(dsn);
    if (parsed.password) {
      setSecret(parsed.password);
      secretsSet.add(parsed.password);
      try {
        const decoded = decodeURIComponent(parsed.password);
        if (decoded) {
          setSecret(decoded);
          secretsSet.add(decoded);
        }
      } catch {
        // Ignore malformed percent-encoding.
      }
    }
  } catch {
    // Ignore invalid URL.
  }
}

function applyDatabaseToDsn(dsn, database) {
  if (!database) return dsn;
  try {
    const parsed = new URL(dsn);
    parsed.pathname = `/${encodeURIComponent(database)}`;
    return parsed.toString();
  } catch {
    return dsn;
  }
}

function scrubSecrets(text, secretsSet) {
  let out = String(text ?? '');
  const sorted = [...secretsSet].filter(Boolean).sort((a, b) => b.length - a.length);
  for (const s of sorted) {
    out = scrubToken(out, s);
  }
  return out;
}

function detectEngine(branch, dsn) {
  const rt = String(branch?.runtime ?? '').toLowerCase();
  if (rt.startsWith('postgres')) return 'postgres';
  if (rt.startsWith('mariadb')) return 'mariadb';
  if (rt.startsWith('mysql')) return 'mysql';
  if (String(dsn ?? '').startsWith('postgres')) return 'postgres';
  return 'mysql';
}

function extractTargetFromSql(sql) {
  const m = /\bALTER\s+(?:IGNORE\s+)?TABLE\s+(?:IF\s+EXISTS\s+)?([^\s(;]+)/i.exec(String(sql ?? ''));
  return m ? m[1].replaceAll('`', '').replaceAll('"', '') : '';
}

function buildRowCountChanges(beforeCounts, afterCounts, touchedTables) {
  const beforeMap = new Map(beforeCounts.map((r) => [`${r.schema}.${r.table}`, r]));
  const afterMap = new Map(afterCounts.map((r) => [`${r.schema}.${r.table}`, r]));
  const allKeys = new Set([...beforeMap.keys(), ...afterMap.keys()]);
  const changes = [];

  for (const key of [...allKeys].sort()) {
    const b = beforeMap.get(key);
    const a = afterMap.get(key);
    const shortName = key.split('.').pop();
    const changed = !b || !a || b.rows !== a.rows;
    const isTouched = touchedTables.has(key) || touchedTables.has(shortName);
    if (changed || isTouched) {
      changes.push({
        schema: (a ?? b).schema,
        table: (a ?? b).table,
        before: b ? b.rows : null,
        after: a ? a.rows : null,
        beforeExact: b ? b.exact : null,
        afterExact: a ? a.exact : null,
      });
    }
  }
  return changes;
}

function findTableRows(counts, target) {
  if (!target) return null;
  const clean = target.replaceAll('`', '').replaceAll('"', '');
  const exactMatch = counts.find((r) => `${r.schema}.${r.table}` === clean || r.table === clean);
  return exactMatch ?? null;
}

function startLockSampler(adapter, intervalMs) {
  let stopped = false;
  let stopPromise = null;
  let maxWaitMs = 0;
  let dataLockWaitCount = 0;
  const waits = [];
  const observedAlters = new Set();
  let timer = null;
  let inFlight = null;

  const tick = async () => {
    if (stopped) return;
    inFlight = (async () => {
      try {
        const sample = await adapter.sampleLockWaits();
        if (Number.isFinite(sample.maxWaitMs) && sample.maxWaitMs > maxWaitMs) maxWaitMs = sample.maxWaitMs;
        if (Number.isFinite(sample.dataLockWaitCount)) dataLockWaitCount += sample.dataLockWaitCount;
        if (Array.isArray(sample.waits)) waits.push(...sample.waits);
        for (const a of sample.observedAlters ?? []) observedAlters.add(a);
      } catch {
        // Ignore transient sampling errors.
      }
    })();
    await inFlight;
    if (!stopped) {
      timer = setTimeout(tick, intervalMs);
    }
  };

  timer = setTimeout(tick, intervalMs);

  return {
    stop() {
      if (!stopPromise) {
        stopped = true;
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        stopPromise = (async () => {
          if (inFlight) await inFlight;
          return { maxWaitMs, dataLockWaitCount, waits, observedAlters: [...observedAlters] };
        })();
      }
      return stopPromise;
    },
  };
}

function waitMatchesOperation(wait, op) {
  const rel = String(wait.relation ?? '').trim();
  const opTarget = String(op.target ?? '').trim();
  if (rel && opTarget) {
    const relShort = rel.split('.').pop();
    const opTbl = opTarget.split('.').slice(0, 2).join('.');
    const opTblShort = opTbl.split('.').pop();
    if (opTarget === rel || opTarget.includes(rel) || (relShort && (opTblShort === relShort || opTarget.startsWith(`${rel}.`)))) {
      return true;
    }
  }
  const wq = String(wait.query ?? '').replace(/\s+/g, ' ').trim();
  const stmt = String(op.statement ?? '').replace(/\s+/g, ' ').trim();
  if (wq && stmt) {
    const wqPrefix = wq.slice(0, 120);
    const stmtPrefix = stmt.slice(0, 120);
    if (stmt.includes(wq) || wq.includes(stmt) || stmt.startsWith(wqPrefix) || wq.startsWith(stmtPrefix)) {
      return true;
    }
  }
  return false;
}

/**
 * Aggregate per-operation lockWaitMs and overall maxLockWaitMs from a single unified calculation
 * so the summary conclusion line and the operations table cannot disagree.
 */
export function aggregateLockWaits(operations, lockStats) {
  const waits = lockStats?.waits ?? [];
  const samplerMax = Number.isFinite(lockStats?.maxWaitMs) ? lockStats.maxWaitMs : 0;

  for (const op of operations) {
    let opWait = Number.isFinite(op.lockWaitMs) ? op.lockWaitMs : 0;
    for (const w of waits) {
      if (w.durationMs !== null && w.durationMs !== undefined && Number.isFinite(w.durationMs)) {
        if (waitMatchesOperation(w, op) && w.durationMs > opWait) {
          opWait = w.durationMs;
        }
      }
    }
    op.lockWaitMs = opWait;
  }

  if (operations.length === 1 && samplerMax > operations[0].lockWaitMs) {
    operations[0].lockWaitMs = samplerMax;
  }

  const opsMax = operations.reduce((m, o) => Math.max(m, Number.isFinite(o.lockWaitMs) ? o.lockWaitMs : 0), 0);
  const maxLockWaitMs = Math.max(samplerMax, opsMax);
  const unattributedMaxWaitMs = operations.length > 0 && samplerMax > opsMax ? samplerMax : 0;
  return { maxLockWaitMs, unattributedMaxWaitMs };
}

function isDdlStatement(sql) {
  return /^(ALTER|CREATE|DROP|TRUNCATE|RENAME)\b/i.test(String(sql ?? '').trim());
}

/**
 * Execute the db-branch migration-check GitHub Action.
 */
export async function runMigrationCheck({
  core,
  context,
  clientFactory = createClient,
  mysqlAdapterFactory = createMySQLAdapter,
  postgresAdapterFactory = createPostgresAdapter,
  dryRunProbeFn = probeMySQLOnlineDdl,
  execCommandFn = defaultExecCommand,
  octokitFactory,
  sleep,
  now = Date.now,
}) {
  const inputs = parseCheckInputs(core, context);
  const secretsSet = new Set([inputs.token, inputs.githubToken].filter(Boolean));
  const timing = {
    deadlineMs: now() + inputs.waitTimeoutMs,
    ...(sleep ? { sleep } : {}),
    now,
  };
  const wakeOptions = {
    wakeTimeout: inputs.wakeTimeout,
    wakeTimeoutMs: inputs.wakeTimeoutMs,
  };

  const client = clientFactory({
    baseUrl: inputs.baseUrl,
    token: inputs.token,
    caCert: inputs.caCert,
    insecureSkipTlsVerify: inputs.insecureSkipTlsVerify,
    warn: (msg) => core.warning(msg),
  });

  let branchKept = false;
  let primaryCreated = false;
  let adapter = null;

  try {
    const branch = await createAndWait(
      client,
      { name: inputs.primaryName, base: inputs.base, ttl: inputs.ttl, record: false },
      timing,
      () => {
        primaryCreated = true;
      },
      wakeOptions,
    );
    if (!branch) {
      throw new Error(`Disposable check branch "${inputs.primaryName}" already exists`);
    }

    const dsn = await fetchBranchDsn(client, inputs.primaryName, timing, wakeOptions);
    addDsnSecrets(dsn, secretsSet, (val) => core.setSecret(val));
    const outputs = parseDsnOutputs(branch, dsn, (val) => core.setSecret(val));
    secretsSet.add(outputs.password);
    secretsSet.add(outputs.url);

    const targetDatabase = inputs.database || outputs.database;
    const effectiveUrl = applyDatabaseToDsn(outputs.url, inputs.database);
    addDsnSecrets(effectiveUrl, secretsSet, (val) => core.setSecret(val));

    const engine = detectEngine(branch, dsn);
    const dbConfig = {
      host: outputs.host,
      port: Number(outputs.port),
      user: outputs.user,
      password: outputs.password,
      database: targetDatabase,
    };

    adapter =
      engine === 'postgres'
        ? postgresAdapterFactory(dbConfig)
        : mysqlAdapterFactory({ ...dbConfig, isMariaDB: engine === 'mariadb' });

    const beforeSchema = await adapter.snapshotSchema();
    const beforeCounts = await adapter.measureRowCounts(inputs.rowCountThreshold);
    const captureCtx = engine === 'postgres' ? null : await adapter.prepareStatementCapture();

    const sampler = startLockSampler(adapter, inputs.lockPollIntervalMs);
    const startMs = now();
    let execRes;
    let lockStats;
    try {
      execRes = await execCommandFn(inputs.migrateCommand, {
        cwd: inputs.workingDirectory,
        env: {
          ...process.env,
          DATABASE_URL: effectiveUrl,
          DB_HOST: outputs.host,
          DB_PORT: outputs.port,
          DB_USER: outputs.user,
          DB_PASSWORD: outputs.password,
          DB_DATABASE: targetDatabase,
          DB_NAME: targetDatabase,
          DB_BRANCH_NAME: inputs.primaryName,
        },
      });
    } finally {
      lockStats = await sampler.stop();
    }
    const durationMs = Math.max(0, now() - startMs);

    const succeeded = execRes.exitCode === 0;
    const afterSchema = await adapter.snapshotSchema().catch(() => beforeSchema);
    const afterCounts = await adapter.measureRowCounts(inputs.rowCountThreshold).catch(() => beforeCounts);
    const diff = unifiedDiff(beforeSchema, afterSchema);
    const warnings = [];
    let operations = [];
    const touchedTables = new Set();

    if (engine === 'postgres') {
      const observed = adapter.getObservedData?.() ?? { observedLocks: [], observedQueries: [] };
      const serverVersionNum = (await adapter.getServerVersionNum?.()) ?? 180000;
      const pgOps = analyzePostgresOnlineDdl({
        beforeDdl: beforeSchema,
        afterDdl: afterSchema,
        observedQueries: observed.observedQueries,
        observedLocks: observed.observedLocks,
        serverVersionNum,
      });
      operations = pgOps.map((op) => {
        const tblName = op.target.split('.').slice(0, 2).join('.');
        if (tblName) touchedTables.add(tblName);
        const rowInfo = findTableRows(afterCounts, tblName) ?? findTableRows(afterCounts, op.target.split('.')[0]);
        const waitHit = lockStats.waits.filter((w) => w.relation && op.target.includes(w.relation));
        const opWait = waitHit.reduce((m, w) => Math.max(m, w.durationMs), 0);
        return {
          ...op,
          durationMs: pgOps.length === 1 ? durationMs : null,
          lockWaitMs: opWait || (pgOps.length === 1 ? lockStats.maxWaitMs : 0),
          rowsAffected: null,
          tableRows: rowInfo ? rowInfo.rows : null,
          tableRowsExact: rowInfo ? rowInfo.exact : null,
        };
      });
    } else {
      const stmts = await adapter.collectExecutedStatements(captureCtx, lockStats.observedAlters);
      const alterStmts = stmts.filter((s) => isAlterTableSql(s.sql));
      let probedAlters = [];

      if (succeeded && alterStmts.length > 0) {
        let dryRunCreated = false;
        let dryRunAdapter = null;
        try {
          const dryTiming = {
            deadlineMs: now() + inputs.waitTimeoutMs,
            ...(sleep ? { sleep } : {}),
            now,
          };
          const dryBranch = await createAndWait(
            client,
            { name: inputs.dryRunName, base: inputs.base, ttl: inputs.ttl, record: false },
            dryTiming,
            () => {
              dryRunCreated = true;
            },
            wakeOptions,
          );
          if (dryBranch) {
            const dryDsn = await fetchBranchDsn(client, inputs.dryRunName, dryTiming, wakeOptions);
            addDsnSecrets(dryDsn, secretsSet, (val) => core.setSecret(val));
            const dryOutputs = parseDsnOutputs(dryBranch, dryDsn, (val) => core.setSecret(val));
            secretsSet.add(dryOutputs.password);
            secretsSet.add(dryOutputs.url);
            dryRunAdapter = mysqlAdapterFactory({
              host: dryOutputs.host,
              port: Number(dryOutputs.port),
              user: dryOutputs.user,
              password: dryOutputs.password,
              database: inputs.database || dryOutputs.database,
              isMariaDB: engine === 'mariadb',
            });
            const dryConn = await dryRunAdapter.getConnectionForProbe();
            probedAlters = await dryRunProbeFn(dryConn, stmts);
          }
        } catch (probeErr) {
          warnings.push(
            scrubSecrets(
              inputs.language === 'ja'
                ? `オンライン DDL 試行に失敗しました: ${probeErr instanceof Error ? probeErr.message : String(probeErr)}`
                : `Online DDL dry-run probe failed: ${probeErr instanceof Error ? probeErr.message : String(probeErr)}`,
              secretsSet,
            ),
          );
        } finally {
          if (dryRunAdapter) {
            await dryRunAdapter.close().catch(() => {});
          }
          if (dryRunCreated) {
            const delTiming = {
              deadlineMs: now() + inputs.waitTimeoutMs,
              ...(sleep ? { sleep } : {}),
              now,
            };
            await deleteBranchAndWait(client, inputs.dryRunName, delTiming, (m) => core.info(m)).catch(() => {});
          }
        }
      }

      const probedBySql = new Map(probedAlters.map((p) => [p.sql, p]));
      const expandedDdl = [];
      for (const s of stmts) {
        const parts = splitAndCleanSql(s.sql);
        for (const part of parts) {
          if (isDdlStatement(part)) {
            expandedDdl.push({
              ...s,
              sql: part,
              durationMs: parts.length === 1 ? s.durationMs : null,
              lockTimeMs: parts.length === 1 ? s.lockTimeMs : 0,
              rowsAffected: parts.length === 1 ? s.rowsAffected : null,
            });
          }
        }
      }

      for (const s of expandedDdl) {
        const target = extractTargetFromSql(s.sql);
        if (target) touchedTables.add(target);
        const rowInfo = findTableRows(afterCounts, target);
        const probed = probedBySql.get(s.sql);
        let online = 'unknown';
        let reason = '';
        if (probed) {
          online = probed.online;
          reason = probed.reason || '';
        } else if (/^CREATE\s+TABLE\b/i.test(s.sql)) {
          online = 'online';
          reason = 'New table creation';
        } else if (/^DROP\s+TABLE\b/i.test(s.sql)) {
          online = 'blocking';
          reason = 'DROP TABLE acquires metadata lock';
        }
        operations.push({
          target,
          statement: s.sql,
          durationMs: s.durationMs,
          lockWaitMs: s.lockTimeMs ?? 0,
          rowsAffected: s.rowsAffected,
          tableRows: rowInfo ? rowInfo.rows : null,
          tableRowsExact: rowInfo ? rowInfo.exact : null,
          online,
          reason,
        });
      }

      if (operations.length === 0 && diff.diff) {
        if (captureCtx?.mode === 'processlist_only') {
          warnings.push(
            inputs.language === 'ja'
              ? 'performance_schema と general_log が無効のため SQL 文を取得できませんでした。正確な判定には branch.mysql_performance_schema=true を設定してください。'
              : 'Could not capture SQL statements because performance_schema and general_log are OFF. Enable branch.mysql_performance_schema=true for full online DDL probing.',
          );
        }
        operations.push({
          target: 'schema',
          statement: 'DDL detected in schema diff (statement not captured)',
          durationMs,
          lockWaitMs: lockStats.maxWaitMs,
          rowsAffected: null,
          tableRows: null,
          tableRowsExact: null,
          online: 'unknown',
          reason: captureCtx?.mode === 'processlist_only' ? 'performance_schema OFF' : 'Statement not captured',
        });
      }
    }

    const rowCountChanges = buildRowCountChanges(beforeCounts, afterCounts, touchedTables);
    const { maxLockWaitMs, unattributedMaxWaitMs } = aggregateLockWaits(operations, lockStats);
    const unknownDurationDataWaits = (lockStats.waits ?? []).filter(
      (w) => w.source === 'data_lock_waits' && (w.durationMs === null || w.durationMs === undefined),
    ).length;
    if (unknownDurationDataWaits > 0) {
      warnings.push(
        inputs.language === 'ja'
          ? `データロック待ちを ${unknownDurationDataWaits} 回観測しましたが、権限またはテーブル制約により待機時間を取得できませんでした。`
          : `Observed ${unknownDurationDataWaits} data lock wait sample(s), but wait duration was unavailable.`,
      );
    }
    if (unattributedMaxWaitMs > 0) {
      const secs = (unattributedMaxWaitMs / 1000).toFixed(unattributedMaxWaitMs >= 10000 ? 1 : 2).replace(/\.?0+$/, '');
      warnings.push(
        inputs.language === 'ja'
          ? `最大ロック待ち（${secs} 秒）には、操作表の個別 DDL に紐付かないクエリ（DML 等）での待機が含まれます。`
          : `Max lock wait (${secs}s) includes waiting on a query (such as DML) not tied to a single DDL row.`,
      );
    }
    const hasBlockingDdl = operations.some((o) => o.online === 'blocking');
    const hasUnknownDdl = operations.some((o) => o.online === 'unknown');

    if (!succeeded && inputs.keepOnFailure) {
      branchKept = true;
      core.info(`Keeping failed migration branch "${inputs.primaryName}" (keep-on-failure=true).`);
    }

    const report = {
      base: inputs.base,
      workingDirectory: inputs.workingDirectory,
      engine,
      succeeded,
      exitCode: execRes.exitCode,
      durationMs,
      maxLockWaitMs,
      hasBlockingDdl,
      hasUnknownDdl,
      operations,
      rowCountChanges,
      diff,
      warnings,
      errorOutput: succeeded ? '' : scrubSecrets(execRes.output, secretsSet),
      branchKept,
      branchName: inputs.primaryName,
    };

    const summaryLine = scrubSecrets(formatReportSummaryLine(report, inputs.language), secretsSet);
    const commentBody = scrubSecrets(
      formatPrComment(report, inputs.language, buildMarker(inputs.base, inputs.workingDirectory)),
      secretsSet,
    );

    let commentId = '';
    let commentUrl = '';
    const prNumber = context?.payload?.pull_request?.number;
    if (inputs.comment && Number.isInteger(prNumber) && prNumber > 0) {
      if (!inputs.githubToken) {
        core.warning('Skipping PR comment because github-token is empty.');
      } else if (octokitFactory && context?.repo?.owner && context?.repo?.repo) {
        const octokit = octokitFactory(inputs.githubToken);
        const res = await upsertPrComment({
          octokit,
          owner: context.repo.owner,
          repo: context.repo.repo,
          issueNumber: prNumber,
          marker: buildMarker(inputs.base, inputs.workingDirectory),
          body: commentBody,
        });
        commentId = String(res.id ?? '');
        commentUrl = String(res.htmlUrl ?? '');
      }
    }

    if (core.summary?.addRaw) {
      await core.summary.addRaw(commentBody).write();
    }

    const status = !succeeded ? 'failed' : hasBlockingDdl ? 'blocking-ddl' : 'passed';
    core.setOutput('summary', summaryLine);
    core.setOutput('status', status);
    core.setOutput('migration-count', String(operations.length));
    core.setOutput('duration-ms', String(Math.round(durationMs)));
    core.setOutput('max-lock-wait-ms', String(Math.round(maxLockWaitMs)));
    core.setOutput('has-blocking-ddl', String(hasBlockingDdl));
    core.setOutput('comment-id', commentId);
    core.setOutput('comment-url', commentUrl);

    if (inputs.failOn === 'error' && !succeeded) {
      throw new Error(summaryLine);
    }
    if (inputs.failOn === 'blocking-ddl' && (!succeeded || hasBlockingDdl)) {
      throw new Error(summaryLine);
    }

    return report;
  } catch (err) {
    const msg = scrubSecrets(err instanceof Error ? err.message : String(err), secretsSet);
    throw new Error(msg);
  } finally {
    if (adapter) {
      await adapter.close().catch(() => {});
    }
    if (primaryCreated && !branchKept) {
      const delTiming = {
        deadlineMs: now() + inputs.waitTimeoutMs,
        ...(sleep ? { sleep } : {}),
        now,
      };
      await deleteBranchAndWait(client, inputs.primaryName, delTiming, (m) => core.info(m)).catch((e) => {
        core.warning(scrubSecrets(`Failed to delete branch "${inputs.primaryName}": ${e.message}`, secretsSet));
      });
    }
    client.close();
  }
}
