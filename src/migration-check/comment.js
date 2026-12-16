import { formatDiffBlock } from './diff.js';

function formatSeconds(ms, lang) {
  if (ms === null || ms === undefined || !Number.isFinite(ms)) return '—';
  const secs = (ms / 1000).toFixed(ms >= 10000 ? 1 : 2).replace(/\.?0+$/, '');
  return lang === 'ja' ? `${secs} 秒` : `${secs}s`;
}

function escapeCell(text, maxLen = 90) {
  const oneLine = String(text ?? '')
    .replace(/\s+/g, ' ')
    .replaceAll('|', '\\|')
    .trim();
  if (oneLine.length <= maxLen) return oneLine;
  return `${oneLine.slice(0, maxLen - 1)}…`;
}

function formatOnlineLabel(op, lang) {
  const labels = {
    instant: lang === 'ja' ? 'INSTANT（オンライン）' : 'INSTANT (online)',
    inplace: lang === 'ja' ? 'INPLACE LOCK=NONE（オンライン）' : 'INPLACE LOCK=NONE (online)',
    online: lang === 'ja' ? 'オンライン' : 'Online',
    blocking: lang === 'ja' ? 'テーブルコピーまたはロックあり' : 'Table copy / locking',
    unknown: lang === 'ja' ? '不明' : 'Unknown',
  };
  const label = labels[op.online] ?? labels.unknown;
  if (op.reason && (op.online === 'blocking' || op.online === 'unknown')) {
    return `${label}: ${escapeCell(op.reason, 60)}`;
  }
  return label;
}

/**
 * Build hidden HTML marker so subsequent runs update the same PR comment.
 */
export function buildMarker(base, workingDirectory = '') {
  const scope = workingDirectory ? `${base}:${workingDirectory}` : base;
  return `<!-- db-branch:migration-check:${scope.replaceAll('-->', '')} -->`;
}

/**
 * Format the single-line conclusion placed at the top of the PR comment and summary output.
 */
export function formatReportSummaryLine(report, lang = 'en') {
  const dur = formatSeconds(report.durationMs, lang);
  const lock = formatSeconds(report.maxLockWaitMs, lang);
  const ops = report.operations ?? [];
  const count = ops.length;

  if (!report.succeeded) {
    return lang === 'ja'
      ? `マイグレーション失敗（${dur}、終了コード ${report.exitCode}）`
      : `Migration failed (${dur}, exit code ${report.exitCode})`;
  }

  if (count === 0) {
    return lang === 'ja'
      ? `マイグレーション実行完了（${dur}）、スキーマ変更なし、ロック待ち最大 ${lock}`
      : `Migration succeeded (${dur}), no schema changes, max lock wait ${lock}`;
  }

  const blocking = ops.find((o) => o.online === 'blocking');
  if (blocking) {
    const target = escapeCell(blocking.target || blocking.statement, 40);
    return lang === 'ja'
      ? `${count} 件の DDL、合計 ${dur}、ロック待ち最大 ${lock}、${target} の操作がテーブルコピーまたはロックあり`
      : `${count} DDL operations, total ${dur}, max lock wait ${lock}, ${target} requires table copy or locking`;
  }

  if (report.hasUnknownDdl || ops.some((o) => o.online === 'unknown')) {
    return lang === 'ja'
      ? `${count} 件の DDL、合計 ${dur}、ロック待ち最大 ${lock}、オンライン DDL 可否に不明あり`
      : `${count} DDL operations, total ${dur}, max lock wait ${lock}, online DDL status unknown for some changes`;
  }

  return lang === 'ja'
    ? `${count} 件の DDL、合計 ${dur}、ロック待ち最大 ${lock}、すべてオンライン DDL`
    : `${count} DDL operations, total ${dur}, max lock wait ${lock}, all online DDL`;
}

/**
 * Format the full PR comment Markdown body.
 */
