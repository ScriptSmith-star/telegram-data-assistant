import { sequentialize } from '@grammyjs/runner';
import { type MiddlewareFn } from 'grammy';
import { type BotContext } from '../context.js';

export function createSequentializeMiddleware(): MiddlewareFn<BotContext> {
  return sequentialize<BotContext>((ctx) => {
    if (ctx.chat?.id !== undefined) return `c:${ctx.chat.id}`;
    if (ctx.from?.id !== undefined) return `u:${ctx.from.id}`;
    return undefined;
  });
}
