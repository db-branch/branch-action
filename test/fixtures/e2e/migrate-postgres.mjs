import pg from 'pg';

const scenario = process.argv[2];
if (!['light', 'table-copy', 'fail'].includes(scenario)) {
  console.error('Usage: node migrate-postgres.mjs <light|table-copy|fail>');
  process.exit(2);
}

const client = new pg.Client({
  connectionString: process.env.DATABASE_URL,
});
await client.connect();

try {
  if (scenario === 'light') {
    await client.query("ALTER TABLE public.users ADD COLUMN nickname text DEFAULT 'anon';");
    console.log('Applied light PostgreSQL migration (PG 11+ ADD COLUMN with non-volatile DEFAULT)');
  } else if (scenario === 'table-copy') {
    await client.query(`
      ALTER TABLE public.users ALTER COLUMN email TYPE varchar(200);
      CREATE INDEX idx_users_email ON public.users (email);
    `);
    console.log('Applied blocking PostgreSQL migration (ALTER COLUMN TYPE + non-concurrent CREATE INDEX)');
  } else if (scenario === 'fail') {
    await client.query('ALTER TABLE public.users ADD COLUMN bad_col invalid_pg_type;');
  }
} finally {
  await client.end();
}
