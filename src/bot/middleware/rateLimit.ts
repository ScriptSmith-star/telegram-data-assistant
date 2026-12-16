import { type MiddlewareFn } from 'grammy';
import { type BotContext } from '../context.js';
import { replyHtml } from '../format/html.js';
import { messages } from '../messages.js';

interface Bucket {
  tokens: number;
  lastRefillMs: number;
  warned: boolean;
}

const CAPACITY = 20;
const REFILL_PER_MS = CAPACITY / 60_000;
const MAX_TRACKED_BUCKETS = 10_000;
const STALE_BUCKET_MS = 10 * 60_000;

export function createRateLimitMiddleware(): MiddlewareFn<BotContext> {
  const buckets = new Map<number, Bucket>();

  const evictStale = (nowMs: number): void => {
    if (buckets.size < MAX_TRACKED_BUCKETS) return;
    for (const [uid, b] of buckets.entries()) {
      if (nowMs - b.lastRefillMs >= STALE_BUCKET_MS) buckets.delete(uid);
    }
    while (buckets.size >= MAX_TRACKED_BUCKETS) {
      const oldest = buckets.keys().next().value;
      if (oldest === undefined) break;
      buckets.delete(oldest);
    }
  };

  return async (ctx, next) => {
    const userId = ctx.from?.id;
    if (userId === undefined) {
      await next();
      return;
    }

    if (userId === ctx.container.config.ownerTelegramId) {
      await next();
      return;
    }

    const nowMs = ctx.container.clock.nowMs();
    let bucket = buckets.get(userId);
    if (!bucket) {
      evictStale(nowMs);
      bucket = { tokens: CAPACITY, lastRefillMs: nowMs, warned: false };
      buckets.set(userId, bucket);
    } else {
      buckets.delete(userId);
      buckets.set(userId, bucket);
      const elapsed = Math.max(0, nowMs - bucket.lastRefillMs);
      if (elapsed > 0) {
        bucket.tokens = Math.min(CAPACITY, bucket.tokens + elapsed * REFILL_PER_MS);
        bucket.lastRefillMs = nowMs;
      }
      if (bucket.tokens >= 1) {
        bucket.warned = false;
      }
    }

    if (bucket.tokens < 1) {
      if (!bucket.warned) {
        bucket.warned = true;
        ctx.container.events.warn('rate_limited', `Rate limit exceeded by user ${userId}`, {
          userId,
          chatId: ctx.chat?.id ?? null,
          command: ctx.commandName ?? null,
        });
        if (ctx.callbackQuery) {
          await ctx.answerCallbackQuery({ text: messages.rateLimitedPlain, show_alert: true });
        } else if (ctx.chat) {
          await replyHtml(ctx, messages.rateLimited);
        }
      } else {
        ctx.container.events.debug('rate_limited', `Silently dropped rate-limited update from ${userId}`, {
          userId,
        });
        if (ctx.callbackQuery) {
          await ctx.answerCallbackQuery();
        }
      }
      return;
    }

    bucket.tokens -= 1;
    await next();
  };
}
