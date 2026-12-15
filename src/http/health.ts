import crypto from 'node:crypto';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import { type Bot } from 'grammy';
import { type Update } from 'grammy/types';
import { type BotContainer, type BotContext } from '../bot/context.js';
import { checkDatabaseHealth } from '../db/index.js';
import { KV_LAST_POLL_AT } from '../jobs/pricePoll.js';

const MAX_WEBHOOK_BODY_BYTES = 2 * 1024 * 1024;

export interface HealthPayload {
  status: 'ok' | 'degraded';
  uptimeSec: number;
  db: 'ok' | 'error';
  provider: {
    name: string;
    state: 'closed' | 'open' | 'half_open';
  };
  lastPollAt: string | null;
  outboxPending: number;
  outboxDead: number;
}

export function buildHealthPayload(container: BotContainer): HealthPayload {
  const nowMs = container.clock.nowMs();
  const uptimeSec = Math.max(0, Math.floor((nowMs - container.startedAtMs) / 1000));
  const dbOk = checkDatabaseHealth(container.repos.db);
  const prov = container.provider.getHealth();

  let lastPollAt: string | null = null;
  let outboxPending = 0;
  let outboxDead = 0;

  if (dbOk) {
    try {
      const lastPollMs = container.repos.kv.getNumber(KV_LAST_POLL_AT);
      lastPollAt = lastPollMs !== undefined ? new Date(lastPollMs).toISOString() : null;
      outboxPending = container.repos.notifications.countPending();
      outboxDead = container.repos.notifications.countDead();
    } catch {
      // handled below if db drops mid-check
    }
  }

  const status: 'ok' | 'degraded' = dbOk && prov.state === 'closed' ? 'ok' : 'degraded';
  return {
    status,
    uptimeSec,
    db: dbOk ? 'ok' : 'error',
    provider: { name: prov.name, state: prov.state },
    lastPollAt,
    outboxPending,
    outboxDead,
  };
}

function sendJson(res: ServerResponse, statusCode: number, body: unknown): void {
  const data = JSON.stringify(body);
  res.writeHead(statusCode, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(data),
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  });
  res.end(data);
}

function constantTimeEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function readBody(req: IncomingMessage, maxBytes: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on('data', (chunk: Buffer) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(new Error('BODY_TOO_LARGE'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

export interface CreateHttpServerOptions {
  container: BotContainer;
  bot?: Bot<BotContext>;
  webhookPath?: string;
  webhookSecret?: string;
}

export function createHttpServer(options: CreateHttpServerOptions): http.Server {
  const { container, bot, webhookPath, webhookSecret } = options;

  return http.createServer((req, res) => {
    void (async () => {
      const url = new URL(req.url ?? '/', 'http://localhost');

      if (req.method === 'GET' && url.pathname === '/health') {
        const payload = buildHealthPayload(container);
        sendJson(res, payload.db === 'ok' ? 200 : 503, payload);
        return;
      }

      if (webhookPath && webhookSecret && bot && req.method === 'POST' && url.pathname === webhookPath) {
        const header = req.headers['x-telegram-bot-api-secret-token'];
        const token = Array.isArray(header) ? header[0] : header;
        if (!token || !constantTimeEqual(token, webhookSecret)) {
          container.logger.warn({ path: webhookPath }, 'Rejected webhook request with invalid secret token');
          sendJson(res, 401, { ok: false, error: 'Unauthorized' });
          return;
        }

        let buf: Buffer;
        try {
          buf = await readBody(req, MAX_WEBHOOK_BODY_BYTES);
        } catch (err) {
          if (err instanceof Error && err.message === 'BODY_TOO_LARGE') {
            sendJson(res, 413, { ok: false, error: 'Payload too large' });
            return;
          }
          sendJson(res, 400, { ok: false, error: 'Failed to read request body' });
          return;
        }

        let update: Update;
        try {
          update = JSON.parse(buf.toString('utf8')) as Update;
          if (!update || typeof update !== 'object' || typeof update.update_id !== 'number') {
            sendJson(res, 400, { ok: false, error: 'Invalid Telegram update payload' });
            return;
          }
        } catch {
          sendJson(res, 400, { ok: false, error: 'Malformed JSON' });
          return;
        }

        try {
          await bot.handleUpdate(update);
          sendJson(res, 200, { ok: true });
        } catch (err) {
          container.logger.error({ err, updateId: update.update_id }, 'Webhook handleUpdate failed');
          sendJson(res, 500, { ok: false, error: 'Internal error' });
        }
        return;
      }

      sendJson(res, 404, { ok: false, error: 'Not found' });
    })().catch((err: unknown) => {
      container.logger.error({ err }, 'Unhandled HTTP server error');
      if (!res.headersSent) {
        sendJson(res, 500, { ok: false, error: 'Internal error' });
      }
    });
  });
}

export function listenHttpServer(server: http.Server, port: number, host = '0.0.0.0'): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      server.off('error', reject);
      const addr = server.address();
      resolve(typeof addr === 'object' && addr ? addr.port : port);
    });
  });
}

export function closeHttpServer(server: http.Server): Promise<void> {
  return new Promise((resolve) => {
    server.close(() => resolve());
  });
}
