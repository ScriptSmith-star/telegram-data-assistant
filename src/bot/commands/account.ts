import { type Bot, InlineKeyboard } from 'grammy';
import { getDatabaseSizeBytes } from '../../db/index.js';
import { KV_LAST_POLL_AT } from '../../jobs/pricePoll.js';
import { isAdminRole } from '../../services/access.js';
import { type OutboxPayload } from '../../services/notifications.js';
import { type BotContext } from '../context.js';
import {
  code,
  escapeHtml,
  formatBytes,
  formatDateTime,
  formatDurationSec,
  formatShortTime,
  replyHtml,
} from '../format/html.js';

export function buildSettingsView(ctx: BotContext): { html: string; keyboard: InlineKeyboard } {
  const user = ctx.container.repos.users.findById(ctx.dbUser!.telegram_id) ?? ctx.dbUser!;
  const digestState = user.digest_enabled ? '🟢 ON' : '⚪ OFF';
  const notifState = user.notifications_enabled ? '🟢 ON' : '🔴 OFF';

  const html = [
    '⚙️ <b>Your Settings</b>',
    '',
    `• Timezone: ${code(user.tz)} <i>(change with /tz)</i>`,
    `• Daily digest: <b>${digestState}</b> at ${code(user.digest_time)} <i>(change with /digest time)</i>`,
    `• Notifications: <b>${notifState}</b> <i>(alerts, digests, price moves)</i>`,
  ].join('\n');

  const keyboard = new InlineKeyboard()
    .text(user.digest_enabled ? '🔕 Disable digest' : '☀️ Enable digest', 's:toggle:digest')
    .row()
    .text(
      user.notifications_enabled ? '🔇 Mute notifications' : '🔔 Enable notifications',
      's:toggle:notif',
    );

  return { html, keyboard };
}

export function registerAccountCommands(bot: Bot<BotContext>): void {
  bot.command('settings', async (ctx) => {
    const { html, keyboard } = buildSettingsView(ctx);
    await replyHtml(ctx, html, { replyMarkup: keyboard });
  });

  bot.command('history', async (ctx) => {
    const user = ctx.dbUser!;
    const notifs = ctx.container.repos.notifications.listRecentForUser(user.telegram_id, 10);
    const imports = ctx.container.repos.imports.listRecentForUser(user.telegram_id, 5);

    const lines = ['🕘 <b>Recent History</b>', '', '<b>Last 10 Notifications</b>'];
    if (notifs.length === 0) {
      lines.push('<i>No notifications yet.</i>');
    } else {
      for (const n of notifs) {
        let summary: string = n.kind;
        try {
          const parsed = JSON.parse(n.payload) as OutboxPayload;
          if (parsed.summary) summary = parsed.summary;
        } catch {
          // ignore
        }
        const statusBadge =
          n.status === 'sent'
            ? '✅ sent'
            : n.status === 'dead'
              ? '❌ failed'
              : '⏳ pending';
        lines.push(
          `• [${escapeHtml(n.kind)}] ${escapeHtml(summary)} — ${statusBadge} <i>(${escapeHtml(formatShortTime(n.created_at, user.tz))})</i>`,
        );
      }
    }

    lines.push('', '<b>Last 5 Saved CSV Imports</b>');
    if (imports.length === 0) {
      lines.push('<i>No saved imports yet.</i>');
    } else {
      for (const imp of imports) {
        lines.push(
          `• ${code(imp.filename)} — ${imp.rows.toLocaleString('en-US')} rows × ${imp.columns} cols <i>(${escapeHtml(formatShortTime(imp.created_at, user.tz))})</i>`,
        );
      }
    }

    await replyHtml(ctx, lines.join('\n'));
  });

  bot.command('status', async (ctx) => {
    const user = ctx.dbUser!;
    const nowMs = ctx.container.clock.nowMs();
    const uptimeSec = Math.floor((nowMs - ctx.container.startedAtMs) / 1000);
    const health = ctx.container.provider.getHealth();
    const lastPollMs = ctx.container.repos.kv.getNumber(KV_LAST_POLL_AT);
    const pendingOutbox = ctx.container.repos.notifications.countPending();
    const dbBytes = getDatabaseSizeBytes(ctx.container.repos.db, ctx.container.config.databasePath);

    const provStatus =
      health.state === 'closed'
        ? '🟢 healthy (closed)'
        : health.state === 'half_open'
          ? '🟡 recovering (half-open)'
          : '🔴 degraded (circuit open)';

    const lines = [
      '🩺 <b>System Status</b>',
      '',
      `• Uptime: <b>${escapeHtml(formatDurationSec(uptimeSec))}</b>`,
      `• Provider: ${code(health.name)}${health.name === 'mock' ? ' (demo data)' : ''} — ${provStatus}`,
      `• Last price poll: ${lastPollMs ? escapeHtml(formatDateTime(lastPollMs, user.tz)) : '<i>not yet run</i>'}`,
      `• Pending outbox: <b>${pendingOutbox}</b>`,
      `• Database size: <b>${escapeHtml(formatBytes(dbBytes))}</b>`,
    ];

    if (isAdminRole(user.role)) {
      const deadOutbox = ctx.container.repos.notifications.countDead();
      const mode = ctx.container.config.webhookUrl ? 'webhook' : 'long polling';
      lines.push(
        '',
        '<b>Admin Details</b>',
        `• Run mode: ${code(mode)}`,
        `• Demo mode: ${code(String(ctx.container.config.demoMode))}`,
        `• Dead outbox: <b>${deadOutbox}</b>`,
        `• Consecutive provider failures: <b>${health.consecutiveFailures}</b>`,
        `• API error rate (1h): <b>${(health.errorRateLast1h * 100).toFixed(1)}%</b> (${health.failedRequestsLast1h}/${health.totalRequestsLast1h})`,
        `• Cache hit rate: <b>${(health.cacheHitRate * 100).toFixed(1)}%</b>`,
      );
    }

    await replyHtml(ctx, lines.join('\n'));
  });
}