export function formatPrComment(report, lang = 'en', marker = buildMarker(report.base, report.workingDirectory)) {
  const isJa = lang === 'ja';
  const summaryLine = formatReportSummaryLine(report, lang);
  const lines = [marker, `**${summaryLine}**`, ''];

  const ops = report.operations ?? [];
  if (ops.length > 0) {
    lines.push(
      isJa
        ? '| 操作 / 文 | 実行時間 | ロック待ち | 影響行数 | オンライン DDL |'
        : '| Operation / Statement | Duration | Lock Wait | Affected / Table Rows | Online DDL |',
      '|---|---:|---:|---:|---|',
    );
    for (const op of ops) {
      const stmt = `\`${escapeCell(op.statement || op.target, 70)}\``;
      const dur = formatSeconds(op.durationMs, lang);
      const lockWait = formatSeconds(op.lockWaitMs, lang);
      let rowImpact = '—';
      if (op.rowsAffected !== null && op.rowsAffected !== undefined) {
        rowImpact = isJa ? `${op.rowsAffected} 行` : `${op.rowsAffected} rows`;
      } else if (op.tableRows !== null && op.tableRows !== undefined) {
        const tag = op.tableRowsExact ? (isJa ? '正確' : 'exact') : (isJa ? '統計値' : 'estimated');
        rowImpact = `${op.tableRows} (${tag})`;
      }
      lines.push(`| ${stmt} | ${dur} | ${lockWait} | ${rowImpact} | ${formatOnlineLabel(op, lang)} |`);
    }
    lines.push('');
  }

  const rowChanges = report.rowCountChanges ?? [];
  if (rowChanges.length > 0) {
    lines.push(
      isJa ? '### テーブル行数の変化' : '### Table row count changes',
      '',
      isJa ? '| テーブル | 適用前 | 適用後 | 差分 | 計測方法 |' : '| Table | Before | After | Delta | Method |',
      '|---|---:|---:|---:|---|',
    );
    for (const rc of rowChanges) {
      const beforeVal = rc.before === null || rc.before === undefined ? '—' : String(rc.before);
      const afterVal = rc.after === null || rc.after === undefined ? '—' : String(rc.after);
      const delta =
        rc.before !== null && rc.before !== undefined && rc.after !== null && rc.after !== undefined
          ? rc.after - rc.before >= 0
            ? `+${rc.after - rc.before}`
            : String(rc.after - rc.before)
          : '—';
      const exact = rc.afterExact ?? rc.beforeExact;
      const method = exact ? (isJa ? '正確' : 'exact') : (isJa ? '統計値' : 'estimated');
      lines.push(`| \`${rc.schema}.${rc.table}\` | ${beforeVal} | ${afterVal} | ${delta} | ${method} |`);
    }
    lines.push('');
  }

  if (report.diff && report.diff.diff) {
    const diffTitle = isJa
      ? `スキーマ差分（${report.diff.totalLines} 行）`
      : `Schema diff (${report.diff.totalLines} lines)`;
    lines.push(isJa ? '### スキーマ差分' : '### Schema diff', '');
    lines.push(formatDiffBlock(report.diff, { summaryLabel: diffTitle }), '');
  }

  if (report.warnings && report.warnings.length > 0) {
    lines.push(isJa ? '### 注意' : '### Notes', '');
    for (const w of report.warnings) {
      lines.push(`- ${w}`);
    }
    lines.push('');
  }

  if (!report.succeeded) {
    lines.push(isJa ? '### エラー詳細' : '### Error details', '');
    if (report.errorOutput) {
      lines.push('```text', report.errorOutput.slice(-2000), '```', '');
    }
    if (report.branchKept) {
      lines.push(
        isJa
          ? `デバッグ用にブランチ \`${report.branchName}\` を残しました（\`keep-on-failure: true\`）。`
          : `Branch \`${report.branchName}\` was kept for debugging (\`keep-on-failure: true\`).`,
      );
    }
  }

  return `${lines.join('\n').trim()}\n`;
}

/**
 * Find an existing PR comment containing `marker` and update it, or create a new one.
 */
export async function upsertPrComment({ octokit, owner, repo, issueNumber, marker, body }) {
  let existing = null;
  let page = 1;

  while (!existing) {
    const { data } = await octokit.rest.issues.listComments({
      owner,
      repo,
      issue_number: issueNumber,
      per_page: 100,
      page,
    });
    if (!Array.isArray(data) || data.length === 0) {
      break;
    }
    existing = data.find((c) => typeof c.body === 'string' && c.body.includes(marker)) ?? null;
    if (data.length < 100) {
      break;
    }
    page++;
  }

  if (existing) {
    const { data } = await octokit.rest.issues.updateComment({
      owner,
      repo,
      comment_id: existing.id,
      body,
    });
    return { id: data.id, htmlUrl: data.html_url, updated: true };
  }

  const { data } = await octokit.rest.issues.createComment({
    owner,
    repo,
    issue_number: issueNumber,
    body,
  });
  return { id: data.id, htmlUrl: data.html_url, updated: false };
}
