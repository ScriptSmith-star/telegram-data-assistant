import { type MiddlewareFn } from 'grammy';
import { type BotContext } from '../context.js';

export function createUpdateDedupeMiddleware(): MiddlewareFn<BotContext> {
  return async (ctx, next) => {
    const updateId = ctx.update.update_id;
    const isNew = ctx.container.repos.updates.markProcessed(updateId, ctx.container.clock.nowMs());
    if (!isNew) {
      ctx.container.logger.debug({ updateId }, 'Skipping duplicate Telegram update');
      return;
    }
    await next();
  };
}
