import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig } from '../config.js';
import { type AppDatabase, openDatabase } from './index.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const DEFAULT_MIGRATIONS_DIR = path.resolve(__dirname, '../../migrations');

export interface MigrationResult {
  applied: string[];
  skipped: string[];
}

export function runMigrations(
  db: AppDatabase,
  migrationsDir: string = DEFAULT_MIGRATIONS_DIR,
  nowMs: number = Date.now(),
): MigrationResult {
  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      applied_at INTEGER NOT NULL
    );
  `);

  if (!fs.existsSync(migrationsDir)) {
    throw new Error(`Migrations directory not found: ${migrationsDir}`);
  }

  const files = fs
    .readdirSync(migrationsDir)
    .filter((f) => /^\d+_.*\.sql$/.test(f))
    .sort((a, b) => a.localeCompare(b));

  const appliedRows = db
    .prepare('SELECT version FROM schema_migrations ORDER BY version')
    .all() as Array<{ version: string }>;
  const appliedSet = new Set(appliedRows.map((r) => r.version));

  const insertStmt = db.prepare(
    'INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)',
  );

  const applied: string[] = [];
  const skipped: string[] = [];

  for (const file of files) {
    const version = file.split('_')[0] ?? file;
    if (appliedSet.has(version)) {
      skipped.push(file);
      continue;
    }

    const sql = fs.readFileSync(path.join(migrationsDir, file), 'utf8');
    const applyOne = db.transaction(() => {
      db.exec(sql);
      insertStmt.run(version, file, nowMs);
    });
    applyOne();
    applied.push(file);
  }

  return { applied, skipped };
}

const isEntrypoint =
  process.argv[1] !== undefined &&
  (process.argv[1].endsWith('/migrate.ts') || process.argv[1].endsWith('/migrate.js'));

if (isEntrypoint) {
  const config = loadConfig();
  const db = openDatabase(config.databasePath);
  try {
    const result = runMigrations(db);
    console.log(
      `Migrations complete on ${config.databasePath}: ${result.applied.length} applied, ${result.skipped.length} already up to date.`,
    );
    if (result.applied.length > 0) {
      for (const name of result.applied) {
        console.log(`  + ${name}`);
      }
    }
  } finally {
    db.close();
  }
}
