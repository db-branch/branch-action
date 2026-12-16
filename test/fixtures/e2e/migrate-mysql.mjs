import mysql from 'mysql2/promise';

const scenario = process.argv[2];
if (!['light', 'table-copy', 'fail'].includes(scenario)) {
  console.error('Usage: node migrate-mysql.mjs <light|table-copy|fail>');
  process.exit(2);
}

const conn = await mysql.createConnection({
  host: process.env.DB_HOST,
  port: Number(process.env.DB_PORT),
  user: process.env.DB_USER,
  password: process.env.DB_PASSWORD,
  database: process.env.DB_DATABASE || 'shop',
  multipleStatements: true,
  ssl: { rejectUnauthorized: false },
});

try {
  if (scenario === 'light') {
    await conn.query('ALTER TABLE users ADD COLUMN note VARCHAR(255) NULL;');
    console.log('Applied light MySQL migration (INSTANT ADD COLUMN on users)');
  } else if (scenario === 'table-copy') {
    await conn.query('ALTER TABLE users MODIFY COLUMN email TEXT NOT NULL;');
    console.log('Applied table-copy MySQL migration (MODIFY COLUMN email TEXT NOT NULL on users)');
  } else if (scenario === 'fail') {
    await conn.query('ALTER TABLE users ADD COLUMN bad_col NON_EXISTENT_TYPE;');
  }
} finally {
  await conn.end();
}
