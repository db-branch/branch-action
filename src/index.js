import * as core from '@actions/core';
import * as github from '@actions/github';
import { runAction } from './action.js';

try {
  await runAction({ core, context: github.context });
} catch (err) {
  core.setFailed(err instanceof Error ? err.message : String(err));
}
