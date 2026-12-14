import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { normalizeBranchName, resolveBranchName } from '../src/name.js';

const VALID_NAME_RE = /^[a-z](?:[a-z0-9]|-[a-z0-9])*$/;

describe('normalizeBranchName', () => {
  it('keeps valid names unchanged', () => {
    assert.equal(normalizeBranchName('pr-42'), 'pr-42');
    assert.equal(normalizeBranchName('feature-x'), 'feature-x');
  });

  it('lowercases and collapses separators to single hyphens', () => {
    assert.equal(normalizeBranchName('Feature/My_Branch--123!'), 'feature-my-branch-123');
    assert.equal(normalizeBranchName('  __PR_10__  '), 'pr-10');
  });

  it('prefixes names starting with a digit', () => {
    const out = normalizeBranchName('123-fix');
    assert.equal(out, 'b-123-fix');
    assert.match(out, VALID_NAME_RE);
  });

  it('truncates names longer than 32 chars with a deterministic hash suffix to avoid collisions', () => {
    const a = normalizeBranchName('feature-very-long-branch-name-alpha');
    const b = normalizeBranchName('feature-very-long-branch-name-beta');
    assert.ok(a.length <= 32, `expected <=32, got ${a.length}: ${a}`);
    assert.ok(b.length <= 32, `expected <=32, got ${b.length}: ${b}`);
    assert.match(a, VALID_NAME_RE);
    assert.match(b, VALID_NAME_RE);
    assert.notEqual(a, b);
    assert.equal(a, normalizeBranchName('feature-very-long-branch-name-alpha'));
  });

  it('produces valid <=32 char name even when digit-prefixed and long', () => {
    const out = normalizeBranchName('9999-very-long-numeric-branch-name-extra');
    assert.ok(out.length <= 32);
    assert.match(out, VALID_NAME_RE);
  });

  it('rejects empty or non-alphanumeric names', () => {
    assert.throws(() => normalizeBranchName(''), /invalid branch name/i);
    assert.throws(() => normalizeBranchName('---///___'), /invalid branch name/i);
  });
});

describe('resolveBranchName', () => {
  it('uses and normalizes explicit name when provided', () => {
    const out = resolveBranchName('My_Custom/Name', { payload: { pull_request: { number: 7 } }, runId: 99 });
    assert.equal(out, 'my-custom-name');
  });

  it('defaults to pr-<number> for pull_request events', () => {
    const out = resolveBranchName('', { payload: { pull_request: { number: 123 } }, runId: 999 });
    assert.equal(out, 'pr-123');
  });

  it('defaults to run-<runId> for non-PR events', () => {
    const out = resolveBranchName('', { payload: {}, runId: 987654321 });
    assert.equal(out, 'run-987654321');
  });

  it('throws when neither explicit name, PR number, nor runId is available', () => {
    assert.throws(() => resolveBranchName('', { payload: {}, runId: NaN }), /branch name/i);
    assert.throws(() => resolveBranchName('', { payload: {} }), /branch name/i);
  });
});
