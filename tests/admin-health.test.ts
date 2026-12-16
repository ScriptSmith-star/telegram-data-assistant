import http from 'node:http';
import net from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { createBot } from '../src/bot/createBot.js';
import { MockTelegramTransport } from '../src/bot/transport.js';
import { parseConfig } from '../src/config.js';
import {
  type HealthPayload,
  MAX_WEBHOOK_BODY_BYTES,
  closeHttpServer,
  createHttpServer,
  listenHttpServer,
} from '../src/http/health.js';
import { JobScheduler } from '../src/jobs/scheduler.js';
import { MockMarketProvider } from '../src/services/market/mockProvider.js';
import { ResilientMarketProvider } from '../src/services/market/resilientProvider.js';
import { createRepos } from '../src/db/repos/index.js';
import { EventsService } from '../src/services/events.js';
import { createLogger } from '../src/logger.js';
import { createTempDb, type TempDbContext } from './helpers.js';

const OWNER = 100;
const USER = 200;

describe('admin ops commands, /simulate, /health, and webhook', () => {
  const contexts: TempDbContext[] = [];
  const servers: Array<ReturnType<typeof createHttpServer>> = [];

  function setup(envOverrides: Record<string, string> = {}) {
    const dbCtx = createTempDb('2026-01-15T12:00:00.000Z');
    contexts.push(dbCtx);
    const transport = new MockTelegramTransport();
    const config = parseConfig({
      OWNER_TELEGRAM_ID: String(OWNER),
      LOG_LEVEL: 'silent',
      ...envOverrides,
    });

    let provider: ResilientMarketProvider | undefined;
    if (config.provider === 'mock') {
      const repos = createRepos(dbCtx.db);
      const events = new EventsService(
        repos.events,
        createLogger({ level: 'silent', pretty: false }),
        dbCtx.clock,
      );
      provider = new ResilientMarketProvider(
        new MockMarketProvider(dbCtx.clock),
        repos.prices,
        events,
        dbCtx.clock,
        { sleep: async () => {}, maxRetries: 0 },
      );
    }

    const { bot, container } = createBot({
      db: dbCtx.db,
      config,
      provider,
      clock: dbCtx.clock,
      transport,
    });
    const scheduler = new JobScheduler(container, bot.api);
    container.onSimulatePriceChange = async () => {
      await scheduler.runPollAndAlerts();
      await scheduler.runOutbox();
    };
    return { ...dbCtx, transport, config, bot, container, scheduler };
  }

  afterEach(async () => {
    while (servers.length > 0) {
      const s = servers.pop();
      if (s) await closeHttpServer(s);
    }
    while (contexts.length > 0) {
      contexts.pop()?.cleanup();
    }
  });

  it('supports /broadcast with confirmation, cancel, and same-minute deduplication', async () => {
    const { bot, transport, repos, container } = setup();
    await bot.handleUpdate(transport.makeTextUpdate({ userId: OWNER, text: `/adduser ${USER}` }));
    await bot.handleUpdate(transport.makeTextUpdate({ userId: OWNER, text: '/broadcast Hello team!' }));

    const prompt = transport.lastMessageFor(OWNER)!;
    expect(prompt.text).toContain('Confirm Broadcast');
    expect(prompt.text).toContain('2');
    const confirmCb = (prompt.replyMarkup!.inline_keyboard[0]![0] as { callback_data: string }).callback_data;

    // Double-confirm is harmless
    await bot.handleUpdate(transport.makeCallbackUpdate({ userId: OWNER, data: confirmCb }));
    await bot.handleUpdate(transport.makeCallbackUpdate({ userId: OWNER, data: confirmCb }));

    // Re-running identical /broadcast inside same minute deduplicates via dedupe_key
    await bot.handleUpdate(transport.makeTextUpdate({ userId: OWNER, text: '/broadcast Hello team!' }));
    const confirmCb2 = (
      transport.lastMessageFor(OWNER)!.replyMarkup!.inline_keyboard[0]![0] as { callback_data: string }
    ).callback_data;
    await bot.handleUpdate(transport.makeCallbackUpdate({ userId: OWNER, data: confirmCb2 }));

    const bcRows = repos.notifications.listAll().filter((n) => n.dedupe_key.startsWith('broadcast:'));
    expect(bcRows).toHaveLength(2); // 1 for OWNER, 1 for USER

    transport.clear();
    await container.outbox.processBatch(bot.api);
    expect(transport.messagesFor(USER)).toHaveLength(1);
    expect(transport.messagesFor(OWNER)).toHaveLength(1);

    // Cancel works
    await bot.handleUpdate(transport.makeTextUpdate({ userId: OWNER, text: '/broadcast Cancelled msg' }));
    const cancelCb = (
      transport.lastMessageFor(OWNER)!.replyMarkup!.inline_keyboard[0]![1] as { callback_data: string }
    ).callback_data;
    await bot.handleUpdate(transport.makeCallbackUpdate({ userId: OWNER, data: cancelCb }));
    expect(transport.lastMessageFor(OWNER)?.text).toContain('cancelled');
  });

  it('supports /simulate price override, fail, boom, reset and blocks when DEMO_MODE=false', async () => {
    const { bot, transport, repos, container } = setup();
    container.mockProvider?.setOverride('BTC', 65000);

    await bot.handleUpdate(transport.makeTextUpdate({ userId: OWNER, text: '/alert BTC > 70000' }));
    transport.clear();
    await bot.handleUpdate(transport.makeTextUpdate({ userId: OWNER, text: '/simulate BTC 72000' }));
    expect(transport.messagesFor(OWNER).some((m) => m.text.includes('Price Alert Triggered'))).toBe(true);

    // /simulate fail
    await bot.handleUpdate(transport.makeTextUpdate({ userId: OWNER, text: '/simulate fail' }));
    await bot.handleUpdate(transport.makeTextUpdate({ userId: OWNER, text: '/price ADA' }));
    const failReply = transport.lastMessageFor(OWNER)?.text ?? '';
    expect(failReply).toMatch(/ref <code>ERR-[A-Z0-9]{6}<\/code>/);
    const errId = /ERR-[A-Z0-9]{6}/.exec(failReply)![0];

    await bot.handleUpdate(transport.makeTextUpdate({ userId: OWNER, text: '/simulate reset' }));
    await bot.handleUpdate(transport.makeTextUpdate({ userId: OWNER, text: '/errors' }));
    expect(transport.lastMessageFor(OWNER)?.text).toContain(errId);

    await bot.handleUpdate(transport.makeTextUpdate({ userId: OWNER, text: `/error ${errId}` }));
    expect(transport.lastMessageFor(OWNER)?.text).toContain('provider.error');

    // /simulate boom triggers errorBoundary
    await bot.handleUpdate(transport.makeTextUpdate({ userId: OWNER, text: '/simulate boom' }));
    expect(transport.lastMessageFor(OWNER)?.text).toMatch(/Something went wrong.*ERR-[A-Z0-9]{6}/);
    expect(repos.events.recentErrors().length).toBeGreaterThanOrEqual(2);

    // /logs, /stats, /status, /history, /settings
    await bot.handleUpdate(transport.makeTextUpdate({ userId: OWNER, text: '/logs 5 info' }));
    expect(transport.lastMessageFor(OWNER)?.text).toContain('Logs');
    await bot.handleUpdate(transport.makeTextUpdate({ userId: OWNER, text: '/stats' }));
    expect(transport.lastMessageFor(OWNER)?.text).toContain('Operational Statistics');
    await bot.handleUpdate(transport.makeTextUpdate({ userId: OWNER, text: '/status' }));
    expect(transport.lastMessageFor(OWNER)?.text).toContain('Admin Details');
    await bot.handleUpdate(transport.makeTextUpdate({ userId: OWNER, text: '/history' }));
    expect(transport.lastMessageFor(OWNER)?.text).toContain('Recent History');
    await bot.handleUpdate(transport.makeTextUpdate({ userId: OWNER, text: '/settings' }));
    expect(transport.lastMessageFor(OWNER)?.text).toContain('Your Settings');

    // Disabled when DEMO_MODE=false
    const prod = setup({ DEMO_MODE: 'false' });
    await prod.bot.handleUpdate(prod.transport.makeTextUpdate({ userId: OWNER, text: '/simulate BTC 90000' }));
    expect(prod.transport.lastMessageFor(OWNER)?.text).toContain('disabled');
  });

  it('serves /health (ok, degraded, 503 on DB error) and validates webhook secret token', async () => {
    const { bot, container, transport, db } = setup();
    const secret = 'super-secret-webhook-token-123';
    const server = createHttpServer({
      container,
      bot,
      webhookPath: '/tg/hook',
      webhookSecret: secret,
    });
    servers.push(server);
    const port = await listenHttpServer(server, 0, '127.0.0.1');
    const base = `http://127.0.0.1:${port}`;

    // Healthy
    const r1 = await fetch(`${base}/health`);
    expect(r1.status).toBe(200);
    const b1 = (await r1.json()) as HealthPayload;
    expect(b1.status).toBe('ok');
    expect(b1.db).toBe('ok');
    expect(b1.provider.name).toBe('mock');

    // Degraded when circuit opens
    container.mockProvider?.setFailMode('on');
    for (let i = 0; i < 5; i++) {
      await container.provider.getQuotes(['BTC']);
    }
    const r2 = await fetch(`${base}/health`);
    expect(r2.status).toBe(200);
    const b2 = (await r2.json()) as HealthPayload;
    expect(b2.status).toBe('degraded');
    expect(b2.provider.state).toBe('open');

    // Webhook rejects missing, wrong, malformed, invalid-update, and wrong-method requests
    const missing = await fetch(`${base}/tg/hook`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(transport.makeTextUpdate({ userId: OWNER, text: '/help' })),
    });
    expect(missing.status).toBe(401);
    expect(missing.headers.get('x-content-type-options')).toBe('nosniff');

    const bad = await fetch(`${base}/tg/hook`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-telegram-bot-api-secret-token': 'wrong' },
      body: JSON.stringify(transport.makeTextUpdate({ userId: OWNER, text: '/help' })),
    });
    expect(bad.status).toBe(401);

    const wrongMethod = await fetch(`${base}/tg/hook`, { method: 'GET' });
    expect(wrongMethod.status).toBe(404);

    const malformed = await fetch(`${base}/tg/hook`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-telegram-bot-api-secret-token': secret },
      body: '{not-json',
    });
    expect(malformed.status).toBe(400);

    const missingUpdateId = await fetch(`${base}/tg/hook`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-telegram-bot-api-secret-token': secret },
      body: JSON.stringify({ message: { text: 'hi' } }),
    });
    expect(missingUpdateId.status).toBe(400);

    // Webhook accepts valid secret
    const good = await fetch(`${base}/tg/hook`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-telegram-bot-api-secret-token': secret },
      body: JSON.stringify(transport.makeTextUpdate({ userId: OWNER, text: '/help' })),
    });
    expect(good.status).toBe(200);
    expect(transport.messagesFor(OWNER)).toHaveLength(1);

    // 503 when DB is failing
    db.close();
    const r3 = await fetch(`${base}/health`);
    expect(r3.status).toBe(503);
    const b3 = (await r3.json()) as HealthPayload;
    expect(b3.db).toBe('error');
  });

  it('enforces exact 2 MB webhook body limit with HTTP 413 (not ECONNRESET) and rejects malformed URLs with 400', async () => {
    const { bot, container } = setup();
    const secret = '9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08';
    const server = createHttpServer({
      container,
      bot,
      webhookPath: '/tg/hook',
      webhookSecret: secret,
    });
    servers.push(server);
    const port = await listenHttpServer(server, 0, '127.0.0.1');
    const base = `http://127.0.0.1:${port}`;

    const makeSizedUpdate = (updateId: number, targetBytes: number): Buffer => {
      const prefix = `{"update_id":${updateId},"_pad":"`;
      const suffix = '"}';
      const padLen = targetBytes - Buffer.byteLength(prefix) - Buffer.byteLength(suffix);
      return Buffer.from(prefix + 'a'.repeat(padLen) + suffix, 'utf8');
    };

    const rawHttpPost = (body: Buffer, chunked: boolean): Promise<{ status: number; body: string }> =>
      new Promise((resolve, reject) => {
        const headers: Record<string, string | number> = {
          'content-type': 'application/json',
          'x-telegram-bot-api-secret-token': secret,
        };
        if (chunked) {
          headers['transfer-encoding'] = 'chunked';
        } else {
          headers['content-length'] = body.length;
        }
        let settled = false;
        const req = http.request({ host: '127.0.0.1', port, path: '/tg/hook', method: 'POST', headers }, (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (c: Buffer) => chunks.push(c));
          res.on('end', () => {
            if (!settled) {
              settled = true;
              resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') });
            }
          });
        });
        req.on('error', (err) => {
          if (!settled) {
            settled = true;
            reject(err);
          }
        });
        if (chunked) {
          const step = 256 * 1024;
          for (let off = 0; off < body.length; off += step) {
            req.write(body.subarray(off, off + step));
          }
          req.end();
        } else {
          req.end(body);
        }
      });

    // Just below limit (2 MB - 1) -> 200
    const below = await fetch(`${base}/tg/hook`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-telegram-bot-api-secret-token': secret },
      body: makeSizedUpdate(9001, MAX_WEBHOOK_BODY_BYTES - 1),
    });
    expect(below.status).toBe(200);
    expect(below.headers.get('x-frame-options')).toBe('DENY');
    expect(below.headers.get('referrer-policy')).toBe('no-referrer');

    // Exact limit (2 MB) -> 200
    const exact = await fetch(`${base}/tg/hook`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-telegram-bot-api-secret-token': secret },
      body: makeSizedUpdate(9002, MAX_WEBHOOK_BODY_BYTES),
    });
    expect(exact.status).toBe(200);

    // Above limit (2 MB + 1) via Content-Length (both fetch & node:http) -> 413
    const overBuf = makeSizedUpdate(9003, MAX_WEBHOOK_BODY_BYTES + 1);
    const overHttp = await rawHttpPost(overBuf, false);
    expect(overHttp.status).toBe(413);
    expect(JSON.parse(overHttp.body)).toEqual({ ok: false, error: 'Payload too large' });

    const overFetch = await fetch(`${base}/tg/hook`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-telegram-bot-api-secret-token': secret },
      body: makeSizedUpdate(9004, MAX_WEBHOOK_BODY_BYTES + 100_000),
    });
    expect(overFetch.status).toBe(413);

    // Above limit via chunked transfer encoding (no Content-Length) -> 413
    const overChunked = await rawHttpPost(makeSizedUpdate(9005, MAX_WEBHOOK_BODY_BYTES + 65_536), true);
    expect(overChunked.status).toBe(413);

    // Malformed URLs -> 400 (not 500)
    const rawTcp = (requestLine: string): Promise<string> =>
      new Promise((resolve, reject) => {
        const sock = net.connect(port, '127.0.0.1', () => {
          sock.write(`${requestLine} HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n`);
        });
        const chunks: Buffer[] = [];
        sock.on('data', (c: Buffer) => chunks.push(c));
        sock.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
        sock.on('error', reject);
      });

    expect((await rawTcp('GET //evil.example/health')).startsWith('HTTP/1.1 400 ')).toBe(true);
    expect((await rawTcp('GET /tg/hook/%ZZ')).startsWith('HTTP/1.1 400 ')).toBe(true);
    expect((await rawTcp('GET http://[::1')).startsWith('HTTP/1.1 400 ')).toBe(true);
  });
});
