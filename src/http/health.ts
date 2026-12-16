import crypto from 'node:crypto';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import { type Bot } from 'grammy';
import { type Update } from 'grammy/types';
import { type BotContainer, type BotContext } from '../bot/context.js';
import { checkDatabaseHealth } from '../db/index.js';
import { KV_LAST_POLL_AT } from '../jobs/pricePoll.js';

export const MAX_WEBHOOK_BODY_BYTES = 2 * 1024 * 1024;
const MAX_URL_LENGTH = 4096;

function hasUnsafeUrlChar(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f || code === 0x5c) return true;
  }
  return false;
}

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

function sendJson(
  res: ServerResponse,
  statusCode: number,
  body: unknown,
  extraHeaders: Record<string, string> = {},
): void {
  const data = JSON.stringify(body);
  res.writeHead(statusCode, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(data),
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    'x-frame-options': 'DENY',
    'referrer-policy': 'no-referrer',
    ...extraHeaders,
  });
  res.end(data);
}

/**
 * Flush HTTP 413 cleanly with Connection: close before closing the socket so
 * HTTP clients receive the 413 status instead of ECONNRESET, while discarding
 * any remaining inbound bytes without buffering them in memory.
 */
function sendPayloadTooLarge(req: IncomingMessage, res: ServerResponse): void {
  req.pause();
  req.removeAllListeners('data');
  // Discard remaining bytes in-flight without retaining references until socket closes.
  req.on('data', () => {});
  req.resume();

  sendJson(res, 413, { ok: false, error: 'Payload too large' }, { connection: 'close' });
  const closeSocket = (): void => {
    const timer = setTimeout(() => {
      if (!req.socket.destroyed) {
        req.socket.destroy();
      }
    }, 250);
    timer.unref();
    req.socket.end();
  };
  if (res.writableFinished) {
    closeSocket();
  } else {
    res.once('finish', closeSocket);
  }
}

function constantTimeEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function parseSafeRequestUrl(rawUrl: string | undefined): URL | null {
  const target = rawUrl ?? '/';
  if (
    target.length > MAX_URL_LENGTH ||
    !target.startsWith('/') ||
    target.startsWith('//') ||
    hasUnsafeUrlChar(target)
  ) {
    return null;
  }
  try {
    const parsed = new URL(target, 'http://localhost');
    if (parsed.origin !== 'http://localhost') return null;
    // Validate percent-encoding in pathname so malformed sequences (e.g. %E0%A4%A or %ZZ) return 400
    decodeURIComponent(parsed.pathname);
    return parsed;
  } catch {
    return null;
  }
}

function readBody(req: IncomingMessage, maxBytes: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;

    const onData = (chunk: Buffer): void => {
      if (settled) return;
      total += chunk.length;
      if (total > maxBytes) {
        settled = true;
        chunks.length = 0;
        req.pause();
        req.off('data', onData);
        req.off('end', onEnd);
        req.off('error', onError);
        reject(new Error('BODY_TOO_LARGE'));
        return;
      }
      chunks.push(chunk);
    };

    const onEnd = (): void => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks));
    };

    const onError = (err: Error): void => {
      if (settled) return;
      settled = true;
      chunks.length = 0;
      reject(err);
    };

    req.on('data', onData);
    req.once('end', onEnd);
    req.once('error', onError);
  });
}

export interface CreateHttpServerOptions {
  container: BotContainer;
  bot?: Bot<BotContext>;
  webhookPath?: string;
  webhookSecret?: string;
  maxWebhookBodyBytes?: number;
}

export function createHttpServer(options: CreateHttpServerOptions): http.Server {
  const { container, bot, webhookPath, webhookSecret } = options;
  const maxBodyBytes = options.maxWebhookBodyBytes ?? MAX_WEBHOOK_BODY_BYTES;

  const server = http.createServer((req, res) => {
    void (async () => {
      const url = parseSafeRequestUrl(req.url);
      if (!url) {
        sendJson(res, 400, { ok: false, error: 'Malformed request URL' });
        return;
      }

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

        // Fast-path reject declared oversized Content-Length before buffering any chunks.
        const rawCl = req.headers['content-length'];
        if (rawCl !== undefined) {
          const cl = Number(rawCl);
          if (!Number.isInteger(cl) || cl < 0) {
            sendJson(res, 400, { ok: false, error: 'Invalid Content-Length header' });
            return;
          }
          if (cl > maxBodyBytes) {
            sendPayloadTooLarge(req, res);
            return;
          }
        }

        let buf: Buffer;
        try {
          buf = await readBody(req, maxBodyBytes);
        } catch (err) {
          if (err instanceof Error && err.message === 'BODY_TOO_LARGE') {
            sendPayloadTooLarge(req, res);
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

  server.headersTimeout = 15_000;
  server.requestTimeout = 30_000;
  server.keepAliveTimeout = 5_000;
  return server;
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
    server.closeIdleConnections?.();
    server.close(() => resolve());
  });
}
