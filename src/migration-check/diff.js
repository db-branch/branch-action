function splitLines(text) {
  const normalized = String(text ?? '').replace(/\r\n/g, '\n');
  if (!normalized) return [];
  const lines = normalized.split('\n');
  if (lines.length > 0 && lines[lines.length - 1] === '') {
    lines.pop();
  }
  return lines;
}

/**
 * Compute line-level edit operations via LCS dynamic programming (with prefix/suffix trimming).
 */
function diffLines(a, b) {
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) {
    start++;
  }
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--;
    endB--;
  }

  const ops = [];
  for (let i = 0; i < start; i++) {
    ops.push({ type: 'eq', line: a[i] });
  }

  const midA = a.slice(start, endA);
  const midB = b.slice(start, endB);
  const n = midA.length;
  const m = midB.length;

  // Fallback to simple block replacement for huge schemas to avoid O(n*m) memory blowup.
  if (n * m > 2_000_000) {
    for (const line of midA) ops.push({ type: 'del', line });
    for (const line of midB) ops.push({ type: 'add', line });
  } else if (n > 0 || m > 0) {
    const dp = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
    for (let i = n - 1; i >= 0; i--) {
      for (let j = m - 1; j >= 0; j--) {
        if (midA[i] === midB[j]) {
          dp[i][j] = dp[i + 1][j + 1] + 1;
        } else {
          dp[i][j] = dp[i + 1][j] >= dp[i][j + 1] ? dp[i + 1][j] : dp[i][j + 1];
        }
      }
    }
    let i = 0;
    let j = 0;
    while (i < n && j < m) {
      if (midA[i] === midB[j]) {
        ops.push({ type: 'eq', line: midA[i] });
        i++;
        j++;
      } else if (dp[i + 1][j] >= dp[i][j + 1]) {
        ops.push({ type: 'del', line: midA[i] });
        i++;
      } else {
        ops.push({ type: 'add', line: midB[j] });
        j++;
      }
    }
    while (i < n) ops.push({ type: 'del', line: midA[i++] });
    while (j < m) ops.push({ type: 'add', line: midB[j++] });
  }

  for (let i = endA; i < a.length; i++) {
    ops.push({ type: 'eq', line: a[i] });
  }
  return ops;
}

/**
 * Compute a unified diff between two schema DDL texts.
 *
 * @param {string} beforeText
 * @param {string} afterText
 * @param {{ fromLabel?: string, toLabel?: string, contextLines?: number }} [opts]
 * @returns {{ diff: string, addedLines: number, removedLines: number, totalLines: number }}
 */
export function unifiedDiff(beforeText, afterText, { fromLabel = 'before', toLabel = 'after', contextLines = 3 } = {}) {
  const a = splitLines(beforeText);
  const b = splitLines(afterText);
  const ops = diffLines(a, b);

  let addedLines = 0;
  let removedLines = 0;
  const changeIndices = [];
  for (let idx = 0; idx < ops.length; idx++) {
    if (ops[idx].type === 'add') {
      addedLines++;
      changeIndices.push(idx);
    } else if (ops[idx].type === 'del') {
      removedLines++;
      changeIndices.push(idx);
    }
  }

  if (changeIndices.length === 0) {
    return { diff: '', addedLines: 0, removedLines: 0, totalLines: 0 };
  }

  // Track 1-based line numbers at each op index.
  const lineA = new Int32Array(ops.length + 1);
  const lineB = new Int32Array(ops.length + 1);
  lineA[0] = 1;
  lineB[0] = 1;
  for (let idx = 0; idx < ops.length; idx++) {
    lineA[idx + 1] = lineA[idx] + (ops[idx].type !== 'add' ? 1 : 0);
    lineB[idx + 1] = lineB[idx] + (ops[idx].type !== 'del' ? 1 : 0);
  }

  // Group nearby changes into hunks.
  const hunks = [];
  let hunkStart = Math.max(0, changeIndices[0] - contextLines);
  let hunkEnd = Math.min(ops.length - 1, changeIndices[0] + contextLines);
  for (let c = 1; c < changeIndices.length; c++) {
    const nextStart = Math.max(0, changeIndices[c] - contextLines);
    const nextEnd = Math.min(ops.length - 1, changeIndices[c] + contextLines);
    if (nextStart <= hunkEnd + 1) {
      hunkEnd = nextEnd;
    } else {
      hunks.push([hunkStart, hunkEnd]);
      hunkStart = nextStart;
      hunkEnd = nextEnd;
    }
  }
  hunks.push([hunkStart, hunkEnd]);

  const out = [`--- ${fromLabel}`, `+++ ${toLabel}`];
  for (const [start, end] of hunks) {
    const startA = lineA[start];
    const startB = lineB[start];
    const countA = lineA[end + 1] - startA;
    const countB = lineB[end + 1] - startB;
    out.push(`@@ -${startA},${countA} +${startB},${countB} @@`);
    for (let idx = start; idx <= end; idx++) {
      const op = ops[idx];
      const prefix = op.type === 'eq' ? ' ' : op.type === 'del' ? '-' : '+';
      out.push(`${prefix}${op.line}`);
    }
  }

  const diff = out.join('\n');
  return {
    diff,
    addedLines,
    removedLines,
    totalLines: out.length,
  };
}

/**
 * Format a unified diff result for Markdown, collapsing long diffs in <details>.
 *
 * @param {{ diff: string, totalLines: number }} diffResult
 * @param {{ maxLines?: number, maxChars?: number, summaryLabel?: string }} [opts]
 * @returns {string}
 */
export function formatDiffBlock(diffResult, { maxLines = 25, maxChars = 1500, summaryLabel = 'Schema diff' } = {}) {
  if (!diffResult || !diffResult.diff) {
    return '';
  }
  const codeBlock = `\`\`\`diff\n${diffResult.diff}\n\`\`\``;
  if (diffResult.totalLines > maxLines || diffResult.diff.length > maxChars) {
    return `<details>\n<summary>${summaryLabel}</summary>\n\n${codeBlock}\n\n</details>`;
  }
  return codeBlock;
}
