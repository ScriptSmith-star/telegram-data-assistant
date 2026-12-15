import { type Bot, InlineKeyboard } from 'grammy';
import { type InviteRole } from '../../db/types.js';
import { isAdminRole } from '../../services/access.js';
import { type BotContext } from '../context.js';
import { code, escapeHtml, formatDateTime, formatUserLabel, replyHtml } from '../format/html.js';
import { clearUserCommands, syncUserCommands } from '../menu.js';
import { messages } from '../messages.js';

export const USERS_PAGE_SIZE = 10;

export function buildUsersPage(ctx: BotContext, requestedPage: number): {
  html: string;
  keyboard: InlineKeyboard;
} {
  const { total } = ctx.container.repos.users.listPaginated(1, 0);
  const totalPages = Math.max(1, Math.ceil(total / USERS_PAGE_SIZE));
  const page = Math.max(1, Math.min(totalPages, requestedPage));
  const { rows } = ctx.container.repos.users.listPaginated(
    USERS_PAGE_SIZE,
    (page - 1) * USERS_PAGE_SIZE,
  );
  const viewerTz = ctx.dbUser?.tz ?? ctx.container.config.defaultTz;
  const html = messages.usersList(rows, page, totalPages, total, viewerTz);

  const keyboard = new InlineKeyboard();
  if (page > 1) keyboard.text('◀️ Prev', `u:page:${page - 1}`);
  if (page < totalPages) keyboard.text('Next ▶️', `u:page:${page + 1}`);
  return { html, keyboard };
}

