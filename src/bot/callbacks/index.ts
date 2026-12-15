import { type Bot, InlineKeyboard, InputFile } from 'grammy';
import { isAdminRole } from '../../services/access.js';
import { renderSummaryCsv } from '../../services/importer.js';
import { buildSettingsView } from '../commands/account.js';
import {
  BROADCAST_DRAFT_PREFIX,
  BROADCAST_DRAFT_TTL_MS,
  type BroadcastDraft,
  hashBroadcastText,
} from '../commands/adminOps.js';
import { buildUsersPage } from '../commands/adminUsers.js';
import { buildAlertsView } from '../commands/alerts.js';
import { buildImportKeyboard } from '../commands/importer.js';
import { renderPricesOverview, renderWatchlist } from '../commands/market.js';
import { type BotContext } from '../context.js';
import { code, editHtml, escapeHtml, formatDateTime, replyHtml } from '../format/html.js';
import { syncUserCommands } from '../menu.js';
import { messages } from '../messages.js';
import { type CallbackAction, isAdminCallback, parseCallbackData } from './data.js';

export type CallbackExtras = Partial<
  Record<CallbackAction['kind'], (ctx: BotContext, action: CallbackAction) => Promise<void>>
>;

export function registerCallbacks(bot: Bot<BotContext>, extras: CallbackExtras = {}): void {
  bot.on('callback_query:data', async (ctx) => {
    const raw = ctx.callbackQuery.data;
    const action = parseCallbackData(raw);
    if (!action) {
      await ctx.answerCallbackQuery({ text: messages.invalidActionPlain, show_alert: true });
      return;
    }

    if (action.kind === 'noop') {
      await ctx.answerCallbackQuery();
      return;
    }

    if (action.kind === 'req:access') {
      const from = ctx.from;
      const result = ctx.container.access.requestAccess({
        telegramId: from.id,
        username: from.username ?? null,
        firstName: from.first_name,
      });
      if (result.status === 'created') {
        await ctx.answerCallbackQuery({ text: 'Request sent!' });
        await editHtml(ctx, messages.requestCreated);
      } else if (result.status === 'pending') {
        await ctx.answerCallbackQuery({ text: 'Already pending.' });
        await editHtml(ctx, messages.requestAlreadyPending);
      } else if (result.status === 'approved') {
        await ctx.answerCallbackQuery({ text: 'Already approved!' });
        await editHtml(ctx, messages.requestAlreadyApproved);
      } else {
        await ctx.answerCallbackQuery({ text: 'Request was denied.', show_alert: true });
        await editHtml(ctx, messages.requestDeniedWait);
      }
      return;
    }

    // All other callbacks require an active authenticated user (re-check from DB).
    const actor = ctx.container.repos.users.findById(ctx.from.id);
    if (!actor || actor.status !== 'active') {
      ctx.container.events.warn('auth.denied', `Rejected callback from inactive/unknown ${ctx.from.id}`, {
        userId: ctx.from.id,
        data: { callbackData: raw },
      });
      await ctx.answerCallbackQuery({ text: messages.accessDeniedAlert, show_alert: true });
      return;
    }
    ctx.dbUser = actor;

    if (isAdminCallback(action) && !isAdminRole(actor.role)) {
      ctx.container.events.warn('auth.denied', `Non-admin ${actor.telegram_id} attempted ${action.kind}`, {
        userId: actor.telegram_id,
        data: { callbackData: raw, role: actor.role },
      });
      await ctx.answerCallbackQuery({ text: messages.adminOnlyPlain, show_alert: true });
      return;
    }

    const extraHandler = extras[action.kind];
    if (extraHandler) {
      await extraHandler(ctx, action);
      return;
    }

    switch (action.kind) {
      case 'nav': {
        if (action.target === 'help') {
          await ctx.answerCallbackQuery();
          await replyHtml(ctx, messages.help(actor.role, ctx.container.simulateEnabled));
          return;
        }
        if (action.target === 'prices') {
          await ctx.answerCallbackQuery();
          const { html, keyboard } = await renderPricesOverview(ctx);
          await replyHtml(ctx, html, { replyMarkup: keyboard });
          return;
        }
        if (action.target === 'watch') {
          await ctx.answerCallbackQuery();
          const { html, keyboard } = await renderWatchlist(ctx);
          await replyHtml(ctx, html, { replyMarkup: keyboard });
          return;
        }
        return;
      }

      case 'w:refresh': {
        const { html, keyboard } = await renderWatchlist(ctx);
        await ctx.answerCallbackQuery({ text: 'Refreshed' });
        await editHtml(ctx, html, { replyMarkup: keyboard });
        return;
      }

      case 'a:del': {
        const deleted = ctx.container.alerts.deleteAlert(action.alertId, actor.telegram_id);
        await ctx.answerCallbackQuery({
          text: deleted ? `Deleted alert #${action.alertId}` : 'Alert already deleted.',
        });
        const msgText = ctx.callbackQuery.message?.text ?? '';
        if (msgText.includes('Price Alert Triggered') || msgText.includes('Alert Created')) {
          await editHtml(ctx, `🗑️ Alert ${code('#' + String(action.alertId))} deleted.`);
        } else {
          const { html, keyboard } = buildAlertsView(ctx);
          await editHtml(ctx, html, { replyMarkup: keyboard });
        }
        return;
      }

      case 'a:snooze': {
        const res = ctx.container.alerts.snoozeAlert(action.alertId, actor.telegram_id);
        if (!res.ok || !res.untilMs) {
          await ctx.answerCallbackQuery({ text: 'Alert not found or disabled.', show_alert: true });
          return;
        }
        const untilStr = formatDateTime(res.untilMs, actor.tz);
        await ctx.answerCallbackQuery({ text: 'Snoozed for 1 hour.' });
        await editHtml(
          ctx,
          `⏰ Alert ${code('#' + String(action.alertId))} snoozed until <b>${escapeHtml(untilStr)}</b>.`,
        );
        return;
      }

      case 'r:csv': {
        const symbols = ctx.container.repos.watchlist
          .listForUser(actor.telegram_id)
          .map((w) => w.symbol);
        if (symbols.length === 0) {
          await ctx.answerCallbackQuery({ text: 'Your watchlist is empty.', show_alert: true });
          return;
        }
        await ctx.answerCallbackQuery({ text: 'Preparing CSV…' });
        const csv = ctx.container.digest.buildReportCsv(symbols, action.range);
        const filename = `watchlist-report-${action.range}.csv`;
        await ctx.replyWithDocument(new InputFile(csv, filename), {
          caption: `📥 Snapshot history (${action.range}) for ${symbols.join(', ')}`,
        });
        return;
      }

      case 's:toggle': {
        if (action.field === 'digest') {
          ctx.container.repos.users.updateDigestEnabled(actor.telegram_id, actor.digest_enabled === 0);
        } else {
          ctx.container.repos.users.updateNotificationsEnabled(
            actor.telegram_id,
            actor.notifications_enabled === 0,
          );
        }
        const { html, keyboard } = buildSettingsView(ctx);
        await ctx.answerCallbackQuery({ text: 'Updated.' });
        await editHtml(ctx, html, { replyMarkup: keyboard });
        return;
      }

      case 'req:approve': {
        const res = ctx.container.access.approveRequest(actor, action.telegramId);
        if (!res.ok) {
          await ctx.answerCallbackQuery({ text: res.message, show_alert: true });
          return;
        }
        if (!res.data.alreadyDecided) {
          await syncUserCommands(
            ctx.api,
            res.data.user.telegram_id,
            res.data.user.role,
            ctx.container.simulateEnabled,
            ctx.container.logger,
          );
          await ctx.answerCallbackQuery({ text: 'Approved!' });
          await editHtml(ctx, `✅ Access request for ${code(String(action.telegramId))} <b>approved</b>.`);
        } else {
          await ctx.answerCallbackQuery({ text: 'Already approved.' });
          await editHtml(ctx, `✅ Access request for ${code(String(action.telegramId))} was already approved.`);
        }
        return;
      }

      case 'req:deny': {
        const res = ctx.container.access.denyRequest(actor, action.telegramId);
        if (!res.ok) {
          await ctx.answerCallbackQuery({ text: res.message, show_alert: true });
          return;
        }
        await ctx.answerCallbackQuery({ text: res.data.alreadyDecided ? 'Already decided.' : 'Denied.' });
        await editHtml(
          ctx,
          res.data.alreadyDecided
            ? `ℹ️ Request for ${code(String(action.telegramId))} was already decided.`
            : `❌ Access request for ${code(String(action.telegramId))} <b>denied</b>.`,
        );
        return;
      }

      case 'u:page': {
        const { html, keyboard } = buildUsersPage(ctx, action.page);
        await ctx.answerCallbackQuery();
        await editHtml(ctx, html, {
          replyMarkup: keyboard.inline_keyboard.length > 0 ? keyboard : undefined,
        });
        return;
      }

      case 'bc:cancel': {
        const key = `${BROADCAST_DRAFT_PREFIX}${action.token}`;
        ctx.container.repos.kv.delete(key);
        await ctx.answerCallbackQuery({ text: 'Broadcast cancelled.' });
        await editHtml(ctx, '❌ Broadcast cancelled.');
        return;
      }

      case 'bc:confirm': {
        const key = `${BROADCAST_DRAFT_PREFIX}${action.token}`;
        const draft = ctx.container.repos.kv.getJson<BroadcastDraft>(key);
        const nowMs = ctx.container.clock.nowMs();
        if (!draft || nowMs - draft.createdAtMs > BROADCAST_DRAFT_TTL_MS) {
          ctx.container.repos.kv.delete(key);
          await ctx.answerCallbackQuery({
            text: 'Broadcast already sent or expired.',
            show_alert: true,
          });
          await editHtml(ctx, 'ℹ️ This broadcast confirmation has expired or was already processed.');
          return;
        }
        ctx.container.repos.kv.delete(key);

        const recipients = ctx.container.repos.users.listActive();
        const hash = hashBroadcastText(draft.text);
        const minuteBucket = Math.floor(nowMs / 60_000);
        const body = `📣 <b>Announcement</b>\n\n${escapeHtml(draft.text)}`;
        let enqueued = 0;

        for (const recipient of recipients) {
          const dedupeKey = `broadcast:${hash}:${minuteBucket}:${recipient.telegram_id}`;
          const res = ctx.container.outbox.enqueue({
            userId: recipient.telegram_id,
            kind: 'admin',
            dedupeKey,
            payload: {
              text: body,
              summary: `Broadcast: ${draft.text.slice(0, 50)}`,
            },
          });
          if (res.inserted) enqueued++;
        }

        ctx.container.events.audit(
          'broadcast',
          actor.telegram_id,
          null,
          `Queued broadcast to ${enqueued}/${recipients.length} active user(s)`,
          { hash, minuteBucket, enqueued, totalRecipients: recipients.length },
        );

        await ctx.answerCallbackQuery({ text: `Queued for ${enqueued} user(s).` });
        await editHtml(
          ctx,
          `✅ <b>Broadcast queued</b> for <b>${enqueued}</b> of ${recipients.length} active user${recipients.length === 1 ? '' : 's'}${enqueued < recipients.length ? ' <i>(duplicates within the same minute were skipped)</i>' : ''}.`,
        );
        return;
      }

      case 'imp:csv': {
        const session = ctx.container.importStore.get(
          action.key,
          actor.telegram_id,
          ctx.container.clock.nowMs(),
        );
        if (!session) {
          await ctx.answerCallbackQuery({
            text: 'Import session expired. Please send the file again.',
            show_alert: true,
          });
          return;
        }
        await ctx.answerCallbackQuery({ text: 'Preparing summary CSV…' });
        const csvBuf = renderSummaryCsv(session.summary);
        const baseName = session.summary.filename.replace(/\.[^.]+$/, '').replace(/[^A-Za-z0-9_-]/g, '_');
        await ctx.replyWithDocument(new InputFile(csvBuf, `${baseName || 'data'}-summary.csv`), {
          caption: `📥 Column summary statistics for ${session.summary.filename}`,
        });
        return;
      }

      case 'imp:cols': {
        const session = ctx.container.importStore.get(
          action.key,
          actor.telegram_id,
          ctx.container.clock.nowMs(),
        );
        if (!session) {
          await ctx.answerCallbackQuery({
            text: 'Import session expired. Please send the file again.',
            show_alert: true,
          });
          return;
        }
        const kb = new InlineKeyboard();
        const cols = session.summary.columnStats.slice(0, 24);
        cols.forEach((col, idx) => {
          kb.text(`${col.name.slice(0, 20)} (${col.type})`, `imp:top:${session.key}:${idx}`);
          if (idx % 2 === 1) kb.row();
        });
        await ctx.answerCallbackQuery();
        await replyHtml(
          ctx,
          `🔝 Pick a column from ${code(session.summary.filename)} to view its top 10 values:`,
          { replyMarkup: kb },
        );
        return;
      }

      case 'imp:top': {
        const session = ctx.container.importStore.get(
          action.key,
          actor.telegram_id,
          ctx.container.clock.nowMs(),
        );
        if (!session) {
          await ctx.answerCallbackQuery({
            text: 'Import session expired. Please send the file again.',
            show_alert: true,
          });
          return;
        }
        const col = session.summary.columnStats[action.colIdx];
        if (!col) {
          await ctx.answerCallbackQuery({ text: 'Column not found.', show_alert: true });
          return;
        }
        const lines = [
          `🔝 <b>Top values for</b> ${code(col.name)} <i>(${escapeHtml(col.type)} · ${col.distinct} distinct)</i>`,
          '',
        ];
        if (col.topValues.length === 0) {
          lines.push('<i>No non-missing values.</i>');
        } else {
          col.topValues.slice(0, 10).forEach((tv, i) => {
            const pct = col.count > 0 ? ((tv.count / col.count) * 100).toFixed(1) : '0.0';
            lines.push(
              `${i + 1}. ${code(tv.value.slice(0, 80))} — <b>${tv.count}</b> (${pct}%)`,
            );
          });
        }
        await ctx.answerCallbackQuery();
        await replyHtml(ctx, lines.join('\n'));
        return;
      }

      case 'imp:save': {
        const session = ctx.container.importStore.get(
          action.key,
          actor.telegram_id,
          ctx.container.clock.nowMs(),
        );
        if (!session) {
          await ctx.answerCallbackQuery({
            text: 'Import session expired. Please send the file again.',
            show_alert: true,
          });
          return;
        }
        if (session.savedImportId !== undefined) {
          await ctx.answerCallbackQuery({ text: `Already saved (#${session.savedImportId}).` });
          return;
        }
        const saved = ctx.container.repos.imports.create({
          userId: actor.telegram_id,
          filename: session.summary.filename,
          rows: session.summary.rows,
          columns: session.summary.columns,
          summary: session.summary as unknown as Record<string, unknown>,
          nowMs: ctx.container.clock.nowMs(),
        });
        session.savedImportId = saved.id;
        ctx.container.events.info('import.saved', `Saved import #${saved.id} (${saved.filename})`, {
          userId: actor.telegram_id,
          data: { importId: saved.id, filename: saved.filename },
        });
        await ctx.answerCallbackQuery({ text: `Saved to history (#${saved.id})!` });
        try {
          await ctx.editMessageReplyMarkup({ reply_markup: buildImportKeyboard(session) });
        } catch {
          // ignore if message unchanged or unavailable
        }
        return;
      }

      default: {
        await ctx.answerCallbackQuery({ text: escapeHtml('Action unavailable.') });
      }
    }
  });
}
