#!/usr/bin/env node
/**
 * Idempotent Postgres migration runner.
 * ─────────────────────────────────────────────────────────────────────────────
 * Applies `infrastructure/postgres/schema.sql` once, then every file in
 * `infrastructure/migrations/` in filename order, recording each applied file
 * in a `_migrations` tracking table so re-deploys never re-run or skip a file.
 *
 * Intended to run as a Render `preDeployCommand` (or manually / in CI) before
 * the application starts serving traffic:
 *
 *   DATABASE_URL=postgresql://... node scripts/migrate.js
 *
 * `infrastructure/postgres/init-roles.sql` is intentionally NOT applied here —
 * it creates local superuser/app roles for docker-compose's Postgres image via
 * docker-entrypoint-initdb.d and assumes local-dev-only credentials. Managed
 * Postgres providers (including Render) do not allow creating SUPERUSER roles,
 * so role separation is a local-dev convenience only for now.
 */
const fs = require('fs');
const path = require('path');
const { Client } = require('pg');

const INFRA_DIR = path.join(__dirname, '..', 'infrastructure');
const SCHEMA_FILE = path.join(INFRA_DIR, 'postgres', 'schema.sql');
const MIGRATIONS_DIR = path.join(INFRA_DIR, 'migrations');

async function ensureTrackingTable(client) {
  await client.query(`
    CREATE TABLE IF NOT EXISTS _migrations (
      id TEXT PRIMARY KEY,
      applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )
  `);
}

async function isApplied(client, id) {
  const { rows } = await client.query('SELECT 1 FROM _migrations WHERE id = $1', [id]);
  return rows.length > 0;
}

async function applyFile(client, id, filePath) {
  const sql = fs.readFileSync(filePath, 'utf8');
  console.log(`→ Applying ${id} ...`);
  await client.query('BEGIN');
  try {
    await client.query(sql);
    await client.query('INSERT INTO _migrations (id) VALUES ($1)', [id]);
    await client.query('COMMIT');
    console.log(`✅ Applied ${id}`);
  } catch (err) {
    await client.query('ROLLBACK');
    throw new Error(`Migration "${id}" failed: ${err.message}`);
  }
}

async function main() {
  const DATABASE_URL = process.env.DATABASE_URL;
  if (!DATABASE_URL) {
    throw new Error('DATABASE_URL must be set in the environment.');
  }

  const client = new Client({
    connectionString: DATABASE_URL,
    ssl: process.env.DATABASE_SSL === 'false' ? false : { rejectUnauthorized: false },
  });

  await client.connect();
  try {
    await ensureTrackingTable(client);

    const schemaId = '0000_schema.sql';
    if (!(await isApplied(client, schemaId))) {
      await applyFile(client, schemaId, SCHEMA_FILE);
    } else {
      console.log(`↷ Skipping ${schemaId} (already applied)`);
    }

    const migrationFiles = fs.existsSync(MIGRATIONS_DIR)
      ? fs
          .readdirSync(MIGRATIONS_DIR)
          .filter((f) => f.endsWith('.sql'))
          .sort()
      : [];

    for (const file of migrationFiles) {
      if (await isApplied(client, file)) {
        console.log(`↷ Skipping ${file} (already applied)`);
        continue;
      }
      await applyFile(client, file, path.join(MIGRATIONS_DIR, file));
    }

    console.log('✅ Database is up to date.');
  } finally {
    await client.end();
  }
}

main().catch((err) => {
  console.error('❌ Migration failed:', err.message);
  process.exit(1);
});
