import crypto from 'node:crypto';
import { type Bot, InlineKeyboard } from 'grammy';
import { type EventLevel } from '../../db/types.js';
import { isAdminRole } from '../../services/access.js';
import { getAsset, suggestSymbols } from '../../services/market/assets.js';
import { parsePositiveNumber } from '../../services/market/parsers.js';
import { type BotContext } from '../context.js';
import {
  bold,
  code,
  escapeHtml,
  formatDateTime,
  formatShortTime,
  pre,
  replyHtml,
} from '../format/html.js';
import { formatPrice } from '../format/market.js';
import { messages } from '../messages.js';

export const BROADCAST_DRAFT_PREFIX = 'bc_draft:';
export const BROADCAST_DRAFT_TTL_MS = 15 * 60_000;

export interface BroadcastDraft {
  token: string;
  actorId: number;
  text: string;
  createdAtMs: number;
}

const VALID_LEVELS = new Set<EventLevel>(['debug', 'info', 'warn', 'error']);

async function requireAdmin(ctx: BotContext): Promise<boolean> {
  if (!ctx.dbUser || !isAdminRole(ctx.dbUser.role)) {
    await replyHtml(ctx, messages.adminOnly);
    return false;
  }
  return true;
}

export function hashBroadcastText(text: string): string {
  return crypto.createHash('sha256').update(text.trim()).digest('hex').slice(0, 12);
}

