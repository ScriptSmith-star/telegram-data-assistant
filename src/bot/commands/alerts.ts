import { type Bot, InlineKeyboard } from 'grammy';
import { MAX_ACTIVE_ALERTS_PER_USER } from '../../services/alerts.js';
import { getAsset } from '../../services/market/assets.js';
import { parseAlertInput } from '../../services/market/parsers.js';
import { type BotContext } from '../context.js';
import { code, escapeHtml, formatDateTime, replyHtml } from '../format/html.js';
import { formatPrice } from '../format/market.js';

export function buildAlertsView(ctx: BotContext): { html: string; keyboard?: InlineKeyboard } {
  const user = ctx.dbUser!;
  const alerts = ctx.container.repos.alerts.listForUser(user.telegram_id);
  const activeCount = alerts.filter((a) => a.state === 'armed' || a.state === 'triggered').length;

  if (alerts.length === 0) {
    return {
      html: [
        '🔔 <b>Your Price Alerts</b>',
        '',
        'You have no alerts yet.',
        'Create one with <code>/alert BTC &gt; 70000</code> or <code>/alert EUR below 0.9 repeat</code>.',
      ].join('\n'),
    };
  }

  const lines = [`🔔 <b>Your Price Alerts</b> (${activeCount}/${MAX_ACTIVE_ALERTS_PER_USER} active)`, ''];
  const kb = new InlineKeyboard();
  const nowMs = ctx.container.clock.nowMs();

  for (const a of alerts.slice(0, 25)) {
    const asset = getAsset(a.symbol);
    const kind = asset?.kind ?? 'crypto';
    const valStr = kind === 'crypto' ? `$${formatPrice(a.threshold, kind)}` : `${formatPrice(a.threshold, kind)} ${a.symbol}/USD`;
    const op = a.direction === 'above' ? '▲ above' : '▼ below';
    const stateLabel =
      a.state === 'armed'
        ? '🟢 armed'
        : a.state === 'triggered'
          ? '🟡 triggered'
          : '⚪ disabled';
    const snoozeNote =
      a.snoozed_until && a.snoozed_until > nowMs
        ? ` · snoozed until ${formatDateTime(a.snoozed_until, user.tz)}`
        : '';
    lines.push(
      `• ${code('#' + String(a.id))} <b>${escapeHtml(a.symbol)}</b> ${op} <b>${escapeHtml(valStr)}</b> — ${stateLabel} (${escapeHtml(a.mode)})${escapeHtml(snoozeNote)}`,
    );
    kb.text(`🗑️ Delete #${a.id}`, `a:del:${a.id}`).row();
  }

  if (alerts.length > 25) {
    lines.push('', `<i>Showing latest 25 of ${alerts.length}. Delete by ID with /alert delete &lt;id&gt;.</i>`);
  }

  return { html: lines.join('\n'), keyboard: kb };
}

export function registerAlertCommands(bot: Bot<BotContext>): void {
  bot.command('alerts', async (ctx) => {
    const { html, keyboard } = buildAlertsView(ctx);
    await replyHtml(ctx, html, { replyMarkup: keyboard });
  });

  bot.command('alert', async (ctx) => {
    const raw = (ctx.match ?? '').trim();
    const user = ctx.dbUser!;

    // /alert delete <id>
    const delPrefix = /^(?:delete|del|rm|remove)(?:\s+(.*))?$/i.exec(raw);
    if (delPrefix) {
      const arg = (delPrefix[1] ?? '').trim();
      const idMatch = /^#?(\d+)$/.exec(arg);
      const id = idMatch && idMatch[1] ? Number(idMatch[1]) : Number.NaN;
      if (!Number.isSafeInteger(id) || id <= 0) {
        await replyHtml(
          ctx,
          'ℹ️ Usage: <code>/alert delete &lt;id&gt;</code> (positive alert ID — see /alerts)',
        );
        return;
      }
      const deleted = ctx.container.alerts.deleteAlert(id, user.telegram_id);
      if (deleted) {
        await replyHtml(ctx, `🗑️ Deleted alert ${code('#' + String(id))}.`);
      } else {
        await replyHtml(ctx, `❌ Alert ${code('#' + String(id))} not found.`);
      }
      return;
    }

    const parsed = parseAlertInput(raw);
    if (!parsed.ok) {
      await replyHtml(
        ctx,
        `ℹ️ ${escapeHtml(parsed.message)}\nAlso: <code>/alert delete &lt;id&gt;</code> · <code>/alerts</code>`,
      );
      return;
    }

    const { symbol, direction, threshold, mode } = parsed.value;
    const asset = getAsset(symbol)!;
    const quoteRes = await ctx.container.provider.getQuotes([symbol]);
    const current = quoteRes.quotes[symbol];

    const outcome = ctx.container.alerts.createAlert(user.telegram_id, parsed.value, current?.price);
    if (!outcome.ok) {
      await replyHtml(ctx, `⚠️ ${escapeHtml(outcome.message)}`);
      return;
    }

    const valStr =
      asset.kind === 'crypto'
        ? `$${formatPrice(threshold, asset.kind)}`
        : `${formatPrice(threshold, asset.kind)} ${symbol}/USD`;
    const curStr = current
      ? asset.kind === 'crypto'
        ? `$${formatPrice(current.price, asset.kind)}`
        : `${formatPrice(current.price, asset.kind)} ${symbol}/USD`
      : 'unavailable';
    const demoTag = current?.isDemo || ctx.container.config.provider === 'mock' ? ' (demo data)' : '';

    const lines = [
      `✅ <b>Alert Created</b> ${code('#' + String(outcome.alert.id))}${escapeHtml(demoTag)}`,
      '',
      `• Asset: <b>${escapeHtml(symbol)}</b>`,
      `• Condition: <b>${escapeHtml(direction)} ${escapeHtml(valStr)}</b>`,
      `• Mode: <b>${escapeHtml(mode)}</b>`,
      `• Current price: ${escapeHtml(curStr)}`,
      `• State: <b>${escapeHtml(outcome.alert.state)}</b>`,
    ];

    if (outcome.alreadyTrue) {
      lines.push(
        '',
        '⚠️ <i>Note: this condition is already true right now. The alert starts waiting and will only fire after the price moves past and crosses back — not immediately.</i>',
      );
    }

    const kb = new InlineKeyboard().text(`🗑️ Delete #${outcome.alert.id}`, `a:del:${outcome.alert.id}`);
    await replyHtml(ctx, lines.join('\n'), { replyMarkup: kb });
  });
}
