import { type AccessRequestRow, type UserRole, type UserRow } from '../db/types.js';
import { bold, code, escapeHtml, formatDateTime, formatUserLabel } from './format/html.js';

export const messages = {
  // Access & Auth
  accessRevoked: '🚫 <b>Access revoked.</b> Contact an administrator if you believe this is a mistake.',
  accessRevokedPlain: 'Access revoked.',
  accessDeniedAlert: 'Access denied. Send /start to request access.',
  adminOnly: '🔒 <b>Admin only.</b> You do not have permission for this action.',
  adminOnlyPlain: 'Admin permissions required.',
  ownerOnly: '🔒 <b>Owner only.</b> Only the bot owner can perform this action.',
  rateLimited: '⏳ <b>Too many requests.</b> Please slow down and try again in a moment.',
  rateLimitedPlain: 'Too many requests. Please wait a moment.',
  restrictedNotice:
    '🔒 <b>Private assistant</b>\n\nThis is a private assistant. Send <code>/join &lt;invite-code&gt;</code> or tap <b>Request access</b>.',
  invalidActionPlain: 'Invalid or expired button action.',

  // Welcome & Help
  welcome(firstName: string | null | undefined, demoMode: boolean): string {
    const greeting = firstName ? `Welcome, ${escapeHtml(firstName)}!` : 'Welcome!';
    const demoNote = demoMode
      ? '\n\nℹ️ <i>Running in demo mode — market quotes are clearly labeled (demo data).</i>'
      : '';
    return [
      `📊 <b>Telegram Data Assistant</b>`,
      '',
      `${greeting} Here is what I can do:`,
      '• <b>Market quotes &amp; FX</b> — /price, /convert, and your /watch list',
      '• <b>Price alerts</b> — exact-once notifications with optional repeat mode',
      '• <b>Reports &amp; digests</b> — sparkline snapshots, CSV export, daily scheduled summary',
      '• <b>CSV analysis</b> — send any CSV/TSV file for instant stats and insights',
      '',
      'Pick a shortcut below or send /help for all commands.' + demoNote,
    ].join('\n');
  },

  help(role: UserRole | null, showSimulate: boolean): string {
    if (!role) {
      return [
        'ℹ️ <b>Help — Private Assistant</b>',
        '',
        '• /start — check access or request approval',
        '• <code>/join &lt;CODE&gt;</code> — redeem a single-use invite code',
      ].join('\n');
    }

    const lines = [
      '📖 <b>Command Reference</b>',
      '',
      '<b>Market Data</b>',
      '• /price <code>&lt;SYMBOL&gt;</code> — latest quote (e.g. <code>/price BTC</code>, <code>/price EUR</code>)',
      '• /convert <code>&lt;amount&gt; &lt;FROM&gt; &lt;TO&gt;</code> — convert (e.g. <code>/convert 0.5 BTC EUR</code>)',
      '• /watch <code>add|remove|list</code> — manage watchlist (e.g. <code>/watch add BTC ETH EUR</code>)',
      '',
      '<b>Alerts</b>',
      '• /alert <code>&lt;SYMBOL&gt; (above|below|&gt;|&lt;) &lt;value&gt; [repeat]</code> — e.g. <code>/alert BTC &gt; 70000</code>',
      '• /alerts — list active &amp; disabled alerts',
      '• /alert <code>delete &lt;id&gt;</code> — remove an alert',
      '',
      '<b>Reports &amp; Digests</b>',
      '• /report <code>[today|7d]</code> — watchlist summary + CSV export',
      '• /digest <code>on|off|time HH:MM|now</code> — configure or preview daily digest',
      '• /tz <code>&lt;IANA zone&gt;</code> — set timezone (e.g. <code>/tz Europe/Amsterdam</code>)',
      '',
      '<b>Data &amp; Account</b>',
      '• /import — analyze a CSV/TSV/TXT file (≤ 1 MB) or paste CSV below <code>/import</code>',
      '• /history — last 10 notifications &amp; last 5 saved imports',
      '• /settings — view and toggle digest &amp; notification preferences',
      '• /status — system uptime, provider health, and queue status',
    ];

    if (role === 'admin' || role === 'owner') {
      lines.push(
        '',
        '<b>Admin</b>',
        '• /users — paginated user list',
        '• /adduser <code>&lt;id&gt; [role]</code> · /removeuser <code>&lt;id&gt;</code>',
        '• /block <code>&lt;id&gt;</code> · /unblock <code>&lt;id&gt;</code>',
      );
      if (role === 'owner') {
        lines.push('• /promote <code>&lt;id&gt;</code> · /demote <code>&lt;id&gt;</code> <i>(owner)</i>');
      }
      lines.push(
        '• /invite <code>[role] [hours]</code> — create single-use invite (default 24h)',
        '• /requests — review pending access requests',
        '• /broadcast <code>&lt;text&gt;</code> — message all active users (with confirm)',
        '• /logs <code>[n=20] [level] [type]</code> · /errors · /error <code>&lt;id&gt;</code>',
        '• /stats — users, alerts, notifications, API &amp; cache metrics',
      );
      if (showSimulate) {
        lines.push(
          '• /simulate <code>&lt;SYMBOL&gt; &lt;price&gt; | fail [on|off|once] | boom | reset</code> <i>(demo)</i>',
        );
      }
    }

    return lines.join('\n');
  },

  unknownInput:
    '🤔 I did not recognize that message. Send /help to see available commands, or send a CSV file to analyze it.',

  // Generic error
  genericError(errorId: string): string {
    return `⚠️ <b>Something went wrong</b> (ref ${code(errorId)}). The team has been notified.`;
  },

  genericErrorPlain(errorId: string): string {
    return `Something went wrong (ref ${errorId}).`;
  },

  ownerErrorAlert(params: {
    errorId: string;
    type: string;
    command?: string | null;
    userId?: number | null;
    message: string;
  }): string {
    return [
      `🚨 <b>Bot Error</b> ${code(params.errorId)}`,
      `• Type: ${code(params.type)}`,
      params.command ? `• Command: ${code('/' + params.command)}` : null,
      params.userId ? `• User: ${code(String(params.userId))}` : null,
      `• Message: ${escapeHtml(params.message.slice(0, 300))}`,
      '',
      `Inspect with <code>/error ${escapeHtml(params.errorId)}</code>.`,
    ]
      .filter((l): l is string => l !== null)
      .join('\n');
  },

  // Access requests & invites
  joinUsage: 'ℹ️ Usage: <code>/join &lt;invite-code&gt;</code>',
  joinSuccess(role: UserRole): string {
    return `✅ <b>Access granted!</b> You joined as ${bold(role)}.\nSend /start or /help to get started.`;
  },
  joinAlreadyActive: 'ℹ️ You already have active access to this assistant.',
  joinInvalid: '❌ Invalid, expired, or already-used invite code.',

  requestCreated:
    '📨 <b>Access request sent.</b> An administrator will review it and you will be notified here.',
  requestAlreadyPending: '⏳ Your access request is already pending review.',
  requestAlreadyApproved: '✅ Your access is already approved. Send /start to continue.',
  requestDeniedWait: '❌ Your previous access request was denied. Contact an administrator for an invite.',

  requestAdminNotification(req: AccessRequestRow, tz: string): string {
    return [
      '🔔 <b>New Access Request</b>',
      `• User: ${formatUserLabel(req)}`,
      `• Requested: ${escapeHtml(formatDateTime(req.requested_at, tz))}`,
      '',
      'Approve or deny below:',
    ].join('\n');
  },

  requestApprovedUser: '✅ <b>Your access request was approved!</b> Send /start or /help to begin.',
  requestDeniedUser: '❌ Your access request was declined.',

  // Admin user management
  usersList(
    rows: UserRow[],
    page: number,
    totalPages: number,
    total: number,
    viewerTz: string,
  ): string {
    const lines = [`👥 <b>Users</b> (${total} total · page ${page}/${totalPages})`, ''];
    for (const u of rows) {
      const statusTag = u.status === 'active' ? '🟢 active' : u.status === 'blocked' ? '🔴 blocked' : '🟡 pending';
      lines.push(
        `• ${formatUserLabel(u)} — ${bold(u.role)} · ${statusTag}\n  <i>Last seen: ${escapeHtml(formatDateTime(u.last_seen_at, viewerTz))}</i>`,
      );
    }
    if (rows.length === 0) {
      lines.push('No users found.');
    }
    return lines.join('\n');
  },

  inviteCreated(codeStr: string, role: string, expiresAtMs: number, tz: string): string {
    return [
      '🎟️ <b>Invite created</b>',
      `• Code: ${code(codeStr)}`,
      `• Role: ${bold(role)}`,
      `• Expires: ${escapeHtml(formatDateTime(expiresAtMs, tz))}`,
      `• Single-use command: <code>/join ${escapeHtml(codeStr)}</code>`,
    ].join('\n');
  },

  requestsListEmpty: '✅ No pending access requests.',
  requestsListHeader(count: number): string {
    return `📋 <b>Pending Access Requests</b> (${count})`;
  },
};