export function registerAdminOpsCommands(bot: Bot<BotContext>): void {
  bot.command('logs', async (ctx) => {
    if (!(await requireAdmin(ctx))) return;
    const tokens = (ctx.match ?? '').trim().split(/\s+/).filter(Boolean);
    let limit = 20;
    let level: EventLevel | undefined;
    let type: string | undefined;

    for (const tok of tokens) {
      if (/^\d+$/.test(tok)) {
        limit = Math.max(1, Math.min(100, Number(tok)));
      } else if (VALID_LEVELS.has(tok.toLowerCase() as EventLevel)) {
        level = tok.toLowerCase() as EventLevel;
      } else {
        type = tok;
      }
    }

    const rows = ctx.container.repos.events.query({ limit, level, type });
    const tz = ctx.dbUser!.tz;
    const filterDesc = [
      `last ${limit}`,
      level ? `level=${level}` : null,
      type ? `type=${type}` : null,
    ]
      .filter(Boolean)
      .join(' · ');

    if (rows.length === 0) {
      await replyHtml(ctx, `📜 <b>Logs</b> (${escapeHtml(filterDesc)})\n\n<i>No matching events.</i>`);
      return;
    }

    const lines = [`📜 <b>Logs</b> (${escapeHtml(filterDesc)})`, ''];
    for (const r of rows) {
      const tag =
        r.level === 'error'
          ? 'ERR'
          : r.level === 'warn'
            ? 'WRN'
            : r.level === 'info'
              ? 'INF'
              : 'DBG';
      const ref = r.error_id ? ` [${r.error_id}]` : '';
      const usr = r.user_id ? ` u=${r.user_id}` : '';
      lines.push(
        `<code>${escapeHtml(formatShortTime(r.ts, tz))} ${tag}</code> ${bold(r.type)}${escapeHtml(usr)}${escapeHtml(ref)}: ${escapeHtml(r.message.slice(0, 140))}`,
      );
    }

    await replyHtml(ctx, lines.join('\n'));
  });

  bot.command('errors', async (ctx) => {
    if (!(await requireAdmin(ctx))) return;
    const rows = ctx.container.events.recentErrors(10);
    const tz = ctx.dbUser!.tz;

    if (rows.length === 0) {
      await replyHtml(ctx, '✅ <b>Recent Errors</b>\n\nNo errors recorded.');
      return;
    }

    const lines = [`🚨 <b>Recent Errors</b> (last ${rows.length})`, ''];
    for (const r of rows) {
      const ref = r.error_id ? code(r.error_id) : code(`#${r.id}`);
      const cmd = r.command ? ` /${r.command}` : '';
      lines.push(
        `• ${ref} ${bold(r.type)}${escapeHtml(cmd)} — ${escapeHtml(r.message.slice(0, 120))}\n  <i>${escapeHtml(formatDateTime(r.ts, tz))}${r.user_id ? ` · user ${r.user_id}` : ''}</i>`,
      );
    }
    lines.push('', 'Inspect details with <code>/error &lt;ERR-ID&gt;</code>.');
    await replyHtml(ctx, lines.join('\n'));
  });

  bot.command('error', async (ctx) => {
    if (!(await requireAdmin(ctx))) return;
    const rawId = (ctx.match ?? '').trim().split(/\s+/)[0] ?? '';
    if (!rawId) {
      await replyHtml(ctx, 'ℹ️ Usage: <code>/error &lt;ERR-ID&gt;</code>');
      return;
    }

    const row = ctx.container.events.findByErrorId(rawId);
    if (!row) {
      await replyHtml(ctx, `❌ No error found with ID ${code(rawId)}.`);
      return;
    }

    const tz = ctx.dbUser!.tz;
    const lines = [
      `🚨 <b>Error Details</b> ${code(row.error_id ?? rawId)}`,
      '',
      `• Time: ${escapeHtml(formatDateTime(row.ts, tz))}`,
      `• Type: ${code(row.type)}`,
      `• User: ${row.user_id !== null ? code(String(row.user_id)) : '<i>none</i>'}`,
      `• Chat: ${row.chat_id !== null ? code(String(row.chat_id)) : '<i>none</i>'}`,
      `• Command: ${row.command ? code('/' + row.command) : '<i>none</i>'}`,
      `• Message: ${escapeHtml(row.message)}`,
    ];

    if (row.data) {
      let formatted = row.data;
      try {
        formatted = JSON.stringify(JSON.parse(row.data), null, 2);
      } catch {
        // leave raw
      }
      if (formatted.length > 2800) {
        formatted = formatted.slice(0, 2800) + '\n… (truncated)';
      }
      lines.push('', '<b>Context</b>', pre(formatted));
    }

    await replyHtml(ctx, lines.join('\n'));
  });

  bot.command('stats', async (ctx) => {
    if (!(await requireAdmin(ctx))) return;
    const nowMs = ctx.container.clock.nowMs();
    const startOfUtcDay = nowMs - (nowMs % 86_400_000);

    const userCounts = ctx.container.repos.users.countByStatus();
    const activeAlerts = ctx.container.repos.alerts.countActiveTotal();
    const sentToday = ctx.container.repos.notifications.countSentSince(startOfUtcDay);
    const pendingOutbox = ctx.container.repos.notifications.countPending();
    const deadOutbox = ctx.container.repos.notifications.countDead();
    const health = ctx.container.provider.getHealth();
    const errors1h = ctx.container.events.countByTypeSince('bot.error', nowMs - 3600_000);

    const lines = [
      '📈 <b>Operational Statistics</b>',
      '',
      `• Users: <b>${userCounts.total}</b> total (${userCounts.active} active, ${userCounts.blocked} blocked, ${userCounts.pending} pending)`,
      `• Active alerts: <b>${activeAlerts}</b>`,
      `• Notifications sent today (UTC): <b>${sentToday}</b>`,
      `• Outbox queue: <b>${pendingOutbox}</b> pending · <b>${deadOutbox}</b> dead/failed`,
      `• API error rate (1h): <b>${(health.errorRateLast1h * 100).toFixed(1)}%</b> (${health.failedRequestsLast1h}/${health.totalRequestsLast1h})`,
      `• Provider cache hit rate: <b>${(health.cacheHitRate * 100).toFixed(1)}%</b> (${health.cacheHits} hits / ${health.cacheMisses} misses)`,
      `• Bot errors (1h): <b>${errors1h}</b>`,
    ];

    await replyHtml(ctx, lines.join('\n'));
  });

  bot.command('broadcast', async (ctx) => {
    if (!(await requireAdmin(ctx))) return;
    const text = (ctx.match ?? '').trim();
    if (!text) {
      await replyHtml(ctx, 'ℹ️ Usage: <code>/broadcast &lt;message text&gt;</code>');
      return;
    }
    if (text.length > 3500) {
      await replyHtml(ctx, '⚠️ Broadcast message is too long (max 3,500 characters).');
      return;
    }

    const recipients = ctx.container.repos.users.listActive();
    if (recipients.length === 0) {
      await replyHtml(ctx, 'ℹ️ There are no active users to broadcast to.');
      return;
    }

    const token = crypto.randomBytes(6).toString('base64url');
    const draft: BroadcastDraft = {
      token,
      actorId: ctx.dbUser!.telegram_id,
      text,
      createdAtMs: ctx.container.clock.nowMs(),
    };
    ctx.container.repos.kv.setJson(`${BROADCAST_DRAFT_PREFIX}${token}`, draft);

    const kb = new InlineKeyboard()
      .text(`✅ Confirm & Send (${recipients.length})`, `bc:confirm:${token}`)
      .text('❌ Cancel', `bc:cancel:${token}`);

    await replyHtml(
      ctx,
      [
        `📣 <b>Confirm Broadcast</b>`,
        '',
        `Recipients: <b>${recipients.length}</b> active user${recipients.length === 1 ? '' : 's'}`,
        '',
        '<b>Preview:</b>',
        escapeHtml(text),
        '',
        '<i>Messages are sent through the deduplicated outbox. Confirm within 15 minutes.</i>',
      ].join('\n'),
      { replyMarkup: kb },
    );
  });

  bot.command('simulate', async (ctx) => {
    if (!(await requireAdmin(ctx))) return;
    if (!ctx.container.simulateEnabled || !ctx.container.mockProvider) {
      await replyHtml(
        ctx,
        '❌ <code>/simulate</code> is disabled. It is only available when <code>DEMO_MODE=true</code> and <code>PROVIDER=mock</code>.',
      );
      return;
    }

    const mock = ctx.container.mockProvider;
    const raw = (ctx.match ?? '').trim();
    const parts = raw.split(/\s+/).filter(Boolean);

    if (parts.length === 0) {
      const overrides = mock.getOverrides();
      const entries = Object.entries(overrides);
      const overrideText =
        entries.length > 0
          ? entries.map(([s, p]) => `${code(s)}=${p}`).join(', ')
          : '<i>none</i>';
      await replyHtml(
        ctx,
        [
          '🧪 <b>Simulation Controls</b> <i>(demo mode)</i>',
          '',
          `• Overrides: ${overrideText}`,
          `• Fail mode: ${code(mock.getFailMode())}`,
          '',
          '<b>Usage</b>',
          '• <code>/simulate &lt;SYMBOL&gt; &lt;price&gt;</code> — override mock price &amp; evaluate alerts',
          '• <code>/simulate fail [on|off|once]</code> — simulate provider outage',
          '• <code>/simulate boom</code> — trigger a sample handler exception',
          '• <code>/simulate reset</code> — clear all overrides and failures',
        ].join('\n'),
      );
      return;
    }

    const first = parts[0]!.toLowerCase();

    if (first === 'reset') {
      mock.resetOverrides();
      mock.setFailMode('off');
      ctx.container.provider.invalidateCache();
      ctx.container.provider.resetCircuit();
      ctx.container.events.audit('simulate', ctx.dbUser!.telegram_id, null, 'Reset all mock overrides and failure state');
      await replyHtml(ctx, '✅ Cleared all simulated price overrides and reset provider failure state.');
      return;
    }

    if (first === 'fail') {
      const modeArg = (parts[1] ?? 'on').toLowerCase();
      if (modeArg !== 'on' && modeArg !== 'off' && modeArg !== 'once') {
        await replyHtml(ctx, 'ℹ️ Usage: <code>/simulate fail [on|off|once]</code>');
        return;
      }
      mock.setFailMode(modeArg);
      ctx.container.provider.invalidateCache();
      if (modeArg === 'off') {
        ctx.container.provider.resetCircuit();
      }
      ctx.container.events.audit('simulate', ctx.dbUser!.telegram_id, null, `Set mock fail mode to ${modeArg}`);
      await replyHtml(ctx, `🧪 Mock provider failure mode set to <b>${escapeHtml(modeArg)}</b>.`);
      return;
    }

    if (first === 'boom') {
      throw new Error('Simulated handler exception triggered via /simulate boom');
    }

    const asset = getAsset(parts[0]!);
    if (!asset) {
      const suggestions = suggestSymbols(parts[0]!);
      const hint = suggestions.length > 0 ? ` Did you mean: ${suggestions.join(', ')}?` : '';
      await replyHtml(ctx, `❓ Unknown symbol ${code(parts[0]!)}.${escapeHtml(hint)}`);
      return;
    }
    if (asset.symbol === 'USD') {
      await replyHtml(ctx, '⚠️ USD is the base currency (always 1.00) and cannot be overridden.');
      return;
    }

    const price = parsePositiveNumber(parts.slice(1).join(' '));
    if (price === null) {
      await replyHtml(ctx, 'ℹ️ Usage: <code>/simulate &lt;SYMBOL&gt; &lt;price&gt;</code> (positive finite number)');
      return;
    }

    mock.setOverride(asset.symbol, price);
    ctx.container.provider.invalidateCache();
    ctx.container.events.audit(
      'simulate',
      ctx.dbUser!.telegram_id,
      null,
      `Set mock override ${asset.symbol} = ${price}`,
      { symbol: asset.symbol, price },
    );

    await ctx.container.onSimulatePriceChange?.();

    const formatted =
      asset.kind === 'crypto'
        ? `$${formatPrice(price, 'crypto')} USD`
        : `${formatPrice(price, 'fiat')} ${asset.symbol}/USD`;
    await replyHtml(
      ctx,
      `🧪 Simulated override set (demo data): <b>${escapeHtml(asset.symbol)} = ${escapeHtml(formatted)}</b>.\nAlerts evaluated. Use <code>/simulate reset</code> to restore.`,
    );
  });
}
