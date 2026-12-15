import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { FakeClock } from '../src/clock.js';
import { type AppDatabase, openDatabase } from '../src/db/index.js';
import { runMigrations } from '../src/db/migrate.js';
import { type Repos, createRepos } from '../src/db/repos/index.js';
import { createLogger } from '../src/logger.js';
import { EventsService } from '../src/services/events.js';

export interface TempDbContext {
  dbPath: string;
  dir: string;
  db: AppDatabase;
  repos: Repos;
  clock: FakeClock;
  events: EventsService;
  cleanup: () => void;
}

export function createTempDb(initialIso = '2026-01-15T12:00:00.000Z'): TempDbContext {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tda-test-'));
  const dbPath = path.join(dir, 'bot.db');
  const db = openDatabase(dbPath);
  const clock = new FakeClock(new Date(initialIso));
  runMigrations(db, undefined, clock.nowMs());
  const repos = createRepos(db);
  const logger = createLogger({ level: 'silent', pretty: false });
  const events = new EventsService(repos.events, logger, clock);

  return {
    dbPath,
    dir,
    db,
    repos,
    clock,
    events,
    cleanup: () => {
      try {
        if (db.open) db.close();
      } catch {
        // ignore
      }
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}
