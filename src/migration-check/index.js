import * as core from '@actions/core';
import * as github from '@actions/github';
import { runMigrationCheck } from './runner.js';

try {
  await runMigrationCheck({
    core,
    context: github.context,
    octokitFactory: (token) => github.getOctokit(token),
  });
} catch (err) {
  core.setFailed(err instanceof Error ? err.message : String(err));
}
