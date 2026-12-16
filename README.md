# db-branch GitHub Action

[日本語 (README.ja.md)](README.ja.md)

Create an isolated MySQL, MariaDB, or PostgreSQL database branch for every pull request in seconds, run migrations and tests against real data, preview migration safety on PR comments, and delete branches automatically when the PR closes.

## Quick start

```yaml
name: PR Database
on:
  pull_request:
    types: [opened, synchronize, reopened, closed]

jobs:
  test:
    if: github.event.action != 'closed'
    runs-on: ubuntu-latest # or self-hosted for private networks
    steps:
      - uses: actions/checkout@v4
      - id: db
        uses: db-branch/branch-action@v1
        with:
          host: ${{ vars.DB_BRANCH_HOST }}       # e.g. https://db.example.com:7080
          token: ${{ secrets.DB_BRANCH_TOKEN }}   # branches-scoped API token
          ca-cert: ${{ vars.DB_BRANCH_CA_CERT }}  # optional PEM for self-signed TLS
          base: prod-masked
      - env:
          DATABASE_URL: ${{ steps.db.outputs.url }}
        run: |
          npm run migrate
          npm test

  cleanup:
    if: github.event.action == 'closed'
    runs-on: ubuntu-latest
    steps:
      - uses: db-branch/branch-action@v1
        with:
          command: delete
          host: ${{ vars.DB_BRANCH_HOST }}
          token: ${{ secrets.DB_BRANCH_TOKEN }}
          ca-cert: ${{ vars.DB_BRANCH_CA_CERT }}
```

By default, PR events name the branch `pr-<number>` (`run-<run_id>` on other events), keep a `24h` TTL safety net, and reuse the existing branch on new pushes (`if-exists: reuse`).

---

## Inputs

| Input | Required | Default | Description |
|---|---|---|---|
| `host` | Yes | — | db-branch server HTTPS URL (e.g. `https://db.example.com:7080`). Plain `http://` is rejected. |
| `token` | Yes | — | db-branch API token (`Authorization: Bearer dbb_...`). Use a `branches`-scoped service token. |
| `command` | No | `create` | Operation to perform: `create` or `delete`. |
| `base` | For `create` | — | Base database name to clone from (latest snapshot). |
| `name` | No | `pr-<number>` / `run-<run_id>` | Branch name. Automatically normalized to db-branch rules (`a-z`, `0-9`, `-`, max 32 chars). |
| `ttl` | No | `24h` | Branch lifetime (Go duration such as `24h` or `30m`). Pass `""` for server default. |
| `record` | No | `false` | Record transaction history for point-in-time restore (requires the history module (no licence key needed) and a MySQL 8.0+ base). |
| `ca-cert` | No | — | PEM-encoded certificate for self-signed db-branch nodes. |
| `insecure-skip-tls-verify` | No | `false` | **Deprecated / insecure.** Disables TLS certificate verification. Prefer `ca-cert`. |
| `wait-timeout` | No | `5m` | Maximum time to wait for branch creation, reset, or deletion. |
| `wake-timeout` | No | `120s` | Maximum time to wait when resuming a paused branch. |
| `if-exists` | No | `reuse` | Behavior when the branch already exists on `create`: `reuse`, `reset`, or `fail`. |

## Outputs

| Output | Description |
|---|---|
| `name` | Normalized branch name |
| `host` | Database server hostname or IP |
| `port` | Database server port |
| `user` | Database username |
| `password` | Database password (**automatically masked** via `core.setSecret`) |
| `database` | Default database name from the DSN (`postgres` for PostgreSQL, empty for MySQL/MariaDB) |
| `url` | Full connection DSN URL (**automatically masked** via `core.setSecret`) |

On `command: delete`, only `name` is set. Deleting a branch that does not exist succeeds without error.

## Handling pushes to an existing PR (`if-exists`)

| Mode | Behavior when `pr-<number>` already exists |
|---|---|
| `reuse` (default) | Waits if the branch is provisioning, resumes it if `paused` (auto-paused or manually paused) within `wake-timeout`, then outputs its connection details as-is. Works on both `db-branch` v0.8.0+ (`wake=true` / `resume`) and older servers (which ignore `wake` and use the existing `resume` API). |
| `reset` | Resumes the branch first if `paused`, then resets it (`POST /v1/branches/{name}/reset`) back to its initial post-`init_sql` state before outputting connection details. |
| `fail` | Fails the step immediately. |

