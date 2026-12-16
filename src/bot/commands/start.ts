import { type Bot, InlineKeyboard } from 'grammy';
import { type BotContext } from '../context.js';
import { replyHtml } from '../format/html.js';
import { syncUserCommands } from '../menu.js';
import { messages } from '../messages.js';
import { buildRestrictedKeyboard } from '../middleware/auth.js';

export function buildWelcomeKeyboard(): InlineKeyboard {
  return new InlineKeyboard()
    .text('💹 Prices', 'nav:prices')
    .text('⭐ My watchlist', 'nav:watch')
    .text('❓ Help', 'nav:help');
}

export function registerStartCommands(bot: Bot<BotContext>): void {
  bot.command('start', async (ctx) => {
    const user = ctx.dbUser;
    if (!user) {
      await replyHtml(ctx, messages.restrictedNotice, { replyMarkup: buildRestrictedKeyboard() });
      return;
    }

    await syncUserCommands(
      ctx.api,
      user.telegram_id,
      user.role,
      ctx.container.simulateEnabled,
      ctx.container.logger,
    );

    await replyHtml(
      ctx,
      messages.welcome(user.first_name ?? ctx.from?.first_name, ctx.container.config.provider === 'mock'),
      { replyMarkup: buildWelcomeKeyboard() },
    );
  });

  bot.command('join', async (ctx) => {
    const from = ctx.from;
    if (!from) return;

    const codeArg = (ctx.match ?? '').trim().split(/\s+/)[0] ?? '';
    if (!codeArg) {
      await replyHtml(ctx, messages.joinUsage);
      return;
    }

    const res = ctx.container.access.redeemInvite(codeArg, {
      telegramId: from.id,
      username: from.username ?? null,
      firstName: from.first_name,
    });

    if (!res.ok) {
      if (res.reason === 'already_active') {
        await replyHtml(ctx, messages.joinAlreadyActive);
      } else if (res.reason === 'blocked') {
        await replyHtml(ctx, messages.accessRevoked);
      } else {
        await replyHtml(ctx, messages.joinInvalid);
      }
      return;
    }

    await syncUserCommands(
      ctx.api,
      res.data.telegram_id,
      res.data.role,
      ctx.container.simulateEnabled,
      ctx.container.logger,
    );
    await replyHtml(ctx, messages.joinSuccess(res.data.role));
  });
}
