import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';

export async function backupSqliteDatabase(srcPath: string, dstPath: string): Promise<void> {
  const resolvedSrc = path.resolve(srcPath);
  const resolvedDst = path.resolve(dstPath);
  if (!fs.existsSync(resolvedSrc)) {
    throw new Error(`Source database not found: ${resolvedSrc}`);
  }
  if (resolvedSrc === resolvedDst) {
    throw new Error('Destination backup path must differ from source database path.');
  }
  fs.mkdirSync(path.dirname(resolvedDst), { recursive: true });
  if (fs.existsSync(resolvedDst)) {
    fs.unlinkSync(resolvedDst);
  }

  // Uses SQLite's Online Backup API — safe while the database is open in WAL mode.
  const src = new Database(resolvedSrc, { readonly: true, fileMustExist: true });
  try {
    await src.backup(resolvedDst);
  } finally {
    src.close();
  }
}

export function verifySqliteDatabase(dbPath: string): { ok: boolean; result: string } {
  const resolved = path.resolve(dbPath);
  if (!fs.existsSync(resolved)) {
    throw new Error(`Database file not found: ${resolved}`);
  }
  const db = new Database(resolved, { readonly: true, fileMustExist: true });
  try {
    const result = db.pragma('integrity_check', { simple: true }) as string;
    const fkRows = db.pragma('foreign_key_check') as unknown[];
    const ok = result === 'ok' && fkRows.length === 0;
    return { ok, result: fkRows.length === 0 ? result : `${result} (${fkRows.length} FK violations)` };
  } finally {
    db.close();
  }
}

async function main(): Promise<void> {
  const [cmd, arg1, arg2] = process.argv.slice(2);
  if (cmd === 'backup' && arg1 && arg2) {
    await backupSqliteDatabase(arg1, arg2);
    const check = verifySqliteDatabase(arg2);
    if (!check.ok) {
      throw new Error(`Backup verification failed: ${check.result}`);
    }
    const size = fs.statSync(arg2).size;
    console.log(JSON.stringify({ ok: true, action: 'backup', src: arg1, dst: arg2, sizeBytes: size, integrity: check.result }));
    return;
  }
  if (cmd === 'verify' && arg1) {
    const check = verifySqliteDatabase(arg1);
    console.log(JSON.stringify({ action: 'verify', path: arg1, ...check }));
    if (!check.ok) process.exit(1);
    return;
  }
  console.error('Usage:\n  tsx scripts/sqlite-backup.ts backup <src.db> <dst.db>\n  tsx scripts/sqlite-backup.ts verify <file.db>');
  process.exit(2);
}

const isEntrypoint = process.argv[1] && path.resolve(process.argv[1]).endsWith('sqlite-backup.ts');
if (isEntrypoint) {
  main().catch((err: unknown) => {
    console.error('Backup error:', err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
