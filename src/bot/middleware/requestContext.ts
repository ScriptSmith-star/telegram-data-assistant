import crypto from 'node:crypto';
import { type MiddlewareFn } from 'grammy';
import { type BotContext, extractCommandName } from '../context.js';

export function createRequestContextMiddleware(): MiddlewareFn<BotContext> {
  return async (ctx, next) => {
    const correlationId = crypto.randomBytes(6).toString('hex');
    const startedAt = ctx.container.clock.nowMs();
    const commandName = extractCommandName(ctx.message?.text);

    ctx.correlationId = correlationId;
    ctx.requestStartedAt = startedAt;
    ctx.commandName = commandName;
    ctx.commandFailed = false;
    ctx.log = ctx.container.logger.child({
      cid: correlationId,
      updateId: ctx.update.update_id,
      userId: ctx.from?.id,
      chatId: ctx.chat?.id,
      command: commandName,
    });

    await next();

    if (commandName && ctx.dbUser) {
      const durationMs = Math.max(0, ctx.container.clock.nowMs() - startedAt);
      ctx.container.events.info('command', `/${commandName} (${durationMs}ms)`, {
        userId: ctx.from?.id ?? null,
        chatId: ctx.chat?.id ?? null,
        command: commandName,
        data: { durationMs, success: !ctx.commandFailed, cid: correlationId },
      });
    }
  };
}
