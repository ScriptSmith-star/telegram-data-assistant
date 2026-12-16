import fs from 'node:fs';
import path from 'node:path';

export interface InstanceLock {
  readonly lockPath: string;
  release(): void;
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    // EPERM means the process exists and belongs to another user.
    return code === 'EPERM';
  }
}

function readLockPid(lockPath: string): number | null {
  try {
    const raw = fs.readFileSync(lockPath, 'utf8').trim();
    const parsed = JSON.parse(raw) as { pid?: unknown };
    return typeof parsed.pid === 'number' && Number.isInteger(parsed.pid) ? parsed.pid : null;
  } catch {
    return null;
  }
}

/**
 * Prevents two concurrent bot processes from sharing the same SQLite database file
 * or running duplicate Telegram long-polling loops.
 * Returns a no-op lock for in-memory databases.
 */
export function acquireInstanceLock(
  dbPath: string,
  options: { checkAlive?: (pid: number) => boolean; pid?: number } = {},
): InstanceLock {
  if (dbPath === ':memory:') {
    return { lockPath: ':memory:', release: () => {} };
  }

  const checkAlive = options.checkAlive ?? isProcessAlive;
  const currentPid = options.pid ?? process.pid;
  const resolvedDb = path.resolve(dbPath);
  const lockPath = `${resolvedDb}.lock`;
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });

  const payload = JSON.stringify({
    pid: currentPid,
    startedAt: new Date().toISOString(),
  });

  const tryCreate = (): number => {
    const fd = fs.openSync(lockPath, 'wx', 0o600);
    try {
      fs.writeFileSync(fd, `${payload}\n`, 'utf8');
    } finally {
      fs.closeSync(fd);
    }
    return currentPid;
  };

  try {
    tryCreate();
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== 'EEXIST') throw err;

    const existingPid = readLockPid(lockPath);
    if (existingPid !== null && existingPid !== currentPid && checkAlive(existingPid)) {
      throw new Error(
        `Another Telegram Data Assistant instance appears to be running (PID ${existingPid}, lock: ${lockPath}). ` +
          'Stop the existing process before starting a second instance against the same SQLite database.',
      );
    }

    // Stale or corrupt lockfile from an exited process — remove and retry atomically once.
    try {
      fs.unlinkSync(lockPath);
    } catch (unlinkErr) {
      if ((unlinkErr as NodeJS.ErrnoException).code !== 'ENOENT') throw unlinkErr;
    }

    try {
      tryCreate();
    } catch (retryErr) {
      if ((retryErr as NodeJS.ErrnoException).code === 'EEXIST') {
        throw new Error(`Failed to acquire instance lock (${lockPath}); another instance acquired it concurrently.`);
      }
      throw retryErr;
    }
  }

  let released = false;
  const release = (): void => {
    if (released) return;
    released = true;
    try {
      const ownerPid = readLockPid(lockPath);
      if (ownerPid === currentPid || ownerPid === null) {
        fs.unlinkSync(lockPath);
      }
    } catch {
      // Ignore ENOENT during shutdown
    }
  };

  return { lockPath, release };
}
