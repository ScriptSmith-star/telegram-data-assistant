import { InlineKeyboard, type MiddlewareFn } from 'grammy';
import { type BotContext } from '../context.js';
import { replyHtml } from '../format/html.js';
import { messages } from '../messages.js';

const UNKNOWN_NOTICE_COOLDOWN_MS = 10 * 60_000;
const MAX_TRACKED_UNKNOWN_USERS = 10_000;

export function buildRestrictedKeyboard(): InlineKeyboard {
  return new InlineKeyboard().text('📩 Request access', 'req:access');
}

export function createAuthMiddleware(): MiddlewareFn<BotContext> {
  const lastNoticeAt = new Map<number, number>();

  return async (ctx, next) => {
    const from = ctx.from;
    if (!from) return;

    const nowMs = ctx.container.clock.nowMs();
    const { repos, config, events, access } = ctx.container;

    let user = repos.users.findById(from.id);
    if (!user && from.id === config.ownerTelegramId) {
      user = access.ensureOwner({
        username: from.username ?? null,
        firstName: from.first_name,
      });
    }

    if (user && user.status === 'active') {
      repos.users.touch(user.telegram_id, nowMs, {
        username: from.username ?? null,
        firstName: from.first_name,
      });
      ctx.dbUser = repos.users.findById(user.telegram_id) ?? user;
      await next();
      return;
    }

    if (user && user.status === 'blocked') {
      events.warn('auth.blocked', `Blocked user ${from.id} attempted interaction`, {
        userId: from.id,
        chatId: ctx.chat?.id ?? null,
        command: ctx.commandName ?? null,
      });
      if (ctx.callbackQuery) {
        await ctx.answerCallbackQuery({ text: messages.accessRevokedPlain, show_alert: true });
      } else if (ctx.chat) {
        await replyHtml(ctx, messages.accessRevoked);
      }
      return;
    }

    // Unknown or pending user: only /start, /help, and /join are allowed (plus req:access callback).
    // messages.help(null) only lists /start and /join, so no internal commands are exposed.
    const cmd = ctx.commandName;
    if (cmd === 'start' || cmd === 'help' || cmd === 'join') {
      await next();
      return;
    }

    if (ctx.callbackQuery) {
      if (ctx.callbackQuery.data === 'req:access') {
        await next();
        return;
      }
      events.warn('auth.denied', `Unauthorized callback from user ${from.id}`, {
        userId: from.id,
        data: { callbackData: ctx.callbackQuery.data },
      });
      await ctx.answerCallbackQuery({ text: messages.accessDeniedAlert, show_alert: true });
      return;
    }

    events.warn('auth.denied', `Unauthorized message from user ${from.id}`, {
      userId: from.id,
      chatId: ctx.chat?.id ?? null,
      command: cmd ?? null,
    });

    const prev = lastNoticeAt.get(from.id);
    if (prev === undefined || nowMs - prev >= UNKNOWN_NOTICE_COOLDOWN_MS) {
      if (lastNoticeAt.size >= MAX_TRACKED_UNKNOWN_USERS) {
        for (const [uid, ts] of lastNoticeAt.entries()) {
          if (nowMs - ts >= UNKNOWN_NOTICE_COOLDOWN_MS) lastNoticeAt.delete(uid);
        }
        while (lastNoticeAt.size >= MAX_TRACKED_UNKNOWN_USERS) {
          const oldest = lastNoticeAt.keys().next().value;
          if (oldest === undefined) break;
          lastNoticeAt.delete(oldest);
        }
      }
      lastNoticeAt.delete(from.id);
      lastNoticeAt.set(from.id, nowMs);
      if (ctx.chat) {
        await replyHtml(ctx, messages.restrictedNotice, { replyMarkup: buildRestrictedKeyboard() });
      }
    }
  };
}
