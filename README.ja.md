# db-branch GitHub Action

[English (README.md)](README.md)

プルリクエストごとに独立した MySQL / MariaDB / PostgreSQL のデータベース Branch を数秒で起動し、マイグレーションとテストの実行や、PR 上でのマイグレーション事前検証（スキーマ差分・実行時間・ロック待ち・影響行数・オンライン DDL 判定）を行い、PR クローズ時に自動削除します。

## クイックスタート（PR ブランチの作成・削除）

```yaml
name: PR Database
on:
  pull_request:
    types: [opened, synchronize, reopened, closed]

jobs:
  test:
    if: github.event.action != 'closed'
    runs-on: ubuntu-latest # 社内ネットワークの場合は self-hosted
    steps:
      - uses: actions/checkout@v4
      - id: db
        uses: db-branch/branch-action@v1
        with:
          host: ${{ vars.DB_BRANCH_HOST }}       # 例: https://db.example.com:7080
          token: ${{ secrets.DB_BRANCH_TOKEN }}   # branches スコープの API トークン
          ca-cert: ${{ vars.DB_BRANCH_CA_CERT }}  # 自己署名 TLS 用の PEM（任意）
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

既存ブランチの再利用（`command: create`, `if-exists: reuse`）や `migration-check` でのブランチ待機中に `paused`（自動停止または手動停止）を検知した場合は、`wake-timeout`（既定 `120s`）の範囲で自動的に起動（`resume`）してから接続情報を返します（`v0.8.0` より前の `wake` パラメータを無視するサーバーでも従来の `resume` API で同様に動作します）。

`branch-action@v1` の `wake-timeout`（任意、既定 `120s`）で一時停止中ブランチの起動待機上限を指定できます。

## マイグレーション事前チェック（`db-branch/branch-action/migration-check@v1`）

PR の更新ごとに使い捨ての db-branch ブランチを作り、`migrate-command` を実行して以下を **1 つの PR コメント** にまとめて更新し続けます。

1. **先頭の 1 行結論**: DDL 件数・合計時間・最大ロック待ち・テーブルコピーやロックを伴う DDL の有無。
2. **スキーマ差分（`diff` 形式）**: MySQL 8.0/8.4 / MariaDB は `information_schema` から生成した正規化 DDL、PostgreSQL 16〜18 は `pg_dump --schema-only`（未導入や版不一致時は `pg_catalog` フォールバック）を正規化して比較し、長い差分は自動で折りたたみます。
3. **ロック待ち計測**: 実行中に別接続から `performance_schema.metadata_locks` / `data_lock_waits`・`information_schema.PROCESSLIST`（MySQL/MariaDB）または `pg_locks` / `pg_stat_activity`（PostgreSQL）を一定間隔でサンプリングします。
4. **テーブル行数の変化**: `row-count-threshold`（既定 `100000`）以下のテーブルのみ正確な `COUNT(*)` を行い、超過テーブルは統計値であることを明記します。
5. **オンライン DDL 判定**:
   - **MySQL / MariaDB**: 実行文（`performance_schema` / `general_log` / `PROCESSLIST`）を取り出し、同じ Base から作った 2 本目の使い捨てブランチで `ALGORITHM=INSTANT` および `ALGORITHM=INPLACE, LOCK=NONE` を試行して判定します。なお db-branch 0.7+ の既定 `light` プロファイルでは `performance_schema=OFF` のため、完全な文取得とオンライン判定を行う場合はクラスター側で `db-branch settings set core branch.mysql_performance_schema=true` を有効にしてください（未取得の文は推測せず「不明」と出力します）。
   - **PostgreSQL 16〜18**: 観測したロック（`AccessExclusiveLock` / `ShareLock` 等）と PostgreSQL の既知規則（PG 11+ の非揮発デフォルト付き `ADD COLUMN` は軽量、`ALTER COLUMN TYPE` / `SET NOT NULL` / 非 `CONCURRENTLY` インデックスはロックあり等）で判定し、断定できない操作は「不明」と出力します。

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
    runs-on: ubuntu-latest # 社内ネットワークの場合は self-hosted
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
          language: ja
```

`migrate-command` には既存アクションと同じ環境変数（`DATABASE_URL`, `DB_HOST`, `DB_PORT`, `DB_USER`, `DB_PASSWORD`, `DB_DATABASE`, `DB_NAME`, `DB_BRANCH_NAME`）が渡され、パスワードと DSN はログおよびコメントから自動的にマスクされます。使い捨てブランチは失敗時も含め検証後に削除されます（失敗時に残して調査したい場合は `keep-on-failure: true`）。

### 主な入力（`migration-check@v1`）

| 入力 | 必須 | 既定値 | 内容 |
|---|---|---|---|
| `host` | 必須 | — | db-branch サーバーの HTTPS URL |
| `token` | 必須 | — | `branches` スコープの API トークン |
| `base` | 必須 | — | クローン元の Base 名 |
| `migrate-command` | 必須 | — | マイグレーションコマンド（`npx prisma migrate deploy`, `bundle exec rails db:migrate`, `flyway migrate`, `atlas migrate apply` 等） |
| `name` | 任意 | `mc-<pr>-<run_id>` | 使い捨てブランチ名接頭辞（32 文字以内に正規化） |
| `ttl` | 任意 | `1h` | 安全網としてのブランチ TTL |
| `wait-timeout` | 任意 | `5m` | ブランチ作成・削除の待機上限 |
| `wake-timeout` | 任意 | `120s` | 待機中に `paused` を検知した場合の起動待機上限 |
| `fail-on` | 任意 | `error` | 失敗条件（`none` / `blocking-ddl` / `error`） |
| `comment` | 任意 | `true` | PR コメントの投稿・更新を行うか |
| `language` | 任意 | `en` | コメントの言語（`en` / `ja`） |
| `keep-on-failure` | 任意 | `false` | 失敗時に 1 本目の使い捨てブランチを残すか |
| `github-token` | 任意 | `${{ github.token }}` | PR コメント投稿用 GitHub トークン |
| `database` | 任意 | — | 対象 DB/スキーマの上書き |
| `row-count-threshold` | 任意 | `100000` | 正確な `COUNT(*)` を行う推定行数上限 |
| `lock-poll-interval` | 任意 | `100ms` | ロック待ちサンプリング間隔 |
| `working-directory` | 任意 | — | `migrate-command` の実行ディレクトリ |

### サンプル集

- [PostgreSQL PR ワークフロー](examples/pr-postgres.yml)
- [MySQL PR ワークフロー](examples/pr-mysql.yml)
- [セルフホストランナー（自己署名 TLS）](examples/self-hosted.yml)
- [マイグレーションチェック（MySQL）](examples/migration-check-mysql.yml)
- [マイグレーションチェック（PostgreSQL）](examples/migration-check-postgres.yml)
