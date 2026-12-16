import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';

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

/**
 * Performs an online WAL-safe SQLite backup via a temporary file in the destination
 * directory, verifies PRAGMA integrity_check and foreign_key_check, and atomically
 * renames it into place so an existing valid backup is never overwritten on failure.
 */
export async function backupSqliteDatabase(srcPath: string, dstPath: string): Promise<{ integrity: string }> {
  const resolvedSrc = path.resolve(srcPath);
  const resolvedDst = path.resolve(dstPath);
  if (!fs.existsSync(resolvedSrc)) {
    throw new Error(`Source database not found: ${resolvedSrc}`);
  }
  if (resolvedSrc === resolvedDst) {
    throw new Error('Destination backup path must differ from source database path.');
  }
  fs.mkdirSync(path.dirname(resolvedDst), { recursive: true });

  const tmpPath = `${resolvedDst}.tmp-${process.pid}-${crypto.randomBytes(6).toString('hex')}`;
  try {
    const src = new Database(resolvedSrc, { readonly: true, fileMustExist: true });
    try {
      await src.backup(tmpPath);
    } finally {
      src.close();
    }

    // Fold any WAL frames into the standalone backup file and switch to rollback journal
    // so the resulting backup is a single self-contained file with no -wal/-shm sidecars.
    const compact = new Database(tmpPath);
    try {
      compact.pragma('wal_checkpoint(TRUNCATE)');
      compact.pragma('journal_mode = DELETE');
    } finally {
      compact.close();
    }
    fs.rmSync(`${tmpPath}-wal`, { force: true });
    fs.rmSync(`${tmpPath}-shm`, { force: true });

    const check = verifySqliteDatabase(tmpPath);
    fs.rmSync(`${tmpPath}-wal`, { force: true });
    fs.rmSync(`${tmpPath}-shm`, { force: true });
    if (!check.ok) {
      throw new Error(`Backup verification failed: ${check.result}`);
    }

    try {
      fs.chmodSync(tmpPath, 0o600);
    } catch {
      // Best-effort on filesystems without POSIX mode support
    }

    fs.renameSync(tmpPath, resolvedDst);
    fs.rmSync(`${resolvedDst}-wal`, { force: true });
    fs.rmSync(`${resolvedDst}-shm`, { force: true });
    return { integrity: check.result };
  } catch (err) {
    for (const p of [tmpPath, `${tmpPath}-wal`, `${tmpPath}-shm`]) {
      try {
        fs.rmSync(p, { force: true });
      } catch {
        // Ignore cleanup error
      }
    }
    throw err;
  }
}

/**
 * Safely restores a verified backup file onto targetPath using an atomic rename
 * and removes stale -wal/-shm sidecars. Refuses to overwrite while target is locked.
 */
export function restoreSqliteDatabase(backupPath: string, targetPath: string): void {
  const resolvedBackup = path.resolve(backupPath);
  const resolvedTarget = path.resolve(targetPath);
  if (!fs.existsSync(resolvedBackup)) {
    throw new Error(`Backup file not found: ${resolvedBackup}`);
  }
  if (resolvedBackup === resolvedTarget) {
    throw new Error('Backup path must differ from target database path.');
  }
  const lockPath = `${resolvedTarget}.lock`;
  if (fs.existsSync(lockPath)) {
    throw new Error(`Target database appears locked (${lockPath}). Stop the running instance before restoring.`);
  }
  const check = verifySqliteDatabase(resolvedBackup);
  if (!check.ok) {
    throw new Error(`Refusing to restore invalid backup: ${check.result}`);
  }

  fs.mkdirSync(path.dirname(resolvedTarget), { recursive: true });
  const tmpPath = `${resolvedTarget}.restore-${process.pid}-${crypto.randomBytes(6).toString('hex')}`;
  try {
    fs.copyFileSync(resolvedBackup, tmpPath);
    fs.renameSync(tmpPath, resolvedTarget);
    fs.rmSync(`${resolvedTarget}-wal`, { force: true });
    fs.rmSync(`${resolvedTarget}-shm`, { force: true });
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {
      // Ignore cleanup error
    }
    throw err;
  }
}

async function main(): Promise<void> {
  const [cmd, arg1, arg2] = process.argv.slice(2);
  if (cmd === 'backup' && arg1 && arg2) {
    const { integrity } = await backupSqliteDatabase(arg1, arg2);
    const size = fs.statSync(arg2).size;
    console.log(JSON.stringify({ ok: true, action: 'backup', src: arg1, dst: arg2, sizeBytes: size, integrity }));
    return;
  }
  if (cmd === 'verify' && arg1) {
    const check = verifySqliteDatabase(arg1);
    console.log(JSON.stringify({ action: 'verify', path: arg1, ...check }));
    if (!check.ok) process.exit(1);
    return;
  }
  if (cmd === 'restore' && arg1 && arg2) {
    restoreSqliteDatabase(arg1, arg2);
    console.log(JSON.stringify({ ok: true, action: 'restore', backup: arg1, target: arg2 }));
    return;
  }
  console.error(
    'Usage:\n' +
      '  tsx scripts/sqlite-backup.ts backup <src.db> <dst.db>\n' +
      '  tsx scripts/sqlite-backup.ts verify <file.db>\n' +
      '  tsx scripts/sqlite-backup.ts restore <backup.db> <target.db>',
  );
  process.exit(2);
}

const isEntrypoint =
  process.argv[1] !== undefined &&
  (path.resolve(process.argv[1]).endsWith('sqlite-backup.ts') ||
    path.resolve(process.argv[1]).endsWith('sqlite-backup.js'));
if (isEntrypoint) {
  main().catch((err: unknown) => {
    console.error('Backup error:', err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