## Self-signed TLS certificates

db-branch nodes generate a self-signed TLS certificate by default. Fetch it once and store it in a repository/organization variable (`DB_BRANCH_CA_CERT`):

```sh
curl -sk https://db.example.com:7080/tls.pem
```

Pass its PEM text to `ca-cert`:

```yaml
- uses: db-branch/branch-action@v1
  with:
    host: https://db.example.com:7080
    token: ${{ secrets.DB_BRANCH_TOKEN }}
    ca-cert: ${{ vars.DB_BRANCH_CA_CERT }}
    base: prod-masked
```

> **Warning:** `insecure-skip-tls-verify: true` is **deprecated and insecure**. It disables server certificate verification and exposes your API token and database credentials to man-in-the-middle attacks. Use `ca-cert` instead.

## Self-hosted runners (private networks)

Most db-branch clusters live inside a VPC or private network that GitHub-hosted runners cannot reach. Run both `test` and `cleanup` jobs on a `self-hosted` runner inside the same network (see [examples/self-hosted.yml](examples/self-hosted.yml)):

```yaml
jobs:
  test:
    if: github.event.action != 'closed'
    runs-on: self-hosted
    steps:
      - uses: actions/checkout@v4
      - id: db
        uses: db-branch/branch-action@v1
        with:
          host: https://db-branch.internal:7080
          token: ${{ secrets.DB_BRANCH_TOKEN }}
          ca-cert: ${{ vars.DB_BRANCH_CA_CERT }}
          base: prod-masked
```

## Examples

- [PostgreSQL PR workflow with migrations](examples/pr-postgres.yml)
- [MySQL PR workflow with migrations](examples/pr-mysql.yml)
- [Self-hosted runner with self-signed TLS](examples/self-hosted.yml)
- [PR migration check (MySQL)](examples/migration-check-mysql.yml)
- [PR migration check (PostgreSQL)](examples/migration-check-postgres.yml)

---

## Migration Check (`db-branch/branch-action/migration-check@v1`)

Run your migration command against a disposable db-branch clone on every pull request and post (or update) a single PR comment showing:

1. **One-line conclusion** at the top (migration count, total duration, max lock wait, and any table-copying / blocking DDL).
2. **Schema diff** (`diff` block, automatically collapsed when long): normalized `information_schema` DDL for MySQL 8.0/8.4 & MariaDB, or normalized `pg_dump --schema-only` (with `pg_catalog` fallback) for PostgreSQL 16–18.
3. **Lock wait sampling**: concurrent polling of `performance_schema.metadata_locks` / `data_lock_waits` + `information_schema.PROCESSLIST` (MySQL/MariaDB) or `pg_locks` + `pg_stat_activity` (PostgreSQL).
4. **Table row counts**: exact `COUNT(*)` up to `row-count-threshold` (default `100000`) and catalog statistics above, labeled explicitly.
5. **Online DDL classification**:
   - **MySQL / MariaDB**: captures executed statements (via `performance_schema`, `general_log`, or `PROCESSLIST`) and replays each `ALTER TABLE` on a second disposable branch with `ALGORITHM=INSTANT` and `ALGORITHM=INPLACE, LOCK=NONE`. Note: on `db-branch` 0.7+, the default `light` MySQL profile disables `performance_schema`; enable `db-branch settings set core branch.mysql_performance_schema=true` if you want full statement capture and `INSTANT`/`INPLACE` dry-run probing. Otherwise, uncaptured changes are reported honestly as `Unknown`.
   - **PostgreSQL 16–18**: evaluates observed `pg_locks` (`AccessExclusiveLock`, `ShareLock`, etc.) and PostgreSQL DDL rules (e.g. `ADD COLUMN` with non-volatile default on PG 11+ is metadata-only, while `ALTER COLUMN TYPE`, `SET NOT NULL`, and non-`CONCURRENTLY` indexes block). Ambiguous operations are reported as `Unknown`.

### Quick start (`migration-check@v1`)

```yaml
name: Migration Check
on:
  pull_request:
    types: [opened, synchronize, reopened]

permissions:
  contents: read
  pull-requests: write

jobs:
  migration-check:
    runs-on: ubuntu-latest # or self-hosted
    steps:
      - uses: actions/checkout@v4
      - uses: db-branch/branch-action/migration-check@v1
        with:
          host: ${{ vars.DB_BRANCH_HOST }}
          token: ${{ secrets.DB_BRANCH_TOKEN }}
          ca-cert: ${{ vars.DB_BRANCH_CA_CERT }}
          base: prod-masked
          migrate-command: npx prisma migrate deploy
          fail-on: blocking-ddl
          language: en
```

