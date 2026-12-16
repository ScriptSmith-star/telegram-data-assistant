import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createBot } from '../src/bot/createBot.js';
import { MockTelegramTransport } from '../src/bot/transport.js';
import { FakeClock } from '../src/clock.js';
import { parseConfig } from '../src/config.js';
import { openDatabase } from '../src/db/index.js';
import { runMigrations } from '../src/db/migrate.js';
import {
  type HealthPayload,
  closeHttpServer,
  createHttpServer,
  listenHttpServer,
} from '../src/http/health.js';
import { JobScheduler } from '../src/jobs/scheduler.js';
import { createLogger } from '../src/logger.js';

interface CheckRow {
  step: string;
  status: 'PASS' | 'FAIL';
  detail: string;
}

const OWNER_ID = 100_000_001;
const ALICE_ID = 200_000_002;
const BOB_ID = 300_000_003;

function firstButtonData(
  transport: MockTelegramTransport,
  chatId: number,
  matchText?: string,
): string {
  for (let i = transport.messages.length - 1; i >= 0; i--) {
    const m = transport.messages[i]!;
    if (m.chatId !== chatId || !m.replyMarkup?.inline_keyboard) continue;
    for (const row of m.replyMarkup.inline_keyboard) {
      for (const btn of row) {
        if ('callback_data' in btn) {
          if (!matchText || btn.text.toLowerCase().includes(matchText.toLowerCase())) {
            return btn.callback_data;
          }
        }
      }
    }
  }
  throw new Error(`No button matching "${matchText ?? '*'}" found for chat ${chatId}`);
}

