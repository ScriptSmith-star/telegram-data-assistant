import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { acquireInstanceLock } from '../src/db/lock.js';
import { openDatabase } from '../src/db/index.js';
import { runMigrations } from '../src/db/migrate.js';
import { createRepos } from '../src/db/repos/index.js';
import { backupSqliteDatabase, verifySqliteDatabase } from '../scripts/sqlite-backup.js';

describe('instance lockfile and WAL SQLite backup/restore', () => {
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

    // Release frees lock for next instance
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

  it('performs online WAL backup while open and restores cleanly after deletion', async () => {
    const dir = makeDir();
    const dbPath = path.join(dir, 'bot.db');
    const backupPath = path.join(dir, 'backups', 'bot-bak.db');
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

    // Run backup while writer connection is still open in WAL mode (no checkpoint required)
    await backupSqliteDatabase(dbPath, backupPath);
    const check = verifySqliteDatabase(backupPath);
    expect(check.ok).toBe(true);
    expect(check.result).toBe('ok');

    // Simulate restart / destructive loss of primary DB + WAL/SHM sidecars
    db.close();
    fs.rmSync(dbPath, { force: true });
    fs.rmSync(`${dbPath}-wal`, { force: true });
    fs.rmSync(`${dbPath}-shm`, { force: true });

    // Restore from backup and reopen
    fs.copyFileSync(backupPath, dbPath);
    const restored = openDatabase(dbPath);
    try {
      const rRepos = createRepos(restored);
      expect(rRepos.users.findById(42)?.role).toBe('owner');
      expect(rRepos.watchlist.listForUser(42).map((w) => w.symbol)).toEqual(['BTC']);
    } finally {
      restored.close();
    }
  });
});
