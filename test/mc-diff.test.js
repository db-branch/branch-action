import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { formatDiffBlock, unifiedDiff } from '../src/migration-check/diff.js';

describe('unifiedDiff', () => {
  it('returns empty diff when before and after match', () => {
    const res = unifiedDiff('CREATE TABLE users (id INT);\n', 'CREATE TABLE users (id INT);\n');
    assert.equal(res.diff, '');
    assert.equal(res.addedLines, 0);
    assert.equal(res.removedLines, 0);
    assert.equal(res.totalLines, 0);
  });

  it('produces unified diff hunks for added, modified, and removed lines', () => {
    const before = [
      'CREATE TABLE orders (',
      '  id BIGINT NOT NULL,',
      '  status VARCHAR(20) NOT NULL,',
      '  PRIMARY KEY (id)',
      ');',
    ].join('\n');
    const after = [
      'CREATE TABLE orders (',
      '  id BIGINT NOT NULL,',
      '  status VARCHAR(64) NOT NULL,',
      '  note TEXT,',
      '  PRIMARY KEY (id)',
      ');',
    ].join('\n');

    const res = unifiedDiff(before, after, { fromLabel: 'before.sql', toLabel: 'after.sql', contextLines: 1 });
    assert.match(res.diff, /^--- before\.sql\n\+\+\+ after\.sql\n@@ /);
    assert.match(res.diff, /^- {2}status VARCHAR\(20\) NOT NULL,/m);
    assert.match(res.diff, /^\+ {2}status VARCHAR\(64\) NOT NULL,/m);
    assert.match(res.diff, /^\+ {2}note TEXT,/m);
    assert.equal(res.addedLines, 2);
    assert.equal(res.removedLines, 1);
  });

  it('produces separate hunks for distant changes and handles large schemas', () => {
    const beforeLines = Array.from({ length: 20 }, (_, i) => `line ${i}`);
    const afterLines = [...beforeLines];
    afterLines[1] = 'line 1 changed';
    afterLines[18] = 'line 18 changed';
    const multiHunk = unifiedDiff(beforeLines.join('\n'), afterLines.join('\n'), { contextLines: 1 });
    assert.equal((multiHunk.diff.match(/@@ /g) || []).length, 2);

    const bigBefore = Array.from({ length: 1500 }, (_, i) => `a_${i}`).join('\n');
    const bigAfter = Array.from({ length: 1500 }, (_, i) => `b_${i}`).join('\n');
    const bigDiff = unifiedDiff(bigBefore, bigAfter);
    assert.equal(bigDiff.addedLines, 1500);
    assert.equal(bigDiff.removedLines, 1500);
  });

  it('wraps long diffs in a collapsible details block and renders short diffs inline', () => {
    const shortRes = unifiedDiff('a\n', 'b\n');
    const shortBlock = formatDiffBlock(shortRes, { maxLines: 25, maxChars: 1500, summaryLabel: 'Schema diff' });
    assert.ok(shortBlock.startsWith('```diff\n'));
    assert.ok(!shortBlock.includes('<details>'));

    const longBefore = Array.from({ length: 40 }, (_, i) => `col_${i} INT`).join('\n');
    const longAfter = Array.from({ length: 40 }, (_, i) => `col_${i} BIGINT`).join('\n');
    const longRes = unifiedDiff(longBefore, longAfter);
    const longBlock = formatDiffBlock(longRes, { maxLines: 25, maxChars: 1500, summaryLabel: 'Schema diff (80 lines)' });
    assert.ok(longBlock.startsWith('<details>\n<summary>Schema diff (80 lines)</summary>'));
    assert.ok(longBlock.includes('```diff\n'));
    assert.ok(longBlock.endsWith('</details>'));

    assert.equal(formatDiffBlock({ diff: '', totalLines: 0 }), '');
  });
});
