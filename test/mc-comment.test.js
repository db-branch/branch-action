import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildMarker,
  formatPrComment,
  formatReportSummaryLine,
  upsertPrComment,
} from '../src/migration-check/comment.js';

describe('PR comment formatting', () => {
  const sampleReport = {
    base: 'shop',
    workingDirectory: '',
    engine: 'mysql',
    succeeded: true,
    exitCode: 0,
    durationMs: 4200,
    maxLockWaitMs: 800,
    hasBlockingDdl: true,
    hasUnknownDdl: false,
    operations: [
      {
        statement: 'ALTER TABLE users ADD COLUMN nick VARCHAR(50)',
        durationMs: 20,
        lockWaitMs: 0,
        rowsAffected: 0,
        tableRows: 1200,
        tableRowsExact: true,
        online: 'instant',
        reason: '',
      },
      {
        statement: 'ALTER TABLE orders MODIFY COLUMN status TEXT',
        durationMs: 4100,
        lockWaitMs: 800,
        rowsAffected: 50000,
        tableRows: 2500000,
        tableRowsExact: false,
        online: 'blocking',
        reason: 'Cannot change column type INPLACE',
      },
    ],
    rowCountChanges: [
      { schema: 'shop', table: 'orders', before: 2500000, after: 2500000, beforeExact: false, afterExact: false },
      { schema: 'shop', table: 'schema_migrations', before: 2, after: 4, beforeExact: true, afterExact: true },
    ],
    diff: {
      diff: '--- before\n+++ after\n@@ -1,2 +1,2 @@\n-status varchar(20)\n+status text',
      addedLines: 1,
      removedLines: 1,
      totalLines: 5,
    },
    warnings: [],
    errorOutput: '',
    branchKept: false,
    branchName: 'mc-42-100',
  };

  it('formats single-line summary and full comment in Japanese and English', () => {
    const jaSummary = formatReportSummaryLine(sampleReport, 'ja');
    assert.match(jaSummary, /2 件の DDL/);
    assert.match(jaSummary, /4\.2 秒/);
    assert.match(jaSummary, /0\.8 秒/);
    assert.match(jaSummary, /テーブルコピーまたはロックあり/);

    const enSummary = formatReportSummaryLine(sampleReport, 'en');
    assert.match(enSummary, /2 DDL operations/);
    assert.match(enSummary, /4\.2s/);
    assert.match(enSummary, /0\.8s/);
    assert.match(enSummary, /table copy or locking/i);

    const marker = buildMarker('shop', '');
    const jaBody = formatPrComment(sampleReport, 'ja', marker);
    assert.ok(jaBody.startsWith(marker));
    assert.ok(jaBody.includes(jaSummary));
    assert.match(jaBody, /INSTANT/);
    assert.match(jaBody, /統計値/);
    assert.match(jaBody, /正確/);
    assert.match(jaBody, /```diff/);

    const enBody = formatPrComment(sampleReport, 'en', marker);
    assert.match(enBody, /estimated/);
    assert.match(enBody, /exact/);
  });

  it('formats failure, no-change, and unknown-DDL comments cleanly', () => {
    const failReport = {
      ...sampleReport,
      succeeded: false,
      exitCode: 1,
      durationMs: 1200,
      hasBlockingDdl: false,
      operations: [],
      rowCountChanges: [],
      diff: { diff: '', totalLines: 0 },
      errorOutput: 'ERROR 1064 (42000): syntax error',
      branchKept: true,
    };
    const failBody = formatPrComment(failReport, 'ja', buildMarker('shop', 'apps/api'));
    assert.match(failBody, /マイグレーション失敗/);
    assert.match(failBody, /終了コード 1/);
    assert.match(failBody, /ERROR 1064/);
    assert.match(failBody, /mc-42-100/);

    const unknownReport = {
      ...sampleReport,
      hasBlockingDdl: false,
      hasUnknownDdl: true,
      operations: [{ statement: 'ALTER TABLE x ...', durationMs: null, lockWaitMs: 0, online: 'unknown', reason: 'performance_schema OFF' }],
    };
    assert.match(formatReportSummaryLine(unknownReport, 'ja'), /不明/);
    assert.match(formatReportSummaryLine(unknownReport, 'en'), /unknown/i);
  });
});

describe('upsertPrComment', () => {
  it('updates an existing comment matching the marker instead of creating a duplicate', async () => {
    const marker = buildMarker('shop', '');
    let updatedId = null;
    let created = false;
    const octokit = {
      rest: {
        issues: {
          listComments: async ({ page }) => ({
            data: page === 1
              ? [
                  { id: 10, body: 'unrelated comment' },
                  { id: 25, body: `${marker}\nold body` },
                ]
              : [],
          }),
          updateComment: async ({ comment_id, body }) => {
            updatedId = comment_id;
            return { data: { id: comment_id, html_url: 'https://github.com/o/r/pull/1#issuecomment-25', body } };
          },
          createComment: async () => {
            created = true;
            return { data: { id: 99, html_url: 'https://github.com/o/r/pull/1#issuecomment-99' } };
          },
        },
      },
    };

    const res = await upsertPrComment({
      octokit,
      owner: 'o',
      repo: 'r',
      issueNumber: 1,
      marker,
      body: `${marker}\nnew body`,
    });
    assert.equal(updatedId, 25);
    assert.equal(created, false);
    assert.equal(res.updated, true);
    assert.equal(res.id, 25);
  });

  it('creates a new comment when no comment has the marker', async () => {
    const marker = buildMarker('pgshop', '');
    let createdBody = '';
    const octokit = {
      rest: {
        issues: {
          listComments: async () => ({ data: [{ id: 1, body: 'other' }] }),
          updateComment: async () => {
            throw new Error('should not update');
          },
          createComment: async ({ body }) => {
            createdBody = body;
            return { data: { id: 77, html_url: 'https://github.com/o/r/pull/2#issuecomment-77' } };
          },
        },
      },
    };

    const res = await upsertPrComment({
      octokit,
      owner: 'o',
      repo: 'r',
      issueNumber: 2,
      marker,
      body: `${marker}\nfresh`,
    });
    assert.equal(res.updated, false);
    assert.equal(res.id, 77);
    assert.match(createdBody, /fresh/);
  });
});
