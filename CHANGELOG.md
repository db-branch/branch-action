# Changelog

All notable changes to `db-branch/branch-action` are documented in this file.

## [1.1.0] - Unreleased (Release Candidate)

### Added
- **Migration Check sub-action (`db-branch/branch-action/migration-check@v1`)**:
  - Creates a disposable db-branch clone per PR run, captures normalized pre- and post-migration schema DDLs, runs `migrate-command`, samples lock waits concurrently, measures table row count changes (exact `COUNT(*)` up to `row-count-threshold`, catalog statistics above), and cleans up the disposable branch automatically (unless `keep-on-failure: true` on failure).
  - **MySQL 8.0 / 8.4 & MariaDB 10.11 / 11.4 support**: normalizes DDL from `information_schema`, samples `performance_schema.metadata_locks` / `data_lock_waits` and `information_schema.PROCESSLIST`, captures executed statements via `performance_schema` (`events_statements_history_long` / `events_statements_history`), `general_log`, or `PROCESSLIST`, and probes each `ALTER TABLE` on a second disposable branch with `ALGORITHM=INSTANT` and `ALGORITHM=INPLACE, LOCK=NONE`.
  - **PostgreSQL 16–18 support**: normalizes `pg_dump --schema-only` output (with automatic `pg_catalog` fallback when `pg_dump` is unavailable or mismatches the server major version), samples `pg_locks` + `pg_stat_activity`, and classifies online vs. blocking DDL operations conservatively (marking ambiguous operations as `unknown`).
  - **Single updating PR comment**: maintains one PR comment per check via a hidden HTML marker with a 1-line conclusion at the top, per-operation metrics table, row count delta table, and collapsible unified schema diff. Supports `language: en | ja`, `fail-on: none | blocking-ddl | error`, and `GITHUB_STEP_SUMMARY`.
- Examples (`examples/migration-check-mysql.yml`, `examples/migration-check-postgres.yml`), E2E fixtures (`test/fixtures/e2e/`), and Japanese documentation (`README.ja.md`).

### Release Notes Draft (`v1.1.0`)
- Added `db-branch/branch-action/migration-check@v1` to preview schema diffs, execution duration, lock waits, row count impacts, and online DDL safety directly on pull requests for MySQL 8.0/8.4, MariaDB, and PostgreSQL 16–18.
- Existing `db-branch/branch-action@v1` (`create` / `delete`) inputs and outputs remain 100% backwards-compatible.

## [1.0.0] - 2026-11-28

### Added
- Initial release of `db-branch/branch-action@v1` to create, reuse/reset, and delete isolated MySQL, MariaDB, and PostgreSQL branches per pull request.
