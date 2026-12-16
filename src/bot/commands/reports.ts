import { type Bot, InlineKeyboard } from 'grammy';
import { isValidTimeZone } from '../../config.js';
import { type ReportRange, parseDigestTime } from '../../services/digest.js';
import { type BotContext } from '../context.js';
import { code, escapeHtml, replyHtml } from '../format/html.js';

export function registerReportCommands(bot: Bot<BotContext>): void {
  bot.command('report', async (ctx) => {
    const arg = (ctx.match ?? '').trim().toLowerCase();
    let range: ReportRange = 'today';
    if (arg === '7d' || arg === 'week') {
      range = '7d';
    } else if (arg !== '' && arg !== 'today' && arg !== '24h' && arg !== '1d') {
      await replyHtml(ctx, 'ℹ️ Usage: <code>/report [today|7d]</code>');
      return;
    }

    if (ctx.chat) {
      try {
        await ctx.api.sendChatAction(ctx.chat.id, 'typing');
      } catch {
        // ignore
      }
    }

    const built = await ctx.container.digest.buildReport(ctx.dbUser!, range);
    const kb =
      built.symbols.length > 0
        ? new InlineKeyboard().text('📥 Export CSV', `r:csv:${range}`)
        : undefined;
    await replyHtml(ctx, built.html, { replyMarkup: kb });
  });

  bot.command('digest', async (ctx) => {
    const user = ctx.dbUser!;
    const parts = (ctx.match ?? '').trim().split(/\s+/).filter(Boolean);
    const sub = (parts[0] ?? '').toLowerCase();

    if (sub === 'on') {
      ctx.container.repos.users.updateDigestEnabled(user.telegram_id, true);
      await replyHtml(
        ctx,
        `✅ Daily digest <b>enabled</b> at ${code(user.digest_time)} (${escapeHtml(user.tz)}).\nChange time with <code>/digest time HH:MM</code> or preview with <code>/digest now</code>.`,
      );
      return;
    }

    if (sub === 'off') {
      ctx.container.repos.users.updateDigestEnabled(user.telegram_id, false);
      await replyHtml(ctx, '🔕 Daily digest <b>disabled</b>.');
      return;
    }

    if (sub === 'time') {
      const timeArg = parts[1] ?? '';
      const parsed = parseDigestTime(timeArg);
      if (!parsed) {
        await replyHtml(
          ctx,
          'ℹ️ Usage: <code>/digest time HH:MM</code> (24-hour clock, e.g. <code>/digest time 08:30</code>)',
        );
        return;
      }
      ctx.container.repos.users.updateDigestTime(user.telegram_id, parsed.normalized);
      await replyHtml(
        ctx,
        `✅ Daily digest time set to ${code(parsed.normalized)} (${escapeHtml(user.tz)}).`,
      );
      return;
    }

    if (sub === 'now') {
      if (ctx.chat) {
        try {
          await ctx.api.sendChatAction(ctx.chat.id, 'typing');
        } catch {
          // ignore
        }
      }
      // Preview directly — does NOT insert into outbox so it does NOT consume today's scheduled digest dedupe key.
      const built = await ctx.container.digest.buildReport(user, 'today', {
        includeDigestExtras: true,
        titleOverride: '☀️ <b>Daily Digest Preview</b> <i>(not counted as scheduled)</i>',
      });
      await replyHtml(ctx, built.html);
      return;
    }

    if (sub !== '') {
      const shown = sub.length > 32 ? `${sub.slice(0, 32)}…` : sub;
      await replyHtml(
        ctx,
        `ℹ️ Unknown option ${code(shown)}.\nUsage: <code>/digest [on|off|time HH:MM|now]</code>`,
      );
      return;
    }

    const state = user.digest_enabled ? '🟢 enabled' : '⚪ disabled';
    await replyHtml(
      ctx,
      [
        '☀️ <b>Daily Digest Settings</b>',
        '',
        `• Status: ${state}`,
        `• Time: ${code(user.digest_time)}`,
        `• Timezone: ${code(user.tz)}`,
        '',
        'Commands: <code>/digest on</code> · <code>/digest off</code> · <code>/digest time HH:MM</code> · <code>/digest now</code>',
      ].join('\n'),
    );
  });

  bot.command('tz', async (ctx) => {
    const user = ctx.dbUser!;
    const zone = (ctx.match ?? '').trim();
    if (!zone) {
      await replyHtml(
        ctx,
        `🌍 Current timezone: ${code(user.tz)}\nUsage: <code>/tz &lt;IANA zone&gt;</code> (e.g. <code>/tz Europe/Amsterdam</code>, <code>/tz America/New_York</code>, <code>/tz Asia/Tehran</code>)`,
      );
      return;
    }

    if (!isValidTimeZone(zone)) {
      await replyHtml(
        ctx,
        `❌ ${code(zone)} is not a valid IANA timezone.\nExamples: <code>UTC</code>, <code>Europe/Amsterdam</code>, <code>America/New_York</code>, <code>Asia/Tehran</code>.`,
      );
      return;
    }

    ctx.container.repos.users.updateTz(user.telegram_id, zone);
    await replyHtml(ctx, `✅ Timezone updated to ${code(zone)}.`);
  });
}
