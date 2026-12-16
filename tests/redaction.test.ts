import { Writable } from 'node:stream';
import { afterEach, describe, expect, it } from 'vitest';
import { createBot } from '../src/bot/createBot.js';
import { MockTelegramTransport } from '../src/bot/transport.js';
import { parseConfig } from '../src/config.js';
import { createLogger } from '../src/logger.js';
import { redactText, redactUnknown } from '../src/redact.js';
import { EventsService } from '../src/services/events.js';
import { createTempDb, type TempDbContext } from './helpers.js';

describe('secret and PII redaction', () => {
  const contexts: TempDbContext[] = [];

  afterEach(() => {
    while (contexts.length > 0) contexts.pop()?.cleanup();
  });

  const secrets = [
    ['987654321', 'AAFakeSyntheticTokenForRedactionTest_99'].join(':'),
    'mp_live_K9mP2vQ8xL4nR7tW1yB5cF0hJ3dG6sA9',
    'eyJhbGciOiJIUzI1NiJ9.synthetic-bearer-jwt',
    'dXNlcjpzdXBlcnNlY3JldHBhc3N3b3Jk',
    'whsec_9f86d081884c7d659a2feaa0c55ad015a3bf',
    'sess_secret_7711aabbccddeeff0011223344',
    'Sup3r$ecretPass!99',
    'c4ca4238a0b923820dcc509a6f75849b8f14e45f',
    'victim.private@corp.example',
    '4532-1234-5678-9012',
    '+31-6-9876-5432',
  ];

  it('redacts tokens, embedded URLs, auth headers, secrets, and PII while preserving masked emails and ISO dates', () => {
    const sample = [
      `GET https://api.telegram.org/bot${secrets[0]}/getMe`,
      `GET https://api.telegram.org/file/bot${secrets[0]}/documents/file_1.csv`,
      `token=${secrets[0]}`,
      `api_key=${secrets[1]}`,
      `Authorization: Bearer ${secrets[2]}`,
      `Authorization: Basic ${secrets[3]}`,
      `webhook_secret="${secrets[4]}"`,
      `session_secret=${secrets[5]}`,
      `password=${secrets[6]}`,
      `pii_salt=${secrets[7]}`,
      `email=${secrets[8]}`,
      `card=${secrets[9]}`,
      `phone=${secrets[10]}`,
      'masked=v***e@c***.example date=2026-10-03',
    ].join(' | ');

    const out = redactText(sample);
    for (const s of secrets) {
      expect(out).not.toContain(s);
    }
    expect(out).toContain('v***e@c***.example');
    expect(out).toContain('2026-10-03');

    const obj = redactUnknown({
      nested: {
        apiKey: secrets[1],
        webhookSecret: secrets[4],
        authorization: `Bearer ${secrets[2]}`,
        headers: { 'x-telegram-bot-api-secret-token': secrets[4], cookie: 'sid=abcdef123456' },
        safe: 'ok',
      },
      err: new Error(`boom https://api.telegram.org/bot${secrets[0]}/sendMessage for ${secrets[8]}`),
    });
    const serialized = JSON.stringify(obj);
    expect(serialized).not.toContain(secrets[0]);
    expect(serialized).not.toContain(secrets[1]);
    expect(serialized).not.toContain(secrets[2]);
    expect(serialized).not.toContain(secrets[4]);
    expect(serialized).not.toContain(secrets[8]);
    expect(serialized).not.toContain('sid=abcdef123456');
    expect(serialized).toContain('"safe":"ok"');
  });

  it('redacts emitted pino logs, persisted SQLite events, and errorBoundary owner alerts', async () => {
    const lines: string[] = [];
    const dest = new Writable({
      write(chunk: Buffer, _enc, cb) {
        lines.push(chunk.toString('utf8'));
        cb();
      },
    });
    const logger = createLogger({ level: 'debug', destination: dest });
    const dbCtx = createTempDb('2026-01-15T12:00:00.000Z');
    contexts.push(dbCtx);

    const events = new EventsService(dbCtx.repos.events, logger, dbCtx.clock);
    events.error('test.leak', `Failed calling https://api.telegram.org/bot${secrets[0]}/getFile for ${secrets[8]}`, {
      data: {
        apiKey: secrets[1],
        authorization: `Bearer ${secrets[2]}`,
        password: secrets[6],
        sessionSecret: secrets[5],
        err: new Error(`upstream api_key=${secrets[1]}`),
      },
    });

    const transport = new MockTelegramTransport();
    const config = parseConfig({ OWNER_TELEGRAM_ID: '100', LOG_LEVEL: 'info' });
    const { bot, container } = createBot({
      db: dbCtx.db,
      config,
      clock: dbCtx.clock,
      logger,
      transport,
      registerExtra: (b) => {
        b.command('secretboom', () => {
          throw new Error(
            `Crash https://api.telegram.org/file/bot${secrets[0]}/a.csv Authorization: Bearer ${secrets[2]} ${secrets[8]}`,
          );
        });
      },
    });

    await bot.handleUpdate(transport.makeTextUpdate({ userId: 100, text: '/secretboom' }));

    const logBlob = lines.join('\n');
    expect(logBlob.length).toBeGreaterThan(0);

    const eventRows = dbCtx.repos.events.recentErrors(20);
    expect(eventRows.length).toBeGreaterThanOrEqual(2);
    const dbBlob = JSON.stringify(eventRows);
    const outboxBlob = JSON.stringify(container.repos.notifications.listAll());
    const replyBlob = JSON.stringify(transport.messagesFor(100));

    const combined = `${logBlob}\n${dbBlob}\n${outboxBlob}\n${replyBlob}`;
    for (const s of [secrets[0], secrets[1], secrets[2], secrets[5], secrets[6], secrets[8]]) {
      expect(combined).not.toContain(s);
    }
  });
});