function parseTelegramId(raw: string | undefined): number | null {
  if (!raw || !/^\d+$/.test(raw)) return null;
  const n = Number(raw);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

async function requireAdmin(ctx: BotContext): Promise<boolean> {
  if (!ctx.dbUser || !isAdminRole(ctx.dbUser.role)) {
    await replyHtml(ctx, messages.adminOnly);
    return false;
  }
  return true;
}

async function requireOwner(ctx: BotContext): Promise<boolean> {
  if (!ctx.dbUser || ctx.dbUser.role !== 'owner') {
    await replyHtml(ctx, messages.ownerOnly);
    return false;
  }
  return true;
}

export function registerAdminUserCommands(bot: Bot<BotContext>): void {
  bot.command('users', async (ctx) => {
    if (!(await requireAdmin(ctx))) return;
    const rawPage = (ctx.match ?? '').trim();
    const page = /^\d+$/.test(rawPage) ? Math.max(1, Number(rawPage)) : 1;
    const { html, keyboard } = buildUsersPage(ctx, page);
    await replyHtml(ctx, html, {
      replyMarkup: keyboard.inline_keyboard.length > 0 ? keyboard : undefined,
    });
  });

  bot.command('adduser', async (ctx) => {
    if (!(await requireAdmin(ctx))) return;
    const parts = (ctx.match ?? '').trim().split(/\s+/).filter(Boolean);
    const id = parseTelegramId(parts[0]);
    const roleRaw = (parts[1] ?? 'user').toLowerCase();
    if (!id || (roleRaw !== 'user' && roleRaw !== 'admin')) {
      await replyHtml(ctx, 'ℹ️ Usage: <code>/adduser &lt;telegram_id&gt; [user|admin]</code>');
      return;
    }

    const res = ctx.container.access.addUser(ctx.dbUser!, id, roleRaw);
    if (!res.ok) {
      await replyHtml(ctx, `❌ ${escapeHtml(res.message)}`);
      return;
    }
    await syncUserCommands(
      ctx.api,
      res.data.telegram_id,
      res.data.role,
      ctx.container.simulateEnabled,
      ctx.container.logger,
    );
    await replyHtml(ctx, `✅ User ${code(String(id))} added as <b>${escapeHtml(res.data.role)}</b>.`);
  });

  bot.command('removeuser', async (ctx) => {
    if (!(await requireAdmin(ctx))) return;
    const id = parseTelegramId((ctx.match ?? '').trim().split(/\s+/)[0]);
    if (!id) {
      await replyHtml(ctx, 'ℹ️ Usage: <code>/removeuser &lt;telegram_id&gt;</code>');
      return;
    }
    const res = ctx.container.access.removeUser(ctx.dbUser!, id);
    if (!res.ok) {
      await replyHtml(ctx, `❌ ${escapeHtml(res.message)}`);
      return;
    }
    await clearUserCommands(ctx.api, id, ctx.container.logger);
    await replyHtml(ctx, `✅ User ${code(String(id))} removed.`);
  });

  bot.command('block', async (ctx) => {
    if (!(await requireAdmin(ctx))) return;
    const id = parseTelegramId((ctx.match ?? '').trim().split(/\s+/)[0]);
    if (!id) {
      await replyHtml(ctx, 'ℹ️ Usage: <code>/block &lt;telegram_id&gt;</code>');
      return;
    }
    const res = ctx.container.access.blockUser(ctx.dbUser!, id);
    if (!res.ok) {
      await replyHtml(ctx, `❌ ${escapeHtml(res.message)}`);
      return;
    }
    await clearUserCommands(ctx.api, id, ctx.container.logger);
    await replyHtml(ctx, `🚫 User ${code(String(id))} blocked.`);
  });

  bot.command('unblock', async (ctx) => {
    if (!(await requireAdmin(ctx))) return;
    const id = parseTelegramId((ctx.match ?? '').trim().split(/\s+/)[0]);
    if (!id) {
      await replyHtml(ctx, 'ℹ️ Usage: <code>/unblock &lt;telegram_id&gt;</code>');
      return;
    }
    const res = ctx.container.access.unblockUser(ctx.dbUser!, id);
    if (!res.ok) {
      await replyHtml(ctx, `❌ ${escapeHtml(res.message)}`);
      return;
    }
    await syncUserCommands(
      ctx.api,
      res.data.telegram_id,
      res.data.role,
      ctx.container.simulateEnabled,
      ctx.container.logger,
    );
    await replyHtml(ctx, `✅ User ${code(String(id))} unblocked.`);
  });

  bot.command('promote', async (ctx) => {
    if (!(await requireOwner(ctx))) return;
    const id = parseTelegramId((ctx.match ?? '').trim().split(/\s+/)[0]);
    if (!id) {
      await replyHtml(ctx, 'ℹ️ Usage: <code>/promote &lt;telegram_id&gt;</code>');
      return;
    }
    const res = ctx.container.access.promoteUser(ctx.dbUser!, id);
    if (!res.ok) {
      await replyHtml(ctx, `❌ ${escapeHtml(res.message)}`);
      return;
    }
    await syncUserCommands(
      ctx.api,
      res.data.telegram_id,
      res.data.role,
      ctx.container.simulateEnabled,
      ctx.container.logger,
    );
    await replyHtml(ctx, `⬆️ User ${code(String(id))} promoted to <b>admin</b>.`);
  });

  bot.command('demote', async (ctx) => {
    if (!(await requireOwner(ctx))) return;
    const id = parseTelegramId((ctx.match ?? '').trim().split(/\s+/)[0]);
    if (!id) {
      await replyHtml(ctx, 'ℹ️ Usage: <code>/demote &lt;telegram_id&gt;</code>');
      return;
    }
    const res = ctx.container.access.demoteUser(ctx.dbUser!, id);
    if (!res.ok) {
      await replyHtml(ctx, `❌ ${escapeHtml(res.message)}`);
      return;
    }
    await syncUserCommands(
      ctx.api,
      res.data.telegram_id,
      res.data.role,
      ctx.container.simulateEnabled,
      ctx.container.logger,
    );
    await replyHtml(ctx, `⬇️ User ${code(String(id))} demoted to <b>user</b>.`);
  });

  bot.command('invite', async (ctx) => {
    if (!(await requireAdmin(ctx))) return;
    const parts = (ctx.match ?? '').trim().split(/\s+/).filter(Boolean);
    let role: InviteRole = 'user';
    let hours = 24;

    if (parts[0]) {
      const first = parts[0].toLowerCase();
      if (first === 'user' || first === 'admin') {
        role = first;
        if (parts[1]) hours = Number(parts[1]);
      } else if (/^\d+(\.\d+)?$/.test(first)) {
        hours = Number(first);
      } else {
        await replyHtml(ctx, 'ℹ️ Usage: <code>/invite [user|admin] [hours=24]</code>');
        return;
      }
    }

    if (!Number.isFinite(hours)) {
      await replyHtml(ctx, 'ℹ️ Usage: <code>/invite [user|admin] [hours=24]</code>');
      return;
    }

    const res = ctx.container.access.createInvite(ctx.dbUser!, role, hours);
    if (!res.ok) {
      await replyHtml(ctx, `❌ ${escapeHtml(res.message)}`);
      return;
    }

    await replyHtml(
      ctx,
      messages.inviteCreated(res.data.code, res.data.role, res.data.expires_at, ctx.dbUser!.tz),
    );
  });

  bot.command('requests', async (ctx) => {
    if (!(await requireAdmin(ctx))) return;
    const pending = ctx.container.repos.accessRequests.listPending();
    if (pending.length === 0) {
      await replyHtml(ctx, messages.requestsListEmpty);
      return;
    }
    const tz = ctx.dbUser!.tz;
    const visible = pending.slice(0, 20);
    await replyHtml(
      ctx,
      messages.requestsListHeader(pending.length) +
        (pending.length > 20 ? '\n<i>Showing oldest 20 pending requests.</i>' : ''),
    );
    for (const req of visible) {
      const kb = new InlineKeyboard()
        .text('✅ Approve', `req:approve:${req.telegram_id}`)
        .text('❌ Deny', `req:deny:${req.telegram_id}`);
      await replyHtml(
        ctx,
        `• ${formatUserLabel(req)}\n  <i>Requested: ${escapeHtml(formatDateTime(req.requested_at, tz))}</i>`,
        { replyMarkup: kb },
      );
    }
  });
}
