import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import {
  backupSqliteDatabase,
  restoreSqliteDatabase,
  verifySqliteDatabase,
} from '../scripts/sqlite-backup.js';
import { openDatabase } from '../src/db/index.js';
import { acquireInstanceLock } from '../src/db/lock.js';
import { runMigrations } from '../src/db/migrate.js';
import { createRepos } from '../src/db/repos/index.js';

describe('instance lockfile and atomic WAL SQLite backup/restore', () => {
  const dirs: string[] = [];

  function makeDir(): string {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), 'tda-lock-bak-'));
    dirs.push(d);
    return d;
  }

  afterEach(() => {
    while (dirs.length > 0) {
      const d = dirs.pop();
      if (d) fs.rmSync(d, { recursive: true, force: true });
    }
  });

  it('blocks a second live instance and reclaims stale locks', () => {
    const dbPath = path.join(makeDir(), 'bot.db');
    const lock1 = acquireInstanceLock(dbPath, { pid: 11111, checkAlive: () => true });
    expect(fs.existsSync(lock1.lockPath)).toBe(true);

    expect(() => acquireInstanceLock(dbPath, { pid: 22222, checkAlive: () => true })).toThrow(
      /Another Telegram Data Assistant instance/,
    );

    lock1.release();
    expect(fs.existsSync(lock1.lockPath)).toBe(false);

    const lock2 = acquireInstanceLock(dbPath, { pid: 22222, checkAlive: () => true });
    expect(fs.existsSync(lock2.lockPath)).toBe(true);

    // Dead PID lock is reclaimed automatically
    const lock3 = acquireInstanceLock(dbPath, { pid: 33333, checkAlive: () => false });
    expect(fs.existsSync(lock3.lockPath)).toBe(true);
    lock3.release();
    expect(fs.existsSync(lock3.lockPath)).toBe(false);

    // In-memory DB returns no-op lock
    const mem = acquireInstanceLock(':memory:');
    expect(mem.lockPath).toBe(':memory:');
    mem.release();
  });

  it('blocks concurrent lock against a real OS child process and releases cleanly on SIGTERM', async () => {
    const dir = makeDir();
    const dbPath = path.join(dir, 'real.db');
    const script = path.join(dir, 'holder.mjs');
    const lockModule = path.resolve(process.cwd(), 'dist', 'db', 'lock.js');
    fs.writeFileSync(
      script,
      [
        `import { acquireInstanceLock } from ${JSON.stringify(lockModule)};`,
        `const lock = acquireInstanceLock(${JSON.stringify(dbPath)});`,
        `process.on('SIGTERM', () => { lock.release(); process.exit(0); });`,
        `process.stdout.write('LOCKED\\n');`,
        `setInterval(() => {}, 1000);`,
      ].join('\n'),
      'utf8',
    );

    // Ensure dist/db/lock.js exists (skip if running standalone without build)
    if (!fs.existsSync(lockModule)) {
      const child = spawn(process.execPath, ['-e', 'process.stdout.write("READY\\n"); setInterval(()=>{},1000);']);
      await new Promise<void>((res) => child.stdout.once('data', () => res()));
      fs.writeFileSync(`${dbPath}.lock`, JSON.stringify({ pid: child.pid, startedAt: new Date().toISOString() }));
      expect(() => acquireInstanceLock(dbPath)).toThrow(/Another Telegram Data Assistant instance/);
      child.kill('SIGKILL');
      await new Promise<void>((res) => child.once('exit', () => res()));
      const reclaimed = acquireInstanceLock(dbPath);
      reclaimed.release();
      return;
    }

    const child = spawn(process.execPath, [script], { stdio: ['ignore', 'pipe', 'pipe'] });
    await new Promise<void>((resolve, reject) => {
      child.stdout.once('data', (buf: Buffer) => {
        if (buf.toString().includes('LOCKED')) resolve();
      });
      child.once('error', reject);
      child.once('exit', (code) => reject(new Error(`Holder exited early with ${code}`)));
    });

    try {
      expect(() => acquireInstanceLock(dbPath)).toThrow(/Another Telegram Data Assistant instance/);
      child.kill('SIGTERM');
      const exitCode = await new Promise<number | null>((resolve) => child.once('exit', resolve));
      expect(exitCode).toBe(0);
      expect(fs.existsSync(`${dbPath}.lock`)).toBe(false);

      const next = acquireInstanceLock(dbPath);
      expect(fs.existsSync(next.lockPath)).toBe(true);
      next.release();
      expect(fs.existsSync(`${dbPath}.lock`)).toBe(false);
    } finally {
      if (child.exitCode === null) child.kill('SIGKILL');
    }
  });

  it('performs atomic WAL backup, preserves prior valid backup on failure, rejects corrupt files, and restores safely', async () => {
    const dir = makeDir();
    const dbPath = path.join(dir, 'bot.db');
    const backupDir = path.join(dir, 'backups');
    const backupPath = path.join(backupDir, 'bot-bak.db');
    const now = Date.now();

    const db = openDatabase(dbPath);
    runMigrations(db, undefined, now);
    const repos = createRepos(db);
    repos.users.create({
      telegramId: 42,
      username: 'alice',
      firstName: 'Alice',
      role: 'owner',
      status: 'active',
      tz: 'UTC',
      nowMs: now,
    });
    repos.watchlist.add(42, 'BTC', now);

    // Backup while writer connection is still open in WAL mode
    const res = await backupSqliteDatabase(dbPath, backupPath);
    expect(res.integrity).toBe('ok');
    const originalBytes = fs.readFileSync(backupPath);
    // No lingering .tmp-* files
    expect(fs.readdirSync(backupDir).filter((f) => f.includes('.tmp-'))).toEqual([]);

    // Corrupt source must fail WITHOUT destroying the existing valid backup
    const corruptSrc = path.join(dir, 'corrupt.db');
    fs.writeFileSync(corruptSrc, 'definitely not a sqlite database');
    await expect(backupSqliteDatabase(corruptSrc, backupPath)).rejects.toThrow();
    expect(fs.readFileSync(backupPath).equals(originalBytes)).toBe(true);
    expect(fs.readdirSync(backupDir).filter((f) => f.includes('.tmp-'))).toEqual([]);

    // verifySqliteDatabase & restoreSqliteDatabase reject corrupt backup
    expect(() => verifySqliteDatabase(corruptSrc)).toThrow();
    expect(() => restoreSqliteDatabase(corruptSrc, path.join(dir, 'target.db'))).toThrow();

    // verifySqliteDatabase detects foreign-key violations
    const fkDbPath = path.join(dir, 'fk-bad.db');
    const fkDb = new Database(fkDbPath);
    fkDb.exec('PRAGMA foreign_keys = OFF; CREATE TABLE p(id INTEGER PRIMARY KEY); CREATE TABLE c(id INTEGER PRIMARY KEY, pid INTEGER REFERENCES p(id)); INSERT INTO c VALUES (1, 999);');
    fkDb.close();
    const fkCheck = verifySqliteDatabase(fkDbPath);
    expect(fkCheck.ok).toBe(false);
    expect(fkCheck.result).toContain('FK violations');

    // Simulate destructive loss + stale WAL/SHM + active lock guard on restore
    db.close();
    const lock = acquireInstanceLock(dbPath);
    expect(() => restoreSqliteDatabase(backupPath, dbPath)).toThrow(/locked/i);
    lock.release();

    fs.rmSync(dbPath, { force: true });
    fs.writeFileSync(`${dbPath}-wal`, 'stale-wal');
    fs.writeFileSync(`${dbPath}-shm`, 'stale-shm');
    restoreSqliteDatabase(backupPath, dbPath);
    expect(fs.existsSync(`${dbPath}-wal`)).toBe(false);
    expect(fs.existsSync(`${dbPath}-shm`)).toBe(false);

    const restored = openDatabase(dbPath);
    try {
      const rRepos = createRepos(restored);
      expect(rRepos.users.findById(42)?.role).toBe('owner');
      expect(rRepos.watchlist.listForUser(42).map((w) => w.symbol)).toEqual(['BTC']);
    } finally {
      restored.close();
    }

    // CLI entrypoint end-to-end (backup, verify, restore)
    const cliBak = path.join(dir, 'cli-bak.db');
    const cliTarget = path.join(dir, 'cli-restored.db');
    const out1 = JSON.parse(execFileSync('npx', ['tsx', 'scripts/sqlite-backup.ts', 'backup', dbPath, cliBak], { encoding: 'utf8' })) as { ok: boolean };
    expect(out1.ok).toBe(true);
    const out2 = JSON.parse(execFileSync('npx', ['tsx', 'scripts/sqlite-backup.ts', 'verify', cliBak], { encoding: 'utf8' })) as { ok: boolean };
    expect(out2.ok).toBe(true);
    const out3 = JSON.parse(execFileSync('npx', ['tsx', 'scripts/sqlite-backup.ts', 'restore', cliBak, cliTarget], { encoding: 'utf8' })) as { ok: boolean };
    expect(out3.ok).toBe(true);
  });
});
