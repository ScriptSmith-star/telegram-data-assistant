import { type MiddlewareFn } from 'grammy';
import { errorSignature } from '../../services/events.js';
import { type BotContext } from '../context.js';
import { replyHtml } from '../format/html.js';
import { messages } from '../messages.js';

const ERROR_NOTIFY_BUCKET_MS = 10 * 60_000;

export async function handleBotError(ctx: BotContext, err: unknown): Promise<void> {
  ctx.commandFailed = true;
  const errorObj = err instanceof Error ? err : new Error(String(err));
  const nowMs = ctx.container.clock.nowMs();
  const userId = ctx.from?.id ?? null;
  const chatId = ctx.chat?.id ?? null;
  const command = ctx.commandName ?? null;

  const { errorId } = ctx.container.events.error('bot.error', errorObj.message || 'Unhandled error', {
    userId,
    chatId,
    command,
    data: {
      name: errorObj.name,
      stack: errorObj.stack,
      updateId: ctx.update?.update_id,
      cid: ctx.correlationId,
    },
  });

  // Notify owner at most once per 10 minutes per error signature.
  try {
    ctx.container.access.ensureOwner();
    const sig = errorSignature(err);
    const bucket = Math.floor(nowMs / ERROR_NOTIFY_BUCKET_MS);
    ctx.container.outbox.enqueue({
      userId: ctx.container.config.ownerTelegramId,
      kind: 'system',
      dedupeKey: `error:${sig}:${bucket}`,
      payload: {
        text: messages.ownerErrorAlert({
          errorId,
          type: 'bot.error',
          command,
          userId,
          message: errorObj.message || 'Unhandled error',
        }),
        summary: `Error ${errorId}: ${errorObj.message.slice(0, 60)}`,
      },
    });
  } catch (notifyErr) {
    ctx.container.logger.error({ err: notifyErr, errorId }, 'Failed to enqueue owner error alert');
  }

  // Reply to the user without leaking stack traces or internals.
  try {
    if (ctx.callbackQuery) {
      await ctx.answerCallbackQuery({
        text: messages.genericErrorPlain(errorId),
        show_alert: true,
      });
    } else if (ctx.chat) {
      await replyHtml(ctx, messages.genericError(errorId));
    }
  } catch (replyErr) {
    ctx.container.logger.warn({ err: replyErr, errorId }, 'Failed to send error reply to user');
  }
}

export function createErrorBoundaryMiddleware(): MiddlewareFn<BotContext> {
  return async (ctx, next) => {
    try {
      await next();
    } catch (err) {
      await handleBotError(ctx, err);
    }
  };
}
