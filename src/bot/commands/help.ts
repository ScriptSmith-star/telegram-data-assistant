import { type Bot } from 'grammy';
import { type BotContext } from '../context.js';
import { replyHtml } from '../format/html.js';
import { messages } from '../messages.js';

export function registerHelpCommands(bot: Bot<BotContext>): void {
  bot.command('help', async (ctx) => {
    const role = ctx.dbUser?.role ?? null;
    await replyHtml(ctx, messages.help(role, ctx.container.simulateEnabled));
  });
}