async function main(): Promise<void> {
  const results: CheckRow[] = [];
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tda-smoke-'));
  const dbPath = path.join(tmpDir, 'smoke.db');
  const logger = createLogger({ level: 'silent', pretty: false });
  const clock = new FakeClock(new Date('2026-01-15T08:55:00.000Z'));
  const config = parseConfig({
    OWNER_TELEGRAM_ID: String(OWNER_ID),
    DATABASE_PATH: dbPath,
    PROVIDER: 'mock',
    DEMO_MODE: 'true',
    LOG_LEVEL: 'silent',
    PORT: '0',
  });

  const check = async (step: string, fn: () => Promise<string> | string): Promise<void> => {
    try {
      const detail = await fn();
      results.push({ step, status: 'PASS', detail });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      results.push({ step, status: 'FAIL', detail: msg });
    }
  };

  let db = openDatabase(dbPath);
  const serverRef: { server?: ReturnType<typeof createHttpServer> } = {};

  try {
    runMigrations(db, undefined, clock.nowMs());
    const transport = new MockTelegramTransport();
    const { bot, container } = createBot({ db, config, clock, logger, transport });
    const scheduler = new JobScheduler(container, bot.api);
    container.onSimulatePriceChange = async () => {
      await scheduler.runPollAndAlerts();
      await scheduler.runOutbox();
    };

    const send = async (userId: number, text: string, firstName?: string) => {
      await bot.handleUpdate(
        transport.makeTextUpdate({
          userId,
          text,
          firstName: firstName ?? (userId === OWNER_ID ? 'Owner' : userId === ALICE_ID ? 'Alice' : 'Bob'),
          dateSec: Math.floor(clock.nowMs() / 1000),
        }),
      );
      await scheduler.runOutbox();
    };

    const click = async (userId: number, data: string) => {
      await bot.handleUpdate(
        transport.makeCallbackUpdate({
          userId,
          data,
          dateSec: Math.floor(clock.nowMs() / 1000),
        }),
      );
      await scheduler.runOutbox();
    };

    // Step 1: Access control & approval flow
    await check('1. Unknown user restricted & approved', async () => {
      await send(ALICE_ID, '/start');
      assert.match(transport.lastMessageFor(ALICE_ID)?.text ?? '', /private assistant/i);

      await send(ALICE_ID, '/price BTC');
      assert.ok(container.repos.events.query({ type: 'auth.denied' }).length >= 1);

      const reqBtn = firstButtonData(transport, ALICE_ID, 'Request access');
      await click(ALICE_ID, reqBtn);
      await click(ALICE_ID, reqBtn); // double-click safe

      const reqNotifs = container.repos.notifications
        .listAll()
        .filter((n) => n.dedupe_key === `access_request:${ALICE_ID}`);
      assert.equal(reqNotifs.length, 1);

      const approveBtn = firstButtonData(transport, OWNER_ID, 'Approve');
      await click(OWNER_ID, approveBtn);
      await click(OWNER_ID, approveBtn); // idempotent
      assert.equal(container.repos.users.findById(ALICE_ID)?.status, 'active');

      await send(ALICE_ID, '/start');
      assert.match(transport.lastMessageFor(ALICE_ID)?.text ?? '', /Welcome, Alice/i);
      return 'restricted, deduped notify, approved idempotently';
    });

    // Step 2: /price, /convert, /watch
    await check('2. /price, /convert, /watch + Refresh', async () => {
      container.mockProvider?.setOverride('BTC', 65_000);
      container.mockProvider?.setOverride('EUR', 0.92);
      container.provider.invalidateCache();

      await send(ALICE_ID, '/price BTC');
      const priceText = transport.lastMessageFor(ALICE_ID)?.text ?? '';
      assert.match(priceText, /65,000\.00/);
      assert.match(priceText, /\(demo data\)/);

      await send(ALICE_ID, '/convert 0.5 BTC EUR');
      assert.match(transport.lastMessageFor(ALICE_ID)?.text ?? '', /29,900\.00 EUR/);

      await send(ALICE_ID, '/watch add BTC ETH EUR');
      await send(ALICE_ID, '/watch list');
      assert.match(transport.lastMessageFor(ALICE_ID)?.text ?? '', /Your Watchlist/);
      await click(ALICE_ID, 'w:refresh');
      assert.equal(transport.lastMessageFor(ALICE_ID)?.edited, true);
      return 'BTC=$65k (demo), 0.5 BTC=29,900 EUR, watchlist ok';
    });

    // Step 3: /alert fires exactly once on /simulate crossing
    await check('3. /alert fires once via /simulate', async () => {
      await send(ALICE_ID, '/alert BTC > 66000');
      assert.match(transport.lastMessageFor(ALICE_ID)?.text ?? '', /Alert Created/);

      const beforeAlerts = transport
        .messagesFor(ALICE_ID)
        .filter((m) => m.text.includes('Price Alert Triggered')).length;

      await send(OWNER_ID, '/simulate BTC 67500');
      await scheduler.runAllOnce();
      await scheduler.runAllOnce();
      await scheduler.runAllOnce();

      const afterAlerts = transport
        .messagesFor(ALICE_ID)
        .filter((m) => m.text.includes('Price Alert Triggered')).length;
      assert.equal(afterAlerts - beforeAlerts, 1);

      await send(ALICE_ID, '/alerts');
      assert.match(transport.lastMessageFor(ALICE_ID)?.text ?? '', /disabled/);
      return 'fired once, stayed silent across 3 extra polls, disabled';
    });

    // Step 4: /report today + Export CSV + /digest now + scheduled digest
    await check('4. /report CSV export & /digest', async () => {
      await send(ALICE_ID, '/report today');
      assert.match(transport.lastMessageFor(ALICE_ID)?.text ?? '', /Watchlist Report/);
      const docsBefore = transport.documents.length;
      await click(ALICE_ID, 'r:csv:today');
      assert.equal(transport.documents.length, docsBefore + 1);
      assert.match(transport.documents.at(-1)!.content.toString('utf8'), /timestamp_utc,symbol/);

      await send(ALICE_ID, '/digest now');
      assert.match(transport.lastMessageFor(ALICE_ID)?.text ?? '', /Preview/);

      await send(ALICE_ID, '/digest on');
      await send(ALICE_ID, '/digest time 09:00');
      clock.advanceMs(6 * 60_000); // 09:01 UTC
      await scheduler.runAllOnce();
      await scheduler.runAllOnce();
      const digestRows = container.repos.notifications
        .listAll()
        .filter((n) => n.user_id === ALICE_ID && n.kind === 'digest');
      assert.equal(digestRows.length, 1);
      return 'report + CSV + preview + single scheduled digest';
    });

    // Step 5: CSV import (samples/sales.csv) + download + top values + save
    await check('5. CSV import (samples/sales.csv)', async () => {
      const buf = fs.readFileSync(path.resolve(process.cwd(), 'samples/sales.csv'));
      await bot.handleUpdate(
        transport.makeDocumentUpdate({
          userId: ALICE_ID,
          filename: 'sales.csv',
          content: buf,
          mimeType: 'text/csv',
        }),
      );
      const summaryText = transport.lastMessageFor(ALICE_ID)?.text ?? '';
      assert.match(summaryText, /50 rows × 10 columns/);
      assert.match(summaryText, /outlier/);
      assert.match(summaryText, /duplicate/);

      const dlBtn = firstButtonData(transport, ALICE_ID, 'Download summary');
      const saveBtn = firstButtonData(transport, ALICE_ID, 'Save to history');
      const docsBefore = transport.documents.length;
      await click(ALICE_ID, dlBtn);
      assert.equal(transport.documents.length, docsBefore + 1);

      await click(ALICE_ID, saveBtn);
      await click(ALICE_ID, saveBtn); // idempotent
      assert.equal(container.repos.imports.listRecentForUser(ALICE_ID).length, 1);

      await send(ALICE_ID, '/history');
      assert.match(transport.lastMessageFor(ALICE_ID)?.text ?? '', /sales\.csv/);
      return '50x10 analyzed, insights + summary CSV + saved once';
    });

    // Step 6: Errors (binary file + /simulate boom) + /errors + /error <id>
    await check('6. Error handling & /errors + /error', async () => {
      await bot.handleUpdate(
        transport.makeDocumentUpdate({
          userId: ALICE_ID,
          filename: 'bad.csv',
          content: Buffer.from([0x00, 0x01, 0x02, 0xff]),
          mimeType: 'text/csv',
        }),
      );
      const badReply = transport.lastMessageFor(ALICE_ID)?.text ?? '';
      assert.match(badReply, /ERR-[A-Z0-9]{6}/);

      await send(OWNER_ID, '/simulate fail');
      await send(OWNER_ID, '/price ADA');
      const outageReply = transport.lastMessageFor(OWNER_ID)?.text ?? '';
      assert.match(outageReply, /ERR-[A-Z0-9]{6}/);
      await send(OWNER_ID, '/simulate reset');

      const ownerMsgsBefore = transport.messagesFor(OWNER_ID).length;
      await send(OWNER_ID, '/simulate boom');
      const newOwnerMsgs = transport.messagesFor(OWNER_ID).slice(ownerMsgsBefore);
      assert.equal(newOwnerMsgs.length, 2, 'expected user-facing reply + owner outbox error alert');
      const userFacingReply = newOwnerMsgs[0]!.text;
      const ownerAlert = newOwnerMsgs[1]!.text;
      const errMatch = /ERR-[A-Z0-9]{6}/.exec(userFacingReply);
      assert.ok(errMatch, 'expected ERR id');
      assert.match(userFacingReply, /Something went wrong/);
      assert.ok(!userFacingReply.includes('Simulated handler exception'));
      assert.ok(!userFacingReply.includes('at '));
      assert.match(ownerAlert, /Bot Error/);
      assert.ok(ownerAlert.includes(errMatch[0]));

      await send(OWNER_ID, '/errors');
      assert.ok(transport.lastMessageFor(OWNER_ID)?.text.includes(errMatch[0]));
      await send(OWNER_ID, `/error ${errMatch[0]}`);
      assert.match(transport.lastMessageFor(OWNER_ID)?.text ?? '', /Simulated handler exception/);
      await send(OWNER_ID, '/simulate reset');
      return `friendly ref ${errMatch[0]}, no leak, visible in /error`;
    });

    // Step 7: Admin tools + /health
    await check('7. Admin tools (/invite, /block, /broadcast, /health)', async () => {
      await send(OWNER_ID, '/invite user 12');
      const invMatch = /\/join ([A-Z0-9-]+)/.exec(transport.lastMessageFor(OWNER_ID)?.text ?? '');
      assert.ok(invMatch?.[1]);

      await send(BOB_ID, `/join ${invMatch[1]}`);
      assert.equal(container.repos.users.findById(BOB_ID)?.status, 'active');

      await send(OWNER_ID, '/users');
      assert.match(transport.lastMessageFor(OWNER_ID)?.text ?? '', /3 total/);

      await send(OWNER_ID, `/block ${BOB_ID}`);
      await send(BOB_ID, '/help');
      assert.match(transport.lastMessageFor(BOB_ID)?.text ?? '', /Access revoked/);

      await send(OWNER_ID, '/broadcast Maintenance window at 02:00 UTC');
      const confirmBtn = firstButtonData(transport, OWNER_ID, 'Confirm');
      await click(OWNER_ID, confirmBtn);
      assert.ok(
        transport.messagesFor(ALICE_ID).some((m) => m.text.includes('Maintenance window')),
      );

      await send(OWNER_ID, '/logs 10');
      await send(OWNER_ID, '/stats');
      await send(OWNER_ID, '/status');
      assert.match(transport.lastMessageFor(OWNER_ID)?.text ?? '', /System Status/);

      serverRef.server = createHttpServer({ container, bot });
      const port = await listenHttpServer(serverRef.server, 0, '127.0.0.1');
      const resp = await fetch(`http://127.0.0.1:${port}/health`);
      assert.equal(resp.status, 200);
      const body = (await resp.json()) as HealthPayload;
      assert.equal(body.status, 'ok');
      assert.equal(body.db, 'ok');
      return `invite/block/broadcast ok, /health=200 ok`;
    });

    // Step 8: Restart persistence (no duplicate notifications)
    await check('8. Restart persistence & zero duplicate resends', async () => {
      const sentBefore = container.repos.notifications
        .listAll()
        .filter((n) => n.status === 'sent').length;
      const savedTime = clock.nowMs();
      await scheduler.stop(2_000);
      if (serverRef.server) {
        await closeHttpServer(serverRef.server);
        serverRef.server = undefined;
      }
      db.close();

      db = openDatabase(dbPath);
      runMigrations(db, undefined, savedTime + 5_000);
      const clock2 = new FakeClock(savedTime + 5_000);
      const transport2 = new MockTelegramTransport({ initialUpdateId: 10_000 });
      const { bot: bot2, container: c2 } = createBot({
        db,
        config,
        clock: clock2,
        logger,
        transport: transport2,
      });
      const sched2 = new JobScheduler(c2, bot2.api);
      await sched2.runAllOnce();

      assert.equal(transport2.messages.length, 0, 'expected no resent messages after restart');
      assert.equal(c2.repos.users.findById(ALICE_ID)?.status, 'active');
      assert.equal(c2.repos.watchlist.listForUser(ALICE_ID).length, 3);
      assert.equal(c2.repos.imports.listRecentForUser(ALICE_ID).length, 1);
      await sched2.stop(2_000);
      return `0 resent (of ${sentBefore} sent), state intact`;
    });
  } finally {
    if (serverRef.server) await closeHttpServer(serverRef.server);
    if (db.open) db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  console.log('\nTelegram Data Assistant — Smoke Test Results');
  console.log('─'.repeat(92));
  console.log(`${'STATUS'.padEnd(8)} ${'STEP'.padEnd(50)} DETAIL`);
  console.log('─'.repeat(92));
  for (const r of results) {
    console.log(`${r.status.padEnd(8)} ${r.step.padEnd(50)} ${r.detail}`);
  }
  console.log('─'.repeat(92));

  const failed = results.filter((r) => r.status === 'FAIL').length;
  console.log(`Summary: ${results.length - failed}/${results.length} passed.`);
  if (failed > 0) {
    process.exit(1);
  }
}

main().catch((err: unknown) => {
  console.error('Smoke script crashed:', err);
  process.exit(1);
});