Connection environment variables (`DATABASE_URL`, `DB_HOST`, `DB_PORT`, `DB_USER`, `DB_PASSWORD`, `DB_DATABASE`, `DB_NAME`, `DB_BRANCH_NAME`) are passed to `migrate-command`, and passwords/DSNs are automatically masked. Disposable branches are always deleted after the check (pass `keep-on-failure: true` to inspect a failed branch).

### `migration-check` Inputs

| Input | Required | Default | Description |
|---|---|---|---|
| `host` | Yes | — | db-branch server HTTPS URL (`https://<node>:7080`). |
| `token` | Yes | — | db-branch API token (`branches` scope recommended). |
| `base` | Yes | — | Base database name to clone from. |
| `migrate-command` | Yes | — | Shell command to run migrations (e.g. `npx prisma migrate deploy`, `bundle exec rails db:migrate`, `flyway migrate`, `atlas migrate apply`). |
| `name` | No | `mc-<pr>-<run_id>` | Disposable branch name prefix (normalized to <=32 chars; dry-run branch appends `-ddl`). |
| `ttl` | No | `1h` | Safety-net branch lifetime (Go duration). |
| `ca-cert` | No | — | PEM certificate for self-signed TLS nodes. |
| `insecure-skip-tls-verify` | No | `false` | Deprecated / insecure. Disables TLS verification. |
| `wait-timeout` | No | `5m` | Maximum time to wait for branch creation or deletion. |
| `wake-timeout` | No | `120s` | Maximum time to wait if a disposable branch is observed `paused` while waiting. |
| `fail-on` | No | `error` | When to fail the step: `none`, `blocking-ddl`, or `error`. |
| `comment` | No | `true` | Create or update a single PR comment with the report. |
| `language` | No | `en` | Report language: `en` or `ja`. |
| `keep-on-failure` | No | `false` | Keep the primary disposable branch if `migrate-command` fails. |
| `github-token` | No | `${{ github.token }}` | Token used to post/update PR comments. |
| `database` | No | — | Optional database/schema override. |
| `row-count-threshold` | No | `100000` | Exact `COUNT(*)` threshold; larger tables use catalog estimates. |
| `lock-poll-interval` | No | `100ms` | Lock-wait sampling interval (Go duration). |
| `working-directory` | No | — | Working directory for `migrate-command`. |

### `migration-check` Outputs

| Output | Description |
|---|---|
| `summary` | Single-line conclusion summary |
| `status` | `passed`, `failed`, or `blocking-ddl` |
| `migration-count` | Number of detected DDL operations |
| `duration-ms` | Migration execution time in milliseconds |
| `max-lock-wait-ms` | Maximum observed lock wait in milliseconds |
| `has-blocking-ddl` | `true` if any DDL was classified as table-copying or lock-blocking |
| `comment-id` | ID of the created or updated PR comment |
| `comment-url` | HTML URL of the created or updated PR comment |

## Naming, non-PR events, and security notes

- **Token scope:** Create a dedicated `branches`-scoped service token (`db-branch token create gha-ci --scope branches --ttl 720h`). Never put a `full`-scope token in CI.
- **Non-PR events:** On `push`, `workflow_dispatch`, or `schedule`, the default branch name is `run-<run_id>` (e.g. `run-123456789`). Pair it with a short `ttl` or a `delete` step with `if: always()`.
- **Multi-repo clusters (name collisions):** Branch names are unique across the entire db-branch cluster and limited to 32 characters. If multiple repositories share one cluster, PR #1 in two repos would both default to `pr-1`. Override `name` with a repo prefix:
  ```yaml
  name: myrepo-pr-${{ github.event.pull_request.number }}
  ```
  Names longer than 32 characters are deterministically truncated with a 6-character SHA-256 suffix so distinct long names do not collide.
- **Fork pull requests:** GitHub Actions does not pass `secrets.DB_BRANCH_TOKEN` to `pull_request` workflows triggered from forks. When `token` is empty on a fork PR, this action fails with a clear explanation. To avoid exposing secrets or internal databases to untrusted fork code, keep using `pull_request` (not `pull_request_target` with PR code checkout) or gate the job with `if: github.event.pull_request.head.repo.full_name == github.repository`.
