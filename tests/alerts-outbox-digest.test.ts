import { afterEach, describe, expect, it } from 'vitest';
import { createBot } from '../src/bot/createBot.js';
import { MockTelegramTransport, makeGrammyError } from '../src/bot/transport.js';
import { FakeClock } from '../src/clock.js';
import { parseConfig } from '../src/config.js';
import { openDatabase } from '../src/db/index.js';
import { CLAIM_TIMEOUT_MS } from '../src/db/repos/notifications.js';
import { runCleanupJob } from '../src/jobs/cleanup.js';
import { JobScheduler } from '../src/jobs/scheduler.js';
import { OUTBOX_BACKOFF_MS, OUTBOX_MAX_ATTEMPTS } from '../src/services/notifications.js';
import { type Quote } from '../src/services/market/types.js';
import { createTempDb, type TempDbContext } from './helpers.js';

const OWNER = 100;
const USER = 200;

function q(symbol: string, price: number, ts: number, stale = false): Record<string, Quote> {
  return {
    [symbol]: { symbol, price, change24hPct: 0, ts, source: 'demo', isDemo: true, stale },
  };
}

describe('alerts, outbox, digest, reports, and restart safety', () => {
  const contexts: TempDbContext[] = [];

  function setup(initialIso = '2026-01-15T08:00:00.000Z') {
    const dbCtx = createTempDb(initialIso);
    contexts.push(dbCtx);
    const transport = new MockTelegramTransport();
    const config = parseConfig({ OWNER_TELEGRAM_ID: String(OWNER), LOG_LEVEL: 'silent' });
    const { bot, container } = createBot({
      db: dbCtx.db,
      config,
      clock: dbCtx.clock,
      transport,
    });
    const scheduler = new JobScheduler(container, bot.api);
    return { ...dbCtx, transport, config, bot, container, scheduler };
  }

  afterEach(() => {
    while (contexts.length > 0) contexts.pop()?.cleanup();
  });

  it('fires once-mode alert exactly once on crossing and disables after sending', async () => {
    const { bot, container, transport, clock, repos } = setup();
    container.mockProvider?.setOverride('BTC', 65000);

    await bot.handleUpdate(transport.makeTextUpdate({ userId: OWNER, text: '/alert BTC > 70000' }));
    const [alert] = repos.alerts.listForUser(OWNER);
    expect(alert?.state).toBe('armed');
    expect(alert?.mode).toBe('once');

    // Below threshold -> does not fire
    container.alerts.evaluateAll(q('BTC', 69999, clock.nowMs()));
    expect(repos.notifications.listAll()).toHaveLength(0);

    // Crosses above -> fires once
    container.alerts.evaluateAll(q('BTC', 70000, clock.nowMs()));
    expect(repos.notifications.listAll()).toHaveLength(1);
    expect(repos.notifications.listAll()[0]?.dedupe_key).toBe(`alert:${alert!.id}:1`);

    // Repeated polls while still true -> no new notification
    container.alerts.evaluateAll(q('BTC', 75000, clock.nowMs()));
    container.alerts.evaluateAll(q('BTC', 80000, clock.nowMs()));
    expect(repos.notifications.listAll()).toHaveLength(1);

    // Outbox sends and disables once-mode alert
    transport.clear();
    await container.outbox.processBatch(bot.api);
    expect(transport.messagesFor(OWNER)).toHaveLength(1);
    expect(transport.lastMessageFor(OWNER)?.text).toContain('Price Alert Triggered');
    expect(transport.lastMessageFor(OWNER)?.text).toContain('(demo data)');
    expect(repos.alerts.findById(alert!.id)?.state).toBe('disabled');
  });

  it('does not immediately fire alert created while condition is already true, then arms after 2 false checks', async () => {
    const { bot, container, transport, clock, repos } = setup();
    container.mockProvider?.setOverride('BTC', 72000);

    await bot.handleUpdate(transport.makeTextUpdate({ userId: OWNER, text: '/alert BTC > 70000' }));
    expect(transport.lastMessageFor(OWNER)?.text).toContain('already true');
    const [alert] = repos.alerts.listForUser(OWNER);
    expect(alert?.state).toBe('triggered');

    // Still above -> does not fire
    container.alerts.evaluateAll(q('BTC', 73000, clock.nowMs()));
    expect(repos.notifications.listAll()).toHaveLength(0);

    // 1 false check -> still triggered
    container.alerts.evaluateAll(q('BTC', 69000, clock.nowMs()));
    expect(repos.alerts.findById(alert!.id)?.state).toBe('triggered');
    expect(repos.alerts.findById(alert!.id)?.false_checks).toBe(1);

    // True check resets consecutive counter
    container.alerts.evaluateAll(q('BTC', 71000, clock.nowMs()));
    expect(repos.alerts.findById(alert!.id)?.false_checks).toBe(0);

    // 2 consecutive false checks -> armed
    container.alerts.evaluateAll(q('BTC', 69000, clock.nowMs()));
    container.alerts.evaluateAll(q('BTC', 68000, clock.nowMs()));
    expect(repos.alerts.findById(alert!.id)?.state).toBe('armed');

    // Now crossing above fires once
    container.alerts.evaluateAll(q('BTC', 70500, clock.nowMs()));
    expect(repos.notifications.listAll()).toHaveLength(1);
  });

  it('enforces repeat-mode re-arm (2 consecutive false checks AND >= 15 min)', () => {
    const { container, clock, repos } = setup();
    const created = container.alerts.createAlert(
      OWNER,
      { symbol: 'EUR', direction: 'below', threshold: 0.9, mode: 'repeat' },
      0.92,
    );
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    const id = created.alert.id;

    // Trigger 1
    container.alerts.evaluateAll(q('EUR', 0.89, clock.nowMs()));
    expect(repos.alerts.findById(id)?.trigger_seq).toBe(1);
    expect(repos.notifications.listAll()).toHaveLength(1);

    // 2 false checks within 5 min -> NOT re-armed yet because < 15 min
    clock.advanceMs(2 * 60_000);
    container.alerts.evaluateAll(q('EUR', 0.91, clock.nowMs()));
    clock.advanceMs(2 * 60_000);
    container.alerts.evaluateAll(q('EUR', 0.91, clock.nowMs()));
    expect(repos.alerts.findById(id)?.state).toBe('triggered');

    // Advance past 15 min since trigger -> next false check re-arms
    clock.advanceMs(12 * 60_000);
    container.alerts.evaluateAll(q('EUR', 0.92, clock.nowMs()));
    expect(repos.alerts.findById(id)?.state).toBe('armed');

    // Trigger 2
    container.alerts.evaluateAll(q('EUR', 0.88, clock.nowMs()));
    expect(repos.alerts.findById(id)?.trigger_seq).toBe(2);
    expect(repos.notifications.listAll()).toHaveLength(2);
    expect(repos.notifications.listAll()[1]?.dedupe_key).toBe(`alert:${id}:2`);
  });

  it('honors 1h snooze and ignores stale quotes', async () => {
    const { container, clock, repos } = setup();
    const created = container.alerts.createAlert(
      OWNER,
      { symbol: 'BTC', direction: 'above', threshold: 70000, mode: 'once' },
      65000,
    );
    if (!created.ok) throw new Error('expected ok');
    const id = created.alert.id;

    // Stale quote does not fire
    container.alerts.evaluateAll(q('BTC', 75000, clock.nowMs(), true));
    expect(repos.notifications.listAll()).toHaveLength(0);

    // Snooze 1h -> does not fire at +30m
    container.alerts.snoozeAlert(id, OWNER);
    clock.advanceMs(30 * 60_000);
    container.alerts.evaluateAll(q('BTC', 75000, clock.nowMs()));
    expect(repos.notifications.listAll()).toHaveLength(0);

    // After 1h -> fires
    clock.advanceMs(31 * 60_000);
    container.alerts.evaluateAll(q('BTC', 75000, clock.nowMs()));
    expect(repos.notifications.listAll()).toHaveLength(1);
  });

  it('deduplicates significant move alerts per 5% bucket per day', () => {
    const { container, clock, repos } = setup('2026-01-15T12:00:00.000Z');
    repos.watchlist.add(OWNER, 'BTC', clock.nowMs());
    repos.prices.insert({
      symbol: 'BTC',
      price: 100,
      quote: 'USD',
      source: 'demo',
      ts: clock.nowMs() - 24 * 3600_000,
    });

    container.alerts.evaluateSignificantMoves(q('BTC', 104, clock.nowMs()));
    expect(repos.notifications.listAll()).toHaveLength(0);

    container.alerts.evaluateSignificantMoves(q('BTC', 106, clock.nowMs()));
    container.alerts.evaluateSignificantMoves(q('BTC', 108, clock.nowMs()));
    expect(repos.notifications.listAll()).toHaveLength(1);
    expect(repos.notifications.listAll()[0]?.dedupe_key).toBe(`move:${OWNER}:BTC:2026-01-15:5`);

    container.alerts.evaluateSignificantMoves(q('BTC', 111, clock.nowMs()));
    expect(repos.notifications.listAll()).toHaveLength(2);
    expect(repos.notifications.listAll()[1]?.dedupe_key).toBe(`move:${OWNER}:BTC:2026-01-15:10`);
  });

  it('implements outbox backoff schedule, 429 retry_after, 403 unreachable, and toggle bypass for admin/system', async () => {
    const { bot, container, transport, clock, repos } = setup();
    repos.users.create({
      telegramId: USER,
      role: 'user',
      status: 'active',
      tz: 'UTC',
      nowMs: clock.nowMs(),
    });

    // 1. Exponential backoff 5s, 15s, 60s, 5m, 15m -> dead after 6 attempts
    container.outbox.enqueue({
      userId: OWNER,
      kind: 'alert',
      dedupeKey: 'test:backoff',
      payload: { text: 'hello' },
    });
    transport.interceptor = () => {
      throw makeGrammyError('sendMessage', 502, 'Bad Gateway');
    };

    for (let i = 0; i < OUTBOX_MAX_ATTEMPTS; i++) {
      const before = clock.nowMs();
      await container.outbox.processBatch(bot.api);
      const row = repos.notifications.findByDedupeKey('test:backoff')!;
      if (i < OUTBOX_MAX_ATTEMPTS - 1) {
        expect(row.status).toBe('failed');
        expect(row.next_attempt_at - before).toBe(OUTBOX_BACKOFF_MS[i]);
        clock.advanceMs(OUTBOX_BACKOFF_MS[i]!);
      } else {
        expect(row.status).toBe('dead');
      }
    }
    expect(repos.notifications.countDead()).toBe(1);

    // 2. 429 honors retry_after
    container.outbox.enqueue({
      userId: OWNER,
      kind: 'alert',
      dedupeKey: 'test:429',
      payload: { text: 'rate' },
    });
    transport.interceptor = () => {
      throw makeGrammyError('sendMessage', 429, 'Too Many Requests', { retry_after: 42 });
    };
    const t429 = clock.nowMs();
    await container.outbox.processBatch(bot.api);
    expect(repos.notifications.findByDedupeKey('test:429')?.next_attempt_at).toBe(t429 + 42_000);

    // 3. 403 marks dead and disables notifications_enabled
    container.outbox.enqueue({
      userId: USER,
      kind: 'alert',
      dedupeKey: 'test:403',
      payload: { text: 'blocked' },
    });
    transport.interceptor = () => {
      throw makeGrammyError('sendMessage', 403, 'Forbidden: bot was blocked by the user');
    };
    await container.outbox.processBatch(bot.api);
    expect(repos.notifications.findByDedupeKey('test:403')?.status).toBe('dead');
    expect(repos.users.findById(USER)?.notifications_enabled).toBe(0);

    // 4. With notifications_enabled=0, alert is skipped, but system is still sent
    transport.interceptor = undefined;
    transport.clear();
    container.outbox.enqueue({
      userId: USER,
      kind: 'alert',
      dedupeKey: 'test:muted-alert',
      payload: { text: 'muted' },
    });
    container.outbox.enqueue({
      userId: USER,
      kind: 'system',
      dedupeKey: 'test:muted-sys',
      payload: { text: 'important' },
    });
    await container.outbox.processBatch(bot.api);
    expect(transport.messagesFor(USER)).toHaveLength(1);
    expect(transport.messagesFor(USER)[0]?.text).toBe('important');
  });

  it('reclaims stuck claimed outbox rows after 2 minutes and survives restart without resending', async () => {
    const { bot, container, transport, clock, repos, db, dbPath, config } = setup();
    container.outbox.enqueue({
      userId: OWNER,
      kind: 'alert',
      dedupeKey: 'test:stuck',
      payload: { text: 'recover me' },
    });
    // Simulate a crashed worker leaving a claimed row
    const claimed = repos.notifications.claimBatch(clock.nowMs(), 'dead-worker', 10);
    expect(claimed).toHaveLength(1);

    // Before 2 minutes -> not reclaimed
    clock.advanceMs(60_000);
    await container.outbox.processBatch(bot.api);
    expect(transport.messagesFor(OWNER)).toHaveLength(0);

    // After 2 minutes -> reclaimed and sent
    clock.advanceMs(CLAIM_TIMEOUT_MS);
    await container.outbox.processBatch(bot.api);
    expect(transport.messagesFor(OWNER)).toHaveLength(1);
    const saved = repos.notifications.findByDedupeKey('test:stuck')!;
    expect(saved.status).toBe('sent');
    expect(saved.telegram_message_id).toBeTypeOf('number');

    // Simulate process restart on the exact same SQLite file
    const nowAfter = clock.nowMs();
    db.close();

    const db2 = openDatabase(dbPath);
    try {
      const clock2 = new FakeClock(nowAfter + 5_000);
      const transport2 = new MockTelegramTransport({ initialUpdateId: 100 });
      const { bot: bot2, container: c2 } = createBot({
        db: db2,
        config,
        clock: clock2,
        transport: transport2,
      });
      await c2.outbox.processBatch(bot2.api);
      expect(transport2.messagesFor(OWNER)).toHaveLength(0);
    } finally {
      db2.close();
    }
  });

  it('delivers digests once per local day across Asia/Tehran and America/New_York DST edges', async () => {
    // 1. Asia/Tehran is UTC+03:30. Set digest_time 09:00 -> fires at 05:30 UTC.
    const { container, clock, repos, bot, transport } = setup('2026-01-15T05:29:00.000Z');
    repos.users.updateTz(OWNER, 'Asia/Tehran');
    repos.users.updateDigestEnabled(OWNER, true);
    repos.users.updateDigestTime(OWNER, '09:00');
    repos.watchlist.add(OWNER, 'BTC', clock.nowMs());

    // /digest now preview does NOT consume today's dedupe key
    await bot.handleUpdate(transport.makeTextUpdate({ userId: OWNER, text: '/digest now' }));
    expect(transport.lastMessageFor(OWNER)?.text).toContain('Preview');
    expect(repos.notifications.listAll()).toHaveLength(0);

    // 08:59 Tehran -> not due
    expect((await container.digest.enqueueDueDigests()).enqueued).toBe(0);

    // 09:00 Tehran (05:30 UTC) -> due once
    clock.advanceMs(60_000);
    expect((await container.digest.enqueueDueDigests()).enqueued).toBe(1);
    expect((await container.digest.enqueueDueDigests()).enqueued).toBe(0);
    expect(repos.notifications.findByDedupeKey(`digest:${OWNER}:2026-01-15`)).toBeDefined();

    // 2. Catch-up within 6h vs skip beyond 6h
    // Jump to 2026-01-16 14:59 Tehran (11:29 UTC, 5h59m late) -> still enqueued
    clock.set(new Date('2026-01-16T11:29:00.000Z'));
    expect((await container.digest.enqueueDueDigests()).enqueued).toBe(1);

    // Jump to 2026-01-17 15:05 Tehran (11:35 UTC, 6h05m late) -> skipped
    clock.set(new Date('2026-01-17T11:35:00.000Z'));
    const skipRes = await container.digest.enqueueDueDigests();
    expect(skipRes.enqueued).toBe(0);
    expect(skipRes.skippedWindow).toBe(1);

    // 3. America/New_York DST spring-forward: 2026-03-08 02:00 EST -> 03:00 EDT
    repos.users.updateTz(OWNER, 'America/New_York');
    repos.users.updateDigestTime(OWNER, '02:30');
    clock.set(new Date('2026-03-08T06:59:00.000Z')); // 01:59 EST
    expect((await container.digest.enqueueDueDigests()).enqueued).toBe(0);
    clock.set(new Date('2026-03-08T07:01:00.000Z')); // 03:01 EDT (02:30 skipped)
    expect((await container.digest.enqueueDueDigests()).enqueued).toBe(1);

    // 4. America/New_York DST fall-back: 2026-11-01 01:30 occurs at 05:30 UTC (EDT) and 06:30 UTC (EST)
    repos.users.updateDigestTime(OWNER, '01:30');
    clock.set(new Date('2026-11-01T05:30:00.000Z')); // first 01:30 EDT
    expect((await container.digest.enqueueDueDigests()).enqueued).toBe(1);
    clock.set(new Date('2026-11-01T06:30:00.000Z')); // second 01:30 EST
    expect((await container.digest.enqueueDueDigests()).enqueued).toBe(0);
  });

  it('generates /report and exports CSV, plus runs retention cleanup', async () => {
    const { bot, container, transport, clock, repos, scheduler } = setup('2026-02-01T12:00:00.000Z');
    repos.watchlist.add(OWNER, 'BTC', clock.nowMs());
    repos.watchlist.add(OWNER, 'ETH', clock.nowMs());
    await scheduler.runPollAndAlerts();

    await bot.handleUpdate(transport.makeTextUpdate({ userId: OWNER, text: '/report today' }));
    expect(transport.lastMessageFor(OWNER)?.text).toContain('Watchlist Report');
    expect(transport.lastMessageFor(OWNER)?.text).toContain('Summary:');

    await bot.handleUpdate(transport.makeCallbackUpdate({ userId: OWNER, data: 'r:csv:today' }));
    expect(transport.documents).toHaveLength(1);
    const csv = transport.documents[0]!.content.toString('utf8');
    expect(csv).toContain('timestamp_utc,symbol,price,quote,source');
    expect(csv).toContain('BTC');

    // Cleanup retention check
    const oldTs = clock.nowMs() - 40 * 24 * 3600_000;
    repos.prices.insert({ symbol: 'BTC', price: 1, quote: 'USD', source: 'demo', ts: oldTs });
    repos.updates.markProcessed(99999, oldTs);
    repos.events.insert({ ts: oldTs, level: 'info', type: 'old', message: 'old' });
    const cleaned = await runCleanupJob(container);
    expect(cleaned.snapshotsDeleted).toBe(1);
    expect(cleaned.updatesDeleted).toBe(1);
    expect(cleaned.eventsDeleted).toBe(1);

    // Scheduler starts and stops cleanly and prevents overlapping poll runs
    scheduler.start();
    await scheduler.stop();
  });

  it('rejects unknown /digest options and malformed or overflowing /alert delete IDs cleanly', async () => {
    const { bot, transport, repos } = setup();

    await bot.handleUpdate(transport.makeTextUpdate({ userId: OWNER, text: '/digest bogus' }));
    const digestReply = transport.lastMessageFor(OWNER)?.text ?? '';
    expect(digestReply).toContain('Unknown option');
    expect(digestReply).toContain('/digest [on|off|time HH:MM|now]');

    for (const cmd of ['/alert delete', '/alert delete abc', '/alert delete 0', '/alert delete 99999999999999999999999999']) {
      await bot.handleUpdate(transport.makeTextUpdate({ userId: OWNER, text: cmd }));
      const reply = transport.lastMessageFor(OWNER)?.text ?? '';
      expect(reply).toContain('/alert delete');
      expect(reply).not.toContain('1e+');
    }

    expect(repos.events.query({ type: 'bot.error' })).toHaveLength(0);
  });
});
