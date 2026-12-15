import { afterEach, describe, expect, it } from 'vitest';
import { checkDatabaseHealth, getDatabaseSizeBytes } from '../src/db/index.js';
import { runMigrations } from '../src/db/migrate.js';
import { CLAIM_TIMEOUT_MS, SKIPPED_NOTIFICATIONS_DISABLED } from '../src/db/repos/notifications.js';
import { createTempDb, type TempDbContext } from './helpers.js';

describe('database, migrations, repos, and events', () => {
  const contexts: TempDbContext[] = [];

  function makeCtx(iso?: string): TempDbContext {
    const ctx = createTempDb(iso);
    contexts.push(ctx);
    return ctx;
  }

  afterEach(() => {
    while (contexts.length > 0) {
      contexts.pop()?.cleanup();
    }
  });

  it('enables WAL, foreign keys, and applies migrations idempotently', () => {
    const ctx = makeCtx();
    const journal = ctx.db.pragma('journal_mode', { simple: true }) as string;
    const fk = ctx.db.pragma('foreign_keys', { simple: true }) as number;
    expect(journal.toLowerCase()).toBe('wal');
    expect(fk).toBe(1);
    expect(checkDatabaseHealth(ctx.db)).toBe(true);
    expect(getDatabaseSizeBytes(ctx.db, ctx.dbPath)).toBeGreaterThan(0);

    const second = runMigrations(ctx.db);
    expect(second.applied).toEqual([]);
    expect(second.skipped.length).toBeGreaterThanOrEqual(1);
  });

  it('manages users, pagination, roles, and cascading deletes', () => {
    const { repos, clock } = makeCtx();
    const owner = repos.users.upsertOwner(1, 'UTC', clock.nowMs());
    expect(owner.role).toBe('owner');
    expect(owner.status).toBe('active');

    repos.users.create({
      telegramId: 2,
      username: 'alice',
      firstName: 'Alice',
      role: 'admin',
      status: 'active',
      tz: 'Europe/Amsterdam',
      nowMs: clock.nowMs(),
    });
    repos.users.create({
      telegramId: 3,
      username: 'bob',
      firstName: 'Bob',
      role: 'user',
      status: 'blocked',
      tz: 'UTC',
      nowMs: clock.nowMs(),
    });

    const page1 = repos.users.listPaginated(2, 0);
    expect(page1.total).toBe(3);
    expect(page1.rows.map((r) => r.telegram_id)).toEqual([1, 2]);
    expect(repos.users.listActive().map((r) => r.telegram_id)).toEqual([1, 2]);
    expect(repos.users.listAdmins().map((r) => r.telegram_id)).toEqual([1, 2]);

    repos.watchlist.add(3, 'BTC', clock.nowMs());
    expect(repos.watchlist.countForUser(3)).toBe(1);
    expect(repos.users.delete(3)).toBe(true);
    expect(repos.watchlist.countForUser(3)).toBe(0);
  });

  it('enforces single-use invites and expiry', () => {
    const { repos, clock } = makeCtx();
    repos.users.upsertOwner(1, 'UTC', clock.nowMs());
    repos.users.create({
      telegramId: 10,
      role: 'user',
      status: 'active',
      tz: 'UTC',
      nowMs: clock.nowMs(),
    });
    repos.users.create({
      telegramId: 11,
      role: 'user',
      status: 'active',
      tz: 'UTC',
      nowMs: clock.nowMs(),
    });

    repos.invites.create({
      code: 'INV123',
      role: 'user',
      createdBy: 1,
      expiresAt: clock.nowMs() + 3600_000,
      nowMs: clock.nowMs(),
    });

    expect(repos.invites.markUsedIfValid('INV123', 10, clock.nowMs())).toBeDefined();
    expect(repos.invites.markUsedIfValid('INV123', 11, clock.nowMs())).toBeUndefined();

    repos.invites.create({
      code: 'EXPIRED',
      role: 'user',
      createdBy: 1,
      expiresAt: clock.nowMs() - 1,
      nowMs: clock.nowMs() - 10_000,
    });
    expect(repos.invites.markUsedIfValid('EXPIRED', 11, clock.nowMs())).toBeUndefined();
  });

  it('deduplicates notifications, claims atomically, and reclaims stuck claims', () => {
    const { repos, clock } = makeCtx();
    repos.users.upsertOwner(1, 'UTC', clock.nowMs());

    const first = repos.notifications.enqueue({
      userId: 1,
      kind: 'alert',
      dedupeKey: 'alert:1:1',
      payload: { text: 'hi' },
      nowMs: clock.nowMs(),
    });
    const dup = repos.notifications.enqueue({
      userId: 1,
      kind: 'alert',
      dedupeKey: 'alert:1:1',
      payload: { text: 'hi again' },
      nowMs: clock.nowMs(),
    });
    expect(first.inserted).toBe(true);
    expect(dup.inserted).toBe(false);

    const batchA = repos.notifications.claimBatch(clock.nowMs(), 'tok-a', 10);
    const batchB = repos.notifications.claimBatch(clock.nowMs(), 'tok-b', 10);
    expect(batchA).toHaveLength(1);
    expect(batchB).toHaveLength(0);

    clock.advanceMs(CLAIM_TIMEOUT_MS + 1);
    const batchC = repos.notifications.claimBatch(clock.nowMs(), 'tok-c', 10);
    expect(batchC).toHaveLength(1);
    expect(batchC[0]?.claim_token).toBe('tok-c');

    // Old claim token cannot mark sent
    expect(repos.notifications.markSent(batchC[0]!.id, 'tok-a', clock.nowMs(), 99)).toBe(false);
    expect(repos.notifications.markSent(batchC[0]!.id, 'tok-c', clock.nowMs(), 99)).toBe(true);
    expect(repos.notifications.countPending()).toBe(0);

    // Skipped notifications don't count as dead failures
    const skipped = repos.notifications.enqueue({
      userId: 1,
      kind: 'digest',
      dedupeKey: 'digest:1:2026-01-15',
      payload: { text: 'digest' },
      nowMs: clock.nowMs(),
    });
    const [claimedSkip] = repos.notifications.claimBatch(clock.nowMs(), 'tok-d', 1);
    expect(claimedSkip?.id).toBe(skipped.id);
    repos.notifications.markDead(claimedSkip!.id, 'tok-d', SKIPPED_NOTIFICATIONS_DISABLED, false);
    expect(repos.notifications.countDead()).toBe(0);
  });

  it('stores and queries price snapshots, updates, imports, kv, and events', () => {
    const { repos, events, clock } = makeCtx();
    repos.users.upsertOwner(1, 'UTC', clock.nowMs());

    const t0 = clock.nowMs();
    repos.prices.insertMany([
      { symbol: 'BTC', price: 60000, quote: 'USD', source: 'mock', ts: t0 - 86_400_000 },
      { symbol: 'BTC', price: 65000, quote: 'USD', source: 'mock', ts: t0 },
    ]);
    expect(repos.prices.getLatest('BTC')?.price).toBe(65000);
    expect(repos.prices.getClosestTo('BTC', t0 - 86_400_000, 3600_000)?.price).toBe(60000);

    expect(repos.updates.markProcessed(100, t0)).toBe(true);
    expect(repos.updates.markProcessed(100, t0)).toBe(false);
    expect(repos.updates.getMaxUpdateId()).toBe(100);

    repos.imports.create({
      userId: 1,
      filename: 'sales.csv',
      rows: 10,
      columns: 3,
      summary: { ok: true },
      nowMs: t0,
    });
    expect(repos.imports.listRecentForUser(1)).toHaveLength(1);

    repos.kv.setJson('foo', { a: 1 });
    expect(repos.kv.getJson<{ a: number }>('foo')).toEqual({ a: 1 });

    const { errorId } = events.error('bot.error', 'boom', { userId: 1, command: 'test' });
    expect(errorId).toMatch(/^ERR-[A-Z0-9]{6}$/);
    expect(events.findByErrorId(errorId.toLowerCase())?.message).toBe('boom');
    expect(events.recentErrors()).toHaveLength(1);
    expect(events.countByTypeSince('bot.error', t0 - 1000)).toBe(1);
  });
});
