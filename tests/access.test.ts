import { afterEach, describe, expect, it } from 'vitest';
import { createBot } from '../src/bot/createBot.js';
import { MockTelegramTransport } from '../src/bot/transport.js';
import { parseConfig } from '../src/config.js';
import { createTempDb, type TempDbContext } from './helpers.js';

const OWNER_ID = 100;
const ADMIN_ID = 200;
const ADMIN2_ID = 201;
const USER_ID = 300;
const USER2_ID = 301;
const STRANGER_ID = 999;

describe('access control, update dedupe, rate limit, and error boundary', () => {
  const contexts: TempDbContext[] = [];

  function setup(registerExtra?: Parameters<typeof createBot>[0]['registerExtra']) {
    const dbCtx = createTempDb('2026-01-15T12:00:00.000Z');
    contexts.push(dbCtx);
    const transport = new MockTelegramTransport();
    const config = parseConfig({ OWNER_TELEGRAM_ID: String(OWNER_ID), LOG_LEVEL: 'silent' });
    const { bot, container } = createBot({
      db: dbCtx.db,
      config,
      clock: dbCtx.clock,
      transport,
      registerExtra,
    });
    return { ...dbCtx, transport, config, bot, container };
  }

  afterEach(() => {
    while (contexts.length > 0) {
      contexts.pop()?.cleanup();
    }
  });

  it('bootstraps owner and welcomes them on /start', async () => {
    const { bot, transport, repos } = setup();
    const owner = repos.users.findById(OWNER_ID);
    expect(owner?.role).toBe('owner');
    expect(owner?.status).toBe('active');

    await bot.handleUpdate(transport.makeTextUpdate({ userId: OWNER_ID, text: '/start', firstName: 'Boss' }));
    const last = transport.lastMessageFor(OWNER_ID);
    expect(last?.text).toContain('Welcome, Boss!');
    expect(last?.replyMarkup?.inline_keyboard[0]?.length).toBe(3);

    // Role-scoped menu set for owner
    const menuCalls = transport.calls.filter((c) => c.method === 'setMyCommands');
    expect(menuCalls.length).toBeGreaterThanOrEqual(1);
  });

  it('restricts unknown users and rate-limits the restricted notice to once per 10 minutes', async () => {
    const { bot, transport, clock, repos } = setup();

    await bot.handleUpdate(transport.makeTextUpdate({ userId: STRANGER_ID, text: '/price BTC' }));
    expect(transport.messagesFor(STRANGER_ID)).toHaveLength(1);
    expect(transport.lastMessageFor(STRANGER_ID)?.text).toContain('private assistant');

    // Second message within 10 minutes is logged but not replied to
    await bot.handleUpdate(transport.makeTextUpdate({ userId: STRANGER_ID, text: 'hello' }));
    expect(transport.messagesFor(STRANGER_ID)).toHaveLength(1);
    expect(repos.events.query({ type: 'auth.denied' })).toHaveLength(2);

    // After 10 minutes, notice is sent again
    clock.advanceMs(10 * 60_000 + 1);
    await bot.handleUpdate(transport.makeTextUpdate({ userId: STRANGER_ID, text: 'hello again' }));
    expect(transport.messagesFor(STRANGER_ID)).toHaveLength(2);

    // /start always responds with restricted notice + Request access button
    await bot.handleUpdate(transport.makeTextUpdate({ userId: STRANGER_ID, text: '/start' }));
    expect(transport.messagesFor(STRANGER_ID)).toHaveLength(3);
  });

  it('handles access request, dedupes admin notification, and approves idempotently', async () => {
    const { bot, transport, container, repos } = setup();

    await bot.handleUpdate(
      transport.makeCallbackUpdate({ userId: STRANGER_ID, data: 'req:access', firstName: 'Jane' }),
    );
    await bot.handleUpdate(
      transport.makeCallbackUpdate({ userId: STRANGER_ID, data: 'req:access', firstName: 'Jane' }),
    );

    // Exactly one outbox notification for owner with dedupe key access_request:999
    const notifs = repos.notifications.listAll().filter((n) => n.user_id === OWNER_ID);
    expect(notifs).toHaveLength(1);
    expect(notifs[0]?.dedupe_key).toBe(`access_request:${STRANGER_ID}`);

    // Non-admin cannot forge approve callback
    await bot.handleUpdate(
      transport.makeCallbackUpdate({ userId: STRANGER_ID, data: `req:approve:${STRANGER_ID}` }),
    );
    expect(repos.users.findById(STRANGER_ID)).toBeUndefined();

    // Owner approves twice (double-click is idempotent)
    await bot.handleUpdate(
      transport.makeCallbackUpdate({ userId: OWNER_ID, data: `req:approve:${STRANGER_ID}` }),
    );
    await bot.handleUpdate(
      transport.makeCallbackUpdate({ userId: OWNER_ID, data: `req:approve:${STRANGER_ID}` }),
    );

    const created = repos.users.findById(STRANGER_ID);
    expect(created?.status).toBe('active');
    expect(created?.role).toBe('user');

    // Outbox sends approval notification once
    await container.outbox.processBatch(bot.api);
    const approvedMsgs = transport.messagesFor(STRANGER_ID).filter((m) => m.text.includes('approved'));
    expect(approvedMsgs.length).toBeGreaterThanOrEqual(1);
  });

  it('handles access request deny', async () => {
    const { bot, transport, repos } = setup();
    await bot.handleUpdate(transport.makeCallbackUpdate({ userId: STRANGER_ID, data: 'req:access' }));
    await bot.handleUpdate(
      transport.makeCallbackUpdate({ userId: OWNER_ID, data: `req:deny:${STRANGER_ID}` }),
    );
    expect(repos.accessRequests.findById(STRANGER_ID)?.status).toBe('denied');
    expect(repos.users.findById(STRANGER_ID)).toBeUndefined();
  });

  it('enforces single-use invites under concurrent redemption', async () => {
    const { bot, transport, repos } = setup();
    await bot.handleUpdate(transport.makeTextUpdate({ userId: OWNER_ID, text: '/invite user 24' }));
    const inviteMsg = transport.lastMessageFor(OWNER_ID)?.text ?? '';
    const match = /\/join ([A-Z0-9-]+)/.exec(inviteMsg);
    expect(match?.[1]).toBeTruthy();
    const code = match![1]!;

    await Promise.all([
      bot.handleUpdate(transport.makeTextUpdate({ userId: USER_ID, text: `/join ${code}`, firstName: 'U1' })),
      bot.handleUpdate(transport.makeTextUpdate({ userId: USER2_ID, text: `/join ${code}`, firstName: 'U2' })),
    ]);

    const u1 = repos.users.findById(USER_ID);
    const u2 = repos.users.findById(USER2_ID);
    const activeCount = [u1, u2].filter((u) => u?.status === 'active').length;
    expect(activeCount).toBe(1);
  });

  it('denies blocked users on both messages and callbacks', async () => {
    const { bot, transport } = setup();
    await bot.handleUpdate(transport.makeTextUpdate({ userId: OWNER_ID, text: `/adduser ${USER_ID}` }));
    await bot.handleUpdate(transport.makeTextUpdate({ userId: OWNER_ID, text: `/block ${USER_ID}` }));

    await bot.handleUpdate(transport.makeTextUpdate({ userId: USER_ID, text: '/help' }));
    expect(transport.lastMessageFor(USER_ID)?.text).toContain('Access revoked');

    await bot.handleUpdate(transport.makeCallbackUpdate({ userId: USER_ID, data: 'nav:help' }));
    expect(transport.callbacks.at(-1)?.showAlert).toBe(true);
    expect(transport.callbacks.at(-1)?.text).toContain('Access revoked');
  });

  it('enforces the full role permission matrix', async () => {
    const { bot, transport, repos } = setup();
    await bot.handleUpdate(transport.makeTextUpdate({ userId: OWNER_ID, text: `/adduser ${ADMIN_ID} admin` }));
    await bot.handleUpdate(transport.makeTextUpdate({ userId: OWNER_ID, text: `/adduser ${ADMIN2_ID} admin` }));
    await bot.handleUpdate(transport.makeTextUpdate({ userId: OWNER_ID, text: `/adduser ${USER_ID} user` }));

    // Admin cannot block/remove owner or other admins
    await bot.handleUpdate(transport.makeTextUpdate({ userId: ADMIN_ID, text: `/block ${OWNER_ID}` }));
    expect(repos.users.findById(OWNER_ID)?.status).toBe('active');
    await bot.handleUpdate(transport.makeTextUpdate({ userId: ADMIN_ID, text: `/removeuser ${ADMIN2_ID}` }));
    expect(repos.users.findById(ADMIN2_ID)).toBeDefined();
    await bot.handleUpdate(transport.makeTextUpdate({ userId: ADMIN_ID, text: `/block ${ADMIN2_ID}` }));
    expect(repos.users.findById(ADMIN2_ID)?.status).toBe('active');

    // Admin cannot promote/demote or create admin invites
    await bot.handleUpdate(transport.makeTextUpdate({ userId: ADMIN_ID, text: `/promote ${USER_ID}` }));
    expect(repos.users.findById(USER_ID)?.role).toBe('user');
    await bot.handleUpdate(transport.makeTextUpdate({ userId: ADMIN_ID, text: '/invite admin 24' }));
    expect(transport.lastMessageFor(ADMIN_ID)?.text).toContain('Only the owner');

    // Admin CAN block and unblock regular users
    await bot.handleUpdate(transport.makeTextUpdate({ userId: ADMIN_ID, text: `/block ${USER_ID}` }));
    expect(repos.users.findById(USER_ID)?.status).toBe('blocked');
    await bot.handleUpdate(transport.makeTextUpdate({ userId: ADMIN_ID, text: `/unblock ${USER_ID}` }));
    expect(repos.users.findById(USER_ID)?.status).toBe('active');

    // Owner CAN promote/demote, but cannot remove/block self
    await bot.handleUpdate(transport.makeTextUpdate({ userId: OWNER_ID, text: `/promote ${USER_ID}` }));
    expect(repos.users.findById(USER_ID)?.role).toBe('admin');
    await bot.handleUpdate(transport.makeTextUpdate({ userId: OWNER_ID, text: `/demote ${USER_ID}` }));
    expect(repos.users.findById(USER_ID)?.role).toBe('user');
    await bot.handleUpdate(transport.makeTextUpdate({ userId: OWNER_ID, text: `/removeuser ${OWNER_ID}` }));
    expect(repos.users.findById(OWNER_ID)).toBeDefined();

    // Regular user cannot invoke admin callbacks
    await bot.handleUpdate(transport.makeCallbackUpdate({ userId: USER_ID, data: 'u:page:1' }));
    expect(transport.callbacks.at(-1)?.showAlert).toBe(true);
    expect(transport.callbacks.at(-1)?.text).toContain('Admin');

    // Audit trail recorded
    expect(repos.events.query({ type: 'admin.adduser' })).toHaveLength(3);
    expect(repos.events.query({ type: 'admin.promote' })).toHaveLength(1);
  });

  it('deduplicates Telegram updates by update_id', async () => {
    const { bot, transport } = setup();
    const update = transport.makeTextUpdate({ userId: OWNER_ID, text: '/help', updateId: 4242 });
    await bot.handleUpdate(update);
    await bot.handleUpdate(update);
    expect(transport.messagesFor(OWNER_ID)).toHaveLength(1);
  });

  it('rate limits non-owner users at 20 msgs/min with a single warning, exempting owner', async () => {
    const { bot, transport, clock } = setup();
    await bot.handleUpdate(transport.makeTextUpdate({ userId: OWNER_ID, text: `/adduser ${USER_ID}` }));
    transport.clear();

    // 20 allowed + 1 warning + 3 silent drops = 21 replies
    for (let i = 0; i < 24; i++) {
      await bot.handleUpdate(transport.makeTextUpdate({ userId: USER_ID, text: '/help' }));
    }
    const replies = transport.messagesFor(USER_ID);
    expect(replies).toHaveLength(21);
    expect(replies[20]?.text).toContain('Too many requests');

    // Advance 6 seconds -> 2 tokens refilled
    clock.advanceMs(6_000);
    await bot.handleUpdate(transport.makeTextUpdate({ userId: USER_ID, text: '/help' }));
    expect(transport.messagesFor(USER_ID)).toHaveLength(22);

    // Owner is exempt
    for (let i = 0; i < 25; i++) {
      await bot.handleUpdate(transport.makeTextUpdate({ userId: OWNER_ID, text: '/help' }));
    }
    expect(transport.messagesFor(OWNER_ID)).toHaveLength(25);
  });

  it('catches handler exceptions, hides stack traces, stores event, and notifies owner once per 10m', async () => {
    const { bot, transport, repos, clock } = setup((b) => {
      b.command('explode', async () => {
        throw new Error('SECRET_DB_PASSWORD_LEAK');
      });
    });

    await bot.handleUpdate(transport.makeTextUpdate({ userId: OWNER_ID, text: `/adduser ${USER_ID}` }));
    transport.clear();

    await bot.handleUpdate(transport.makeTextUpdate({ userId: USER_ID, text: '/explode' }));
    await bot.handleUpdate(transport.makeTextUpdate({ userId: USER_ID, text: '/explode' }));

    const userMsgs = transport.messagesFor(USER_ID);
    expect(userMsgs).toHaveLength(2);
    expect(userMsgs[0]?.text).toMatch(/ref <code>ERR-[A-Z0-9]{6}<\/code>/);
    expect(userMsgs[0]?.text).not.toContain('SECRET_DB_PASSWORD_LEAK');
    expect(userMsgs[0]?.text).not.toContain('at ');

    // Two error events persisted
    expect(repos.events.recentErrors()).toHaveLength(2);
    // Only ONE owner notification enqueued within the 10-minute bucket
    const errNotifs = repos.notifications
      .listAll()
      .filter((n) => n.dedupe_key.startsWith('error:'));
    expect(errNotifs).toHaveLength(1);

    // Next 10-minute bucket notifies again
    clock.advanceMs(10 * 60_000 + 1);
    await bot.handleUpdate(transport.makeTextUpdate({ userId: USER_ID, text: '/explode' }));
    expect(repos.notifications.listAll().filter((n) => n.dedupe_key.startsWith('error:'))).toHaveLength(2);
  });

  it('escapes hostile usernames, isolates per-user callbacks, handles double-click delete, and updates command menus', async () => {
    const { bot, transport, repos } = setup();
    await bot.handleUpdate(transport.makeTextUpdate({ userId: OWNER_ID, text: `/adduser ${USER_ID}` }));
    await bot.handleUpdate(transport.makeTextUpdate({ userId: OWNER_ID, text: `/adduser ${USER2_ID}` }));

    await bot.handleUpdate(
      transport.makeTextUpdate({
        userId: USER_ID,
        text: '/start',
        firstName: '<b>Evil & Co</b>',
        username: 'bad<tag>',
      }),
    );
    const welcome = transport.lastMessageFor(USER_ID)?.text ?? '';
    expect(welcome).toContain('&lt;b&gt;Evil &amp; Co&lt;/b&gt;');
    expect(welcome).not.toContain('<b>Evil');

    await bot.handleUpdate(transport.makeTextUpdate({ userId: OWNER_ID, text: '/users' }));
    expect(transport.lastMessageFor(OWNER_ID)?.text).toContain('&lt;b&gt;Evil &amp; Co&lt;/b&gt;');

    // User 1 creates an alert; User 2 cannot delete or snooze it
    await bot.handleUpdate(transport.makeTextUpdate({ userId: USER_ID, text: '/alert BTC > 999999' }));
    const [alert] = repos.alerts.listForUser(USER_ID);
    expect(alert).toBeDefined();

    await bot.handleUpdate(transport.makeCallbackUpdate({ userId: USER2_ID, data: `a:del:${alert!.id}` }));
    await bot.handleUpdate(transport.makeCallbackUpdate({ userId: USER2_ID, data: `a:snooze:${alert!.id}` }));
    expect(repos.alerts.findById(alert!.id)).toBeDefined();
    expect(repos.alerts.findById(alert!.id)?.snoozed_until).toBeNull();

    // User 1 double-clicks delete harmlessly
    await bot.handleUpdate(transport.makeCallbackUpdate({ userId: USER_ID, data: `a:del:${alert!.id}` }));
    await bot.handleUpdate(transport.makeCallbackUpdate({ userId: USER_ID, data: `a:del:${alert!.id}` }));
    expect(repos.alerts.findById(alert!.id)).toBeUndefined();

    // Unknown command/text is never silent
    await bot.handleUpdate(transport.makeTextUpdate({ userId: USER_ID, text: '/notacommand' }));
    expect(transport.lastMessageFor(USER_ID)?.text).toContain('/help');

    // Blocking clears user command menu
    transport.clear();
    await bot.handleUpdate(transport.makeTextUpdate({ userId: OWNER_ID, text: `/block ${USER_ID}` }));
    expect(transport.calls.some((c) => c.method === 'deleteMyCommands')).toBe(true);
  });

  it('allows unknown users to view minimal public /help without leaking internal commands', async () => {
    const { bot, transport, repos } = setup();

    await bot.handleUpdate(transport.makeTextUpdate({ userId: STRANGER_ID, text: '/help' }));
    const reply = transport.lastMessageFor(STRANGER_ID)?.text ?? '';
    expect(reply).toContain('Help — Private Assistant');
    expect(reply).toContain('/start');
    expect(reply).toContain('/join');
    expect(reply).not.toContain('/stats');
    expect(reply).not.toContain('/price');
    expect(repos.events.query({ type: 'auth.denied' })).toHaveLength(0);
  });
});
